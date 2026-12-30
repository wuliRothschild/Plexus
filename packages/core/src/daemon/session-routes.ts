import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  buildContextHandoff,
  classifyRuntimeError,
  normalizeTurnOutcome,
  parseModelRef,
  SessionBranchRequestSchema,
  SessionCreateRequestSchema,
  SessionDuplicateRequestSchema,
  SessionRenameRequestSchema,
  SessionTurnRequestSchema,
  SwitchModelRequestSchema,
  type HandoffMessage,
  type HandoffReason,
  type ModelTarget,
  type SessionRecord,
  type SessionTranscriptEntry,
  type SessionTurnRequest,
} from "@plexus/protocol";
import { listAvailableSkills } from "../modes/workflow/skills-resolver.js";
import {
  buildSessionTranscriptHandoffPrompt,
  cleanupPlexusOwnedNativeSessionArtifacts,
  ModelSwitchValidationError,
} from "../runtime/model-switch-service.js";
import {
  prepareMultimodalTurnSkills,
  resolveStagedAttachmentPath,
  stageManagedAttachments,
} from "../runtime/turn-enrichment.js";
import {
  detectIncompleteOrDegenerateTurnOutput,
  isTransientRecoverableTurnError,
  TRANSIENT_RECOVERY_CONTINUATION_PROMPT,
} from "../runtime/turn-recovery.js";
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
  // Track in-flight async turn preparations, executing turns (including post-cancel teardown),
  // session creation requests, and cancelSession calls synchronously so `POST /api/shutdown?ifIdle=1`
  // NEVER observes idle=0 while any session mutation or teardown is still in flight (P1-22).
  let preparingTurnCount = 0;
  let inFlightTurnExecutions = 0;
  let cancellingTurnCount = 0;
  daemon.registerActiveWorkCounter(
    () => activeTurns.size + preparingTurnCount + inFlightTurnExecutions + cancellingTurnCount,
  );

  const buildTranscriptHandoffPrompt = (
    sourceSession: SessionRecord,
    copiedEntries: readonly SessionTranscriptEntry[],
    targetModel: ModelTarget,
    reason: HandoffReason,
  ): string | undefined =>
    buildSessionTranscriptHandoffPrompt({
      sourceSession,
      entries: copiedEntries,
      targetModel,
      reason,
      policy: daemon.settings.get().handoff,
    });

  const createStandaloneSession = async (rawBody: unknown): Promise<SessionRecord> => {
    const parsed = SessionCreateRequestSchema.parse(rawBody);
    const adapters = daemon.listAdapters();
    let harnessId = parsed.harnessId?.trim() || "";
    let modelTarget: ModelTarget;
    let runtimeTier: SessionRecord["runtimeTier"] = "L1";

    if (parsed.model?.trim()) {
      const candidate =
        harnessId && !parsed.model.includes(":")
          ? `${harnessId}:${parsed.model.includes("/") ? parsed.model : `${harnessId}/${parsed.model}`}`
          : parsed.model;
      try {
        const resolved = await daemon.modelSwitch.resolveTargetModel(candidate);
        harnessId = resolved.adapter.runtime.harnessId;
        runtimeTier = resolved.adapter.runtime.tier;
        modelTarget = resolved.target;
      } catch {
        const knownHarnesses = adapters.map((a) => a.harnessId);
        const knownProviders = daemon.providers.list().map((p) => p.id);
        const ref = parseModelRef(candidate, {
          knownHarnessIds: knownHarnesses,
          knownProviderIds: knownProviders,
          ...(harnessId ? { defaultExternalHarnessId: harnessId } : {}),
        });
        harnessId = harnessId || ref.harnessId || adapters[0]?.harnessId || "";
        if (!harnessId) {
          throw new Error("No available Agent Harness registered to create a session");
        }
        const adp = daemon.getAdapter(harnessId);
        if (!adp) throw new Error(`Harness "${harnessId}" is not registered`);
        runtimeTier = adp.runtime.tier;
        modelTarget = {
          harnessId,
          providerId: ref.providerId === "default" ? harnessId : ref.providerId,
          modelId: ref.modelId || "default",
          ...(ref.effort
            ? {
                thinking: {
                  mode: "effort",
                  effort: ref.effort as NonNullable<ModelTarget["thinking"]>["effort"],
                },
              }
            : {}),
        };
      }
    } else {
      if (!harnessId) {
        const defaultExt = daemon.harnesses.getDefaultExternalHarness();
        harnessId = defaultExt?.id || adapters[0]?.harnessId || "";
      }
      if (!harnessId) {
        throw new Error("No available Agent Harness registered to create a session");
      }
      const adp = daemon.getAdapter(harnessId);
      if (!adp) throw new Error(`Harness "${harnessId}" is not registered`);
      runtimeTier = adp.runtime.tier;
      modelTarget = {
        harnessId,
        providerId: harnessId,
        modelId: "default",
      };
    }

    const resolvedCwd = resolve(
      parsed.cwd?.trim() || daemon.getLatestHostWorkspaceCwd() || process.cwd(),
    );
    const now = Date.now();
    const sessionId = `sess_${randomUUID().slice(0, 12)}`;
    const role = (parsed.title ?? parsed.role)?.trim() || `${harnessId} session`;
    const record: SessionRecord = {
      sessionId,
      harnessId,
      runtimeTier,
      modelTarget,
      cwd: resolvedCwd,
      workspaceMode: "inherit",
      status: "idle",
      role,
      createdAt: now,
      updatedAt: now,
    };
    daemon.sessions.upsert(record, {
      mode: "session",
      scopeId: `session:${sessionId}`,
      metadata: {
        plexusOwnedNativeSession: true,
        ...(parsed.systemPrompt?.trim() ? { systemPrompt: parsed.systemPrompt.trim() } : {}),
      },
    });
    daemon.bus.publish({
      scope: `session:${sessionId}`,
      type: "session.updated",
      senderId: sessionId,
      payload: { session: record },
    });
    return record;
  };

  const runTurnOnSession = async (
    sessionId: string,
    reqBody: SessionTurnRequest,
    opts?: { skipUserMessageAppend?: boolean; onPreparingAcquired?: () => void },
  ) => {
    preparingTurnCount += 1;
    let preparingHeld = true;
    const releasePreparing = () => {
      if (preparingHeld) {
        preparingHeld = false;
        preparingTurnCount = Math.max(0, preparingTurnCount - 1);
      }
    };
    // Hand off seamlessly from route-level preparing slot so activeWorkCount never dips to 0 (P1-22).
    opts?.onPreparingAcquired?.();

    try {
      const initialMetaRow = daemon.sessions.getWithMetadata(sessionId);
      if (!initialMetaRow) {
        throw Object.assign(new Error(`Session "${sessionId}" not found`), { status: 404 });
      }

      if (initialMetaRow.mode === "workflow") {
        const ownerRunId =
          initialMetaRow.session.parentSessionId ??
          (initialMetaRow.scopeId.startsWith("run:") ? initialMetaRow.scopeId.slice(4) : undefined);
        const ownerRun = ownerRunId ? daemon.journal.getRun(ownerRunId) : undefined;
        const runStatus = ownerRun?.status ?? "managed";
        throw Object.assign(
          new Error(
            `Session "${sessionId}" is owned by workflow "${ownerRunId ?? "unknown"}" (${runStatus}). Direct messages here will not flow back into the workflow engine — resume or switch models on the workflow instead, or duplicate this session into a standalone chat.`,
          ),
          {
            status: 409,
            code: "workflow_session_detached",
            runId: ownerRunId,
            runStatus,
          },
        );
      }

      // Fast-path steer for an already-running turn (must bypass the busy session lane).
      // Re-verifies exact captured `inflightForSteer` identity AFTER `await isAvailable()` so a
      // steer targeting a completed turn A can NEVER leak into a subsequent queued turn B (Item 8).
      const inflightForSteer = activeTurns.get(sessionId);
      if (reqBody.steer && inflightForSteer) {
        return await daemon.withSessionAdapter(
          sessionId,
          initialMetaRow.session.harnessId,
          async (steerAdapter) => {
            if (!steerAdapter || !(await steerAdapter.runtime.isAvailable())) {
              throw Object.assign(
                new Error(
                  `Harness "${initialMetaRow.session.harnessId}" is unavailable for session "${sessionId}"`,
                ),
                { status: 400 },
              );
            }
            if (activeTurns.get(sessionId) !== inflightForSteer) {
              throw Object.assign(
                new Error(
                  `Target turn for session "${sessionId}" already finished before steer could be delivered`,
                ),
                { status: 409, code: "turn_already_finished" },
              );
            }
            if (!steerAdapter.runtime.steerTurn) {
              throw Object.assign(
                new Error(
                  `Harness "${initialMetaRow.session.harnessId}" does not support live steer`,
                ),
                { status: 409, code: "steer_unsupported" },
              );
            }
            const { requestedSkills, skillPromptPrefix } = prepareMultimodalTurnSkills(
              reqBody.prompt,
              reqBody.skills,
              initialMetaRow.session.cwd,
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
            if (activeTurns.get(sessionId) !== inflightForSteer) {
              throw Object.assign(
                new Error(
                  `Target turn for session "${sessionId}" already finished before steer could be delivered`,
                ),
                { status: 409, code: "turn_already_finished" },
              );
            }
            if (!opts?.skipUserMessageAppend) {
              const steerTurnIndex = daemon.transcripts.nextTurnIndex(sessionId);
              daemon.transcripts.append(
                {
                  sessionId,
                  turnIndex: steerTurnIndex,
                  timestamp: Date.now(),
                  kind: "user_message",
                  text: reqBody.prompt,
                  ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
                  ...(staged.persistedImages.length > 0 ? { images: staged.persistedImages } : {}),
                  ...(staged.persistedFiles.length > 0 ? { files: staged.persistedFiles } : {}),
                },
                { scopeId: initialMetaRow.scopeId },
              );
            }
            await steerAdapter.runtime.steerTurn(sessionId, fullPrompt);
            return {
              ok: true,
              steered: true,
              entries: daemon.transcripts.list(sessionId),
            };
          },
        );
      }

      // Serialize runtime session opening (`isAvailable`/`getSessionStatus`/`resumeSession`/`spawnSession`)
      // AND turn dispatch inside the per-session lane while holding an `inFlightAdapterOps` reference
      // across the entire adapter lifecycle so a concurrent hot reload NEVER disposes the adapter mid-check (P0-10).
      return await daemon.lanes.enqueue(`session:${sessionId}`, async () => {
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        if (!metaRow) {
          throw Object.assign(new Error(`Session "${sessionId}" not found`), { status: 404 });
        }
        const session = metaRow.session;
        return await daemon.withSessionAdapter(sessionId, session.harnessId, async (adapter) => {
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

        const pendingHandoffContext =
          typeof metaRow.metadata.pendingHandoffContext === "string" &&
          metaRow.metadata.pendingHandoffContext.trim()
            ? metaRow.metadata.pendingHandoffContext.trim()
            : undefined;
        const handoffFallbackOnly = metaRow.metadata.handoffFallbackOnly === true;
        const pendingSystemPrompt =
          typeof metaRow.metadata.systemPrompt === "string" &&
          metaRow.metadata.systemPrompt.trim()
            ? metaRow.metadata.systemPrompt.trim()
            : undefined;

        // Ensure runtime session exists in adapter memory before dispatching turn.
        let shouldInjectHandoff = Boolean(
          pendingHandoffContext && !handoffFallbackOnly && !isRetryTurn,
        );
        const liveStatus = await adapter.runtime.getSessionStatus(sessionId);
        if (!liveStatus || liveStatus.status === "cancelled" || liveStatus.status === "failed") {
          let resumedRecord: SessionRecord | undefined;
          if (session.nativeSessionId && adapter.runtime.resumeSession) {
            const isNativeUnrestricted = metaRow.metadata.nativeUnrestricted === true;
            try {
              resumedRecord = await adapter.runtime.resumeSession({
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
            } catch (resumeErr) {
              // If same-harness native resume fails (e.g. expired native thread or incompatible model),
              // seamlessly fall back to a fresh native session seeded with `pendingHandoffContext`.
              if (!pendingHandoffContext) {
                throw resumeErr;
              }
              resumedRecord = undefined;
              shouldInjectHandoff = !isRetryTurn;
            }
          }
          if (resumedRecord) {
            const nextMeta = { ...metaRow.metadata };
            if (pendingHandoffContext) {
              delete nextMeta.pendingHandoffContext;
              delete nextMeta.handoffFallbackOnly;
            }
            daemon.sessions.upsert(resumedRecord, {
              mode: metaRow.mode,
              scopeId: metaRow.scopeId,
              metadata: {
                ...nextMeta,
                plexusOwnedNativeSession: metaRow.metadata.plexusOwnedNativeSession === true,
              },
            });
          } else {
            const spawned = await adapter.runtime.spawnSession({
              sessionId,
              cwd: session.cwd,
              modelTarget: session.modelTarget,
              ...(pendingSystemPrompt ? { systemPrompt: pendingSystemPrompt } : {}),
              permissionPolicy: daemon.getInheritedHostPermissionPolicy(),
              parentSessionId: session.parentSessionId,
              role: session.role,
            });
            if (pendingHandoffContext && !isRetryTurn) {
              shouldInjectHandoff = true;
            }
            const nextMeta = { ...metaRow.metadata };
            if (pendingHandoffContext) {
              delete nextMeta.pendingHandoffContext;
              delete nextMeta.handoffFallbackOnly;
            }
            daemon.sessions.upsert(spawned, {
              mode: metaRow.mode,
              scopeId: metaRow.scopeId,
              metadata: {
                ...nextMeta,
                plexusOwnedNativeSession: true,
              },
            });
          }
        } else if (pendingHandoffContext) {
          const nextMeta = { ...metaRow.metadata };
          delete nextMeta.pendingHandoffContext;
          delete nextMeta.handoffFallbackOnly;
          daemon.sessions.upsert(session, {
            mode: metaRow.mode,
            scopeId: metaRow.scopeId,
            metadata: nextMeta,
          });
        }

        if (shouldInjectHandoff && pendingHandoffContext) {
          wirePrompt = `${pendingHandoffContext}\n\n---\n${wirePrompt}`;
        }

        const abortController = new AbortController();
        const activeEntry: ActiveStandaloneTurn = {
          abortController,
          turnIndex,
          request: reqBody,
        };
        activeTurns.set(sessionId, activeEntry);
        inFlightTurnExecutions += 1;
        releasePreparing();

        const startedAt = Date.now();
        // Wrap EVERYTHING after `activeTurns.set()` in `try/finally` so a SQLITE_BUSY on status write,
        // `session.updated` publish, or `beginTurn()` can NEVER leak `activeTurns` (P1-22), AND
        // `inFlightTurnExecutions` stays > 0 until `dispatchTurnFn` actually unwinds even after cancel!
        try {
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

          const dispatchTurnFn =
            isRetryTurn && adapter.runtime.retryLastTurn
              ? adapter.runtime.retryLastTurn.bind(adapter.runtime)
              : adapter.runtime.sendTurn.bind(adapter.runtime);
          let turnToolCalls = 0;
          let turnReasoningLen = 0;
          let turnStreamedToken = false;
          const onTurnEvent = (
            evt: Parameters<NonNullable<Parameters<typeof adapter.runtime.sendTurn>[1]>>[0],
          ) => {
            if (evt.kind === "token") {
              turnStreamedToken = true;
            } else if (evt.kind === "tool_start") {
              turnToolCalls += 1;
              const toolName = String(evt.data.toolName ?? "tool");
              const target = typeof evt.data.target === "string" ? evt.data.target : undefined;
              if (
                target &&
                /write|edit|patch|create|save|append|delete|remove|rm|move/i.test(toolName)
              ) {
                daemon.turnRollback.recordBeforeWrite(sessionId, target);
              }
            } else if (evt.kind === "reasoning") {
              const delta =
                typeof evt.data.delta === "string"
                  ? evt.data.delta
                  : typeof evt.data.text === "string"
                    ? evt.data.text
                    : "";
              turnReasoningLen += delta.length;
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
          };

          let outcome = await dispatchTurnFn(
            {
              sessionId,
              prompt: wirePrompt,
              ...(staged.runtimeImages.length > 0 ? { images: staged.runtimeImages } : {}),
              ...(staged.runtimeFiles.length > 0 ? { files: staged.runtimeFiles } : {}),
              ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
              signal: abortController.signal,
            },
            onTurnEvent,
          );

          // Bounded 1-shot recovery on mid-turn transient transport/ACP failure (`ECONNRESET`, `502`/`503`/`504`, child exit)
          // once tool calls, reasoning, or streamed tokens have already begun (pre-first-byte failures are handled by
          // ModelGateway retries and Plexus's idempotent zero-output prompt retry contract).
          const hadInFlightProgress =
            turnToolCalls > 0 ||
            turnReasoningLen > 0 ||
            turnStreamedToken ||
            (outcome.toolCallCount ?? 0) > 0 ||
            Boolean(outcome.lastReasoning?.trim());
          if (
            !abortController.signal.aborted &&
            hadInFlightProgress &&
            outcome.status === "failed" &&
            isTransientRecoverableTurnError(outcome.error, outcome.errorClass)
          ) {
            const latestRec = daemon.sessions.get(sessionId);
            if (latestRec?.nativeSessionId && adapter.runtime.resumeSession) {
              await new Promise<void>((r) => {
                const t = setTimeout(r, 1_500);
                t.unref?.();
              });
              if (!abortController.signal.aborted) {
                try {
                  const isNativeUnrestricted = metaRow.metadata.nativeUnrestricted === true;
                  await adapter.runtime.resumeSession({
                    sessionId,
                    nativeSessionId: latestRec.nativeSessionId,
                    cwd: latestRec.cwd,
                    modelTarget: latestRec.modelTarget,
                    ...(!isNativeUnrestricted
                      ? { permissionPolicy: daemon.getInheritedHostPermissionPolicy() }
                      : { nativeUnrestricted: true }),
                    parentSessionId: latestRec.parentSessionId,
                    role: latestRec.role,
                  });
                  outcome = await adapter.runtime.sendTurn(
                    {
                      sessionId,
                      prompt: TRANSIENT_RECOVERY_CONTINUATION_PROMPT,
                      signal: abortController.signal,
                    },
                    onTurnEvent,
                  );
                } catch {
                  // Keep original failure outcome if recovery resume fails.
                }
              }
            }
          }

          outcome = normalizeTurnOutcome(outcome);

          // Bounded 1-shot continuation when a turn stops with empty output or leaked DSML/tool markup.
          if (!abortController.signal.aborted && outcome.status === "completed") {
            const check = detectIncompleteOrDegenerateTurnOutput({
              text: outcome.text,
              toolCallCount: Math.max(turnToolCalls, outcome.toolCallCount ?? 0),
              reasoningLength: Math.max(turnReasoningLen, (outcome.lastReasoning ?? "").length),
            });
            if (check.incomplete && check.continuationPrompt) {
              try {
                const cont = normalizeTurnOutcome(
                  await adapter.runtime.sendTurn(
                    {
                      sessionId,
                      prompt: check.continuationPrompt,
                      signal: abortController.signal,
                    },
                    onTurnEvent,
                  ),
                );
                if (cont.status === "completed" && cont.text.trim().length > 0) {
                  outcome = cont;
                } else if (cont.status === "failed" || cont.status === "cancelled") {
                  // Never mask a failed continuation (e.g. quota banner or session_not_found) behind a stale empty completed turn!
                  outcome = cont;
                }
              } catch (contErr) {
                if (abortController.signal.aborted) {
                  outcome = { status: "cancelled", text: outcome.text };
                } else {
                  const classifiedCont = classifyRuntimeError(contErr);
                  outcome = {
                    status: "failed",
                    text: "",
                    error: classifiedCont.message.slice(0, 4_096),
                    errorClass: classifiedCont.kind,
                    runtimeError: classifiedCont,
                  };
                }
              }
            }
          }

          if (activeTurns.get(sessionId) === activeEntry) {
            activeTurns.delete(sessionId);
          }

          if (abortController.signal.aborted && abortController.signal.reason === "model_switch") {
            return {
              ok: true,
              entries: daemon.transcripts.list(sessionId),
            };
          }

          outcome = normalizeTurnOutcome(outcome);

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
          const errMsg = err instanceof Error ? err.message : String(err);
          try {
            daemon.sessions.updateStatus(sessionId, "failed");
            daemon.transcripts.append(
              {
                sessionId,
                turnIndex,
                timestamp: Date.now(),
                kind: "turn_status",
                status: "failed",
                error: errMsg,
                durationMs: Math.max(0, Date.now() - startedAt),
              },
              { scopeId: metaRow.scopeId },
            );
            const failedLatest = daemon.sessions.get(sessionId);
            if (failedLatest) {
              daemon.bus.publish({
                scope: metaRow.scopeId,
                type: "session.updated",
                senderId: sessionId,
                payload: { session: failedLatest },
              });
            }
          } catch {
            // Preserve original error and guaranteed finally cleanup even under SQLITE_BUSY (P1-22).
          }
          throw err;
        } finally {
          inFlightTurnExecutions = Math.max(0, inFlightTurnExecutions - 1);
          if (activeTurns.get(sessionId) === activeEntry) {
            activeTurns.delete(sessionId);
          }
        }
        });
      });
    } finally {
      releasePreparing();
    }
  };

  const requireAuthorizedSession = (
    sessionId: string,
    ctx: { req: import("node:http").IncomingMessage; url: URL; sendJson: (status: number, body: unknown) => void },
  ): boolean => {
    if (!daemon.isScopedCaller(ctx.req, ctx.url)) return true;
    const target = daemon.sessions.get(sessionId);
    if (!daemon.canCallerAccessSession(target, ctx.req, ctx.url)) {
      ctx.sendJson(403, {
        ok: false,
        error: "Scoped child session callers cannot access sessions outside their authorized scope",
      });
      return false;
    }
    return true;
  };

  daemon.addRoute(async (ctx) => {
    if (ctx.pathname === "/api/skills" && ctx.method === "GET") {
      const cwd = ctx.url.searchParams.get("cwd") ?? process.cwd();
      ctx.sendJson(200, { skills: listAvailableSkills(cwd) });
      return true;
    }

    if (ctx.pathname === "/api/sessions" && ctx.method === "GET") {
      const scopeId = ctx.url.searchParams.get("scopeId") ?? undefined;
      const sessions = daemon.filterVisibleSessions(
        daemon.sessions.list({ scopeId }),
        ctx.req,
        ctx.url,
      );
      ctx.sendJson(200, { sessions });
      return true;
    }

    if (ctx.pathname === "/api/sessions" && ctx.method === "POST") {
      preparingTurnCount += 1;
      try {
        const body = await ctx.readJsonBody<{
          session?: SessionRecord;
          mode?: string;
          scopeId?: string;
          title?: string;
          role?: string;
          harnessId?: string;
          model?: string;
          cwd?: string;
          systemPrompt?: string;
        }>();
        if (body.session) {
          if (daemon.isScopedCaller(ctx.req, ctx.url)) {
            ctx.sendJson(403, {
              ok: false,
              error: "Scoped child session callers cannot directly upsert raw session records",
            });
            return true;
          }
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
        // Fall through cleanly to standalone session creation when `{ session }` is omitted.
        try {
          const created = await createStandaloneSession(body);
          ctx.sendJson(201, { ok: true, session: created });
        } catch (err) {
          ctx.sendJson(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      } finally {
        preparingTurnCount = Math.max(0, preparingTurnCount - 1);
      }
    }

    if (ctx.pathname === "/api/sessions/create" && ctx.method === "POST") {
      preparingTurnCount += 1;
      try {
        const created = await createStandaloneSession(await ctx.readJsonBody());
        ctx.sendJson(201, { ok: true, session: created });
      } catch (err) {
        ctx.sendJson(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      } finally {
        preparingTurnCount = Math.max(0, preparingTurnCount - 1);
      }
      return true;
    }

    const patchSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(ctx.pathname);
    if (patchSessionMatch && ctx.method === "PATCH") {
      const sessionId = decodeURIComponent(patchSessionMatch[1]!);
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
      try {
        const parsed = SessionRenameRequestSchema.parse(await ctx.readJsonBody());
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        if (!metaRow) {
          ctx.sendJson(404, { ok: false, error: `Session "${sessionId}" not found` });
          return true;
        }
        const nextName = (parsed.title ?? parsed.role ?? "").trim();
        const updated = daemon.sessions.rename(sessionId, nextName);
        if (!updated) {
          ctx.sendJson(404, { ok: false, error: `Session "${sessionId}" not found` });
          return true;
        }
        daemon.bus.publish({
          scope: metaRow.scopeId || `session:${sessionId}`,
          type: "session.updated",
          senderId: sessionId,
          payload: { session: updated },
        });
        ctx.sendJson(200, { ok: true, session: updated });
      } catch (err) {
        ctx.sendJson(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const branchSessionMatch = /^\/api\/sessions\/([^/]+)\/branch$/.exec(ctx.pathname);
    if (branchSessionMatch && ctx.method === "POST") {
      const sourceSessionId = decodeURIComponent(branchSessionMatch[1]!);
      if (!requireAuthorizedSession(sourceSessionId, ctx)) return true;
      try {
        const parsed = SessionBranchRequestSchema.parse(await ctx.readJsonBody());
        const sourceRow = daemon.sessions.getWithMetadata(sourceSessionId);
        if (!sourceRow) {
          ctx.sendJson(404, { ok: false, error: `Session "${sourceSessionId}" not found` });
          return true;
        }
        let nextHarnessId = sourceRow.session.harnessId;
        let nextTier = sourceRow.session.runtimeTier;
        let nextTarget: ModelTarget = sourceRow.session.modelTarget;
        if (parsed.model) {
          const resolvedModel = await daemon.modelSwitch.resolveTargetModel(parsed.model);
          nextHarnessId = resolvedModel.adapter.runtime.harnessId;
          nextTier = resolvedModel.adapter.runtime.tier;
          nextTarget = resolvedModel.target;
        }

        const now = Date.now();
        const newSessionId = `sess_branch_${randomUUID().slice(0, 10)}`;
        const sourceTitle = sourceRow.session.role?.trim() || sourceRow.session.harnessId;
        const branchSuffix =
          parsed.upToSeq !== undefined
            ? ` #${parsed.upToSeq}`
            : parsed.upToTurnIndex !== undefined
              ? ` #T${parsed.upToTurnIndex + 1}`
              : "";
        const newRole = parsed.title?.trim() || `${sourceTitle} (Branch${branchSuffix})`;
        const copiedEntries = daemon.transcripts.copyTranscript(sourceSessionId, newSessionId, {
          ...(parsed.upToTurnIndex !== undefined ? { upToTurnIndex: parsed.upToTurnIndex } : {}),
          ...(parsed.upToSeq !== undefined ? { upToSeq: parsed.upToSeq } : {}),
          scopeId: `session:${newSessionId}`,
        });
        const pendingHandoffContext = buildTranscriptHandoffPrompt(
          sourceRow.session,
          copiedEntries,
          nextTarget,
          "manual",
        );

        let nativeForkedRecord: SessionRecord | undefined;
        const canTryNativeFork =
          nextHarnessId === sourceRow.session.harnessId &&
          parsed.upToTurnIndex === undefined &&
          parsed.upToSeq === undefined &&
          Boolean(sourceRow.session.nativeSessionId);
        if (canTryNativeFork) {
          const adapter = daemon.getAdapterForSession(sourceSessionId, nextHarnessId);
          if (adapter?.runtime.forkSession) {
            try {
              nativeForkedRecord = await adapter.runtime.forkSession({
                sourceSessionId,
                sourceNativeSessionId: sourceRow.session.nativeSessionId!,
                newSessionId,
                cwd: sourceRow.session.cwd,
                modelTarget: nextTarget,
                permissionPolicy: daemon.getInheritedHostPermissionPolicy(),
                parentSessionId: sourceSessionId,
                role: newRole,
              });
            } catch {
              // Fall back cleanly to transcript + ContextHandoff when native fork is unavailable.
              nativeForkedRecord = undefined;
            }
          }
        }

        const newRecord: SessionRecord = {
          sessionId: newSessionId,
          harnessId: nextHarnessId,
          runtimeTier: nextTier,
          modelTarget: nextTarget,
          ...(nativeForkedRecord?.nativeSessionId
            ? { nativeSessionId: nativeForkedRecord.nativeSessionId }
            : {}),
          ...(nativeForkedRecord?.nativeDeepLink
            ? { nativeDeepLink: nativeForkedRecord.nativeDeepLink }
            : {}),
          cwd: sourceRow.session.cwd,
          workspaceMode: sourceRow.session.workspaceMode,
          status: "idle",
          parentSessionId: sourceSessionId,
          role: newRole,
          createdAt: now,
          updatedAt: now,
        };
        daemon.sessions.upsert(newRecord, {
          mode: "session",
          scopeId: `session:${newSessionId}`,
          metadata: {
            plexusOwnedNativeSession: true,
            branchedFromSessionId: sourceSessionId,
            forkMode: nativeForkedRecord ? "native" : "handoff",
            ...(parsed.upToTurnIndex !== undefined
              ? { branchedAtTurnIndex: parsed.upToTurnIndex }
              : {}),
            ...(parsed.upToSeq !== undefined ? { branchedAtSeq: parsed.upToSeq } : {}),
            ...(pendingHandoffContext ? { pendingHandoffContext } : {}),
            ...(nativeForkedRecord && pendingHandoffContext ? { handoffFallbackOnly: true } : {}),
          },
        });
        daemon.transcripts.append(
          {
            sessionId: newSessionId,
            timestamp: now,
            kind: "system_notice",
            code: "session_branched",
            message:
              parsed.upToSeq !== undefined
                ? `Branched from "${sourceTitle}" at entry #${parsed.upToSeq}`
                : parsed.upToTurnIndex !== undefined
                  ? `Branched from "${sourceTitle}" at turn ${parsed.upToTurnIndex + 1}`
                  : `Branched from "${sourceTitle}"`,
            metadata: {
              sourceSessionId,
              ...(parsed.upToTurnIndex !== undefined
                ? { upToTurnIndex: parsed.upToTurnIndex }
                : {}),
              ...(parsed.upToSeq !== undefined ? { upToSeq: parsed.upToSeq } : {}),
            },
          },
          { scopeId: `session:${newSessionId}` },
        );
        daemon.bus.publish({
          scope: `session:${newSessionId}`,
          type: "session.updated",
          senderId: newSessionId,
          payload: { session: newRecord },
        });
        ctx.sendJson(201, {
          ok: true,
          session: newRecord,
          entries: daemon.transcripts.list(newSessionId),
        });
      } catch (err) {
        const status = err instanceof ModelSwitchValidationError ? err.status : 400;
        ctx.sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const duplicateSessionMatch = /^\/api\/sessions\/([^/]+)\/duplicate$/.exec(ctx.pathname);
    if (duplicateSessionMatch && ctx.method === "POST") {
      const sourceSessionId = decodeURIComponent(duplicateSessionMatch[1]!);
      if (!requireAuthorizedSession(sourceSessionId, ctx)) return true;
      try {
        const parsed = SessionDuplicateRequestSchema.parse(await ctx.readJsonBody());
        const sourceRow = daemon.sessions.getWithMetadata(sourceSessionId);
        if (!sourceRow) {
          ctx.sendJson(404, { ok: false, error: `Session "${sourceSessionId}" not found` });
          return true;
        }
        const now = Date.now();
        const newSessionId = `sess_copy_${randomUUID().slice(0, 10)}`;
        const sourceTitle = sourceRow.session.role?.trim() || sourceRow.session.harnessId;
        const newRole = parsed.title?.trim() || `${sourceTitle} (Copy)`;
        const copiedEntries =
          parsed.includeTranscript === false
            ? []
            : daemon.transcripts.copyTranscript(sourceSessionId, newSessionId, {
                scopeId: `session:${newSessionId}`,
              });
        const pendingHandoffContext =
          copiedEntries.length > 0
            ? buildTranscriptHandoffPrompt(
                sourceRow.session,
                copiedEntries,
                sourceRow.session.modelTarget,
                "manual",
              )
            : undefined;
        const newRecord: SessionRecord = {
          sessionId: newSessionId,
          harnessId: sourceRow.session.harnessId,
          runtimeTier: sourceRow.session.runtimeTier,
          modelTarget: sourceRow.session.modelTarget,
          cwd: sourceRow.session.cwd,
          workspaceMode: sourceRow.session.workspaceMode,
          status: "idle",
          role: newRole,
          createdAt: now,
          updatedAt: now,
        };
        daemon.sessions.upsert(newRecord, {
          mode: "session",
          scopeId: `session:${newSessionId}`,
          metadata: {
            plexusOwnedNativeSession: true,
            duplicatedFromSessionId: sourceSessionId,
            ...(pendingHandoffContext ? { pendingHandoffContext } : {}),
          },
        });
        daemon.transcripts.append(
          {
            sessionId: newSessionId,
            timestamp: now,
            kind: "system_notice",
            code: "session_duplicated",
            message: `Duplicated from "${sourceTitle}"`,
            metadata: { sourceSessionId },
          },
          { scopeId: `session:${newSessionId}` },
        );
        daemon.bus.publish({
          scope: `session:${newSessionId}`,
          type: "session.updated",
          senderId: newSessionId,
          payload: { session: newRecord },
        });
        ctx.sendJson(201, {
          ok: true,
          session: newRecord,
          entries: daemon.transcripts.list(newSessionId),
        });
      } catch (err) {
        ctx.sendJson(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const transcriptMatch = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(ctx.pathname);
    if (transcriptMatch && ctx.method === "GET") {
      const sessionId = decodeURIComponent(transcriptMatch[1]!);
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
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
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
      // Count in-flight HTTP turn requests synchronously BEFORE reading body so `/api/shutdown?ifIdle=1`
      // never observes idle=0 while a turn request body is still streaming (P1-22).
      preparingTurnCount += 1;
      let routePreparingHeld = true;
      const releaseRoutePreparing = () => {
        if (routePreparingHeld) {
          routePreparingHeld = false;
          preparingTurnCount = Math.max(0, preparingTurnCount - 1);
        }
      };
      try {
        const parsed = SessionTurnRequestSchema.parse(await ctx.readJsonBody());
        const res = await runTurnOnSession(sessionId, parsed, {
          onPreparingAcquired: releaseRoutePreparing,
        });
        ctx.sendJson(200, res);
      } catch (err) {
        const errObj = err as {
          status?: number;
          code?: string;
          runId?: string;
          runStatus?: string;
        };
        const status = typeof errObj?.status === "number" ? errObj.status : 400;
        ctx.sendJson(status, {
          ok: false,
          ...(typeof errObj?.code === "string" ? { code: errObj.code } : {}),
          ...(typeof errObj?.runId === "string" ? { runId: errObj.runId } : {}),
          ...(typeof errObj?.runStatus === "string" ? { runStatus: errObj.runStatus } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        releaseRoutePreparing();
      }
      return true;
    }

    const cancelMatch = /^\/api\/sessions\/([^/]+)\/cancel$/.exec(ctx.pathname);
    if (cancelMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(cancelMatch[1]!);
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
      cancellingTurnCount += 1;
      try {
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
        await daemon.withSessionAdapter(sessionId, metaRow.session.harnessId, async (adapter) => {
          if (adapter) {
            await adapter.runtime.cancelSession(sessionId).catch(() => {});
          }
        });
        daemon.sessions.updateStatus(sessionId, "cancelled");
        const updated =
          daemon.sessions.get(sessionId) ?? { ...metaRow.session, status: "cancelled" as const };
        daemon.bus.publish({
          scope: metaRow.scopeId,
          type: "session.updated",
          senderId: sessionId,
          payload: { session: updated },
        });
        ctx.sendJson(200, { ok: true, session: updated });
        return true;
      } finally {
        cancellingTurnCount = Math.max(0, cancellingTurnCount - 1);
      }
    }

    const switchMatch = /^\/api\/sessions\/([^/]+)\/switch-model$/.exec(ctx.pathname);
    if (switchMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(switchMatch[1]!);
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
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
      if (!requireAuthorizedSession(id, ctx)) return true;
      preparingTurnCount += 1;
      try {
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
      } finally {
        preparingTurnCount = Math.max(0, preparingTurnCount - 1);
      }
    }

    const handoffMatch = /^\/api\/sessions\/([^/]+)\/handoff$/.exec(ctx.pathname);
    if (handoffMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(handoffMatch[1]!);
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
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
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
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
      const attachSessionId = decodeURIComponent(sessionAttachMatch[1]!);
      if (!requireAuthorizedSession(attachSessionId, ctx)) return true;
      const resolved = resolveStagedAttachmentPath({
        baseDir: daemon.paths.sessionAttachmentsDir,
        scopeId: attachSessionId,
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
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
      const metaRow = daemon.sessions.getWithMetadata(sessionId);
      if (!metaRow) {
        ctx.sendJson(404, { ok: false, error: `Session "${sessionId}" not found` });
        return true;
      }

      cancellingTurnCount += 1;
      try {
        const active = activeTurns.get(sessionId);
        if (active) {
          active.abortController.abort();
          activeTurns.delete(sessionId);
        }

        const adapter = daemon.getAdapterForSession(sessionId, metaRow.session.harnessId);
        if (adapter) {
          await adapter.runtime.cancelSession(sessionId).catch(() => {});
          if (adapter.runtime.terminateSession) {
            await Promise.resolve(adapter.runtime.terminateSession(sessionId)).catch(() => {});
          }
        }
        daemon.unpinSessionAdapter(sessionId);

        daemon.interactions.cancelBySession(sessionId);
        daemon.gateway.revokeSessionById(sessionId);

        // Cancel and remove bridge task rows if this session belongs to a bridged subagent.
        await daemon.bridge.deleteTaskBySession(sessionId).catch(() => {});

        // Strictly only delete isolated native session artifacts & runtime patches owned by Plexus;
        // NEVER touch user native sessions.
        if (metaRow.metadata.plexusOwnedNativeSession === true) {
          cleanupPlexusOwnedNativeSessionArtifacts({
            harnessId: metaRow.session.harnessId,
            nativeSessionId: metaRow.session.nativeSessionId,
            sessionId,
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
      } finally {
        cancellingTurnCount = Math.max(0, cancellingTurnCount - 1);
      }
    }

    return false;
  });
}
