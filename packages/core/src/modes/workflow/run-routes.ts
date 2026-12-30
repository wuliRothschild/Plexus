import { randomUUID } from "node:crypto";
import {
  normalizeOwnerHostKind,
  RebindWorkflowOwnerRequestSchema,
  SwitchModelRequestSchema,
  WorkflowStopRequestSchema,
  WORKFLOW_WORKSPACE_LIMITS,
  type OwnerHostKind,
  type PermissionPolicy,
} from "@plexus/protocol";
import { resolveEffectiveOwnerHost } from "../../daemon/owner-target.js";
import { ModelSwitchValidationError } from "../../runtime/model-switch-service.js";
import { holeInteractionId, InteractionAlreadyResolvedError } from "../../bus/interactions.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import { AmendPredecessorError } from "./imported-cache.js";
import type {
  LaunchWorkflowInput,
  PendingWorkflowApproval,
  WorkflowRunService,
  WorkflowSettingsPatchInput,
} from "./run-service.js";

/**
 * Registers all `/api/workflows*` HTTP routes cleanly onto `PlexusDaemon`.
 */
export function registerWorkflowRoutes(
  daemon: PlexusDaemon,
  service: WorkflowRunService,
): void {
  daemon.addRoute(async (ctx) => {
    if (ctx.pathname === "/api/workflows/hub" && ctx.method === "GET") {
      const cwd = ctx.url.searchParams.get("cwd") ?? undefined;
      ctx.sendJson(200, { workflows: service.hub.list(cwd) });
      return true;
    }

    if (ctx.pathname === "/api/workflows/hub" && ctx.method === "POST") {
      try {
        const body = await ctx.readJsonBody<{
          name?: string;
          scriptText?: string;
          scope?: "project" | "global";
          cwd?: string;
          description?: string;
          defaultConcurrency?: number;
          overwrite?: boolean;
        }>();
        const saved = service.hub.save({
          name: String(body.name ?? ""),
          scriptText: String(body.scriptText ?? ""),
          scope: body.scope === "project" ? "project" : "global",
          ...(body.cwd ? { cwd: body.cwd } : {}),
          ...(body.description ? { description: body.description } : {}),
          ...(body.defaultConcurrency !== undefined
            ? { defaultConcurrency: body.defaultConcurrency }
            : {}),
          overwrite: body.overwrite,
        });
        ctx.sendJson(201, { workflow: saved, workflows: service.hub.list(body.cwd) });
      } catch (err) {
        ctx.sendJson(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const hubDeleteMatch = /^\/api\/workflows\/hub\/(project|global)\/([^/]+)$/.exec(
      ctx.pathname,
    );
    if (hubDeleteMatch && ctx.method === "DELETE") {
      try {
        const scope = hubDeleteMatch[1] as "project" | "global";
        const name = decodeURIComponent(hubDeleteMatch[2]!);
        const cwd = ctx.url.searchParams.get("cwd") ?? undefined;
        const deleted = service.hub.delete(name, scope, cwd);
        if (!deleted) {
          ctx.sendJson(404, { error: `Template "${name}" not found in ${scope} hub` });
          return true;
        }
        ctx.sendJson(200, { ok: true, deleted: true, workflows: service.hub.list(cwd) });
      } catch (err) {
        ctx.sendJson(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const validateLeadHostBinding = (opts: {
      explicitHost?: string;
      parentSessionId?: string;
      callerHostHeader?: string;
    }):
      | { ok: true; ownerHost?: OwnerHostKind; parentSessionId?: string }
      | { ok: false; code: string; error: string } => {
      const headerHost = normalizeOwnerHostKind(opts.callerHostHeader);
      const bodyHost = normalizeOwnerHostKind(opts.explicitHost);
      const effectiveHost = bodyHost ?? headerHost;
      const sid = opts.parentSessionId?.trim() || undefined;

      if (effectiveHost === "kettu") {
        if (!sid) {
          return {
            ok: false,
            code: "owner_session_required",
            error:
              'Kettu workflow prepare/launch requires explicit parentSessionId (call kettu get_session() to obtain your Kettu session id)',
          };
        }
        // Prefer exact `(kettu, sid)` match FIRST so a same-id Antigravity session with a newer
        // timestamp can NEVER falsely reject a valid Kettu session (P0-1).
        if (!daemon.bridges.hasSessionOnHost("kettu", sid)) {
          const isKnownAgyBridge = daemon.bridges.hasSessionOnHost("antigravity", sid);
          const isKnownAgyCtx = daemon
            .listHostContexts()
            .some(
              (e) =>
                e.conversationId === sid &&
                normalizeOwnerHostKind(e.harnessId) === "antigravity",
            );
          if (isKnownAgyBridge || isKnownAgyCtx) {
            return {
              ok: false,
              code: "owner_host_session_mismatch",
              error: `Session "${sid}" belongs to Antigravity, not Kettu. Pass your Kettu session id from get_session().`,
            };
          }
        }
      }
      return { ok: true, ownerHost: effectiveHost, parentSessionId: sid };
    };

    const isChildOrScopedCaller = (): boolean => {
      const callerHeader = String(ctx.req.headers["x-plexus-caller"] ?? "").trim();
      if (callerHeader.startsWith("task:")) return true;
      const auth = String(ctx.req.headers.authorization ?? "");
      const candidate = auth.startsWith("Bearer ")
        ? auth.slice("Bearer ".length).trim()
        : (ctx.url.searchParams.get("token")?.trim() ?? "");
      return Boolean(candidate && daemon.resolveSessionToken(candidate));
    };

    if (ctx.pathname === "/api/workflows/prepare" && ctx.method === "POST") {
      const body = await ctx.readJsonBody<
        Parameters<WorkflowRunService["prepare"]>[0] & {
          name?: string;
          ownerHost?: string;
          ownerLabel?: string;
          parentSessionId?: string;
          maxConcurrency?: number;
          fallbackModels?: string[];
          permissionPolicy?: PermissionPolicy;
          requestApproval?: boolean;
        }
      >();
      const callerHostHeader =
        typeof ctx.req.headers["x-plexus-caller-host"] === "string"
          ? ctx.req.headers["x-plexus-caller-host"]
          : undefined;
      const binding = validateLeadHostBinding({
        explicitHost: body.ownerHost,
        parentSessionId: body.parentSessionId,
        callerHostHeader,
      });
      if (!binding.ok) {
        ctx.sendJson(400, { ok: false, code: binding.code, error: binding.error });
        return true;
      }

      const effectiveCwd =
        body.cwd?.trim() ||
        daemon.resolveHostWorkspaceCwd({
          ...(binding.ownerHost ? { host: binding.ownerHost } : {}),
          ...(binding.parentSessionId ? { sessionId: binding.parentSessionId } : {}),
        });
      if (!effectiveCwd) {
        ctx.sendJson(400, {
          ok: false,
          code: "cwd_required",
          error:
            "Unable to resolve workspace cwd for this host session; pass an explicit cwd or ensure the owning host bridge reports the session project path.",
        });
        return true;
      }

      const prepared = await service.prepare({ ...body, cwd: effectiveCwd });
      const { compiled: _compiled, ...serializable } = prepared;
      let approvalId: string | undefined;
      if (prepared.ok && body.requestApproval !== false) {
        const parentSessionId =
          binding.parentSessionId ||
          (binding.ownerHost === "kettu"
            ? undefined
            : daemon.getLatestHostConversationId(effectiveCwd));
        const resolvedOwnerHost = resolveEffectiveOwnerHost({
          explicitHost: binding.ownerHost,
          parentSessionId,
          isPlexusSession: (sid) => daemon.db.isOpen && Boolean(daemon.sessions.get(sid)),
          lookupBridgeHost: (sid) => daemon.bridges.lookupHostForSession(sid),
          fallbackLegacy: true,
        });
        const replaceable = service.findReplaceablePendingApprovals({
          scriptHash: prepared.scriptHash,
          cwd: effectiveCwd,
          name: body.name,
          ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
        });
        approvalId = `appr_${randomUUID()}`;
        const approval: PendingWorkflowApproval = {
          approvalId,
          scriptText: prepared.scriptText,
          scriptHash: prepared.scriptHash,
          ...(body.name ? { name: body.name } : {}),
          cwd: effectiveCwd,
          ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
          ...(body.ownerLabel?.trim() ? { ownerLabel: body.ownerLabel.trim() } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          status: "pending",
          ...(body.subagentModel ? { subagentModel: body.subagentModel } : {}),
          ...(body.defaultModel ? { defaultModel: body.defaultModel } : {}),
          ...(body.maxConcurrency !== undefined ? { maxConcurrency: body.maxConcurrency } : {}),
          ...(Object.keys(prepared.resolvedArgs).length > 0 ? { args: prepared.resolvedArgs } : {}),
          ...(body.fallbackModels ? { fallbackModels: body.fallbackModels } : {}),
          permissionPolicy:
            body.permissionPolicy ??
            daemon.getInheritedHostPermissionPolicy({
              ...(resolvedOwnerHost ? { host: resolvedOwnerHost } : {}),
              ...(parentSessionId ? { sessionId: parentSessionId } : {}),
            }),
          permissionPolicyExplicit: body.permissionPolicy !== undefined,
          ...(prepared.boundedGraph ? { graph: prepared.boundedGraph } : {}),
          phaseNames: prepared.phaseNames,
          modelBindings: prepared.modelBindings,
          declaredArtifacts: prepared.declaredArtifacts,
          worldRunCommands: prepared.worldRunCommands,
          createdAt: Date.now(),
        };
        // Atomically supersede old pending drafts AND insert the new approval in ONE SQLite transaction
        // so an INSERT failure NEVER drops existing pending approvals (P1-11 / P1-12).
        const replacedApprovals = service.replacePendingApprovalsAtomically(replaceable, approval);
        for (const existingAppr of replacedApprovals) {
          daemon.bus.publish({
            scope: "global",
            type: "workflow.approval_resolved",
            payload: {
              approvalId: existingAppr.approvalId,
              scriptHash: existingAppr.scriptHash,
              outcome: "superseded",
            },
          });
        }
        daemon.bus.publish({
          scope: "global",
          type: "workflow.approval_pending",
          payload: { approval },
        });
      }
      ctx.sendJson(200, { prepared: serializable, ...(approvalId ? { approvalId } : {}) });
      return true;
    }

    if (ctx.pathname === "/api/workflows/pending-approvals" && ctx.method === "GET") {
      ctx.sendJson(200, { approvals: service.listPendingApprovals() });
      return true;
    }

    const apprOwnerMatch = /^\/api\/workflows\/pending-approvals\/([^/]+)\/owner$/.exec(
      ctx.pathname,
    );
    if (apprOwnerMatch && ctx.method === "PATCH") {
      if (isChildOrScopedCaller()) {
        ctx.sendJson(403, { error: "Child subagent sessions cannot rebind approval ownership" });
        return true;
      }
      const approvalId = decodeURIComponent(apprOwnerMatch[1]!);
      const parsed = RebindWorkflowOwnerRequestSchema.safeParse(await ctx.readJsonBody());
      if (!parsed.success) {
        ctx.sendJson(400, {
          ok: false,
          code: "invalid_rebind_request",
          error: parsed.error.issues.map((i) => i.message).join("; "),
        });
        return true;
      }
      const existing = service.getPendingApproval(approvalId);
      if (!existing) {
        ctx.sendJson(404, { ok: false, code: "not_found", error: `Pending approval "${approvalId}" not found` });
        return true;
      }
      if (existing.status === "launching") {
        ctx.sendJson(409, { ok: false, code: "approval_launching", error: `Pending approval "${approvalId}" is currently launching` });
        return true;
      }
      const updated = service.rebindPendingApprovalOwner(approvalId, {
        ownerHost: parsed.data.ownerHost,
        ownerSessionId: parsed.data.ownerSessionId,
        ...(parsed.data.ownerLabel ? { ownerLabel: parsed.data.ownerLabel } : {}),
      });
      if (!updated) {
        ctx.sendJson(409, { ok: false, code: "approval_not_pending", error: `Pending approval "${approvalId}" is no longer pending` });
        return true;
      }
      ctx.sendJson(200, { ok: true, approval: updated });
      return true;
    }

    const approveMatch = /^\/api\/workflows\/pending-approvals\/([^/]+)\/approve$/.exec(
      ctx.pathname,
    );
    if (approveMatch && ctx.method === "POST") {
      const approvalId = decodeURIComponent(approveMatch[1]!);
      const releasePendingWork = service.beginPendingWork();
      try {
        let body: {
          subagentModel?: string;
          maxConcurrency?: number;
          cwd?: string;
        };
        try {
          body = await ctx.readJsonBody<{
            subagentModel?: string;
            maxConcurrency?: number;
            cwd?: string;
          }>();
        } catch (err) {
          ctx.sendJson(400, {
            ok: false,
            code: "invalid_json",
            error: err instanceof Error ? err.message : String(err),
          });
          return true;
        }
        const existing = service.getPendingApproval(approvalId);
        if (!existing) {
          ctx.sendJson(404, {
            error: `Pending approval "${approvalId}" not found or already resolved`,
          });
          return true;
        }
        // Single-flight claim: prevents double-launch, binds durable `launchedRunId`, and preserves draft if launch fails.
        const approval = service.claimPendingApprovalForLaunch(approvalId);
        if (!approval) {
          ctx.sendJson(409, {
            ok: false,
            code: "approval_already_launching",
            error: `Pending approval "${approvalId}" is already launching`,
          });
          return true;
        }
        let handle: { runId: string };
        try {
          handle = await service.launch({
            ...(approval.launchedRunId ? { runId: approval.launchedRunId } : {}),
            scriptText: approval.scriptText,
            cwd: body.cwd ?? approval.cwd,
            name: approval.name,
            ownerHost: approval.ownerHost,
            ownerLabel: approval.ownerLabel,
            parentSessionId: approval.parentSessionId,
            launchingApprovalId: approvalId,
            subagentModel: body.subagentModel ?? approval.subagentModel,
            defaultModel: approval.defaultModel,
            maxConcurrency: body.maxConcurrency ?? approval.maxConcurrency,
            args: approval.args,
            fallbackModels: approval.fallbackModels,
            // INV-1: Only pass stored `permissionPolicy` when explicitly pinned at prepare time;
            // otherwise re-derive live from the current `(ownerHost, parentSessionId)` (Item 3).
            ...(approval.permissionPolicyExplicit && approval.permissionPolicy
              ? { permissionPolicy: approval.permissionPolicy }
              : {}),
            confirmed: true,
          });
        } catch (err) {
          service.releasePendingApprovalLaunch(approvalId);
          const message = err instanceof Error ? err.message : String(err);
          ctx.sendJson(400, {
            ok: false,
            code: "approval_launch_failed",
            error: message,
          });
          return true;
        }

        // Launch has succeeded (point of no return): NEVER revert draft to `pending` if DB deletion
        // encounters a transient SQLITE_BUSY; keep `launching` guard active and retry deletion with
        // capped exponential backoff until the DB recovers (never giving up after 6 attempts, P1-11).
        const tryDeleteApproved = (attempt = 0): void => {
          if (!daemon.db.isOpen) return;
          try {
            service.deletePendingApproval(approvalId);
          } catch {
            if (daemon.db.isOpen) {
              const delayMs = Math.min(1_000, 50 * Math.pow(2, Math.min(5, attempt)));
              const timer = setTimeout(() => tryDeleteApproved(attempt + 1), delayMs);
              timer.unref?.();
            }
          }
        };
        tryDeleteApproved(0);

        try {
          daemon.bus.publish({
            scope: "global",
            type: "workflow.approval_resolved",
            payload: {
              approvalId,
              scriptHash: approval.scriptHash,
              approved: true,
              runId: handle.runId,
              ...(approval.ownerHost ? { ownerHost: approval.ownerHost } : {}),
              ...(approval.parentSessionId ? { parentSessionId: approval.parentSessionId } : {}),
              ...(approval.name ? { runName: approval.name } : {}),
            },
          });
        } catch {
          // Launch already committed; never misreport 400 or reopen approval on transient bus publish error.
        }
        ctx.sendJson(202, { runId: handle.runId, status: "running" });
        return true;
      } finally {
        releasePendingWork();
      }
    }

    const rejectMatch = /^\/api\/workflows\/pending-approvals\/([^/]+)\/reject$/.exec(ctx.pathname);
    if (rejectMatch && ctx.method === "POST") {
      const approvalId = decodeURIComponent(rejectMatch[1]!);
      let body: { reason?: string };
      try {
        body = await ctx.readJsonBody<{ reason?: string }>();
      } catch (err) {
        ctx.sendJson(400, {
          ok: false,
          code: "invalid_json",
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
      const approval = service.getPendingApproval(approvalId);
      if (!approval) {
        ctx.sendJson(404, {
          error: `Pending approval "${approvalId}" not found or already resolved`,
        });
        return true;
      }
      if (approval.status === "launching") {
        ctx.sendJson(409, {
          ok: false,
          code: "approval_launching",
          error: `Pending approval "${approvalId}" is currently launching`,
        });
        return true;
      }
      const deleted = service.deletePendingApproval(approvalId, { onlyStatus: "pending" });
      if (!deleted) {
        const latest = service.getPendingApproval(approvalId);
        if (latest?.status === "launching") {
          ctx.sendJson(409, {
            ok: false,
            code: "approval_launching",
            error: `Pending approval "${approvalId}" is currently launching`,
          });
        } else {
          ctx.sendJson(404, {
            error: `Pending approval "${approvalId}" not found or already resolved`,
          });
        }
        return true;
      }
      daemon.bus.publish({
        scope: "global",
        type: "workflow.approval_resolved",
        payload: {
          approvalId,
          scriptHash: approval.scriptHash,
          approved: false,
          ...(body.reason ? { reason: body.reason } : {}),
          ...(approval.ownerHost ? { ownerHost: approval.ownerHost } : {}),
          ...(approval.parentSessionId ? { parentSessionId: approval.parentSessionId } : {}),
          ...(approval.name ? { runName: approval.name } : {}),
        },
      });
      ctx.sendJson(200, { ok: true, approvalId });
      return true;
    }

    if (ctx.pathname === "/api/workflows/launch" && ctx.method === "POST") {
      const releasePendingWork = service.beginPendingWork();
      try {
        const body = await ctx.readJsonBody<LaunchWorkflowInput & { ownerHost?: string; ownerLabel?: string }>();
        const callerHostHeader =
          typeof ctx.req.headers["x-plexus-caller-host"] === "string"
            ? ctx.req.headers["x-plexus-caller-host"]
            : undefined;
        const binding = validateLeadHostBinding({
          explicitHost: body.ownerHost,
          parentSessionId: body.parentSessionId,
          callerHostHeader,
        });
        if (!binding.ok) {
          ctx.sendJson(400, { ok: false, code: binding.code, error: binding.error });
          return true;
        }
        const effectiveCwd =
          body.cwd?.trim() ||
          daemon.resolveHostWorkspaceCwd({
            ...(binding.ownerHost ? { host: binding.ownerHost } : {}),
            ...(binding.parentSessionId ? { sessionId: binding.parentSessionId } : {}),
          });
        if (!effectiveCwd) {
          ctx.sendJson(400, {
            ok: false,
            code: "cwd_required",
            error:
              "Unable to resolve workspace cwd for this host session; pass an explicit cwd or ensure the owning host bridge reports the session project path.",
          });
          return true;
        }
        try {
          const handle = await service.launch({
            ...body,
            cwd: effectiveCwd,
            ...(binding.ownerHost ? { ownerHost: binding.ownerHost } : {}),
            ...(binding.parentSessionId ? { parentSessionId: binding.parentSessionId } : {}),
          });
          ctx.sendJson(202, { runId: handle.runId, status: "running" });
        } catch (err) {
          const status = (err as { statusCode?: number } | null)?.statusCode;
          if (status === 409) {
            ctx.sendJson(409, {
              ok: false,
              code: "run_already_running",
              error: err instanceof Error ? err.message : String(err),
            });
            return true;
          }
          throw err;
        }
        return true;
      } finally {
        releasePendingWork();
      }
    }

    if (ctx.pathname === "/api/workflows/reorder" && ctx.method === "POST") {
      const body = await ctx.readJsonBody<{ runIds?: unknown }>();
      if (!Array.isArray(body.runIds) || body.runIds.some((id) => typeof id !== "string")) {
        ctx.sendJson(400, { error: "runIds must be an array of run ID strings" });
        return true;
      }
      daemon.journal.reorderRuns(body.runIds as string[]);
      daemon.bus.publish({
        scope: "global",
        type: "workflow.metadata_updated",
        payload: { runIds: body.runIds },
      });
      ctx.sendJson(200, { ok: true, summaries: daemon.journal.listRunSummaries() });
      return true;
    }

    if (ctx.pathname === "/api/workflows" && ctx.method === "GET") {
      const includeDetails =
        ctx.url.searchParams.get("includeDetails") === "1" ||
        ctx.url.searchParams.get("includeDetails") === "true";
      const limitParam = ctx.url.searchParams.get("limit");
      const limit = limitParam !== null ? Number(limitParam) : undefined;
      ctx.sendJson(200, service.getBatchedWorkflowPayload(includeDetails, limit));
      return true;
    }

    const holeDecisionMatch = /^\/api\/workflows\/([^/]+)\/holes\/([^/]+)\/decision$/.exec(
      ctx.pathname,
    );
    if (holeDecisionMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(holeDecisionMatch[1]!);
      const siteId = decodeURIComponent(holeDecisionMatch[2]!);
      const run = daemon.journal.getRun(runId);
      if (!run) {
        ctx.sendJson(404, { error: `Workflow run "${runId}" not found` });
        return true;
      }
      const body = await ctx.readJsonBody<{ decision?: string }>();
      const decision = String(body.decision ?? "").trim();
      if (!decision) {
        ctx.sendJson(400, { error: "Decision message is required" });
        return true;
      }
      const parentSessionId = run.parentSessionId ?? daemon.getLatestHostConversationId(run.cwd);
      const interactionId = holeInteractionId(runId, siteId);
      let existingInteraction = daemon.interactions.get(interactionId);
      if (!existingInteraction) {
        // Verify that `siteId` is an actual currently waiting hole before accepting any decision (P1-15).
        const state = service.getLiveRunState(runId) ?? service.projectColdRunState(runId);
        const holeEntry = state?.holes?.find((h) => h.siteId === siteId);
        if (!holeEntry) {
          ctx.sendJson(404, {
            ok: false,
            code: "hole_not_found",
            error: `Hole "${siteId}" does not exist on workflow run "${runId}"`,
          });
          return true;
        }
        if (holeEntry.state !== "waiting") {
          ctx.sendJson(409, {
            ok: false,
            code: "hole_not_waiting",
            error: `Hole "${siteId}" on workflow run "${runId}" is "${holeEntry.state}", not waiting`,
          });
          return true;
        }
        const resolvedOwnerHost = normalizeOwnerHostKind(run.ownerHost);
        service.ensureHoleInteraction({
          runId,
          siteId,
          holeName: holeEntry.name,
          runName: run.name,
          ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
          parentSessionId,
          cwd: run.cwd,
        });
        existingInteraction = daemon.interactions.get(interactionId);
      }

      if (!existingInteraction) {
        ctx.sendJson(409, {
          ok: false,
          code: "hole_interaction_unavailable",
          error: `Unable to settle hole "${siteId}" for run "${runId}"`,
        });
        return true;
      }

      if (
        existingInteraction.status !== "pending" &&
        existingInteraction.status !== "escalated"
      ) {
        ctx.sendJson(409, {
          ok: false,
          code: "already_resolved",
          error: `Hole "${siteId}" for run "${runId}" is already "${existingInteraction.status}"`,
          interaction: existingInteraction,
        });
        return true;
      }
      try {
        daemon.interactions.respond(
          interactionId,
          { outcome: "answered", value: decision, text: decision },
          "human",
        );
      } catch (err) {
        if (err instanceof InteractionAlreadyResolvedError) {
          ctx.sendJson(409, {
            ok: false,
            code: err.code,
            error: err.message,
            interaction: err.interaction,
          });
          return true;
        }
        throw err;
      }
      ctx.sendJson(200, { ok: true, runId, siteId });
      return true;
    }

    const holeNudgeMatch = /^\/api\/workflows\/([^/]+)\/holes\/([^/]+)\/nudge$/.exec(
      ctx.pathname,
    );
    if (holeNudgeMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(holeNudgeMatch[1]!);
      const siteId = decodeURIComponent(holeNudgeMatch[2]!);
      const res = service.nudgeHole(runId, siteId);
      ctx.sendJson(res.ok ? 200 : 404, res);
      return true;
    }

    const ownerMatch = /^\/api\/workflows\/([^/]+)\/owner$/.exec(ctx.pathname);
    if (ownerMatch && ctx.method === "PATCH") {
      if (isChildOrScopedCaller()) {
        ctx.sendJson(403, {
          ok: false,
          code: "forbidden_child_rebind",
          error: "Bridged subagent or scoped child sessions cannot rebind workflow ownership",
        });
        return true;
      }
      const runId = decodeURIComponent(ownerMatch[1]!);
      const body = await ctx.readJsonBody();
      const outcome = service.rebindOwner(runId, body);
      ctx.sendJson(outcome.ok ? 200 : outcome.status, outcome);
      return true;
    }

    const metadataMatch = /^\/api\/workflows\/([^/]+)\/metadata$/.exec(ctx.pathname);
    if (metadataMatch && ctx.method === "PATCH") {
      const runId = decodeURIComponent(metadataMatch[1]!);
      const body = await ctx.readJsonBody<{
        groupName?: string | null;
        sortOrder?: number;
        title?: string;
      }>();
      const updated = daemon.journal.updateRunMetadata(runId, {
        ...(body.groupName !== undefined ? { groupName: body.groupName } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
      });
      if (!updated) {
        ctx.sendJson(404, { error: `Run "${runId}" not found` });
        return true;
      }
      if (body.title !== undefined) {
        daemon.interactions.updateRunSummaryLabel(runId, body.title.trim() || undefined);
      }
      const meta = daemon.journal.getRunMetadata(runId);
      daemon.bus.publish({
        scope: `run:${runId}`,
        type: "workflow.metadata_updated",
        payload: {
          runId,
          ...(meta ? { meta: { ...meta, ...(meta.title !== undefined ? { name: meta.title } : {}) } } : {}),
        },
      });
      ctx.sendJson(200, { ok: true, meta });
      return true;
    }

    const saveTemplateMatch = /^\/api\/workflows\/([^/]+)\/save-template$/.exec(ctx.pathname);
    if (saveTemplateMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(saveTemplateMatch[1]!);
      const run = daemon.journal.getRun(runId);
      if (!run || !run.scriptText) {
        ctx.sendJson(404, { error: `Run "${runId}" not found or has no scriptText` });
        return true;
      }
      try {
        const body = await ctx.readJsonBody<{
          name?: string;
          scope?: "project" | "global";
          cwd?: string;
          description?: string;
          overwrite?: boolean;
        }>();
        const scope = body.scope === "global" ? "global" : "project";
        const effectiveCwd = body.cwd?.trim() || run.cwd;
        const saved = service.hub.save({
          name: body.name?.trim() || run.name || run.runId,
          scriptText: run.scriptText,
          scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(body.description ? { description: body.description } : {}),
          defaultConcurrency: run.caps.maxConcurrency,
          overwrite: body.overwrite,
        });
        ctx.sendJson(201, {
          workflow: saved,
          workflows: service.hub.list(effectiveCwd),
        });
      } catch (err) {
        ctx.sendJson(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const artifactDetailMatch = /^\/api\/workflows\/([^/]+)\/artifacts\/([^/]+)$/.exec(
      ctx.pathname,
    );
    if (artifactDetailMatch && ctx.method === "GET") {
      const runId = decodeURIComponent(artifactDetailMatch[1]!);
      const artifactId = decodeURIComponent(artifactDetailMatch[2]!);
      const detail = daemon.journal.getWorkflowArtifactDetail(runId, artifactId);
      if (!detail) {
        ctx.sendJson(404, {
          error: `Artifact "${artifactId}" not found for workflow run "${runId}"`,
        });
        return true;
      }
      ctx.sendJson(200, detail);
      return true;
    }

    const actorSwitchMatch = /^\/api\/workflows\/([^/]+)\/actors\/([^/]+)\/([^/]+)\/switch-model$/.exec(
      ctx.pathname,
    );
    if (actorSwitchMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(actorSwitchMatch[1]!);
      const siteId = decodeURIComponent(actorSwitchMatch[2]!);
      const ordinalRaw = decodeURIComponent(actorSwitchMatch[3]!);
      if (!/^\d+$/.test(ordinalRaw)) {
        ctx.sendJson(400, { error: `Invalid actor ordinal "${ordinalRaw}"` });
        return true;
      }
      const ordinal = Number(ordinalRaw);
      try {
        const body = SwitchModelRequestSchema.parse(await ctx.readJsonBody());
        const res = await service.switchActorModel(runId, siteId, ordinal, body.target);
        ctx.sendJson(200, { ok: true, ...res });
      } catch (err) {
        const status = err instanceof ModelSwitchValidationError ? err.status : 400;
        ctx.sendJson(status, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const actorResetMatch =
      /^\/api\/workflows\/([^/]+)\/actors\/([^/]+)\/([^/]+)\/reset-session$/.exec(ctx.pathname);
    if (actorResetMatch && ctx.method === "POST") {
      if (isChildOrScopedCaller()) {
        ctx.sendJson(403, {
          ok: false,
          code: "forbidden_child_reset",
          error: "Bridged subagent or scoped child sessions cannot reset workflow actor sessions",
        });
        return true;
      }
      const runId = decodeURIComponent(actorResetMatch[1]!);
      const siteId = decodeURIComponent(actorResetMatch[2]!);
      const ordinalRaw = decodeURIComponent(actorResetMatch[3]!);
      if (!/^\d+$/.test(ordinalRaw)) {
        ctx.sendJson(400, {
          ok: false,
          code: "invalid_ordinal",
          error: `Invalid actor ordinal "${ordinalRaw}"`,
        });
        return true;
      }
      const ordinal = Number(ordinalRaw);
      const releasePendingWork = service.beginPendingWork();
      try {
        let body: {
          expectedStopToken?: unknown;
          expectedNativeSessionId?: unknown;
          autoResume?: unknown;
        };
        try {
          body = await ctx.readJsonBody<{
            expectedStopToken?: unknown;
            expectedNativeSessionId?: unknown;
            autoResume?: unknown;
          }>();
        } catch (err) {
          ctx.sendJson(400, {
            ok: false,
            code: "invalid_json",
            error: err instanceof Error ? err.message : String(err),
          });
          return true;
        }
        const expectedStopToken =
          typeof body.expectedStopToken === "string" ? body.expectedStopToken.trim() : "";
        if (!expectedStopToken) {
          ctx.sendJson(400, {
            ok: false,
            code: "stop_token_required",
            error: "expectedStopToken is required to reset an actor native session",
          });
          return true;
        }
        const expectedNativeSessionId =
          typeof body.expectedNativeSessionId === "string" && body.expectedNativeSessionId.trim()
            ? body.expectedNativeSessionId.trim()
            : undefined;
        const autoResume =
          typeof body.autoResume === "boolean" ? body.autoResume : undefined;

        const outcome = await service.resetActorNativeSession(runId, siteId, ordinal, {
          expectedStopToken,
          ...(expectedNativeSessionId ? { expectedNativeSessionId } : {}),
          ...(autoResume !== undefined ? { autoResume } : {}),
        });
        ctx.sendJson(outcome.ok ? 200 : outcome.status, outcome);
      } finally {
        releasePendingWork();
      }
      return true;
    }

    const runMatch = /^\/api\/workflows\/([^/]+)$/.exec(ctx.pathname);
    if (runMatch && ctx.method === "GET") {
      const runId = decodeURIComponent(runMatch[1]!);
      const run = daemon.journal.getRun(runId);
      if (!run) {
        ctx.sendJson(404, { error: `Run "${runId}" not found` });
        return true;
      }
      const includeEventsRaw = (ctx.url.searchParams.get("includeEvents") ?? "full").trim().toLowerCase();
      const includeEventsMode: "full" | "summary" | "tail" | "none" =
        includeEventsRaw === "none" ||
        includeEventsRaw === "summary" ||
        includeEventsRaw === "tail"
          ? includeEventsRaw
          : "full";
      const eventsLimitRaw = ctx.url.searchParams.get("eventsLimit");
      const parsedEventsLimit =
        eventsLimitRaw !== null && Number.isFinite(Number(eventsLimitRaw)) && Number(eventsLimitRaw) >= 0
          ? Math.floor(Number(eventsLimitRaw))
          : includeEventsMode === "full"
            ? undefined
            : 100;
      const afterSeqRaw = ctx.url.searchParams.get("afterSeq");
      const afterSeq =
        afterSeqRaw !== null && Number.isFinite(Number(afterSeqRaw)) && Number(afterSeqRaw) >= 0
          ? Math.floor(Number(afterSeqRaw))
          : undefined;
      const includeScriptParam = ctx.url.searchParams.get("includeScript");
      const includeScript = includeScriptParam !== "0" && includeScriptParam !== "false";
      const includeGraphParam = ctx.url.searchParams.get("includeGraph");
      const includeGraph = includeGraphParam !== "0" && includeGraphParam !== "false";

      const runPayload = includeScript
        ? run
        : (() => {
            const { scriptText, ...restRun } = run;
            return {
              ...restRun,
              ...(typeof scriptText === "string"
                ? { scriptBytes: Buffer.byteLength(scriptText, "utf8") }
                : {}),
            };
          })();

      let eventsOut: unknown[] = [];
      let eventsMeta:
        | {
            mode: "full" | "summary" | "tail" | "none";
            totalEvents: number;
            returnedEvents: number;
            truncated: boolean;
          }
        | undefined;

      if (includeEventsMode === "none") {
        eventsOut = [];
        eventsMeta = { mode: "none", totalEvents: 0, returnedEvents: 0, truncated: false };
      } else {
        const rawEvents = daemon.journal.listEvents(runId, {
          types: "all",
          reportItems: includeEventsMode === "full" ? "all" : { limit: 20 },
          ...(afterSeq !== undefined ? { afterSequence: afterSeq } : {}),
        });
        if (includeEventsMode === "full") {
          const sliced =
            parsedEventsLimit !== undefined && rawEvents.length > parsedEventsLimit
              ? rawEvents.slice(rawEvents.length - parsedEventsLimit)
              : rawEvents;
          eventsOut = sliced;
          if (parsedEventsLimit !== undefined || afterSeq !== undefined) {
            eventsMeta = {
              mode: "full",
              totalEvents: rawEvents.length,
              returnedEvents: sliced.length,
              truncated: sliced.length < rawEvents.length,
            };
          }
        } else {
          // Compact summary/tail view: drop high-frequency telemetry noise, strip multi-KB
          // persona.system payloads from actor-created, and deduplicate repeated actor-created rows.
          const NOISE_TYPES = new Set(["node-progress", "usage-updated", "log"]);
          const seenActorCreated = new Map<string, number>();
          const compact: typeof rawEvents = [];
          for (const stored of rawEvents) {
            const ev = stored.event as Record<string, unknown>;
            const evType = String(ev.type ?? "");
            if (NOISE_TYPES.has(evType)) continue;
            if (evType === "actor-created") {
              const actor = ev.actor as { siteId?: string; ordinal?: number } | undefined;
              const actorKey = actor?.siteId ? `${actor.siteId}@${actor.ordinal ?? 0}` : undefined;
              const { persona: _droppedPersona, ...lightEv } = ev;
              const compactStored = {
                ...stored,
                event: lightEv as typeof stored.event,
              };
              if (actorKey) {
                const prevIdx = seenActorCreated.get(actorKey);
                if (prevIdx !== undefined) {
                  compact[prevIdx] = compactStored;
                  continue;
                }
                seenActorCreated.set(actorKey, compact.length);
              }
              compact.push(compactStored);
              continue;
            }
            compact.push(stored);
          }
          const limit = parsedEventsLimit ?? 100;
          const sliced = limit > 0 && compact.length > limit ? compact.slice(compact.length - limit) : compact;
          eventsOut = sliced;
          eventsMeta = {
            mode: includeEventsMode,
            totalEvents: rawEvents.length,
            returnedEvents: sliced.length,
            truncated: sliced.length < rawEvents.length,
          };
        }
      }

      ctx.sendJson(200, {
        run: runPayload,
        owner: service.buildWorkflowOwnerView(run),
        lastWakeupStatus: daemon.outbox.getLatestWakeupStatusForRun(runId),
        projection: service.getLiveRunState(runId) ?? service.projectColdRunState(runId),
        ...(includeGraph ? { graph: service.getRunGraph(runId) } : {}),
        meta: daemon.journal.getRunMetadata(runId),
        events: eventsOut,
        ...(eventsMeta ? { eventsMeta } : {}),
      });
      return true;
    }
    if (runMatch && ctx.method === "DELETE") {
      const runId = decodeURIComponent(runMatch[1]!);
      const deleted = await service.deleteRun(runId);
      if (!deleted) {
        ctx.sendJson(404, { error: `Run "${runId}" not found` });
        return true;
      }
      ctx.sendJson(200, { ok: true, deleted: true, runId });
      return true;
    }

    const resumeMatch = /^\/api\/workflows\/([^/]+)\/resume$/.exec(ctx.pathname);
    if (resumeMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(resumeMatch[1]!);
      const releasePendingWork = service.beginPendingWork();
      try {
        const body = await ctx.readJsonBody<Record<string, unknown>>();
        const res = await service.resume(runId, body);
        if (res.ok) {
          ctx.sendJson(202, { ok: true, runId: res.handle.runId });
        } else {
          const status = res.code === "not_found" ? 404 : 409;
          ctx.sendJson(status, { ...res, error: res.message });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof AmendPredecessorError) {
          ctx.sendJson(err.code === "PredecessorNotFound" ? 404 : 409, {
            ok: false,
            code: err.code,
            error: message,
            message,
          });
        } else {
          ctx.sendJson(500, { ok: false, code: "resume_failed", error: message, message });
        }
      } finally {
        releasePendingWork();
      }
      return true;
    }

    const amendMatch = /^\/api\/workflows\/([^/]+)\/amend$/.exec(ctx.pathname);
    if (amendMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(amendMatch[1]!);
      const releasePendingWork = service.beginPendingWork();
      try {
        const body = await ctx.readJsonBody<{
          scriptText?: string;
          name?: string;
          subagentModel?: string;
          maxConcurrency?: number;
        }>();
        const handle = await service.amend(runId, body.scriptText, body);
        ctx.sendJson(202, { ok: true, runId: handle.runId, resumedFrom: runId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof AmendPredecessorError) {
          ctx.sendJson(err.code === "PredecessorNotFound" ? 404 : 409, {
            ok: false,
            code: err.code,
            error: message,
            message,
          });
        } else {
          ctx.sendJson(400, { ok: false, code: "amend_failed", error: message, message });
        }
      } finally {
        releasePendingWork();
      }
      return true;
    }

    const fillMatch = /^\/api\/workflows\/([^/]+)\/holes\/([^/]+)\/fill$/.exec(ctx.pathname);
    if (fillMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(fillMatch[1]!);
      const siteId = decodeURIComponent(fillMatch[2]!);
      const body = await ctx.readJsonBody<{ body: string; filledBy?: string }>();
      const res = service.fillHole(runId, siteId, body.body, body.filledBy);
      ctx.sendJson(res.ok ? 200 : 400, res);
      return true;
    }

    const stopMatch = /^\/api\/workflows\/([^/]+)\/stop$/.exec(ctx.pathname);
    if (stopMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(stopMatch[1]!);
      let rawBody: Record<string, unknown> = {};
      try {
        const body = await ctx.readJsonBody<Record<string, unknown>>();
        if (body && typeof body === "object" && !Array.isArray(body)) {
          rawBody = body;
        }
      } catch {
        // Treat empty/absent body cleanly as default stop request.
      }
      const parsed = WorkflowStopRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.sendJson(400, {
          ok: false,
          code: "invalid_stop_request",
          error: parsed.error.issues.map((i) => i.message).join("; "),
        });
        return true;
      }
      const reason = parsed.data.reason ?? "user";
      const headerSourceRaw = ctx.req.headers["x-plexus-source"];
      const headerSource =
        typeof headerSourceRaw === "string" && headerSourceRaw.trim().length > 0
          ? headerSourceRaw.trim().slice(0, 160)
          : undefined;
      const stopSource = parsed.data.source ?? headerSource ?? "http:unknown";
      const remoteAddressRaw = ctx.req.socket?.remoteAddress;
      const remoteAddress =
        typeof remoteAddressRaw === "string" && remoteAddressRaw.trim().length > 0
          ? remoteAddressRaw.trim().slice(0, 128)
          : undefined;
      const uaRaw = ctx.req.headers["user-agent"];
      const userAgent =
        typeof uaRaw === "string" && uaRaw.trim().length > 0
          ? uaRaw.replace(/[\r\n]+/g, " ").trim().slice(0, 256)
          : undefined;
      const stopMeta =
        remoteAddress || userAgent
          ? {
              ...(remoteAddress ? { remoteAddress } : {}),
              ...(userAgent ? { userAgent } : {}),
            }
          : undefined;

      const stopped = await service.stop(runId, reason, {
        source: stopSource,
        ...(stopMeta ? { meta: stopMeta } : {}),
      });
      console.info(
        "[plexus:workflow-stop]",
        JSON.stringify({
          runId,
          reason,
          stopSource,
          ...(remoteAddress ? { remoteAddress } : {}),
          ...(userAgent ? { userAgent } : {}),
          stopped,
        }),
      );
      ctx.sendJson(200, { stopped, reason, stopSource });
      return true;
    }

    const settingsMatch = /^\/api\/workflows\/([^/]+)\/settings$/.exec(ctx.pathname);
    if (settingsMatch && ctx.method === "PATCH") {
      const runId = decodeURIComponent(settingsMatch[1]!);
      const body = await ctx.readJsonBody<WorkflowSettingsPatchInput>();
      const res = await service.updateSettings(runId, body);
      ctx.sendJson(res.ok ? 200 : res.status, res);
      return true;
    }

    const workspaceMatch = /^\/api\/workflows\/([^/]+)\/workspace$/.exec(ctx.pathname);
    if (workspaceMatch && ctx.method === "GET") {
      const runId = decodeURIComponent(workspaceMatch[1]!);
      const run = daemon.journal.getRun(runId);
      if (!run) {
        ctx.sendJson(404, { error: `Run "${runId}" not found` });
        return true;
      }
      ctx.sendJson(200, daemon.journal.listWorkspaceNodes(runId));
      return true;
    }

    const nodeResultMatch = /^\/api\/workflows\/([^/]+)\/nodes\/([^/]+)\/([^/]+)\/result$/.exec(
      ctx.pathname,
    );
    if (nodeResultMatch && ctx.method === "GET") {
      const runId = decodeURIComponent(nodeResultMatch[1]!);
      const siteId = decodeURIComponent(nodeResultMatch[2]!);
      const ordinalRaw = decodeURIComponent(nodeResultMatch[3]!);
      if (!/^\d+$/.test(ordinalRaw)) {
        ctx.sendJson(400, { error: `Invalid node ordinal "${ordinalRaw}"` });
        return true;
      }
      const ordinal = Number(ordinalRaw);
      const maxBytesParam = ctx.url.searchParams.get("maxBytes");
      let maxBytes: number = WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes;
      if (maxBytesParam !== null) {
        if (!/^\d+$/.test(maxBytesParam) || Number(maxBytesParam) <= 0) {
          ctx.sendJson(400, { error: `Invalid maxBytes "${maxBytesParam}"` });
          return true;
        }
        maxBytes = Math.min(WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes, Number(maxBytesParam));
      }
      const run = daemon.journal.getRun(runId);
      if (!run) {
        ctx.sendJson(404, { error: `Run "${runId}" not found` });
        return true;
      }
      const nodeResult = daemon.journal.getWorkspaceNodeResult(runId, siteId, ordinal, maxBytes);
      if (!nodeResult) {
        ctx.sendJson(404, { error: `Workspace node "${siteId}@${ordinal}" not found` });
        return true;
      }
      ctx.sendJson(200, nodeResult);
      return true;
    }

    return false;
  });
}
