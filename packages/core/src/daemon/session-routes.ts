import { createHash, randomUUID } from "node:crypto";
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
  type PermissionPolicy,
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
  requiresImmediateProcessTeardownAfterError,
  TRANSIENT_RECOVERY_CONTINUATION_PROMPT,
} from "../runtime/turn-recovery.js";
import { recordTurnRuntimeEvent } from "../runtime/turn-utils.js";
import {
  buildNativeSessionOpenPlan,
  executeNativeSessionOpenPlan,
} from "./native-session-opener.js";
import { BridgeError } from "../modes/bridge/bridge-service.js";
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
  // Tracks `${digest}:${generation}` already injected onto a concrete `${sessionId}:${runtimeInstanceId}`
  // so retries on a fresh runtime always re-inject while same-instance post-receipt retries avoid duplication.
  const injectedHandoffByRuntimeInstance = new Map<string, string>();
  const resolveWorkflowPhysicalAlias = (
    sessionId: string,
    metaRow: ReturnType<typeof daemon.sessions.getWithMetadata>,
  ): {
    isPhysicalAlias: boolean;
    logicalSessionId?: string;
    logicalRow?: ReturnType<typeof daemon.sessions.getWithMetadata>;
    isActiveAlias: boolean;
  } => {
    if (metaRow?.mode !== "workflow") {
      return { isPhysicalAlias: false, isActiveAlias: false };
    }
    const logicalId =
      typeof metaRow.metadata.logicalSessionId === "string"
        ? metaRow.metadata.logicalSessionId.trim()
        : "";
    if (!logicalId || logicalId === sessionId) {
      return { isPhysicalAlias: false, isActiveAlias: false };
    }
    const logicalRow = daemon.sessions.getWithMetadata(logicalId);
    const isActiveAlias = Boolean(
      logicalRow && logicalRow.metadata.activeRuntimeSessionId === sessionId,
    );
    return {
      isPhysicalAlias: true,
      logicalSessionId: logicalId,
      logicalRow,
      isActiveAlias,
    };
  };
  // Track in-flight async turn preparations, executing turns (including post-cancel teardown),
  // session creation requests, and cancelSession calls synchronously so `POST /api/shutdown?ifIdle=1`
  // NEVER observes idle=0 while any session mutation or teardown is still in flight.
  let preparingTurnCount = 0;
  let inFlightTurnExecutions = 0;
  let cancellingTurnCount = 0;
  daemon.registerActiveWorkCounter(
    () => activeTurns.size + preparingTurnCount + inFlightTurnExecutions + cancellingTurnCount,
  );
  daemon.registerSessionActivityCanceller((sessionId) => {
    const active = activeTurns.get(sessionId);
    if (active) {
      active.abortController.abort("session_cancelled");
      activeTurns.delete(sessionId);
    }
  });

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
    const initialEffectivePolicy: PermissionPolicy =
      daemon.getInheritedHostPermissionPolicy() ??
      daemon.harnesses.get(harnessId)?.permissionPolicy ??
      "auto-edit";
    daemon.sessions.upsert(record, {
      mode: "session",
      scopeId: `session:${sessionId}`,
      metadata: {
        plexusOwnedNativeSession: true,
        effectivePermissionPolicy: initialEffectivePolicy,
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
    // Hand off seamlessly from route-level preparing slot so activeWorkCount never dips to 0.
    opts?.onPreparingAcquired?.();

    try {
      const initialMetaRow = daemon.sessions.getWithMetadata(sessionId);
      if (!initialMetaRow) {
        throw Object.assign(new Error(`Session "${sessionId}" not found`), { status: 404 });
      }

      if (initialMetaRow.mode === "workflow") {
        const alias = resolveWorkflowPhysicalAlias(sessionId, initialMetaRow);
        if (alias.isPhysicalAlias) {
          throw Object.assign(
            new Error(
              `Session "${sessionId}" is an internal Workflow physical runtime alias for "${alias.logicalSessionId}"; direct turns are forbidden`,
            ),
            {
              status: 409,
              code: "workflow_runtime_alias_managed_session",
            },
          );
        }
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

      const isGroupMirrorInitial = initialMetaRow.mode === "group";
      const initialGroupId =
        isGroupMirrorInitial && typeof initialMetaRow.metadata.groupId === "string"
          ? initialMetaRow.metadata.groupId.trim()
          : initialMetaRow.session.parentSessionId?.trim();
      const initialMemberInstanceId =
        isGroupMirrorInitial && typeof initialMetaRow.metadata.memberInstanceId === "string"
          ? initialMetaRow.metadata.memberInstanceId.trim()
          : undefined;
      const assertGroupMirrorLive = (signal?: AbortSignal): void => {
        if (!isGroupMirrorInitial) return;
        if (signal?.aborted || daemon.isGroupMirrorRemovedOrRemoving(sessionId)) {
          throw Object.assign(
            new Error(`Group member for mirror "${sessionId}" was removed`),
            { status: 409, code: "group_member_removed" },
          );
        }
        const gs = daemon.getGroupService();
        if (gs && initialGroupId && initialMemberInstanceId) {
          if (!gs.isLiveGroupMirror(initialGroupId, initialMemberInstanceId, sessionId)) {
            throw Object.assign(
              new Error(`Group member for mirror "${sessionId}" was removed`),
              { status: 409, code: "group_member_removed" },
            );
          }
        }
      };
      assertGroupMirrorLive();

      const assertPrepNotCancelled = (signal?: AbortSignal): void => {
        if (isGroupMirrorInitial) {
          assertGroupMirrorLive(signal);
          return;
        }
        if (signal?.aborted) {
          throw Object.assign(
            new Error(`Turn preparation for session "${sessionId}" was cancelled`),
            { status: 409, code: "turn_cancelled" },
          );
        }
      };

      const prepAbortController = new AbortController();
      const unregisterPrep = daemon.registerSessionPrepController(sessionId, prepAbortController);
      try {
      // Fast-path steer for an already-running turn (must bypass the busy session lane).
      // Re-verifies exact captured `inflightForSteer` identity AFTER `await isAvailable()` so a
      // steer targeting a completed turn A can NEVER leak into a subsequent queued turn B (Item 8).
      const inflightForSteer = activeTurns.get(sessionId);
      if (reqBody.steer && inflightForSteer) {
        const capturedDeleteEpoch = daemon.getSessionDeleteEpoch(sessionId);
        const capturedSessionCreatedAt = initialMetaRow.session.createdAt;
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
            assertPrepNotCancelled(prepAbortController.signal);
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
            assertPrepNotCancelled(prepAbortController.signal);
            if (activeTurns.get(sessionId) !== inflightForSteer) {
              throw Object.assign(
                new Error(
                  `Target turn for session "${sessionId}" already finished before steer could be delivered`,
                ),
                { status: 409, code: "turn_already_finished" },
              );
            }
            const steerResult = await steerAdapter.runtime.steerTurn(sessionId, fullPrompt);
            if (steerResult === false) {
              throw Object.assign(
                new Error(
                  `Harness "${initialMetaRow.session.harnessId}" declined live steer for session "${sessionId}"`,
                ),
                { status: 409, code: "steer_unsupported" },
              );
            }
            assertGroupMirrorLive(prepAbortController.signal);
            const stillSameSessionLifecycle = (): boolean => {
              if (daemon.getSessionDeleteEpoch(sessionId) !== capturedDeleteEpoch) return false;
              const liveSess = daemon.sessions.get(sessionId);
              if (!liveSess || liveSess.createdAt !== capturedSessionCreatedAt) return false;
              return true;
            };
            if (!stillSameSessionLifecycle()) {
              throw Object.assign(
                new Error(`Session "${sessionId}" was deleted before steer could be recorded`),
                { status: 409, code: "session_deleted" },
              );
            }
            if (!opts?.skipUserMessageAppend) {
              const steerTurnIndex = inflightForSteer.turnIndex;
              const appended = daemon.db.transaction(() => {
                if (!stillSameSessionLifecycle()) return false;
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
                return true;
              });
              if (!appended) {
                throw Object.assign(
                  new Error(`Session "${sessionId}" was deleted before steer could be recorded`),
                  { status: 409, code: "session_deleted" },
                );
              }
            }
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
      // across the entire adapter lifecycle so a concurrent hot reload NEVER disposes the adapter mid-check.
      return await daemon.lanes.enqueue(`session:${sessionId}`, async () => {
        assertPrepNotCancelled(prepAbortController.signal);
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        if (!metaRow) {
          throw Object.assign(new Error(`Session "${sessionId}" not found`), { status: 404 });
        }
        // Reject stale Standalone /turn if ownership transitioned to Bridge while waiting on the lane.
        if (metaRow.mode === "bridge") {
          throw Object.assign(
            new Error(`Session "${sessionId}" is now owned by Plexus Bridge; send through Bridge instead`),
            { status: 409, code: "session_ownership_changed" },
          );
        }
        const session = metaRow.session;
        const initialMode = metaRow.mode;
        const initialScopeId = metaRow.scopeId;
        // Enforce normalized `(harnessId, nativeSessionId)` writer exclusivity on Standalone direct
        // turn admission so a native thread attached to Bridge or Group cannot be concurrently written.
        if (initialMode !== "group" && session.nativeSessionId) {
          daemon.bridge.assertNativeSessionWriterLockFree(
            session.harnessId,
            session.nativeSessionId,
            { excludeSessionId: sessionId },
          );
        }
        const isStandaloneStillAuthoritative = (): boolean => {
          if (prepAbortController.signal.aborted) return false;
          if (initialMode === "group") return true;
          const cur = daemon.sessions.getWithMetadata(sessionId);
          if (!cur || cur.mode !== initialMode || cur.scopeId !== initialScopeId) return false;
          if (
            cur.session.nativeSessionId &&
            daemon.bridge.hasConflictingNativeWriter(
              cur.session.harnessId,
              cur.session.nativeSessionId,
              sessionId,
            )
          ) {
            return false;
          }
          return true;
        };
        const isKnownPolicy = (v: unknown): v is PermissionPolicy =>
          v === "full-auto" || v === "auto-edit" || v === "ask" || v === "read-only";
        const resolveEffectiveStandalonePolicy = (
          m: typeof metaRow,
          s: SessionRecord,
        ): PermissionPolicy => {
          if (m.metadata.nativeUnrestricted === true) return "full-auto";
          if (isKnownPolicy(m.metadata.effectivePermissionPolicy)) {
            return m.metadata.effectivePermissionPolicy;
          }
          return (
            daemon.getInheritedHostPermissionPolicy() ??
            daemon.harnesses.get(s.harnessId)?.permissionPolicy ??
            "auto-edit"
          );
        };
        const effectiveStandalonePolicy = resolveEffectiveStandalonePolicy(metaRow, session);
        return await daemon.withSessionAdapter(sessionId, session.harnessId, async (adapter) => {
          if (!adapter || !(await adapter.runtime.isAvailable())) {
            throw Object.assign(
              new Error(`Harness "${session.harnessId}" is unavailable for session "${sessionId}"`),
              { status: 400 },
            );
          }
          assertPrepNotCancelled(prepAbortController.signal);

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

        const preAcquirePendingHandoff =
          typeof metaRow.metadata.pendingHandoffContext === "string" &&
          metaRow.metadata.pendingHandoffContext.trim()
            ? metaRow.metadata.pendingHandoffContext.trim()
            : undefined;
        const pendingSystemPrompt =
          typeof metaRow.metadata.systemPrompt === "string" &&
          metaRow.metadata.systemPrompt.trim()
            ? metaRow.metadata.systemPrompt.trim()
            : undefined;

        // Ensure runtime session exists in adapter memory BEFORE mutating transcript or evaluating
        // compact-retry / handoff injection! Protected pendingHandoff* metadata is NEVER cleared here;
        // it is preserved until strictly AFTER `outcome.status === "completed"` via atomic CAS.
        let resumedOrReusedLiveNative = false;
        if (metaRow.mode === "group") {
          // Single shared native mirror acquisition — NEVER enters Standalone spawnSession(),
          // rejects adapters lacking resumeSession with HTTP 422, and verifies live mirror identity.
          const gs = daemon.getGroupService();
          if (!gs || !initialGroupId || !initialMemberInstanceId) {
            throw Object.assign(
              new Error(`Group member for mirror "${sessionId}" is unavailable`),
              { status: 409, code: "group_member_removed" },
            );
          }
          const acquired = await gs.acquireLiveNativeMirrorRuntime({
            groupId: initialGroupId,
            memberInstanceId: initialMemberInstanceId,
            mirrorSessionId: sessionId,
            adapter,
            signal: prepAbortController.signal,
          });
          assertGroupMirrorLive(prepAbortController.signal);
          if (acquired.resumedRecord) {
            daemon.sessions.upsert(acquired.resumedRecord, {
              mode: "group",
              scopeId: metaRow.scopeId,
              metadata: {
                ...metaRow.metadata,
                groupId: acquired.group.id,
                groupAlias: acquired.member.alias,
                memberInstanceId: acquired.member.memberInstanceId,
                nativeUnrestricted: true,
                plexusOwnedNativeSession: false,
              },
            });
          }
          resumedOrReusedLiveNative = true;
        } else {
          const { liveStatus: probedStatus } = await daemon.probeLiveRuntimeAfterRetirement(
            sessionId,
            adapter,
            (phase) => {
              if (!isStandaloneStillAuthoritative()) {
                throw Object.assign(
                  new Error(
                    phase === "before_status"
                      ? `Session "${sessionId}" changed ownership before runtime status check`
                      : `Session "${sessionId}" changed ownership during runtime status check`,
                  ),
                  { status: 409, code: "session_ownership_changed" },
                );
              }
            },
          );
          let liveStatus = probedStatus;
          // Policy-aware live runtime reuse guard: retire any live runtime whose
          // recorded effective policy mismatches or is unverified against the restored Standalone policy.
          if (liveStatus && liveStatus.status !== "cancelled" && liveStatus.status !== "failed") {
            const currentInst = daemon.getSessionRuntimeInstanceId(sessionId);
            const recordedPolicy = currentInst
              ? daemon.getSessionRuntimePolicy(sessionId, currentInst)
              : undefined;
            const canReuse =
              metaRow.metadata.nativeUnrestricted === true ||
              recordedPolicy === effectiveStandalonePolicy;
            if (!canReuse) {
              await daemon.retireSessionRuntimeForPolicyChange(sessionId, session.harnessId);
              if (!isStandaloneStillAuthoritative()) {
                throw Object.assign(
                  new Error(`Session "${sessionId}" changed ownership during policy runtime retirement`),
                  { status: 409, code: "session_ownership_changed" },
                );
              }
              liveStatus = undefined;
            } else {
              // Synchronously claim a new acquisition epoch before reusing so stale cancelled cleanup cannot touch it.
              daemon.advanceSessionAcquireEpoch(sessionId);
            }
          }
          if (!liveStatus || liveStatus.status === "cancelled" || liveStatus.status === "failed") {
            let resumedRecord: SessionRecord | undefined;
            const ownedInstances = new Set<string>();
            let lastAcquireEpoch: number | undefined;
            if (session.nativeSessionId && adapter.runtime.resumeSession) {
              const isNativeUnrestricted = metaRow.metadata.nativeUnrestricted === true;
              try {
                resumedRecord = await daemon.withSessionAcquisitionScope(
                  sessionId,
                  isStandaloneStillAuthoritative,
                  async (scope) => {
                    lastAcquireEpoch = scope.acquireEpoch;
                    try {
                      return await adapter.runtime.resumeSession!({
                        sessionId,
                        nativeSessionId: session.nativeSessionId!,
                        cwd: session.cwd,
                        modelTarget: session.modelTarget,
                        ...(!isNativeUnrestricted
                          ? { permissionPolicy: effectiveStandalonePolicy }
                          : { nativeUnrestricted: true }),
                        parentSessionId: session.parentSessionId,
                        role: session.role,
                      });
                    } finally {
                      for (const id of scope.boundInstanceIds) ownedInstances.add(id);
                    }
                  },
                );
              } catch (resumeErr) {
                if (!preAcquirePendingHandoff) {
                  throw resumeErr;
                }
                resumedRecord = undefined;
              }
            }
            if (resumedRecord) {
              resumedOrReusedLiveNative = true;
              const appliedPolicy: PermissionPolicy =
                metaRow.metadata.nativeUnrestricted === true ? "full-auto" : effectiveStandalonePolicy;
              const committed = daemon.db.transaction(() => {
                if (!isStandaloneStillAuthoritative()) return false;
                daemon.sessions.upsert(resumedRecord!, {
                  mode: metaRow.mode,
                  scopeId: metaRow.scopeId,
                  metadata: {
                    ...metaRow.metadata,
                    effectivePermissionPolicy: appliedPolicy,
                    plexusOwnedNativeSession: metaRow.metadata.plexusOwnedNativeSession === true,
                  },
                });
                return true;
              });
              if (!committed) {
                await daemon.retireSessionRuntimeIfInstanceOwned(
                  sessionId,
                  adapter,
                  ownedInstances,
                  lastAcquireEpoch,
                );
                throw Object.assign(
                  new Error(`Session "${sessionId}" changed ownership during resume`),
                  { status: 409, code: "session_ownership_changed" },
                );
              }
              daemon.recordSessionRuntimePolicy(sessionId, appliedPolicy);
            } else {
              resumedOrReusedLiveNative = false;
              if (!isStandaloneStillAuthoritative()) {
                throw Object.assign(
                  new Error(`Session "${sessionId}" changed ownership before spawn`),
                  { status: 409, code: "session_ownership_changed" },
                );
              }
              // Native-continuity fallback is about to create replacement session `N1`: promote any
              // `handoffFallbackOnly` pending handoff into a required handoff BEFORE `spawnSession()`
              // so even if the driver synchronously binds `N1` via `onNativeSessionIdBound()` and the
              // daemon crashes before `spawnSession` returns, `N1` can NEVER lose historical context.
              if (preAcquirePendingHandoff && metaRow.metadata.handoffFallbackOnly === true) {
                const preGen =
                  typeof metaRow.metadata.pendingHandoffGeneration === "number" &&
                  Number.isFinite(metaRow.metadata.pendingHandoffGeneration)
                    ? Math.floor(metaRow.metadata.pendingHandoffGeneration)
                    : undefined;
                daemon.sessions.promotePendingHandoffRequiredAtomic(sessionId, preGen);
              }
              const spawned = await daemon.withSessionAcquisitionScope(
                sessionId,
                isStandaloneStillAuthoritative,
                async (scope) => {
                  lastAcquireEpoch = scope.acquireEpoch;
                  try {
                    return await adapter.runtime.spawnSession({
                      sessionId,
                      cwd: session.cwd,
                      modelTarget: session.modelTarget,
                      ...(pendingSystemPrompt ? { systemPrompt: pendingSystemPrompt } : {}),
                      permissionPolicy: effectiveStandalonePolicy,
                      parentSessionId: session.parentSessionId,
                      role: session.role,
                    });
                  } finally {
                    for (const id of scope.boundInstanceIds) ownedInstances.add(id);
                  }
                },
              );
              const committed = daemon.db.transaction(() => {
                if (!isStandaloneStillAuthoritative()) return false;
                daemon.sessions.upsert(spawned, {
                  mode: metaRow.mode,
                  scopeId: metaRow.scopeId,
                  metadata: {
                    ...metaRow.metadata,
                    effectivePermissionPolicy: effectiveStandalonePolicy,
                    plexusOwnedNativeSession: true,
                  },
                });
                return true;
              });
              if (!committed) {
                await daemon.retireSessionRuntimeIfInstanceOwned(
                  sessionId,
                  adapter,
                  ownedInstances,
                  lastAcquireEpoch,
                );
                throw Object.assign(
                  new Error(`Session "${sessionId}" changed ownership during spawn`),
                  { status: 409, code: "session_ownership_changed" },
                );
              }
              daemon.recordSessionRuntimePolicy(sessionId, effectiveStandalonePolicy);
            }
          } else {
            resumedOrReusedLiveNative = true;
          }
        }

        assertPrepNotCancelled(prepAbortController.signal);

        // Re-read fresh authoritative metadata RIGHT AFTER runtime acquisition + upsert() so any
        // protected pendingHandoff* written concurrently or preserved by upsert() is observed verbatim.
        const freshMetaRow = daemon.sessions.getWithMetadata(sessionId) ?? metaRow;
        const freshSession = freshMetaRow.session;
        const pendingHandoffContext =
          metaRow.mode !== "group" &&
          typeof freshMetaRow.metadata.pendingHandoffContext === "string" &&
          freshMetaRow.metadata.pendingHandoffContext.trim()
            ? freshMetaRow.metadata.pendingHandoffContext.trim()
            : undefined;
        const handoffFallbackOnly = freshMetaRow.metadata.handoffFallbackOnly === true;
        const capturedDigest = pendingHandoffContext
          ? typeof freshMetaRow.metadata.pendingHandoffDigest === "string" &&
            freshMetaRow.metadata.pendingHandoffDigest.trim()
            ? freshMetaRow.metadata.pendingHandoffDigest.trim()
            : createHash("sha256").update(pendingHandoffContext, "utf8").digest("hex")
          : undefined;
        const capturedHandoffGen =
          typeof freshMetaRow.metadata.pendingHandoffGeneration === "number" &&
          Number.isFinite(freshMetaRow.metadata.pendingHandoffGeneration)
            ? Math.floor(freshMetaRow.metadata.pendingHandoffGeneration)
            : 0;
        const capturedRuntimeInstanceId = daemon.getSessionRuntimeInstanceId(sessionId);
        let activeRuntimeInstanceId = capturedRuntimeInstanceId;
        let activeHandoffInstanceKey =
          activeRuntimeInstanceId && capturedDigest
            ? `${sessionId}:${activeRuntimeInstanceId}`
            : undefined;
        const handoffToken =
          capturedDigest !== undefined ? `${capturedDigest}:${capturedHandoffGen}` : undefined;
        const alreadyInjectedOnThisInstance = Boolean(
          activeHandoffInstanceKey &&
            handoffToken &&
            injectedHandoffByRuntimeInstance.get(activeHandoffInstanceKey) === handoffToken,
        );
        const shouldInjectHandoff = Boolean(
          metaRow.mode !== "group" &&
            pendingHandoffContext &&
            (!handoffFallbackOnly || !resumedOrReusedLiveNative) &&
            !alreadyInjectedOnThisInstance,
        );

        let turnIndex: number;
        let turnUserMessageSeq: number | undefined;
        let isRetryTurn = false;
        let retryCount = 0;
        let awaitingFullPromptDelivery = false;
        let wirePrompt = fullPrompt;
        if (!opts?.skipUserMessageAppend) {
          const retried =
            !reqBody.steer
              ? daemon.transcripts.prepareRetryTurn(sessionId, {
                  scopeId: freshMetaRow.scopeId,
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
            turnUserMessageSeq = retried.entry.seq;
            isRetryTurn = true;
            retryCount = retried.entry.retryCount ?? 0;
            awaitingFullPromptDelivery = retried.awaitingFullPromptDelivery;
          } else {
            turnIndex = daemon.transcripts.nextTurnIndex(sessionId);
            const appendedUser = daemon.transcripts.append(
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
              { scopeId: freshMetaRow.scopeId },
            );
            turnUserMessageSeq = appendedUser.seq;
          }
        } else {
          turnIndex = daemon.transcripts.nextTurnIndex(sessionId);
        }

        // Disable BOTH compact retry and `retryLastTurn()` whenever the active runtime has NOT yet
        // verified receipt of the current full prompt (fresh spawn, unconsumed handoff, or prior
        // zero-output auth/usage_limit failure).
        const mustSendFullPrompt =
          !resumedOrReusedLiveNative || shouldInjectHandoff || awaitingFullPromptDelivery;
        if (isRetryTurn && !mustSendFullPrompt && freshSession.nativeSessionId && retryCount >= 2) {
          wirePrompt =
            "[Retry] The previous prompt produced no response due to an interruption or provider error. Continue directly from your pending instruction above.";
        }

        if (shouldInjectHandoff && pendingHandoffContext) {
          wirePrompt = `${pendingHandoffContext}\n\n---\n${wirePrompt}`;
        }

        assertPrepNotCancelled(prepAbortController.signal);
        const abortController = new AbortController();
        const onPrepAbort = () => abortController.abort(prepAbortController.signal.reason ?? "session_cancelled");
        if (prepAbortController.signal.aborted) {
          onPrepAbort();
        } else {
          prepAbortController.signal.addEventListener("abort", onPrepAbort, { once: true });
        }
        const activeEntry: ActiveStandaloneTurn = {
          abortController,
          turnIndex,
          request: reqBody,
        };
        activeTurns.set(sessionId, activeEntry);
        daemon.invalidateActiveTurnsForSession(sessionId);
        inFlightTurnExecutions += 1;
        releasePreparing();

        const startedAt = Date.now();
        let turnToolCalls = 0;
        let turnReasoningLen = 0;
        let turnStreamedToken = false;
        // Wrap EVERYTHING after `activeTurns.set()` in `try/finally` so a SQLITE_BUSY on status write,
        // `session.updated` publish, or `beginTurn` can NEVER leak `activeTurns`, AND
        // `inFlightTurnExecutions` stays > 0 until `dispatchTurnFn` actually unwinds even after cancel!
        try {
          assertGroupMirrorLive(abortController.signal);
          if (abortController.signal.aborted) {
            return {
              ok: true,
              outcome: { status: "cancelled" as const, text: "" },
              entries: daemon.transcripts.list(sessionId),
            };
          }
          daemon.sessions.updateStatus(sessionId, "running");
          daemon.bus.publish({
            scope: freshMetaRow.scopeId,
            type: "session.updated",
            senderId: sessionId,
            payload: { session: { ...freshSession, status: "running", updatedAt: Date.now() } },
          });

          await daemon.turnRollback.beginTurn({
            sessionId,
            cwd: freshSession.cwd,
            workspaceMode: freshSession.workspaceMode,
            turnIndex,
          });
          assertGroupMirrorLive(abortController.signal);
          if (abortController.signal.aborted) {
            return {
              ok: true,
              outcome: { status: "cancelled" as const, text: "" },
              entries: daemon.transcripts.list(sessionId),
            };
          }

          const dispatchTurnFn =
            isRetryTurn && !mustSendFullPrompt && adapter.runtime.retryLastTurn
              ? adapter.runtime.retryLastTurn.bind(adapter.runtime)
              : adapter.runtime.sendTurn.bind(adapter.runtime);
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

          const initialTracked = await daemon.trackTurnRuntimeInstance(() =>
            dispatchTurnFn(
              {
                sessionId,
                prompt: wirePrompt,
                ...(staged.runtimeImages.length > 0 ? { images: staged.runtimeImages } : {}),
                ...(staged.runtimeFiles.length > 0 ? { files: staged.runtimeFiles } : {}),
                ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
                signal: abortController.signal,
              },
              onTurnEvent,
            ),
          );
          let outcome = initialTracked.value;
          if (
            initialTracked.finalInstanceId &&
            initialTracked.finalInstanceId !== activeRuntimeInstanceId
          ) {
            activeRuntimeInstanceId = initialTracked.finalInstanceId;
            activeHandoffInstanceKey = capturedDigest
              ? `${sessionId}:${activeRuntimeInstanceId}`
              : undefined;
          }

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
                  const recoveryPolicy: PermissionPolicy = isNativeUnrestricted
                    ? "full-auto"
                    : effectiveStandalonePolicy;
                  await daemon.withSessionAcquisitionScope(
                    sessionId,
                    isStandaloneStillAuthoritative,
                    () =>
                      adapter.runtime.resumeSession!({
                        sessionId,
                        nativeSessionId: latestRec.nativeSessionId!,
                        cwd: latestRec.cwd,
                        modelTarget: latestRec.modelTarget,
                        ...(!isNativeUnrestricted
                          ? { permissionPolicy: recoveryPolicy }
                          : { nativeUnrestricted: true }),
                        parentSessionId: latestRec.parentSessionId,
                        role: latestRec.role,
                      }),
                  );
                  daemon.recordSessionRuntimePolicy(sessionId, recoveryPolicy);
                  const recInst = daemon.getSessionRuntimeInstanceId(sessionId);
                  if (recInst && recInst !== activeRuntimeInstanceId) {
                    activeRuntimeInstanceId = recInst;
                    activeHandoffInstanceKey = capturedDigest
                      ? `${sessionId}:${activeRuntimeInstanceId}`
                      : undefined;
                  }
                  const recTracked = await daemon.trackTurnRuntimeInstance(() =>
                    adapter.runtime.sendTurn(
                      {
                        sessionId,
                        prompt: TRANSIENT_RECOVERY_CONTINUATION_PROMPT,
                        signal: abortController.signal,
                      },
                      onTurnEvent,
                    ),
                  );
                  outcome = recTracked.value;
                  if (
                    recTracked.finalInstanceId &&
                    recTracked.finalInstanceId !== activeRuntimeInstanceId
                  ) {
                    activeRuntimeInstanceId = recTracked.finalInstanceId;
                    activeHandoffInstanceKey = capturedDigest
                      ? `${sessionId}:${activeRuntimeInstanceId}`
                      : undefined;
                  }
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
                const contTracked = await daemon.trackTurnRuntimeInstance(() =>
                  adapter.runtime.sendTurn(
                    {
                      sessionId,
                      prompt: check.continuationPrompt!,
                      signal: abortController.signal,
                    },
                    onTurnEvent,
                  ),
                );
                if (
                  contTracked.finalInstanceId &&
                  contTracked.finalInstanceId !== activeRuntimeInstanceId
                ) {
                  activeRuntimeInstanceId = contTracked.finalInstanceId;
                  activeHandoffInstanceKey = capturedDigest
                    ? `${sessionId}:${activeRuntimeInstanceId}`
                    : undefined;
                }
                const cont = normalizeTurnOutcome(contTracked.value);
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

          if (isGroupMirrorInitial && daemon.isGroupMirrorRemovedOrRemoving(sessionId)) {
            return {
              ok: false,
              entries: [],
            };
          }

          if (abortController.signal.aborted && abortController.signal.reason === "model_switch") {
            return {
              ok: true,
              entries: daemon.transcripts.list(sessionId),
            };
          }

          outcome = normalizeTurnOutcome(outcome);

          const hadVerifiableHostReceipt =
            turnStreamedToken ||
            turnToolCalls > 0 ||
            turnReasoningLen > 0 ||
            (outcome.toolCallCount ?? 0) > 0 ||
            Boolean(outcome.lastReasoning?.trim()) ||
            Boolean(outcome.text?.trim());
          const outcomeErrKind =
            outcome.status === "failed"
              ? outcome.runtimeError?.kind ??
                outcome.errorClass ??
                (outcome.error ? classifyRuntimeError(outcome.error).kind : undefined)
              : undefined;
          const isZeroOutputCredentialFailure =
            outcome.status === "failed" &&
            !hadVerifiableHostReceipt &&
            requiresImmediateProcessTeardownAfterError(outcomeErrKind);

          if (!isGroupMirrorInitial || daemon.sessions.get(sessionId)) {
            const targetUserMsgOpts =
              turnUserMessageSeq !== undefined ? { entrySeq: turnUserMessageSeq } : undefined;
            if (isZeroOutputCredentialFailure) {
              daemon.transcripts.setUserMessageAwaitingFullPromptDelivery(
                sessionId,
                turnIndex,
                true,
                targetUserMsgOpts,
              );
            } else if (
              awaitingFullPromptDelivery &&
              (outcome.status === "completed" ||
                hadVerifiableHostReceipt ||
                (outcome.status === "failed" &&
                  !requiresImmediateProcessTeardownAfterError(outcomeErrKind)))
            ) {
              daemon.transcripts.setUserMessageAwaitingFullPromptDelivery(
                sessionId,
                turnIndex,
                false,
                targetUserMsgOpts,
              );
            }
          }

          if (
            shouldInjectHandoff &&
            activeHandoffInstanceKey &&
            handoffToken &&
            !isZeroOutputCredentialFailure &&
            (outcome.status === "completed" || hadVerifiableHostReceipt)
          ) {
            injectedHandoffByRuntimeInstance.set(activeHandoffInstanceKey, handoffToken);
          }

          if (outcome.status === "completed") {
            daemon.turnRollback.commitTurn(sessionId);
            if (metaRow.mode !== "group" && pendingHandoffContext && capturedDigest) {
              const consumed = daemon.sessions.consumePendingHandoffIfMatching(sessionId, {
                expectedDigest: capturedDigest,
                expectedGeneration: capturedHandoffGen,
                verifyRuntimeInstance: () => {
                  const currentInstanceId = daemon.getSessionRuntimeInstanceId(sessionId);
                  if (activeRuntimeInstanceId === undefined) return true;
                  return currentInstanceId === activeRuntimeInstanceId;
                },
              });
              if (consumed && activeHandoffInstanceKey) {
                injectedHandoffByRuntimeInstance.delete(activeHandoffInstanceKey);
              }
            }
            if (!isGroupMirrorInitial || daemon.sessions.get(sessionId)) {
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
                { scopeId: freshMetaRow.scopeId },
              );
            }
          } else if (outcome.status === "cancelled" || abortController.signal.aborted) {
            daemon.turnRollback.commitTurn(sessionId);
            if (!isGroupMirrorInitial || daemon.sessions.get(sessionId)) {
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
                { scopeId: freshMetaRow.scopeId },
              );
            }
          } else {
            daemon.turnRollback.commitTurn(sessionId);
            if (!isGroupMirrorInitial || daemon.sessions.get(sessionId)) {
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
                { scopeId: freshMetaRow.scopeId },
              );
            }
          }

          const latest = daemon.sessions.get(sessionId);
          if (latest) {
            daemon.bus.publish({
              scope: freshMetaRow.scopeId,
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
          if (isGroupMirrorInitial && daemon.isGroupMirrorRemovedOrRemoving(sessionId)) {
            throw err;
          }
          if (abortController.signal.aborted && abortController.signal.reason === "model_switch") {
            return {
              ok: true,
              entries: daemon.transcripts.list(sessionId),
            };
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          const classifiedErr = classifyRuntimeError(err, abortController.signal.aborted);
          try {
            if (!isGroupMirrorInitial || daemon.sessions.get(sessionId)) {
              if (
                !turnStreamedToken &&
                turnToolCalls === 0 &&
                turnReasoningLen === 0 &&
                requiresImmediateProcessTeardownAfterError(classifiedErr.kind)
              ) {
                daemon.transcripts.setUserMessageAwaitingFullPromptDelivery(
                  sessionId,
                  turnIndex,
                  true,
                  turnUserMessageSeq !== undefined ? { entrySeq: turnUserMessageSeq } : undefined,
                );
              }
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
                { scopeId: freshMetaRow.scopeId },
              );
              const failedLatest = daemon.sessions.get(sessionId);
              if (failedLatest) {
                daemon.bus.publish({
                  scope: freshMetaRow.scopeId,
                  type: "session.updated",
                  senderId: sessionId,
                  payload: { session: failedLatest },
                });
              }
            }
          } catch {
            // Preserve original error and guaranteed finally cleanup even under SQLITE_BUSY.
          }
          throw err;
        } finally {
          prepAbortController.signal.removeEventListener("abort", onPrepAbort);
          inFlightTurnExecutions = Math.max(0, inFlightTurnExecutions - 1);
          if (activeTurns.get(sessionId) === activeEntry) {
            activeTurns.delete(sessionId);
          }
        }
        });
      });
      } finally {
        unregisterPrep();
      }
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
          // Serialize raw session upserts on `session:${id}` and refuse overwriting any active
          // Bridge-owned session as well as Group mirrors and Workflow aliases.
          const rawTargetId = body.session.sessionId;
          const rawResult = await daemon.lanes.enqueue(`session:${rawTargetId}`, async () => {
            const groupGuard = daemon.isGroupMirrorManagedByLiveMember(rawTargetId);
            if (groupGuard.managed || groupGuard.removing) {
              return {
                status: 409 as const,
                code: "group_member_managed_session",
                error: `Session "${rawTargetId}" is a read-only Group native mirror; manage members from the Group room instead`,
              };
            }
            const existingRow = daemon.sessions.getWithMetadata(rawTargetId);
            if (resolveWorkflowPhysicalAlias(rawTargetId, existingRow).isPhysicalAlias) {
              return {
                status: 409 as const,
                code: "workflow_runtime_alias_managed_session",
                error: `Session "${rawTargetId}" is an internal Workflow physical runtime alias and cannot be mutated directly`,
              };
            }
            if (
              existingRow?.mode === "bridge" ||
              daemon.bridge.hasActiveTaskForSession(rawTargetId)
            ) {
              return {
                status: 409 as const,
                code: "session_ownership_changed",
                error: `Session "${rawTargetId}" is actively owned by Plexus Bridge and cannot be overwritten via raw session upsert`,
              };
            }
            daemon.sessions.upsert(body.session!, { mode: body.mode, scopeId: body.scopeId });
            daemon.bus.publish({
              scope: body.scopeId ?? rawTargetId,
              type: "session.updated",
              senderId: rawTargetId,
              payload: { session: body.session! },
            });
            return { status: 200 as const };
          });
          if (rawResult.status !== 200) {
            ctx.sendJson(rawResult.status, {
              ok: false,
              code: rawResult.code,
              error: rawResult.error,
            });
            return true;
          }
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
        if (!requireAuthorizedSession(sessionId, ctx)) return true;
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        if (!metaRow) {
          ctx.sendJson(404, { ok: false, error: `Session "${sessionId}" not found` });
          return true;
        }
        const groupGuard = daemon.isGroupMirrorManagedByLiveMember(sessionId);
        if (groupGuard.managed || groupGuard.removing) {
          ctx.sendJson(409, {
            ok: false,
            code: "group_member_managed_session",
            error: `Session "${sessionId}" is a read-only Group native mirror; rename the member from the Group room instead`,
          });
          return true;
        }
        if (resolveWorkflowPhysicalAlias(sessionId, metaRow).isPhysicalAlias) {
          ctx.sendJson(409, {
            ok: false,
            code: "workflow_runtime_alias_managed_session",
            error: `Session "${sessionId}" is an internal Workflow physical runtime alias and cannot be renamed directly`,
          });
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
        if (!requireAuthorizedSession(sourceSessionId, ctx)) return true;
        const sourceRow = daemon.sessions.getWithMetadata(sourceSessionId);
        if (!sourceRow) {
          ctx.sendJson(404, { ok: false, error: `Session "${sourceSessionId}" not found` });
          return true;
        }
        const bridgeTaskId =
          sourceRow.mode === "bridge" && typeof sourceRow.metadata.bridgeTaskId === "string"
            ? sourceRow.metadata.bridgeTaskId.trim()
            : "";
        if (bridgeTaskId) {
          const requestCtx = daemon.resolveBridgeRequestContext(ctx.req, ctx.url);
          const forked = await daemon.bridge.fork(
            bridgeTaskId,
            {
              ...(parsed.title ? { role: parsed.title } : {}),
              ...(parsed.model ? { model: parsed.model } : {}),
              ...(parsed.upToTurnIndex !== undefined ? { upToTurn: parsed.upToTurnIndex } : {}),
              ...(parsed.upToSeq !== undefined ? { upToSeq: parsed.upToSeq } : {}),
            },
            requestCtx,
          );
          const forkedSession = daemon.sessions.get(forked.task.sessionId);
          ctx.sendJson(201, {
            ok: true,
            session: forkedSession,
            entries: daemon.transcripts.list(forked.task.sessionId),
            task: forked.task,
            forkMode: forked.forkMode,
            bridgeDelegated: true,
          });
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

        const branchResult = await daemon.lanes.enqueue(`session:${sourceSessionId}`, async () => {
          if (!requireAuthorizedSession(sourceSessionId, ctx)) {
            return { authorized: false as const };
          }
          const laneSourceRow = daemon.sessions.getWithMetadata(sourceSessionId);
          if (!laneSourceRow) {
            return { notFound: true as const };
          }
          if (laneSourceRow.mode === "bridge") {
            throw Object.assign(
              new Error(`Session "${sourceSessionId}" changed ownership to Bridge during branch`),
              { status: 409, code: "session_ownership_changed" },
            );
          }
          const now = Date.now();
          const newSessionId = `sess_branch_${randomUUID().slice(0, 10)}`;
          const sourceTitle = laneSourceRow.session.role?.trim() || laneSourceRow.session.harnessId;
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
            laneSourceRow.session,
            copiedEntries,
            nextTarget,
            "manual",
          );
          return {
            authorized: true as const,
            laneSourceRow,
            now,
            newSessionId,
            sourceTitle,
            newRole,
            pendingHandoffContext,
          };
        });
        if ("authorized" in branchResult && branchResult.authorized === false) return true;
        if ("notFound" in branchResult) {
          ctx.sendJson(404, { ok: false, error: `Session "${sourceSessionId}" not found` });
          return true;
        }
        const {
          laneSourceRow,
          now,
          newSessionId,
          sourceTitle,
          newRole,
          pendingHandoffContext,
        } = branchResult;

        let nativeForkedRecord: SessionRecord | undefined;
        const canTryNativeFork =
          nextHarnessId === laneSourceRow.session.harnessId &&
          parsed.upToTurnIndex === undefined &&
          parsed.upToSeq === undefined &&
          Boolean(laneSourceRow.session.nativeSessionId);
        if (canTryNativeFork) {
          const adapter = daemon.getAdapterForSession(sourceSessionId, nextHarnessId);
          if (adapter?.runtime.forkSession) {
            try {
              nativeForkedRecord = await adapter.runtime.forkSession({
                sourceSessionId,
                sourceNativeSessionId: laneSourceRow.session.nativeSessionId!,
                newSessionId,
                cwd: laneSourceRow.session.cwd,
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
          cwd: laneSourceRow.session.cwd,
          workspaceMode: laneSourceRow.session.workspaceMode,
          status: "idle",
          parentSessionId: sourceSessionId,
          role: newRole,
          createdAt: now,
          updatedAt: now,
        };
        daemon.db.transaction(() => {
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
            },
          });
          if (pendingHandoffContext) {
            daemon.sessions.setPendingHandoffAtomic(newSessionId, {
              context: pendingHandoffContext,
              fallbackOnly: Boolean(nativeForkedRecord),
              updatedAt: now,
            });
          }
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
        const errObj = err as { status?: number; code?: string };
        const status =
          err instanceof ModelSwitchValidationError
            ? err.status
            : typeof errObj?.status === "number"
              ? errObj.status
              : 400;
        ctx.sendJson(status, {
          ok: false,
          ...(typeof errObj?.code === "string" ? { code: errObj.code } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }

    const duplicateSessionMatch = /^\/api\/sessions\/([^/]+)\/duplicate$/.exec(ctx.pathname);
    if (duplicateSessionMatch && ctx.method === "POST") {
      const sourceSessionId = decodeURIComponent(duplicateSessionMatch[1]!);
      if (!requireAuthorizedSession(sourceSessionId, ctx)) return true;
      try {
        const parsed = SessionDuplicateRequestSchema.parse(await ctx.readJsonBody());
        // Serialize duplicate authorization + transcript read on `session:${sourceSessionId}` lane
        // so concurrent Bridge attachment can NEVER leak post-attach transcripts!
        const dupOutcome = await daemon.lanes.enqueue(`session:${sourceSessionId}`, async () => {
          if (!requireAuthorizedSession(sourceSessionId, ctx)) {
            return { kind: "unauthorized" as const };
          }
          const sourceRow = daemon.sessions.getWithMetadata(sourceSessionId);
          if (!sourceRow) {
            return { kind: "not_found" as const };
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
          daemon.db.transaction(() => {
            daemon.sessions.upsert(newRecord, {
              mode: "session",
              scopeId: `session:${newSessionId}`,
              metadata: {
                plexusOwnedNativeSession: true,
                duplicatedFromSessionId: sourceSessionId,
              },
            });
            if (pendingHandoffContext) {
              daemon.sessions.setPendingHandoffAtomic(newSessionId, {
                context: pendingHandoffContext,
                fallbackOnly: false,
                updatedAt: now,
              });
            }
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
          return {
            kind: "ok" as const,
            newRecord,
            entries: daemon.transcripts.list(newSessionId),
          };
        });
        if (dupOutcome.kind === "unauthorized") return true;
        if (dupOutcome.kind === "not_found") {
          ctx.sendJson(404, { ok: false, error: `Session "${sourceSessionId}" not found` });
          return true;
        }
        ctx.sendJson(201, {
          ok: true,
          session: dupOutcome.newRecord,
          entries: dupOutcome.entries,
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
      // never observes idle=0 while a turn request body is still streaming.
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
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        const bridgeTaskId =
          metaRow?.mode === "bridge" && typeof metaRow.metadata.bridgeTaskId === "string"
            ? metaRow.metadata.bridgeTaskId.trim()
            : "";
        if (bridgeTaskId) {
          // Retain `routePreparingHeld` until `daemon.bridge.send()` completes admission or rejects
          // (released in `finally`) so `/api/shutdown?ifIdle=1` never sees idle=0 mid-admission.
          const requestCtx = daemon.resolveBridgeRequestContext(ctx.req, ctx.url);
          const sendRes = await daemon.bridge.send(
            bridgeTaskId,
            {
              prompt: parsed.prompt,
              ...(parsed.images && parsed.images.length > 0 ? { images: parsed.images } : {}),
              ...(parsed.files && parsed.files.length > 0 ? { files: parsed.files } : {}),
              ...(parsed.skills && parsed.skills.length > 0 ? { skills: parsed.skills } : {}),
              now: Boolean(parsed.steer),
            },
            requestCtx,
          );
          ctx.sendJson(200, {
            ok: true,
            session: daemon.sessions.get(sessionId),
            entries: daemon.transcripts.list(sessionId),
            task: sendRes.task,
            delivery: sendRes.delivery,
            bridgeDelegated: true,
          });
          return true;
        }
        const res = await runTurnOnSession(sessionId, parsed, {
          onPreparingAcquired: releaseRoutePreparing,
        });
        ctx.sendJson(200, res);
      } catch (err) {
        if (err instanceof BridgeError) {
          ctx.sendJson(err.status, {
            ok: false,
            ...(err.code ? { code: err.code } : {}),
            ...(err.details ? { ...err.details, details: err.details } : {}),
            error: err.message,
          });
          return true;
        }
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
        const bridgeTaskId =
          metaRow.mode === "bridge" && typeof metaRow.metadata.bridgeTaskId === "string"
            ? metaRow.metadata.bridgeTaskId.trim()
            : "";
        if (bridgeTaskId) {
          const requestCtx = daemon.resolveBridgeRequestContext(ctx.req, ctx.url);
          const stopRes = await daemon.bridge.stop(bridgeTaskId, { cascade: true }, requestCtx);
          ctx.sendJson(200, {
            ok: true,
            ...stopRes,
            session: daemon.sessions.get(sessionId),
            bridgeDelegated: true,
          });
          return true;
        }
        if (metaRow.mode === "workflow") {
          const alias = resolveWorkflowPhysicalAlias(sessionId, metaRow);
          const actorCanceller = daemon.getWorkflowActorCanceller();
          if (alias.isPhysicalAlias) {
            const logical = alias.logicalRow;
            const runId = logical?.session.parentSessionId;
            const siteId =
              typeof logical?.metadata.actorSiteId === "string"
                ? logical.metadata.actorSiteId
                : undefined;
            const ordinal =
              typeof logical?.metadata.actorOrdinal === "number"
                ? logical.metadata.actorOrdinal
                : undefined;
            if (!alias.isActiveAlias || !logical || !runId || !siteId || ordinal === undefined || !actorCanceller) {
              ctx.sendJson(409, {
                ok: false,
                code: "stale_workflow_runtime_alias",
                error: `Workflow physical runtime alias "${sessionId}" is stale or no longer active`,
              });
              return true;
            }
            const res = await actorCanceller(runId, siteId, ordinal);
            if (res.ok === false || res.handled !== true) {
              ctx.sendJson(409, {
                ok: false,
                code: "stale_workflow_runtime_alias",
                error: `Workflow run "${runId}" is not active for physical runtime alias "${sessionId}"`,
              });
              return true;
            }
            ctx.sendJson(200, {
              ok: true,
              ...res,
              session: daemon.sessions.get(alias.logicalSessionId!),
              logicalSessionId: alias.logicalSessionId,
              workflowActorSynced: true,
            });
            return true;
          }
          const runId = metaRow.session.parentSessionId;
          const siteId =
            typeof metaRow.metadata.actorSiteId === "string"
              ? metaRow.metadata.actorSiteId
              : undefined;
          const ordinal =
            typeof metaRow.metadata.actorOrdinal === "number"
              ? metaRow.metadata.actorOrdinal
              : undefined;
          if (runId && siteId && ordinal !== undefined && actorCanceller) {
            const res = await actorCanceller(runId, siteId, ordinal);
            if (res.ok !== false && res.handled === true) {
              ctx.sendJson(200, {
                ok: true,
                ...res,
                session: daemon.sessions.get(sessionId),
                workflowActorSynced: true,
              });
              return true;
            }
          }
          // Inactive/stale Workflow logical session MUST return 409 rather than falling through
          // to generic Standalone cancellation.
          ctx.sendJson(409, {
            ok: false,
            code: "workflow_run_not_active",
            error: `Workflow run "${runId ?? "unknown"}" is not active for workflow session "${sessionId}"`,
          });
          return true;
        }
        // Synchronously abort BOTH active `/turn` runs AND `/wake` prep controllers, fence
        // turn seq, and snapshot the active instance before awaiting adapter cancellation.
        daemon.cancelSessionActivity(sessionId);
        const inflight = activeTurns.get(sessionId);
        if (inflight) {
          inflight.abortController.abort("cancelled");
          activeTurns.delete(sessionId);
        }
        const cancelTurnSeq = daemon.invalidateActiveTurnsForSession(sessionId);
        const expectedCancelInstanceId = daemon.getSessionRuntimeInstanceId(sessionId);
        await daemon.withSessionAdapter(sessionId, metaRow.session.harnessId, async (adapter) => {
          const liveCancelMeta = daemon.sessions.getWithMetadata(sessionId);
          if (!liveCancelMeta || liveCancelMeta.mode === "bridge") {
            return;
          }
          if (adapter) {
            await daemon
              .cancelSessionIfInstanceMatches(
                sessionId,
                adapter,
                expectedCancelInstanceId,
                () => daemon.getLatestTurnSeq(sessionId) === cancelTurnSeq,
              )
              .catch(() => {});
          }
        });
        // Re-check row existence & ownership AFTER async cancelSession!
        const postCancelMeta = daemon.sessions.getWithMetadata(sessionId);
        if (!postCancelMeta) {
          ctx.sendJson(200, { ok: true, deleted: true, sessionId });
          return true;
        }
        if (postCancelMeta.mode === "bridge") {
          ctx.sendJson(409, {
            ok: false,
            code: "session_ownership_changed",
            error: `Session "${sessionId}" changed ownership to Bridge during cancel`,
          });
          return true;
        }
        const supersededBySuccessor =
          daemon.getLatestTurnSeq(sessionId) !== cancelTurnSeq ||
          activeTurns.has(sessionId) ||
          daemon.hasActiveSessionPrepController(sessionId);
        if (!supersededBySuccessor) {
          daemon.sessions.updateStatus(sessionId, "cancelled");
        }
        const updated = daemon.sessions.get(sessionId);
        if (updated && !supersededBySuccessor) {
          daemon.bus.publish({
            scope: metaRow.scopeId,
            type: "session.updated",
            senderId: sessionId,
            payload: { session: updated },
          });
        }
        ctx.sendJson(200, { ok: true, ...(updated ? { session: updated } : { sessionId }) });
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
        if (!requireAuthorizedSession(sessionId, ctx)) return true;
        const groupGuard = daemon.isGroupMirrorManagedByLiveMember(sessionId);
        const metaRow = daemon.sessions.getWithMetadata(sessionId);
        if (groupGuard.managed || groupGuard.removing || metaRow?.mode === "group") {
          ctx.sendJson(409, {
            ok: false,
            code: "group_member_managed_session",
            error: `Session "${sessionId}" is a read-only Group native mirror; switch models in the native host or manage members from the Group room instead`,
          });
          return true;
        }
        const bridgeTaskId =
          metaRow?.mode === "bridge" && typeof metaRow.metadata.bridgeTaskId === "string"
            ? metaRow.metadata.bridgeTaskId.trim()
            : "";
        if (bridgeTaskId) {
          try {
            const requestCtx = daemon.resolveBridgeRequestContext(ctx.req, ctx.url);
            const switchRes = await daemon.bridge.switchAgent(
              bridgeTaskId,
              { model: body.target, summarize: true },
              requestCtx,
            );
            ctx.sendJson(200, {
              ok: true,
              session: daemon.sessions.get(sessionId),
              task: switchRes.task,
              previousModel: switchRes.previousModel,
              canonicalModel: switchRes.canonicalModel,
              handoffPrepared: switchRes.handoffPrepared,
              bridgeDelegated: true,
            });
          } catch (switchErr) {
            if (switchErr instanceof BridgeError) {
              ctx.sendJson(switchErr.status, {
                ok: false,
                ...(switchErr.code ? { code: switchErr.code } : {}),
                error: switchErr.message,
              });
              return true;
            }
            throw switchErr;
          }
          return true;
        }
        const alias = resolveWorkflowPhysicalAlias(sessionId, metaRow);
        const actorSwitcher = daemon.getWorkflowActorModelSwitcher();
        if (alias.isPhysicalAlias) {
          const logical = alias.logicalRow;
          const logicalSiteId =
            typeof logical?.metadata?.actorSiteId === "string"
              ? logical.metadata.actorSiteId
              : undefined;
          const logicalOrdinal =
            typeof logical?.metadata?.actorOrdinal === "number"
              ? logical.metadata.actorOrdinal
              : undefined;
          if (
            !alias.isActiveAlias ||
            !logical?.session.parentSessionId ||
            !logicalSiteId ||
            logicalOrdinal === undefined ||
            !actorSwitcher
          ) {
            ctx.sendJson(409, {
              ok: false,
              code: "stale_workflow_runtime_alias",
              error: `Workflow physical runtime alias "${sessionId}" is stale or no longer active`,
            });
            return true;
          }
          const res = await actorSwitcher(
            logical.session.parentSessionId,
            logicalSiteId,
            logicalOrdinal,
            body.target,
          );
          const restartedTurn = Boolean(res.restartedActiveAsk);
          ctx.sendJson(200, {
            ok: true,
            ...res,
            session: daemon.sessions.get(alias.logicalSessionId!),
            logicalSessionId: alias.logicalSessionId,
            restartedTurn,
            workflowActorSynced: true,
          });
          return true;
        }
        const actorSiteId =
          typeof metaRow?.metadata?.actorSiteId === "string"
            ? metaRow.metadata.actorSiteId
            : undefined;
        const actorOrdinal =
          typeof metaRow?.metadata?.actorOrdinal === "number"
            ? metaRow.metadata.actorOrdinal
            : undefined;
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
        const code = err instanceof ModelSwitchValidationError ? err.code : undefined;
        ctx.sendJson(status, {
          ok: false,
          ...(code ? { code } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }

    const sessionWakeMatch = /^\/api\/sessions\/([^/]+)\/wake$/.exec(ctx.pathname);
    if (sessionWakeMatch && ctx.method === "POST") {
      const id = decodeURIComponent(sessionWakeMatch[1]!);
      if (!requireAuthorizedSession(id, ctx)) return true;
      const initialWakeMetaRow = daemon.sessions.getWithMetadata(id);
      if (resolveWorkflowPhysicalAlias(id, initialWakeMetaRow).isPhysicalAlias) {
        ctx.sendJson(409, {
          ok: false,
          code: "workflow_runtime_alias_managed_session",
          error: `Session "${id}" is an internal Workflow physical runtime alias and cannot be woken directly`,
        });
        return true;
      }
      preparingTurnCount += 1;
      try {
        const body = await ctx.readJsonBody<{ prompt?: string }>();
        // Re-check live authorization & ownership strictly AFTER awaiting request body!
        if (!requireAuthorizedSession(id, ctx)) return true;
        const wakeMetaRow = daemon.sessions.getWithMetadata(id);
        if (resolveWorkflowPhysicalAlias(id, wakeMetaRow).isPhysicalAlias) {
          ctx.sendJson(409, {
            ok: false,
            code: "workflow_runtime_alias_managed_session",
            error: `Session "${id}" is an internal Workflow physical runtime alias and cannot be woken directly`,
          });
          return true;
        }
        const promptText = String(body.prompt ?? "").trim();
        if (!promptText) {
          ctx.sendJson(400, { error: "Wake prompt is required" });
          return true;
        }
        const wakeBridgeTaskId =
          wakeMetaRow?.mode === "bridge" && typeof wakeMetaRow.metadata.bridgeTaskId === "string"
            ? wakeMetaRow.metadata.bridgeTaskId.trim()
            : "";
        if (wakeBridgeTaskId) {
          const requestCtx = daemon.resolveBridgeRequestContext(ctx.req, ctx.url);
          const sendRes = await daemon.bridge.send(
            wakeBridgeTaskId,
            { prompt: promptText, now: false },
            requestCtx,
            { redactBusPayload: true },
          );
          ctx.sendJson(200, {
            ok: true,
            sessionId: id,
            task: sendRes.task,
            delivery: sendRes.delivery,
            bridgeDelegated: true,
          });
          return true;
        }
        const laneWakeOutcome = await daemon.lanes.enqueue(`session:${id}`, async () => {
          if (!requireAuthorizedSession(id, ctx)) {
            return { kind: "unauthorized" as const };
          }
          const laneMeta = daemon.sessions.getWithMetadata(id);
          if (laneMeta?.mode === "bridge") {
            throw Object.assign(
              new Error(`Session "${id}" is now owned by Plexus Bridge; wake through Bridge instead`),
              { status: 409, code: "session_ownership_changed" },
            );
          }
          const ok = await daemon.wakeSessionInLane(id, promptText);
          return { kind: "done" as const, ok };
        });
        if (laneWakeOutcome.kind === "unauthorized") return true;
        ctx.sendJson(laneWakeOutcome.ok ? 200 : 404, { ok: laneWakeOutcome.ok, sessionId: id });
      } catch (err) {
        const errObj = err as { status?: number; code?: string };
        const status = typeof errObj?.status === "number" ? errObj.status : 400;
        ctx.sendJson(status, {
          ok: false,
          ...(typeof errObj?.code === "string" ? { code: errObj.code } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        preparingTurnCount = Math.max(0, preparingTurnCount - 1);
      }
      return true;
    }

    const handoffMatch = /^\/api\/sessions\/([^/]+)\/handoff$/.exec(ctx.pathname);
    if (handoffMatch && ctx.method === "POST") {
      const sessionId = decodeURIComponent(handoffMatch[1]!);
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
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
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
      const rec = daemon.sessions.get(sessionId);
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
      if (!requireAuthorizedSession(sessionId, ctx)) return true;
      const latestRec = daemon.sessions.get(sessionId);
      if (!latestRec) {
        ctx.sendJson(404, { error: `Unknown session ${sessionId}` });
        return true;
      }
      const harnessProfile = daemon.harnesses.get(latestRec.harnessId);
      let plan;
      try {
        plan = buildNativeSessionOpenPlan(latestRec, harnessProfile);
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
      const groupGuard = daemon.isGroupMirrorManagedByLiveMember(sessionId);
      if (groupGuard.managed || groupGuard.removing) {
        ctx.sendJson(409, {
          ok: false,
          code: "group_member_managed_session",
          error: `Session "${sessionId}" is a read-only Group native mirror; remove the member from the Group room instead`,
        });
        return true;
      }
      const deleteAlias = resolveWorkflowPhysicalAlias(sessionId, metaRow);
      if (deleteAlias.isPhysicalAlias) {
        const ownerRunId =
          deleteAlias.logicalRow?.session.parentSessionId ?? metaRow.session.parentSessionId;
        const ownerRun = ownerRunId ? daemon.journal.getRun(ownerRunId) : undefined;
        const runActive =
          deleteAlias.isActiveAlias ||
          Boolean(
            ownerRun &&
              ownerRun.status !== "completed" &&
              ownerRun.status !== "errored",
          );
        if (runActive) {
          ctx.sendJson(409, {
            ok: false,
            code: "workflow_runtime_alias_managed_session",
            error: `Session "${sessionId}" is an active Workflow physical runtime alias and cannot be deleted while the workflow run is active`,
          });
          return true;
        }
      }

      cancellingTurnCount += 1;
      try {
        if (metaRow.mode !== "bridge") {
          const active = activeTurns.get(sessionId);
          if (active) {
            active.abortController.abort();
            activeTurns.delete(sessionId);
          }
        }
        const delOutcome = await daemon.lanes.enqueue(`session:${sessionId}`, async () => {
          if (!requireAuthorizedSession(sessionId, ctx)) {
            return { kind: "unauthorized" as const };
          }
          const laneMeta = daemon.sessions.getWithMetadata(sessionId);
          if (!laneMeta) {
            return { kind: "not_found" as const };
          }
          if (metaRow.mode !== "bridge" && laneMeta.mode === "bridge") {
            throw Object.assign(
              new Error(`Session "${sessionId}" changed ownership to Bridge during delete`),
              { status: 409, code: "session_ownership_changed" },
            );
          }
          const laneGroupGuard = daemon.isGroupMirrorManagedByLiveMember(sessionId);
          if (laneGroupGuard.managed || laneGroupGuard.removing) {
            throw Object.assign(
              new Error(`Session "${sessionId}" is a read-only Group native mirror; remove the member from the Group room instead`),
              { status: 409, code: "group_member_managed_session" },
            );
          }
          // Acquire native writer lease(s) BEFORE the delete tx commits so concurrent attach/addMember
          // cannot bind the same native session while the old runtime is terminating.
          const leaseTargets: Array<{ harnessId: string; nativeSessionId: string }> = [];
          if (laneMeta.session.nativeSessionId?.trim()) {
            leaseTargets.push({
              harnessId: laneMeta.session.harnessId,
              nativeSessionId: laneMeta.session.nativeSessionId.trim(),
            });
          }
          const bridgeNativeTarget = daemon.bridge.getNativeWriterTargetForSession(sessionId);
          if (bridgeNativeTarget) {
            leaseTargets.push(bridgeNativeTarget);
          }
          const teardownLeases = daemon.beginNativeWriterTeardownLeases(
            "delete",
            sessionId,
            leaseTargets,
          );
          let deleteTxCommitted = false;
          let runtimeExitConfirmed = false;
          try {
            // Phase 1: Single atomic SQLite transaction across Bridge, interactions, transcripts,
            // and session row so any DELETE failure (e.g. meta rollback) leaves zero partial deletion.
            const txResult = daemon.db.transaction(() => {
              const bridgeDeleted = daemon.bridge.deleteTaskBySessionInTx(sessionId);
              daemon.interactions.cancelBySession(sessionId);
              daemon.transcripts.deleteBySession(sessionId);
              const deleted = daemon.sessions.delete(sessionId);
              return { bridgeDeleted, deleted };
            });

            // Immediately post-commit (before any await): bump delete epoch to reject late Standalone steers,
            // abort live activity, disarm in-memory bridge state, and revoke session gateway tokens.
            deleteTxCommitted = true;
            daemon.bumpSessionDeleteEpoch(sessionId);
            daemon.cancelSessionActivity(sessionId);
            if (txResult.bridgeDeleted) {
              daemon.bridge.disarmDeletedTaskInMemory(txResult.bridgeDeleted);
            }
            daemon.gateway.revokeSessionById(sessionId);

            // Phase 2: Runtime termination (fail-closed positive exit confirmation keeps teardown leases
            // quarantined on any throw or unconfirmed stateful exit).
            const retired = await daemon.retireSessionRuntimeForDeletion(
              sessionId,
              laneMeta.session.harnessId,
            );
            runtimeExitConfirmed = retired.confirmedExited;

            if (txResult.bridgeDeleted) {
              await daemon.bridge.cleanupDeletedTaskPostCommit(txResult.bridgeDeleted);
            }

            // Strictly only delete isolated native session artifacts & runtime patches owned by Plexus;
            // NEVER touch user native sessions.
            if (laneMeta.metadata.plexusOwnedNativeSession === true) {
              cleanupPlexusOwnedNativeSessionArtifacts({
                harnessId: laneMeta.session.harnessId,
                nativeSessionId: laneMeta.session.nativeSessionId,
                sessionId,
                plexusOwnedNativeSession: true,
                harnessStateDir: daemon.paths.harnessStateDir,
                strictIsolatedOnly: true,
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

            daemon.bus.publish({
              scope: laneMeta.scopeId || `session:${sessionId}`,
              type: "session.deleted",
              senderId: sessionId,
              payload: { sessionId },
            });
            return { kind: "ok" as const, deleted: txResult.deleted };
          } finally {
            teardownLeases.releaseIfSafe({
              ownershipRemoved: deleteTxCommitted,
              confirmedExited: runtimeExitConfirmed,
            });
          }
        });
        if (delOutcome.kind === "unauthorized") return true;
        if (delOutcome.kind === "not_found") {
          ctx.sendJson(404, { ok: false, error: `Session "${sessionId}" not found` });
          return true;
        }
        ctx.sendJson(200, { ok: true, deleted: delOutcome.deleted, sessionId });
        return true;
      } catch (err) {
        const errObj = err as { status?: number; code?: string };
        const status = typeof errObj?.status === "number" ? errObj.status : 500;
        ctx.sendJson(status, {
          ok: false,
          ...(typeof errObj?.code === "string" ? { code: errObj.code } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      } finally {
        cancellingTurnCount = Math.max(0, cancellingTurnCount - 1);
      }
    }

    return false;
  });
}
