import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { HarnessAdapter, ModelTarget, SessionRecord } from "@plexus/protocol";
import type { EventBus } from "../bus/event-bus.js";
import type { InteractionStore } from "../bus/interactions.js";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { SessionRegistryStore } from "../daemon/session-store.js";
import type { SessionTranscriptStore } from "../daemon/session-transcript-store.js";
import {
  resolveOwningAdapterAndTarget,
  type PlexusWorkflowDriver,
} from "../modes/workflow/driver.js";
import type { SqliteJournalStore } from "../storage/sqlite-journal-store.js";
import type { RollbackTurnResult, TurnRollbackManager } from "../workspace/turn-rollback.js";

const STRICT_NATIVE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

function isConfinedPath(rootDir: string, candidatePath: string): boolean {
  const root = resolve(rootDir);
  const abs = resolve(candidatePath);
  const rel = relative(root, abs);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function pruneProjCacheArtifacts(storagesDir: string, nativeId: string): void {
  const perSessionDir = join(storagesDir, "session_projcache", "sessions");
  if (existsSync(perSessionDir)) {
    for (const fileName of [`${nativeId}.json`, `session-${nativeId}.json`]) {
      const candidate = join(perSessionDir, fileName);
      if (isConfinedPath(perSessionDir, candidate) && existsSync(candidate)) {
        try {
          unlinkSync(candidate);
        } catch {
          // Ignore already removed cache file.
        }
      }
    }
  }

  const cachePath = join(storagesDir, "session_projcache.json");
  if (!existsSync(cachePath)) return;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;
    let changed = false;
    const tables = obj.tables;
    if (tables && typeof tables === "object" && !Array.isArray(tables)) {
      const sessions = (tables as Record<string, unknown>).sessions;
      if (sessions && typeof sessions === "object" && !Array.isArray(sessions)) {
        const sessMap = sessions as Record<string, unknown>;
        for (const key of [nativeId, `session-${nativeId}`]) {
          if (Object.prototype.hasOwnProperty.call(sessMap, key)) {
            delete sessMap[key];
            changed = true;
          }
        }
      }
    }
    for (const key of [nativeId, `session-${nativeId}`]) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        delete obj[key];
        changed = true;
      }
    }
    if (changed) {
      writeFileSync(cachePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
    }
  } catch {
    // Never corrupt project cache on transient read/parse failure.
  }
}

/**
 * Deletes Plexus-owned native harness session files and `<nativeId>/` session directories
 * strictly inside validated harness directories when `plexusOwnedNativeSession === true`.
 * Never removes user-owned sessions.
 */
export function cleanupPlexusOwnedNativeSessionArtifacts(opts: {
  harnessId: string;
  nativeSessionId?: string;
  plexusOwnedNativeSession?: boolean;
  harnessStateDir?: string;
  userHomeDir?: string;
}): string[] {
  const removed: string[] = [];
  if (opts.plexusOwnedNativeSession !== true) return removed;
  const nativeId = opts.nativeSessionId?.trim();
  if (!nativeId || !STRICT_NATIVE_ID_RE.test(nativeId)) return removed;

  const userHome =
    opts.userHomeDir?.trim() ||
    process.env.USERPROFILE?.trim() ||
    process.env.HOME?.trim() ||
    homedir();
  const safeHarnessId = opts.harnessId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-");
  const candidateRoots: string[] = [];
  if (opts.harnessStateDir?.trim()) {
    const stateRoot = resolve(opts.harnessStateDir);
    candidateRoots.push(
      join(stateRoot, safeHarnessId, "sessions"),
      join(stateRoot, safeHarnessId, "projects"),
      join(stateRoot, safeHarnessId, "gemini", "antigravity-plexus", "brain"),
      join(stateRoot, safeHarnessId),
    );
  }
  candidateRoots.push(
    join(userHome, `.${opts.harnessId}`, "sessions"),
    join(userHome, ".dsh", "sessions"),
  );

  const expectedFileNames = new Set([
    nativeId,
    `${nativeId}.json`,
    `${nativeId}.jsonl`,
    `${nativeId}.jsonl.zstd`,
  ]);
  const visitedRoots = new Set<string>();

  for (const rootDir of candidateRoots) {
    const normRoot = resolve(rootDir);
    if (visitedRoots.has(normRoot) || !existsSync(normRoot)) continue;
    visitedRoots.add(normRoot);

    const queue: Array<{ dir: string; depth: number }> = [{ dir: normRoot, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
      try {
        entries = readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const fullPath = join(current.dir, entry.name);
        if (!isConfinedPath(normRoot, fullPath)) continue;
        if (entry.isDirectory() && entry.name === nativeId) {
          try {
            rmSync(fullPath, { recursive: true, force: true });
            removed.push(fullPath);
          } catch {
            // Ignore already removed directory cleanly.
          }
          continue;
        }
        if (entry.isFile() && expectedFileNames.has(entry.name)) {
          try {
            if (statSync(fullPath).isFile()) {
              unlinkSync(fullPath);
              removed.push(fullPath);
            }
          } catch {
            // Ignore already removed file cleanly.
          }
        } else if (entry.isDirectory() && current.depth < 3) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    }
  }

  if (opts.harnessStateDir?.trim()) {
    pruneProjCacheArtifacts(
      join(resolve(opts.harnessStateDir), safeHarnessId, "storages"),
      nativeId,
    );
  }
  if (opts.harnessId.trim().toLowerCase() === "dsh") {
    pruneProjCacheArtifacts(join(userHome, ".dsh", "storages"), nativeId);
  }

  return removed;
}

export interface ModelSwitchServiceDeps {
  listAdapters: () => readonly HarnessAdapter[];
  providers: ProviderRegistryStore;
  sessions: SessionRegistryStore;
  transcripts: SessionTranscriptStore;
  journal: SqliteJournalStore;
  turnRollback: TurnRollbackManager;
  interactions: InteractionStore;
  bus: EventBus;
  harnessStateDir?: string;
}

export interface SwitchSessionModelInput {
  sessionId: string;
  targetModel: string;
  abortActiveTurn?: () => Promise<void> | void;
  userHomeDir?: string;
}

export interface SwitchSessionModelResult {
  session: SessionRecord;
  previousModel: string;
  canonicalModel: string;
  wasRunning: boolean;
  rollback: RollbackTurnResult;
  removedNativeFiles: string[];
  prunedTranscriptRows: number;
}

export interface SwitchWorkflowActorModelInput {
  runId: string;
  siteId: string;
  ordinal: number;
  targetModel: string;
  activeDriver?: PlexusWorkflowDriver;
  userHomeDir?: string;
}

export interface SwitchWorkflowActorModelResult {
  runId: string;
  siteId: string;
  ordinal: number;
  canonicalModel: string;
  restartedActiveAsk: boolean;
  sessionId?: string;
  rollback?: RollbackTurnResult;
}

export class ModelSwitchValidationError extends Error {
  readonly status: 400 | 404;

  constructor(status: 400 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Coordinates 4-layer zero-garbage model & runtime switching for standalone interactive
 * sessions and active/idle workflow actor nodes.
 */
export class ModelSwitchService {
  constructor(private readonly deps: ModelSwitchServiceDeps) {}

  async resolveTargetModel(targetModel: string): Promise<{
    adapter: HarnessAdapter;
    target: ModelTarget;
    canonicalModel: string;
  }> {
    const trimmed = targetModel.trim();
    if (!trimmed) {
      throw new ModelSwitchValidationError(400, "Target model is required");
    }
    try {
      return await resolveOwningAdapterAndTarget({
        candidateModel: trimmed,
        adapters: this.deps.listAdapters(),
        providers: this.deps.providers,
      });
    } catch (err) {
      throw new ModelSwitchValidationError(
        400,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * 4-layer zero-garbage switch for an interactive session:
   * 1) Validate target before mutating any state.
   * 2) Abort active turn/adapter + cancel pending interactions for this session.
   * 3) Rollback in-flight workspace writes & prune incomplete turn transcript rows.
   * 4) Remove strictly Plexus-owned native session files, clear native_session_id,
   *    persist new harness/model, and emit system_notice + session.updated.
   */
  async switchSessionModel(input: SwitchSessionModelInput): Promise<SwitchSessionModelResult> {
    const resolved = await this.resolveTargetModel(input.targetModel);
    const metaRow = this.deps.sessions.getWithMetadata(input.sessionId);
    if (!metaRow) {
      throw new ModelSwitchValidationError(404, `Unknown session "${input.sessionId}"`);
    }

    const prevSession = metaRow.session;
    const previousModel = `${prevSession.harnessId}:${prevSession.modelTarget.providerId}/${prevSession.modelTarget.modelId}`;
    const wasRunning = prevSession.status === "running";

    // Layer 1: Abort active controller, terminate adapter runtime & cancel pending interactions.
    if (input.abortActiveTurn) {
      await Promise.resolve(input.abortActiveTurn()).catch(() => {});
    }
    const adapters = this.deps.listAdapters();
    const oldAdapter = adapters.find((a) => a.runtime.harnessId === prevSession.harnessId);
    if (oldAdapter) {
      await oldAdapter.runtime.cancelSession(prevSession.sessionId).catch(() => {});
      if (oldAdapter.runtime.terminateSession) {
        await Promise.resolve(oldAdapter.runtime.terminateSession(prevSession.sessionId)).catch(
          () => {},
        );
      }
    }

    const pendingInteractions = this.deps.interactions.list({
      sessionId: prevSession.sessionId,
      statuses: ["pending", "escalated"],
    });
    for (const inter of pendingInteractions) {
      try {
        this.deps.interactions.respond(
          inter.interactionId,
          { outcome: "cancelled", reason: "Model/runtime switched" },
          "system",
        );
      } catch {
        // Ignore race if interaction already resolved.
      }
    }

    // Layer 2: Roll back touched files & prune incomplete in-flight turn transcript rows.
    const rollback = await this.deps.turnRollback.rollbackTurn(prevSession.sessionId);
    let prunedTranscriptRows = 0;
    if (wasRunning) {
      const existingEntries = this.deps.transcripts.list(prevSession.sessionId);
      const lastEntry = existingEntries[existingEntries.length - 1];
      if (lastEntry?.turnIndex !== undefined) {
        const hasCompletedStatus = existingEntries.some(
          (e) =>
            e.turnIndex === lastEntry.turnIndex &&
            e.kind === "turn_status" &&
            e.status === "completed",
        );
        if (!hasCompletedStatus) {
          prunedTranscriptRows = this.deps.transcripts.deleteByTurn(
            prevSession.sessionId,
            lastEntry.turnIndex,
          );
        }
      }
    }

    // Layer 3: Safely remove Plexus-owned native session files & clear native_session_id in SQLite.
    const removedNativeFiles = cleanupPlexusOwnedNativeSessionArtifacts({
      harnessId: prevSession.harnessId,
      nativeSessionId: prevSession.nativeSessionId,
      plexusOwnedNativeSession: metaRow.metadata.plexusOwnedNativeSession === true,
      harnessStateDir: this.deps.harnessStateDir,
      userHomeDir: input.userHomeDir,
    });
    this.deps.sessions.clearNativeSession(prevSession.sessionId);

    // Layer 4: Persist new harness/model, record system_notice, emit session.updated.
    const now = Date.now();
    const updatedSession: SessionRecord = {
      ...prevSession,
      harnessId: resolved.adapter.runtime.harnessId,
      runtimeTier: resolved.adapter.runtime.tier,
      modelTarget: resolved.target,
      nativeSessionId: undefined,
      status: "idle",
      updatedAt: now,
    };
    this.deps.sessions.upsert(updatedSession, {
      mode: metaRow.mode,
      scopeId: metaRow.scopeId,
      metadata: {
        ...metaRow.metadata,
        plexusOwnedNativeSession: false,
        switchedFromModel: previousModel,
      },
    });

    const touchedTotal = rollback.restoredFiles.length + rollback.deletedFiles.length;
    const rollbackNote =
      touchedTotal > 0 || rollback.gitResetApplied
        ? ` (rolled back ${touchedTotal} touched file${touchedTotal === 1 ? "" : "s"})`
        : "";
    this.deps.transcripts.append(
      {
        sessionId: prevSession.sessionId,
        timestamp: now,
        kind: "system_notice",
        code: "model_switched",
        message: `Switched model/runtime: ${previousModel} -> ${resolved.canonicalModel}${rollbackNote}`,
        metadata: {
          fromModel: previousModel,
          toModel: resolved.canonicalModel,
          restoredFiles: rollback.restoredFiles.length,
          deletedFiles: rollback.deletedFiles.length,
          removedNativeFiles: removedNativeFiles.length,
          prunedTranscriptRows,
        },
      },
      { scopeId: metaRow.scopeId },
    );

    this.deps.bus.publish({
      scope: metaRow.scopeId,
      type: "session.updated",
      senderId: prevSession.sessionId,
      payload: { session: updatedSession },
    });

    return {
      session: updatedSession,
      previousModel,
      canonicalModel: resolved.canonicalModel,
      wasRunning,
      rollback,
      removedNativeFiles,
      prunedTranscriptRows,
    };
  }

  /**
   * Switches a workflow actor's model/runtime. If the actor currently has an active in-flight ask,
   * restarts that ask seamlessly on the new model after 4-layer zero-garbage cleanup.
   */
  async switchWorkflowActorModel(
    input: SwitchWorkflowActorModelInput,
  ): Promise<SwitchWorkflowActorModelResult> {
    const resolved = await this.resolveTargetModel(input.targetModel);
    const actor = this.deps.journal.getActor(input.runId, input.siteId, input.ordinal);
    if (!actor) {
      throw new ModelSwitchValidationError(
        404,
        `Workflow actor "${input.siteId}@${input.ordinal}" not found in run "${input.runId}"`,
      );
    }

    this.deps.journal.putActor({
      ...actor,
      resolvedModel: resolved.canonicalModel,
    });

    const driverRow = this.deps.journal.getDriverSession(input.runId, input.siteId, input.ordinal);
    if (driverRow) {
      this.deps.journal.upsertDriverSession({
        ...driverRow,
        harnessId: resolved.adapter.runtime.harnessId,
        resolvedModel: resolved.canonicalModel,
        updatedAt: Date.now(),
      });
    }

    if (input.activeDriver) {
      const switched = await input.activeDriver.switchActorRuntime(
        { siteId: input.siteId, ordinal: input.ordinal },
        resolved,
        {
          cleanupOwnedNativeArtifacts: (harnessId, nativeSessionId, owned) =>
            cleanupPlexusOwnedNativeSessionArtifacts({
              harnessId,
              nativeSessionId,
              plexusOwnedNativeSession: owned,
              harnessStateDir: this.deps.harnessStateDir,
              userHomeDir: input.userHomeDir,
            }),
        },
      );
      return {
        runId: input.runId,
        siteId: input.siteId,
        ordinal: input.ordinal,
        canonicalModel: resolved.canonicalModel,
        restartedActiveAsk: switched.switchedActiveAsk,
        ...(switched.sessionId ?? actor.sessionId ? { sessionId: switched.sessionId ?? actor.sessionId } : {}),
      };
    }

    if (actor.sessionId && this.deps.sessions.get(actor.sessionId)) {
      const res = await this.switchSessionModel({
        sessionId: actor.sessionId,
        targetModel: resolved.canonicalModel,
        userHomeDir: input.userHomeDir,
      });
      return {
        runId: input.runId,
        siteId: input.siteId,
        ordinal: input.ordinal,
        canonicalModel: resolved.canonicalModel,
        restartedActiveAsk: false,
        sessionId: actor.sessionId,
        rollback: res.rollback,
      };
    }

    return {
      runId: input.runId,
      siteId: input.siteId,
      ordinal: input.ordinal,
      canonicalModel: resolved.canonicalModel,
      restartedActiveAsk: false,
      ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
    };
  }
}
