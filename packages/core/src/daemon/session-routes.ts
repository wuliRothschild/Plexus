import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  buildContextHandoff,
  SessionTurnRequestSchema,
  SwitchModelRequestSchema,
  type HandoffMessage,
  type HandoffReason,
  type SessionRecord,
  type SessionTurnRequest,
} from "@plexus/protocol";
import { listAvailableSkills } from "../modes/workflow/skills-resolver.js";
import {
  cleanupPlexusOwnedNativeSessionArtifacts,
  ModelSwitchValidationError,
} from "../runtime/model-switch-service.js";
import {
  prepareMultimodalTurnSkills,
  resolveStagedAttachmentPath,
  stageManagedAttachments,
} from "../runtime/turn-enrichment.js";
import { recordTurnRuntimeEvent } from "../runtime/turn-utils.js";
import {
  buildNativeSessionOpenPlan,
  executeNativeSessionOpenPlan,
} from "./native-session-opener.js";
import type { PlexusDaemon } from "./server.js";

interface ActiveStandaloneTurn {
  abortController: AbortController;
  turnIndex: number;
  request: SessionTurnRequest;
}

/**
 * Registers all `/api/sessions*` and `/api/skills` HTTP routes cleanly onto `PlexusDaemon`.
 */
export function registerSessionRoutes(daemon: PlexusDaemon): void {
  const activeTurns = new Map<string, ActiveStandaloneTurn>();

  const runTurnOnSession = async (
    sessionId: string,
    reqBody: SessionTurnRequest,
    opts?: { skipUserMessageAppend?: boolean },
  ) => {
    const metaRow = daemon.sessions.getWithMetadata(sessionId);
    if (!metaRow) {
      throw Object.assign(new Error(`Session "${sessionId}" not found`), { status: 404 });
    }

    const session = metaRow.session;
    const adapter = daemon.getAdapter(session.harnessId);
    if (!adapter || !(await adapter.runtime.isAvailable())) {
      throw Object.assign(
        new Error(`Harness "${session.harnessId}" is unavailable for session "${sessionId}"`),
        { status: 400 },
      );
    }

    const { requestedSkills, skillPromptPrefix } = prepareMultimodalTurnSkills(
      reqBody.prompt,
      reqBody.skills,
      session.cwd,
    );
    const fullPrompt = `${skillPromptPrefix}${reqBody.prompt}`;
    const attachmentBatchId = `sturn_${randomUUID()}`;
    const staged = stageManagedAttachments({
      baseDir: daemon.paths.sessionAttachmentsDir,
      scopeId: sessionId,
      messageId: attachmentBatchId,
      images: reqBody.images,
      files: reqBody.files,
      buildAttachmentUrl: (fileName) =>
        `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentBatchId)}/${encodeURIComponent(fileName)}`,
    });

    let turnIndex: number;
    let isRetryTurn = false;
    let wirePrompt = fullPrompt;
    if (!opts?.skipUserMessageAppend) {
      const retried =
        !reqBody.steer
          ? daemon.transcripts.prepareRetryTurn(sessionId, {
              scopeId: metaRow.scopeId,
              matchPredicate: (prevText, prevEntry) => {
                if (prevText.trim() !== reqBody.prompt.trim()) return false;
                const prevSkills = [...(prevEntry.skills ?? [])].sort().join("\0");
                const nextSkills = [...requestedSkills].sort().join("\0");
                if (prevSkills !== nextSkills) return false;
                return (
                  (prevEntry.images?.length ?? 0) === (reqBody.images?.length ?? 0) &&
                  (prevEntry.files?.length ?? 0) === (reqBody.files?.length ?? 0)
                );
              },
            })
          : undefined;
      if (retried) {
        turnIndex = retried.turnIndex;
        isRetryTurn = true;
        if (session.nativeSessionId && (retried.entry.retryCount ?? 0) >= 2) {
          wirePrompt =
            "[Retry] The previous prompt produced no response due to an interruption or provider error. Continue directly from your pending instruction above.";
        }
      } else {
        turnIndex = daemon.transcripts.nextTurnIndex(sessionId);
        daemon.transcripts.append(
          {
            sessionId,
            turnIndex,
            timestamp: Date.now(),
            kind: "user_message",
            text: reqBody.prompt,
            ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
            ...(staged.persistedImages.length > 0 ? { images: staged.persistedImages } : {}),
            ...(staged.persistedFiles.length > 0 ? { files: staged.persistedFiles } : {}),
          },
          { scopeId: metaRow.scopeId },
        );
      }
    } else {
      turnIndex = daemon.transcripts.nextTurnIndex(sessionId);
    }

    // Steer active turn if explicitly requested and runtime supports steerTurn.
    const inflight = activeTurns.get(sessionId);
    if (reqBody.steer && inflight && adapter.runtime.steerTurn) {
      await adapter.runtime.steerTurn(sessionId, fullPrompt);
      return {
        ok: true,
        steered: true,
        entries: daemon.transcripts.list(sessionId),
      };
    }

    // Ensure runtime session exists in adapter memory before dispatching turn.
    const liveStatus = await adapter.runtime.getSessionStatus(sessionId);
    if (!liveStatus || liveStatus.status === "cancelled" || liveStatus.status === "failed") {
      if (session.nativeSessionId && adapter.runtime.resumeSession) {
        const isNativeUnrestricted = metaRow.metadata.nativeUnrestricted === true;
        const resumed = await adapter.runtime.resumeSession({
          sessionId,
          nativeSessionId: session.nativeSessionId,
          cwd: session.cwd,
          modelTarget: session.modelTarget,
          ...(!isNativeUnrestricted
            ? { permissionPolicy: daemon.getInheritedHostPermissionPolicy() }
            : { nativeUnrestricted: true }),
          parentSessionId: session.parentSessionId,
          role: session.role,
        });
        daemon.sessions.upsert(resumed, {
          mode: metaRow.mode,
          scopeId: metaRow.scopeId,
          metadata: {
            ...metaRow.metadata,
            plexusOwnedNativeSession: metaRow.metadata.plexusOwnedNativeSession === true,
          },
        });
      } else {
        const spawned = await adapter.runtime.spawnSession({
          sessionId,
          cwd: session.cwd,
          modelTarget: session.modelTarget,
          permissionPolicy: daemon.getInheritedHostPermissionPolicy(),
          parentSessionId: session.parentSessionId,
          role: session.role,
        });
        daemon.sessions.upsert(spawned, {
          mode: metaRow.mode,
          scopeId: metaRow.scopeId,
          metadata: {
            ...metaRow.metadata,
            plexusOwnedNativeSession: true,
          },
        });
      }
    }

    const abortController = new AbortController();
    const activeEntry: ActiveStandaloneTurn = {
      abortController,
      turnIndex,
      request: reqBody,
    };
    activeTurns.set(sessionId, activeEntry);

    daemon.sessions.updateStatus(sessionId, "running");
    daemon.bus.publish({
      scope: metaRow.scopeId,
      type: "session.updated",
      senderId: sessionId,
      payload: { session: { ...session, status: "running", updatedAt: Date.now() } },
    });

    await daemon.turnRollback.beginTurn({
      sessionId,
      cwd: session.cwd,
      workspaceMode: session.workspaceMode,
      turnIndex,
    });
    const startedAt = Date.now();

    try {
      const dispatchTurnFn =
        isRetryTurn && adapter.runtime.retryLastTurn
          ? adapter.runtime.retryLastTurn.bind(adapter.runtime)
          : adapter.runtime.sendTurn.bind(adapter.runtime);
      const outcome = await daemon.lanes.enqueue(`session:${sessionId}`, () =>
        dispatchTurnFn(
          {
            sessionId,
            prompt: wirePrompt,
            ...(staged.runtimeImages.length > 0 ? { images: staged.runtimeImages } : {}),
            ...(staged.runtimeFiles.length > 0 ? { files: staged.runtimeFiles } : {}),
            ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
            signal: abortController.signal,
          },
          (evt) => {
            if (evt.kind === "tool_start") {
              const toolName = String(evt.data.toolName ?? "tool");
              const target = typeof evt.data.target === "string" ? evt.data.target : undefined;
              if (
                target &&
                /write|edit|patch|create|save|append|delete|remove|rm|move/i.test(toolName)
              ) {
                daemon.turnRollback.recordBeforeWrite(sessionId, target);
              }
            }
            recordTurnRuntimeEvent({
              transcripts: daemon.transcripts,
              sessionId,
              turnIndex,
              scopeId: metaRow.scopeId,
              event: evt,
            });
            daemon.bus.publish({
              scope: metaRow.scopeId,
              type: `session.${evt.kind}`,
              senderId: sessionId,
              payload: { sessionId, ...evt.data },
            });
          },
        ),
      );

      if (activeTurns.get(sessionId) === activeEntry) {
        activeTurns.delete(sessionId);
      }

      if (abortController.signal.aborted && abortController.signal.reason === "model_switch") {
        return {
          ok: true,
          entries: daemon.transcripts.list(sessionId),
        };
      }

      if (outcome.status === "completed") {
        daemon.turnRollback.commitTurn(sessionId);
        daemon.sessions.updateStatus(sessionId, "idle");
        daemon.transcripts.append(
          {
            sessionId,
            turnIndex,
            timestamp: Date.now(),
            kind: "turn_status",
            status: "completed",
            durationMs: Math.max(0, Date.now() - startedAt),
          },
          { scopeId: metaRow.scopeId },
        );
      } else if (outcome.status === "cancelled" || abortController.signal.aborted) {
        daemon.turnRollback.commitTurn(sessionId);
        daemon.sessions.updateStatus(sessionId, "cancelled");
        daemon.transcripts.append(
          {
            sessionId,
            turnIndex,
            timestamp: Date.now(),
            kind: "turn_status",
            status: "cancelled",
            durationMs: Math.max(0, Date.now() - startedAt),
          },
          { scopeId: metaRow.scopeId },
        );
      } else {
        daemon.turnRollback.commitTurn(sessionId);
        daemon.sessions.updateStatus(sessionId, "failed");
        daemon.transcripts.append(
          {
            sessionId,
            turnIndex,
            timestamp: Date.now(),
            kind: "turn_status",
            status: "failed",
            ...(outcome.error ? { error: outcome.error } : {}),
            durationMs: Math.max(0, Date.now() - startedAt),
          },
          { scopeId: metaRow.scopeId },
        );
      }

      const latest = daemon.sessions.get(sessionId);
      if (latest) {
        daemon.bus.publish({
          scope: metaRow.scopeId,
          type: "session.updated",
          senderId: sessionId,
          payload: { session: latest },
        });
      }

      return {
        ok: true,
        outcome,
        entries: daemon.transcripts.list(sessionId),
      };
    } catch (err) {
      if (activeTurns.get(sessionId) === activeEntry) {
        activeTurns.delete(sessionId);
      }
      if (abortController.signal.aborted && abortController.signal.reason === "model_switch") {
        return {
          ok: true,
          entries: daemon.transcripts.list(sessionId),
        };
      }
      daemon.sessions.updateStatus(sessionId, "failed");
      throw err;
    }
  };

  daemon.addRoute(async (ctx) => {
    if (ctx.pathname === "/api/skills" && ctx.method === "GET") {
      const cwd = ctx.url.searchParams.get("cwd") ?? process.cwd();
      ctx.sendJson(200, { skills: listAvailableSkills(cwd) });
      return true;
    }

    if (ctx.pathname === "/api/sessions" && ctx.method === "GET") {
      const scopeId = ctx.url.searchParams.get("scopeId") ?? undefined;
      ctx.sendJson(200, { sessions: daemon.sessions.list({ scopeId }) });
      return true;
    }

    if (ctx.pathname === "/api/sessions" && ctx.method === "POST") {
      const body = await ctx.readJsonBody<{
        session: SessionRecord;
        mode?: string;
        scopeId?: string;
      }>();
      daemon.sessions.upsert(body.session, { mode: body.mode, scopeId: body.scopeId });
      daemon.bus.publish({
        scope: body.scopeId ?? body.session.sessionId,
        type: "session.updated",
        senderId: body.session.sessionId,
        payload: { session: body.session },
      });
      ctx.sendJson(200, { session: body.session });
      return true;
    }

    const transcriptMatch = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(ctx.pathname);
    if (transcriptMatch && ctx.method === "GET") {
      const sessionId = decodeURIComponent(transcriptMatch[1]!);
      const session = daemon.sessions.get(sessionId);
      if (!session) {
        ctx.sendJson(404, { error: `Session "${sessionId}" not found` });
        return true;
      }
      const afterSeqParam = ctx.url.searchParams.get("afterSeq");
      const limitParam = ctx.url.searchParams.get("limit");
      const entries = daemon.transcripts.list(sessionId, {
        ...(afterSeqParam !== null ? { afterSeq: Number(afterSeqParam) } : {}),
        ...(limitParam !== null ? { limit: Number(limitParam) } : {}),
      });
      ctx.sendJson(200, { session, entries });
      return true;
    }

    const turnMatch = /^\/api\/sessions\/([^/]+)\/turn$/.exec(ctx.pathname);
    if (turnMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(turnMatch[1]!);
      try {
        const parsed = SessionTurnRequestSchema.parse(await ctx.readJsonBody());
        const res = await runTurnOnSession(sessionId, parsed);
        ctx.sendJson(200, res);
      } catch (err) {
        const status =
          typeof (err as { status?: number })?.status === "number"
            ? (err as { status: number }).status
            : 400;
        ctx.sendJson(status, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const cancelMatch = /^\/api\/sessions\/([^/]+)\/cancel$/.exec(ctx.pathname);
    if (cancelMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(cancelMatch[1]!);
      const metaRow = daemon.sessions.getWithMetadata(sessionId);
      if (!metaRow) {
        ctx.sendJson(404, { error: `Session "${sessionId}" not found` });
        return true;
      }
      const inflight = activeTurns.get(sessionId);
      if (inflight) {
        inflight.abortController.abort("cancelled");
        activeTurns.delete(sessionId);
      }
      const adapter = daemon.getAdapter(metaRow.session.harnessId);
      if (adapter) {
        await adapter.runtime.cancelSession(sessionId).catch(() => {});
      }
      daemon.sessions.updateStatus(sessionId, "cancelled");
      const updated = daemon.sessions.get(sessionId) ?? { ...metaRow.session, status: "cancelled" as const };
      daemon.bus.publish({
        scope: metaRow.scopeId,
        type: "session.updated",
        senderId: sessionId,
        payload: { session: updated },
      });
      ctx.sendJson(200, { ok: true, session: updated });
      return true;
    }

    const switchMatch = /^\/api\/sessions\/([^/]+)\/switch-model$/.exec(ctx.pathname);
    if (switchMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(switchMatch[1]!);
      try {
        const body = SwitchModelRequestSchema.parse(await ctx.readJsonBody());
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        const actorSiteId =
          typeof metaRow?.metadata?.actorSiteId === "string"
            ? metaRow.metadata.actorSiteId
            : undefined;
        const actorOrdinal =
          typeof metaRow?.metadata?.actorOrdinal === "number"
            ? metaRow.metadata.actorOrdinal
            : undefined;
        const actorSwitcher = daemon.getWorkflowActorModelSwitcher();
        if (
          metaRow?.mode === "workflow" &&
          metaRow.session.parentSessionId &&
          actorSiteId &&
          actorOrdinal !== undefined &&
          actorSwitcher
        ) {
          const res = await actorSwitcher(
            metaRow.session.parentSessionId,
            actorSiteId,
            actorOrdinal,
            body.target,
          );
          const restartedTurn = Boolean(res.restartedActiveAsk);
          ctx.sendJson(200, {
            ok: true,
            ...res,
            session: daemon.sessions.get(sessionId),
            restartedTurn,
            workflowActorSynced: true,
          });
          return true;
        }
        const inflight = activeTurns.get(sessionId);
        const switchResult = await daemon.modelSwitch.switchSessionModel({
          sessionId,
          targetModel: body.target,
          abortActiveTurn: () => {
            if (inflight) {
              inflight.abortController.abort("model_switch");
              activeTurns.delete(sessionId);
            }
          },
        });

        let restartedTurn = false;
        if (switchResult.wasRunning && inflight) {
          restartedTurn = true;
          void runTurnOnSession(sessionId, inflight.request, {
            skipUserMessageAppend: false,
          }).catch(() => {});
        }
        ctx.sendJson(200, { ok: true, ...switchResult, restartedTurn });
      } catch (err) {
        const status = err instanceof ModelSwitchValidationError ? err.status : 400;
        ctx.sendJson(status, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const sessionWakeMatch = /^\/api\/sessions\/([^/]+)\/wake$/.exec(ctx.pathname);
    if (sessionWakeMatch && ctx.method === "POST") {
      const id = decodeURIComponent(sessionWakeMatch[1]!);
      const body = await ctx.readJsonBody<{ prompt?: string }>();
      const promptText = String(body.prompt ?? "").trim();
      if (!promptText) {
        ctx.sendJson(400, { error: "Wake prompt is required" });
        return true;
      }
      const ok = await daemon.lanes.enqueue(`session:${id}`, () =>
        daemon.wakeSession(id, promptText),
      );
      ctx.sendJson(ok ? 200 : 404, { ok, sessionId: id });
      return true;
    }

    const handoffMatch = /^\/api\/sessions\/([^/]+)\/handoff$/.exec(ctx.pathname);
    if (handoffMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(handoffMatch[1]!);
      const rec = daemon.sessions.get(sessionId);
      const body = await ctx.readJsonBody<{
        goal?: string;
        summary?: string;
        recentMessages?: HandoffMessage[];
        changedFiles?: string[];
        openQuestions?: string[];
        artifactRefs?: string[];
        reason?: HandoffReason;
        toModel?: string;
        maxTokens?: number;
        targetContextWindow?: number;
        targetMaxOutputTokens?: number;
        budgetRatio?: number;
      }>();
      const policy = daemon.settings.get().handoff;
      const effectiveMaxTokens =
        body.maxTokens !== undefined
          ? body.maxTokens
          : policy.mode === "fixed"
            ? policy.maxTokens
            : undefined;
      const effectiveWindow =
        body.targetContextWindow ?? (rec?.modelTarget.contextWindow ?? undefined);
      const effectiveMaxOut =
        body.targetMaxOutputTokens ?? (rec?.modelTarget.maxOutputTokens ?? undefined);
      const effectiveRatio =
        body.budgetRatio ?? (policy.mode === "ratio" ? policy.ratio : undefined);
      let handoff;
      try {
        handoff = buildContextHandoff({
          fromSessionId: sessionId,
          fromHarnessId: rec?.harnessId ?? "unknown",
          fromModel: rec ? `${rec.modelTarget.providerId}/${rec.modelTarget.modelId}` : "unknown",
          toModel: body.toModel,
          reason: body.reason ?? "manual",
          goal: body.goal ?? "Continue active session",
          summary: body.summary,
          recentMessages: body.recentMessages,
          changedFiles: body.changedFiles,
          openQuestions: body.openQuestions,
          artifactRefs: body.artifactRefs,
          ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
          ...(body.maxTokens === undefined && policy.mode !== "unlimited" && effectiveWindow !== undefined
            ? {
                targetContextWindow: effectiveWindow,
                ...(effectiveMaxOut !== undefined ? { targetMaxOutputTokens: effectiveMaxOut } : {}),
                ...(effectiveRatio !== undefined ? { budgetRatio: effectiveRatio } : {}),
              }
            : body.targetContextWindow !== undefined
              ? {
                  targetContextWindow: body.targetContextWindow,
                  ...(body.targetMaxOutputTokens !== undefined
                    ? { targetMaxOutputTokens: body.targetMaxOutputTokens }
                    : {}),
                  ...(body.budgetRatio !== undefined ? { budgetRatio: body.budgetRatio } : {}),
                }
              : {}),
        });
      } catch (err) {
        ctx.sendJson(400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
      daemon.bus.publish({
        scope: rec?.parentSessionId ? `session:${rec.parentSessionId}` : `session:${sessionId}`,
        type: "session.handoff",
        senderId: sessionId,
        payload: { sessionId, handoff: handoff as unknown as Record<string, unknown> },
      });
      ctx.sendJson(200, { handoff });
      return true;
    }

    const openNativeMatch = /^\/api\/sessions\/([^/]+)\/open-native$/.exec(ctx.pathname);
    if (openNativeMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(openNativeMatch[1]!);
      const rec = daemon.sessions.get(sessionId);
      if (!rec) {
        ctx.sendJson(404, { error: `Unknown session ${sessionId}` });
        return true;
      }
      let body: { clientCanOpenUri?: boolean } = {};
      try {
        body = await ctx.readJsonBody<{ clientCanOpenUri?: boolean }>();
      } catch {
        // Optional empty body.
      }
      const harnessProfile = daemon.harnesses.get(rec.harnessId);
      let plan;
      try {
        plan = buildNativeSessionOpenPlan(rec, harnessProfile);
      } catch (err) {
        ctx.sendJson(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }

      // If Antigravity Sidecar is attached over SSE, dispatch exact conversation toggle on the bus first.
      let sidecarDispatched = false;
      if (plan?.sidecarConversationId && daemon.activeSseClientCount > 0) {
        daemon.bus.publish({
          scope: "global",
          type: "session.open_native",
          senderId: rec.sessionId,
          payload: {
            sessionId: rec.sessionId,
            nativeSessionId: plan.sidecarConversationId,
            harnessId: rec.harnessId,
            cwd: rec.cwd,
          },
        });
        sidecarDispatched = true;
      }

      const skipLaunch = Boolean(body.clientCanOpenUri && plan?.method === "deep_link");
      const result = executeNativeSessionOpenPlan(rec, plan, { skipLaunch });

      if (sidecarDispatched && plan?.sidecarConversationId) {
        ctx.sendJson(200, {
          ok: true,
          sessionId: rec.sessionId,
          harnessId: rec.harnessId,
          nativeSessionId: plan.sidecarConversationId,
          method: "sidecar_bus",
          label: plan.label,
          ...(result.ok && plan.uri ? { uri: plan.uri } : {}),
          target: plan.sidecarConversationId,
          supportsExactSession: true,
        });
        return true;
      }

      ctx.sendJson(result.ok ? 200 : 422, result);
      return true;
    }

    const sessionAttachMatch = /^\/api\/sessions\/([^/]+)\/attachments\/([^/]+)\/([^/]+)$/.exec(
      ctx.pathname,
    );
    if (sessionAttachMatch && ctx.method === "GET") {
      const resolved = resolveStagedAttachmentPath({
        baseDir: daemon.paths.sessionAttachmentsDir,
        scopeId: decodeURIComponent(sessionAttachMatch[1]!),
        messageId: decodeURIComponent(sessionAttachMatch[2]!),
        fileName: decodeURIComponent(sessionAttachMatch[3]!),
      });
      if (!resolved) {
        ctx.sendJson(404, { error: "Attachment not found" });
        return true;
      }
      const data = readFileSync(resolved.fullPath);
      ctx.res.writeHead(200, {
        "Content-Type": resolved.mimeType,
        "Content-Length": data.byteLength,
        "Cache-Control": "private, max-age=3600",
      });
      ctx.res.end(data);
      return true;
    }

    const deleteSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(ctx.pathname);
    if (deleteSessionMatch && ctx.method === "DELETE") {
      const sessionId = decodeURIComponent(deleteSessionMatch[1]!);
      const metaRow = daemon.sessions.getWithMetadata(sessionId);
      if (!metaRow) {
        ctx.sendJson(404, { ok: false, error: `Session "${sessionId}" not found` });
        return true;
      }

      const active = activeTurns.get(sessionId);
      if (active) {
        active.abortController.abort();
        activeTurns.delete(sessionId);
      }

      const adapter = daemon.getAdapter(metaRow.session.harnessId);
      if (adapter) {
        await adapter.runtime.cancelSession(sessionId).catch(() => {});
      }

      daemon.interactions.cancelBySession(sessionId);
      daemon.gateway.revokeSessionById(sessionId);

      // Cancel and remove bridge task rows if this session belongs to a bridged subagent.
      await daemon.bridge.deleteTaskBySession(sessionId).catch(() => {});

      // Strictly only delete isolated native session artifacts owned by Plexus; NEVER touch user native sessions.
      if (metaRow.metadata.plexusOwnedNativeSession === true && metaRow.session.nativeSessionId) {
        cleanupPlexusOwnedNativeSessionArtifacts({
          harnessId: metaRow.session.harnessId,
          nativeSessionId: metaRow.session.nativeSessionId,
          plexusOwnedNativeSession: true,
          harnessStateDir: daemon.paths.harnessStateDir,
        });
      }

      // Remove staged session attachment files strictly confined inside sessionAttachmentsDir.
      const attachBase = resolve(daemon.paths.sessionAttachmentsDir);
      const safeScopeSegment = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
      if (safeScopeSegment) {
        const scopeDir = resolve(join(attachBase, safeScopeSegment));
        const rel = relative(attachBase, scopeDir);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(scopeDir)) {
          try {
            rmSync(scopeDir, { recursive: true, force: true });
          } catch {
            // Best-effort attachment directory cleanup.
          }
        }
      }

      daemon.transcripts.deleteBySession(sessionId);
      const deleted = daemon.sessions.delete(sessionId);
      daemon.bus.publish({
        scope: metaRow.scopeId || `session:${sessionId}`,
        type: "session.deleted",
        senderId: sessionId,
        payload: { sessionId },
      });

      ctx.sendJson(200, { ok: true, deleted, sessionId });
      return true;
    }

    return false;
  });
}
