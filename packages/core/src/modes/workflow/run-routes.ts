import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  SwitchModelRequestSchema,
  WorkflowStopRequestSchema,
  WORKFLOW_WORKSPACE_LIMITS,
  type PermissionPolicy,
} from "@plexus/protocol";
import { ModelSwitchValidationError } from "../../runtime/model-switch-service.js";
import { holeInteractionId } from "../../bus/interactions.js";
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

    if (ctx.pathname === "/api/workflows/prepare" && ctx.method === "POST") {
      const body = await ctx.readJsonBody<
        Parameters<WorkflowRunService["prepare"]>[0] & {
          name?: string;
          parentSessionId?: string;
          maxConcurrency?: number;
          fallbackModels?: string[];
          permissionPolicy?: PermissionPolicy;
          requestApproval?: boolean;
        }
      >();
      const prepared = await service.prepare(body);
      const { compiled: _compiled, ...serializable } = prepared;
      let approvalId: string | undefined;
      if (prepared.ok && body.requestApproval !== false) {
        const normPrepCwd = resolve(body.cwd).toLowerCase();
        const normPrepName = body.name?.trim().toLowerCase() || undefined;
        const parentSessionId =
          body.parentSessionId?.trim() || daemon.getLatestHostConversationId(body.cwd);
        for (const existingAppr of service.listPendingApprovals()) {
          const sameCwd = resolve(existingAppr.cwd).toLowerCase() === normPrepCwd;
          const sameHash = existingAppr.scriptHash === prepared.scriptHash && sameCwd;
          const sameName = Boolean(
            sameCwd && normPrepName && existingAppr.name?.trim().toLowerCase() === normPrepName,
          );
          const sameParent = Boolean(
            sameCwd && parentSessionId && existingAppr.parentSessionId?.trim() === parentSessionId,
          );
          if (sameHash || sameName || sameParent) {
            service.deletePendingApproval(existingAppr.approvalId);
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
        }
        approvalId = `appr_${randomUUID()}`;
        const approval: PendingWorkflowApproval = {
          approvalId,
          scriptText: prepared.scriptText,
          scriptHash: prepared.scriptHash,
          ...(body.name ? { name: body.name } : {}),
          cwd: body.cwd,
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(body.subagentModel ? { subagentModel: body.subagentModel } : {}),
          ...(body.defaultModel ? { defaultModel: body.defaultModel } : {}),
          ...(body.maxConcurrency !== undefined ? { maxConcurrency: body.maxConcurrency } : {}),
          ...(Object.keys(prepared.resolvedArgs).length > 0 ? { args: prepared.resolvedArgs } : {}),
          ...(body.fallbackModels ? { fallbackModels: body.fallbackModels } : {}),
          permissionPolicy: body.permissionPolicy ?? daemon.getInheritedHostPermissionPolicy(),
          ...(prepared.boundedGraph ? { graph: prepared.boundedGraph } : {}),
          phaseNames: prepared.phaseNames,
          modelBindings: prepared.modelBindings,
          declaredArtifacts: prepared.declaredArtifacts,
          worldRunCommands: prepared.worldRunCommands,
          createdAt: Date.now(),
        };
        service.savePendingApproval(approval);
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

    const approveMatch = /^\/api\/workflows\/pending-approvals\/([^/]+)\/approve$/.exec(
      ctx.pathname,
    );
    if (approveMatch && ctx.method === "POST") {
      const approvalId = decodeURIComponent(approveMatch[1]!);
      const approval = service.getPendingApproval(approvalId);
      if (!approval) {
        ctx.sendJson(404, {
          error: `Pending approval "${approvalId}" not found or already resolved`,
        });
        return true;
      }
      const body = await ctx.readJsonBody<{
        subagentModel?: string;
        maxConcurrency?: number;
        cwd?: string;
      }>();
      service.deletePendingApproval(approvalId);
      const handle = await service.launch({
        scriptText: approval.scriptText,
        cwd: body.cwd ?? approval.cwd,
        name: approval.name,
        parentSessionId: approval.parentSessionId,
        subagentModel: body.subagentModel ?? approval.subagentModel,
        defaultModel: approval.defaultModel,
        maxConcurrency: body.maxConcurrency ?? approval.maxConcurrency,
        args: approval.args,
        fallbackModels: approval.fallbackModels,
        permissionPolicy: approval.permissionPolicy,
        confirmed: true,
      });
      daemon.bus.publish({
        scope: "global",
        type: "workflow.approval_resolved",
        payload: {
          approvalId,
          scriptHash: approval.scriptHash,
          approved: true,
          runId: handle.runId,
          ...(approval.parentSessionId ? { parentSessionId: approval.parentSessionId } : {}),
          ...(approval.name ? { runName: approval.name } : {}),
        },
      });
      ctx.sendJson(202, { runId: handle.runId, status: "running" });
      return true;
    }

    const rejectMatch = /^\/api\/workflows\/pending-approvals\/([^/]+)\/reject$/.exec(ctx.pathname);
    if (rejectMatch && ctx.method === "POST") {
      const approvalId = decodeURIComponent(rejectMatch[1]!);
      const approval = service.getPendingApproval(approvalId);
      if (!approval) {
        ctx.sendJson(404, {
          error: `Pending approval "${approvalId}" not found or already resolved`,
        });
        return true;
      }
      const body = await ctx.readJsonBody<{ reason?: string }>();
      service.deletePendingApproval(approvalId);
      daemon.bus.publish({
        scope: "global",
        type: "workflow.approval_resolved",
        payload: {
          approvalId,
          scriptHash: approval.scriptHash,
          approved: false,
          ...(body.reason ? { reason: body.reason } : {}),
          ...(approval.parentSessionId ? { parentSessionId: approval.parentSessionId } : {}),
          ...(approval.name ? { runName: approval.name } : {}),
        },
      });
      ctx.sendJson(200, { ok: true, approvalId });
      return true;
    }

    if (ctx.pathname === "/api/workflows/launch" && ctx.method === "POST") {
      const body = await ctx.readJsonBody<LaunchWorkflowInput>();
      const handle = await service.launch(body);
      ctx.sendJson(202, { runId: handle.runId, status: "running" });
      return true;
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
      const existingInteraction = daemon.interactions.get(interactionId);
      if (
        existingInteraction &&
        (existingInteraction.status === "pending" || existingInteraction.status === "escalated")
      ) {
        daemon.interactions.respond(
          interactionId,
          { outcome: "answered", value: decision, text: decision },
          "human",
        );
      } else {
        daemon.bus.publish({
          scope: `run:${runId}`,
          type: "workflow.hole_decision",
          payload: {
            runId,
            siteId,
            ...(run.name ? { runName: run.name } : {}),
            decision,
            ...(parentSessionId ? { parentSessionId } : {}),
          },
        });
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
      }
      return true;
    }

    const amendMatch = /^\/api\/workflows\/([^/]+)\/amend$/.exec(ctx.pathname);
    if (amendMatch && ctx.method === "POST") {
      const runId = decodeURIComponent(amendMatch[1]!);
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
