import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  buildContextHandoff,
  renderContextHandoffPrompt,
  type HandoffMessage,
  type HandoffPolicy,
  type HandoffReason,
  type HarnessAdapter,
  type ModelTarget,
  type SessionRecord,
  type SessionTranscriptEntry,
} from "@plexus/protocol";
import type { EventBus } from "../bus/event-bus.js";
import type { InteractionStore } from "../bus/interactions.js";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { SessionRegistryStore } from "../daemon/session-store.js";
import type { SessionTranscriptStore } from "../daemon/session-transcript-store.js";
import type { SessionLaneRegistry } from "../kernel/session-lane.js";
import {
  resolveOwningAdapterAndTarget,
  type PlexusWorkflowDriver,
} from "../modes/workflow/driver.js";
import type { SqliteJournalStore } from "../storage/sqlite-journal-store.js";
import type { RollbackTurnResult, TurnRollbackManager } from "../workspace/turn-rollback.js";

const STRICT_NATIVE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

function sanitizePathSegmentForCleanup(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

function matchesNativeSessionArtifactFile(fileName: string, nativeId: string): boolean {
  if (
    fileName === nativeId ||
    fileName === `${nativeId}.json` ||
    fileName === `${nativeId}.jsonl` ||
    fileName === `${nativeId}.jsonl.zstd`
  ) {
    return true;
  }
  // Match Codex / harness prefixed rollout files such as `rollout-2026-12-27T01-02-03-<nativeId>.jsonl`
  // or `session-<nativeId>.json`, enforcing strict non-alphanumeric boundary around nativeId.
  if (!/\.(?:jsonl(?:\.zstd)?|json)$/i.test(fileName)) return false;
  const idx = fileName.indexOf(nativeId);
  if (idx === -1) return false;
  const before = idx > 0 ? fileName[idx - 1]! : "";
  const after = fileName[idx + nativeId.length] ?? "";
  const validBefore = before === "" || !/[a-zA-Z0-9]/.test(before);
  const validAfter = after === "" || !/[a-zA-Z0-9]/.test(after);
  return validBefore && validAfter;
}

/**
 * Removes Plexus-generated DSH/harness `runtime-patches/<safeSessionId>-*.yml` files
 * strictly confined inside `harness-state/<harnessId>/runtime-patches`.
 */
export function cleanupPlexusRuntimePatchFiles(opts: {
  harnessId: string;
  sessionId?: string;
  harnessStateDir?: string;
}): string[] {
  const removed: string[] = [];
  if (!opts.harnessStateDir?.trim() || !opts.sessionId?.trim()) return removed;
  const safeSessionId = sanitizePathSegmentForCleanup(opts.sessionId);
  if (!safeSessionId || safeSessionId.length < 4) return removed;

  const stateRoot = resolve(opts.harnessStateDir);
  const safeHarnessId = sanitizePathSegmentForCleanup(opts.harnessId) || "default";
  const patchDirs = new Set<string>([join(stateRoot, safeHarnessId, "runtime-patches")]);
  if (opts.harnessId.trim().toLowerCase() === "dsh") {
    patchDirs.add(join(stateRoot, "dsh", "runtime-patches"));
  }

  const prefix = `${safeSessionId}-`;
  for (const dir of patchDirs) {
    if (!existsSync(dir)) continue;
    let entries: Array<{ name: string; isFile: () => boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith(prefix) || !/\.ya?ml$/i.test(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (!isConfinedPath(dir, fullPath)) continue;
      try {
        unlinkSync(fullPath);
        removed.push(fullPath);
      } catch {
        // Ignore already removed runtime patch file cleanly.
      }
    }
  }
  return removed;
}

/**
 * Synthesizes a compact context handoff prompt from persisted session transcript entries.
 * Shared single source of truth across session branching, duplication, and model/runtime switching.
 */
export function buildSessionTranscriptHandoffPrompt(opts: {
  sourceSession: SessionRecord;
  entries: readonly SessionTranscriptEntry[];
  targetModel: ModelTarget;
  reason: HandoffReason;
  policy?: HandoffPolicy;
}): string | undefined {
  const recentMessages: HandoffMessage[] = [];
  const changedFiles = new Set<string>();
  for (const entry of opts.entries) {
    if (entry.kind === "user_message" && entry.text.trim()) {
      recentMessages.push({ role: "user", text: entry.text.trim() });
    } else if (entry.kind === "text" && entry.text.trim()) {
      recentMessages.push({ role: "assistant", text: entry.text.trim() });
    } else if (entry.kind === "reasoning" && entry.text.trim()) {
      recentMessages.push({
        role: "assistant",
        text: `[Reasoning]\n${entry.text.trim().slice(0, 1200)}`,
      });
    } else if (entry.kind === "tool_call") {
      if (entry.target && /write|edit|patch|create|save|delete|remove/i.test(entry.toolName)) {
        changedFiles.add(entry.target);
      }
      const detail = entry.target || entry.title || "";
      recentMessages.push({
        role: "assistant",
        text: detail ? `[Tool Call: ${entry.toolName}] ${detail}` : `[Tool Call: ${entry.toolName}]`,
      });
    } else if (entry.kind === "tool_result") {
      const snippet = (entry.output ?? entry.error ?? "").trim();
      if (snippet) {
        recentMessages.push({
          role: "assistant",
          text: `[Tool Result: ${entry.toolName ?? "tool"} (${entry.status})]\n${snippet.slice(0, 800)}`,
        });
      }
    }
  }
  if (recentMessages.length === 0) return undefined;
  const firstUser = recentMessages.find((m) => m.role === "user")?.text ?? "Continue session";
  const policy = opts.policy;
  const handoff = buildContextHandoff({
    fromSessionId: opts.sourceSession.sessionId,
    fromHarnessId: opts.sourceSession.harnessId,
    fromModel: `${opts.sourceSession.modelTarget.providerId}/${opts.sourceSession.modelTarget.modelId}`,
    toModel: `${opts.targetModel.providerId}/${opts.targetModel.modelId}`,
    reason: opts.reason,
    goal: firstUser.slice(0, 600),
    summary: `Inherited ${recentMessages.length} message(s) from "${opts.sourceSession.role || opts.sourceSession.sessionId}". Continue seamlessly from this exact point.`,
    recentMessages,
    changedFiles: [...changedFiles],
    ...(policy?.mode === "fixed" && policy.maxTokens ? { maxTokens: policy.maxTokens } : {}),
    ...(policy?.mode === "ratio" && opts.targetModel.contextWindow
      ? {
          targetContextWindow: opts.targetModel.contextWindow,
          ...(opts.targetModel.maxOutputTokens
            ? { targetMaxOutputTokens: opts.targetModel.maxOutputTokens }
            : {}),
          budgetRatio: policy.ratio,
        }
      : {}),
  });
  return renderContextHandoffPrompt(handoff);
}

function isConfinedPath(rootDir: string, candidatePath: string): boolean {
  const root = resolve(rootDir);
  const abs = resolve(candidatePath);
  const rel = relative(root, abs);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function isRealpathConfinedWithin(rootReal: string, candidatePath: string): boolean {
  try {
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink()) return false;
    const candidateReal = realpathSync(candidatePath);
    if (process.platform === "win32") {
      const r = rootReal.toLowerCase();
      const c = candidateReal.toLowerCase();
      if (c === r) return false;
      const rel = relative(r, c);
      return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
    }
    return isConfinedPath(rootReal, candidateReal);
  } catch {
    return false;
  }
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
  sessionId?: string;
  plexusOwnedNativeSession?: boolean;
  harnessStateDir?: string;
  userHomeDir?: string;
  /** When true, strictly confine all deletions via realpath verification inside `harnessStateDir` only. */
  strictIsolatedOnly?: boolean;
}): string[] {
  const removed: string[] = [];
  if (opts.plexusOwnedNativeSession !== true) return removed;

  let isolatedRootReal: string | undefined;
  if (opts.harnessStateDir?.trim()) {
    const resolvedState = resolve(opts.harnessStateDir);
    if (existsSync(resolvedState)) {
      try {
        isolatedRootReal = realpathSync(resolvedState);
      } catch {
        isolatedRootReal = undefined;
      }
    }
  }
  if (opts.strictIsolatedOnly && !isolatedRootReal) {
    return removed;
  }

  // Always prune session-scoped runtime-patches/*.yml even if nativeSessionId was never assigned.
  if (opts.sessionId?.trim() && opts.harnessStateDir?.trim()) {
    if (!opts.strictIsolatedOnly || isolatedRootReal) {
      removed.push(
        ...cleanupPlexusRuntimePatchFiles({
          harnessId: opts.harnessId,
          sessionId: opts.sessionId,
          harnessStateDir: opts.harnessStateDir,
        }),
      );
    }
  }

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
      join(stateRoot, safeHarnessId, "archived_sessions"),
      join(stateRoot, safeHarnessId, "projects"),
      join(stateRoot, safeHarnessId, "gemini", "antigravity-plexus", "brain"),
      join(stateRoot, safeHarnessId),
    );
  }
  if (!opts.strictIsolatedOnly) {
    candidateRoots.push(
      join(userHome, `.${opts.harnessId}`, "sessions"),
      join(userHome, ".dsh", "sessions"),
    );
  }

  const visitedRoots = new Set<string>();

  for (const rootDir of candidateRoots) {
    const normRoot = resolve(rootDir);
    if (visitedRoots.has(normRoot) || !existsSync(normRoot)) continue;
    if (opts.strictIsolatedOnly && isolatedRootReal && !isRealpathConfinedWithin(isolatedRootReal, normRoot)) {
      continue;
    }
    visitedRoots.add(normRoot);

    const queue: Array<{ dir: string; depth: number }> = [{ dir: normRoot, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (
        opts.strictIsolatedOnly &&
        isolatedRootReal &&
        !isRealpathConfinedWithin(isolatedRootReal, current.dir)
      ) {
        continue;
      }
      let entries: Array<{
        name: string;
        isDirectory: () => boolean;
        isFile: () => boolean;
        isSymbolicLink: () => boolean;
      }>;
      try {
        entries = readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(current.dir, entry.name);
        if (!isConfinedPath(normRoot, fullPath)) continue;
        if (
          opts.strictIsolatedOnly &&
          isolatedRootReal &&
          !isRealpathConfinedWithin(isolatedRootReal, fullPath)
        ) {
          continue;
        }
        if (entry.isDirectory() && entry.name === nativeId) {
          try {
            rmSync(fullPath, { recursive: true, force: true });
            removed.push(fullPath);
          } catch {
            // Ignore already removed directory cleanly.
          }
          continue;
        }
        if (entry.isFile() && matchesNativeSessionArtifactFile(entry.name, nativeId)) {
          try {
            if (statSync(fullPath).isFile()) {
              unlinkSync(fullPath);
              removed.push(fullPath);
            }
          } catch {
            // Ignore already removed file cleanly.
          }
        } else if (entry.isDirectory() && current.depth < 5) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    }
  }

  if (opts.harnessStateDir?.trim()) {
    const storagesDir = join(resolve(opts.harnessStateDir), safeHarnessId, "storages");
    if (
      !opts.strictIsolatedOnly ||
      (isolatedRootReal && (!existsSync(storagesDir) || isRealpathConfinedWithin(isolatedRootReal, storagesDir)))
    ) {
      pruneProjCacheArtifacts(storagesDir, nativeId);
    }
  }
  if (!opts.strictIsolatedOnly && opts.harnessId.trim().toLowerCase() === "dsh") {
    pruneProjCacheArtifacts(join(userHome, ".dsh", "storages"), nativeId);
  }

  return removed;
}

export interface ModelSwitchServiceDeps {
  listAdapters: () => readonly HarnessAdapter[];
  /** Optional session-pinned adapter lookup so model switching terminates the exact prior generation. */
  getAdapterForSession?: (sessionId: string, harnessId: string) => HarnessAdapter | undefined;
  unpinSessionAdapter?: (
    sessionId: string,
    expectedAdapter?: HarnessAdapter,
    expectedInstanceId?: string,
  ) => void;
  getSessionRuntimeInstanceId?: (sessionId: string) => string | undefined;
  lanes?: SessionLaneRegistry;
  runInTransaction?: <T>(fn: () => T) => T;
  providers: ProviderRegistryStore;
  sessions: SessionRegistryStore;
  transcripts: SessionTranscriptStore;
  journal: SqliteJournalStore;
  turnRollback: TurnRollbackManager;
  interactions: InteractionStore;
  bus: EventBus;
  harnessStateDir?: string;
  getHandoffPolicy?: () => HandoffPolicy;
  isGroupMirrorManaged?: (sessionId: string) => { managed: boolean; removing: boolean };
}

export interface SwitchBridgeTaskSessionInput {
  sessionId: string;
  targetModel: string;
  summarize?: boolean;
  extraSessionMetadata?: Record<string, unknown>;
  expectedAdapter?: HarnessAdapter;
  expectedRuntimeInstanceId?: string;
  reason?: HandoffReason;
  /** Runs inside the switch SQLite transaction BEFORE mutating `plexus_sessions`. */
  verifyBeforeCommit?: () => void;
  commitTaskUpdate: (ctx: {
    resolved: { adapter: HarnessAdapter; target: ModelTarget; canonicalModel: string };
    updatedSession: SessionRecord;
    previousModel: string;
    pendingHandoffContext?: string;
    handoffDigest?: string;
    handoffGeneration?: number;
  }) => void;
}

export interface SwitchBridgeTaskSessionResult {
  session: SessionRecord;
  previousModel: string;
  canonicalModel: string;
  resolved: { adapter: HarnessAdapter; target: ModelTarget; canonicalModel: string };
  handoffPrepared: boolean;
  pendingHandoffContext?: string;
  handoffDigest?: string;
  handoffGeneration?: number;
  removedNativeFiles: string[];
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
  preservedNativeSession: boolean;
  handoffPrepared: boolean;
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
  readonly status: 400 | 404 | 409;
  readonly code?: string;

  constructor(status: 400 | 404 | 409, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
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
    // Defense-in-depth: reject live/removing Group mirrors and Workflow physical runtime aliases
    // strictly BEFORE resolveTargetModel, cancelSession, rollbackTurn, clearNativeSession, or upsert!
    const preMetaRow = this.deps.sessions.getWithMetadata(input.sessionId);
    const groupStatus = this.deps.isGroupMirrorManaged?.(input.sessionId);
    if (groupStatus?.managed || groupStatus?.removing || preMetaRow?.mode === "group") {
      throw new ModelSwitchValidationError(
        409,
        `Session "${input.sessionId}" is a read-only Group native mirror; manage members from the Group room instead`,
        "group_member_managed_session",
      );
    }
    if (preMetaRow?.mode === "bridge") {
      throw new ModelSwitchValidationError(
        409,
        `Session "${input.sessionId}" is owned by Plexus Bridge; switch models through Bridge instead`,
        "session_ownership_changed",
      );
    }
    if (
      preMetaRow?.mode === "workflow" &&
      typeof preMetaRow.metadata.logicalSessionId === "string" &&
      preMetaRow.metadata.logicalSessionId.trim().length > 0
    ) {
      throw new ModelSwitchValidationError(
        409,
        `Session "${input.sessionId}" is an internal Workflow physical runtime alias; switch models through the Workflow actor endpoint`,
        "workflow_runtime_alias_managed_session",
      );
    }

    const resolved = await this.resolveTargetModel(input.targetModel);
    const metaRow = this.deps.sessions.getWithMetadata(input.sessionId);
    if (!metaRow) {
      throw new ModelSwitchValidationError(404, `Unknown session "${input.sessionId}"`);
    }
    const postGroupStatus = this.deps.isGroupMirrorManaged?.(input.sessionId);
    if (metaRow.mode === "bridge") {
      throw new ModelSwitchValidationError(
        409,
        `Session "${input.sessionId}" changed ownership to Plexus Bridge during model resolution`,
        "session_ownership_changed",
      );
    }
    if (postGroupStatus?.managed || postGroupStatus?.removing || metaRow.mode === "group") {
      throw new ModelSwitchValidationError(
        409,
        `Session "${input.sessionId}" is a read-only Group native mirror; manage members from the Group room instead`,
        "group_member_managed_session",
      );
    }

    // Layer 1: Abort active controller OUTSIDE the per-session lane so any in-flight turn unwinds
    // and releases `session:${sessionId}` cleanly before we perform serialized switch mutations.
    if (input.abortActiveTurn) {
      await Promise.resolve(input.abortActiveTurn()).catch(() => {});
    }
    const adapters = this.deps.listAdapters();
    const preOldAdapter =
      this.deps.getAdapterForSession?.(metaRow.session.sessionId, metaRow.session.harnessId) ??
      adapters.find((a) => a.runtime.harnessId === metaRow.session.harnessId);
    if (preOldAdapter) {
      await preOldAdapter.runtime.cancelSession(metaRow.session.sessionId).catch(() => {});
    }

    const executeInLane = async (): Promise<SwitchSessionModelResult> => {
      const freshMetaRow = this.deps.sessions.getWithMetadata(input.sessionId);
      if (!freshMetaRow) {
        throw new ModelSwitchValidationError(404, `Unknown session "${input.sessionId}"`);
      }
      if (freshMetaRow.mode === "bridge") {
        throw new ModelSwitchValidationError(
          409,
          `Session "${input.sessionId}" changed ownership to Plexus Bridge before model switch commit`,
          "session_ownership_changed",
        );
      }
      const laneGroupStatus = this.deps.isGroupMirrorManaged?.(input.sessionId);
      if (laneGroupStatus?.managed || laneGroupStatus?.removing || freshMetaRow.mode === "group") {
        throw new ModelSwitchValidationError(
          409,
          `Session "${input.sessionId}" is a read-only Group native mirror; manage members from the Group room instead`,
          "group_member_managed_session",
        );
      }

      const prevSession = freshMetaRow.session;
      const previousModel = `${prevSession.harnessId}:${prevSession.modelTarget.providerId}/${prevSession.modelTarget.modelId}`;
      const wasRunning = prevSession.status === "running" || metaRow.session.status === "running";
      const oldAdapter =
        this.deps.getAdapterForSession?.(prevSession.sessionId, prevSession.harnessId) ??
        adapters.find((a) => a.runtime.harnessId === prevSession.harnessId);
      const oldInstanceId = this.deps.getSessionRuntimeInstanceId?.(prevSession.sessionId);
      if (oldAdapter) {
        if (oldAdapter !== preOldAdapter) {
          await oldAdapter.runtime.cancelSession(prevSession.sessionId).catch(() => {});
        }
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

      // Prepare transcript handoff prompt from completed entries before mutating native state so
      // both cross-harness switches and same-harness resume fallbacks preserve conversation context.
      const completedTranscriptEntries = this.deps.transcripts.list(prevSession.sessionId);
      const pendingHandoffContext = buildSessionTranscriptHandoffPrompt({
        sourceSession: prevSession,
        entries: completedTranscriptEntries,
        targetModel: resolved.target,
        reason: "manual",
        policy: this.deps.getHandoffPolicy?.(),
      });

      // Layer 3: Preserve native session continuity on clean same-harness model switches (e.g.
      // dsh(kimi) -> dsh(deepseek)) whenever the harness supports resumeSession; otherwise remove
      // strictly Plexus-owned native artifacts and carry context forward via pendingHandoffContext.
      const touchedTotal = rollback.restoredFiles.length + rollback.deletedFiles.length;
      const preservedNativeSession =
        resolved.adapter.runtime.harnessId === prevSession.harnessId &&
        Boolean(prevSession.nativeSessionId) &&
        typeof resolved.adapter.runtime.resumeSession === "function" &&
        !wasRunning &&
        touchedTotal === 0 &&
        !rollback.gitResetApplied;

      let removedNativeFiles: string[] = [];
      if (preservedNativeSession) {
        if (freshMetaRow.metadata.plexusOwnedNativeSession === true && this.deps.harnessStateDir) {
          removedNativeFiles = cleanupPlexusRuntimePatchFiles({
            harnessId: prevSession.harnessId,
            sessionId: prevSession.sessionId,
            harnessStateDir: this.deps.harnessStateDir,
          });
        }
      } else {
        removedNativeFiles = cleanupPlexusOwnedNativeSessionArtifacts({
          harnessId: prevSession.harnessId,
          nativeSessionId: prevSession.nativeSessionId,
          sessionId: prevSession.sessionId,
          plexusOwnedNativeSession: freshMetaRow.metadata.plexusOwnedNativeSession === true,
          harnessStateDir: this.deps.harnessStateDir,
          userHomeDir: input.userHomeDir,
        });
      }

      // Layer 4: Persist new harness/model + atomic protected handoff metadata + system_notice in ONE transaction.
      const now = Date.now();
      const updatedSession: SessionRecord = {
        ...prevSession,
        harnessId: resolved.adapter.runtime.harnessId,
        runtimeTier: resolved.adapter.runtime.tier,
        modelTarget: resolved.target,
        nativeSessionId: preservedNativeSession ? prevSession.nativeSessionId : undefined,
        status: "idle",
        updatedAt: now,
      };
      const nextMeta: Record<string, unknown> = {
        ...freshMetaRow.metadata,
        plexusOwnedNativeSession: preservedNativeSession
          ? freshMetaRow.metadata.plexusOwnedNativeSession === true
          : false,
        switchedFromModel: previousModel,
      };
      delete nextMeta.pendingHandoffContext;
      delete nextMeta.pendingHandoffDigest;
      delete nextMeta.pendingHandoffGeneration;
      delete nextMeta.handoffFallbackOnly;

      const rollbackNote =
        touchedTotal > 0 || rollback.gitResetApplied
          ? ` (rolled back ${touchedTotal} touched file${touchedTotal === 1 ? "" : "s"})`
          : "";
      const contextNote = preservedNativeSession
        ? " (native session context preserved)"
        : pendingHandoffContext
          ? " (conversation handoff prepared)"
          : "";

      const commitSwitch = () => {
        if (!preservedNativeSession) {
          this.deps.sessions.clearNativeSession(prevSession.sessionId);
        }
        this.deps.sessions.upsert(updatedSession, {
          mode: freshMetaRow.mode,
          scopeId: freshMetaRow.scopeId,
          metadata: nextMeta,
        });
        if (pendingHandoffContext) {
          this.deps.sessions.setPendingHandoffAtomic(prevSession.sessionId, {
            context: pendingHandoffContext,
            fallbackOnly: preservedNativeSession,
            updatedAt: now,
          });
        } else {
          this.deps.sessions.clearPendingHandoffAtomic(prevSession.sessionId, now);
        }
        this.deps.transcripts.append(
          {
            sessionId: prevSession.sessionId,
            timestamp: now,
            kind: "system_notice",
            code: "model_switched",
            message: `Switched model/runtime: ${previousModel} -> ${resolved.canonicalModel}${rollbackNote}${contextNote}`,
            metadata: {
              fromModel: previousModel,
              toModel: resolved.canonicalModel,
              preservedNativeSession,
              handoffPrepared: Boolean(pendingHandoffContext),
              restoredFiles: rollback.restoredFiles.length,
              deletedFiles: rollback.deletedFiles.length,
              removedNativeFiles: removedNativeFiles.length,
              prunedTranscriptRows,
            },
          },
          { scopeId: freshMetaRow.scopeId },
        );
      };

      if (this.deps.runInTransaction) {
        this.deps.runInTransaction(commitSwitch);
      } else {
        commitSwitch();
      }

      this.deps.unpinSessionAdapter?.(prevSession.sessionId, oldAdapter, oldInstanceId);
      this.deps.bus.publish({
        scope: freshMetaRow.scopeId,
        type: "session.updated",
        senderId: prevSession.sessionId,
        payload: { session: updatedSession },
      });

      return {
        session: updatedSession,
        previousModel,
        canonicalModel: resolved.canonicalModel,
        wasRunning,
        preservedNativeSession,
        handoffPrepared: Boolean(pendingHandoffContext),
        rollback,
        removedNativeFiles,
        prunedTranscriptRows,
      };
    };

    return this.deps.lanes
      ? this.deps.lanes.enqueue(`session:${input.sessionId}`, executeInLane)
      : executeInLane();
  }

  /**
   * Single-transaction Bridge subagent switch mode (`plexus-bridge(action: "switch_agent")`):
   * resolves target model, builds transcript handoff, explicitly clears native_session_id,
   * commits session + task + system_notice atomically, then post-commit unpins the prior
   * runtime instance and cleans strictly isolated Plexus-owned artifacts (`strictIsolatedOnly: true`).
   */
  async switchBridgeTaskSession(
    input: SwitchBridgeTaskSessionInput,
  ): Promise<SwitchBridgeTaskSessionResult> {
    const resolved = await this.resolveTargetModel(input.targetModel);
    const metaRow = this.deps.sessions.getWithMetadata(input.sessionId);
    if (!metaRow) {
      throw new ModelSwitchValidationError(404, `Unknown bridge session "${input.sessionId}"`);
    }

    const prevSession = metaRow.session;
    const previousModel = `${prevSession.harnessId}:${prevSession.modelTarget.providerId}/${prevSession.modelTarget.modelId}`;
    const prevOwned = metaRow.metadata.plexusOwnedNativeSession === true;
    const oldAdapter =
      input.expectedAdapter ??
      this.deps.getAdapterForSession?.(prevSession.sessionId, prevSession.harnessId);
    const oldInstanceId =
      input.expectedRuntimeInstanceId ??
      this.deps.getSessionRuntimeInstanceId?.(prevSession.sessionId);

    const completedEntries = this.deps.transcripts.list(prevSession.sessionId);
    const pendingHandoffContext =
      input.summarize === false
        ? undefined
        : buildSessionTranscriptHandoffPrompt({
            sourceSession: prevSession,
            entries: completedEntries,
            targetModel: resolved.target,
            reason: input.reason ?? "manual",
            policy: this.deps.getHandoffPolicy?.(),
          });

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
    const nextMeta: Record<string, unknown> = {
      ...metaRow.metadata,
      ...(input.extraSessionMetadata ?? {}),
      plexusOwnedNativeSession: true,
      switchedFromModel: previousModel,
    };
    delete nextMeta.pendingHandoffContext;
    delete nextMeta.pendingHandoffDigest;
    delete nextMeta.pendingHandoffGeneration;
    delete nextMeta.handoffFallbackOnly;

    let handoffDigest: string | undefined;
    let handoffGeneration: number | undefined;

    const commitBridgeSwitch = () => {
      // Verify task generation, non-detached origin, and current Bridge session ownership
      // strictly BEFORE mutating `plexus_sessions`.
      input.verifyBeforeCommit?.();
      this.deps.sessions.clearNativeSession(prevSession.sessionId);
      this.deps.sessions.upsert(updatedSession, {
        mode: metaRow.mode,
        scopeId: metaRow.scopeId,
        metadata: nextMeta,
      });
      if (pendingHandoffContext) {
        const res = this.deps.sessions.setPendingHandoffAtomic(prevSession.sessionId, {
          context: pendingHandoffContext,
          fallbackOnly: false,
          updatedAt: now,
        });
        handoffDigest = res?.digest;
        handoffGeneration = res?.generation;
      } else {
        this.deps.sessions.clearPendingHandoffAtomic(prevSession.sessionId, now);
      }

      input.commitTaskUpdate({
        resolved,
        updatedSession,
        previousModel,
        ...(pendingHandoffContext ? { pendingHandoffContext } : {}),
        ...(handoffDigest ? { handoffDigest } : {}),
        ...(handoffGeneration !== undefined ? { handoffGeneration } : {}),
      });

      this.deps.transcripts.append(
        {
          sessionId: prevSession.sessionId,
          timestamp: now,
          kind: "system_notice",
          code: "model_switched",
          message: `Switched bridge subagent runtime: ${previousModel} -> ${resolved.canonicalModel}${
            pendingHandoffContext ? " (conversation handoff prepared)" : ""
          }`,
          metadata: {
            fromModel: previousModel,
            toModel: resolved.canonicalModel,
            handoffPrepared: Boolean(pendingHandoffContext),
          },
        },
        { scopeId: metaRow.scopeId },
      );
    };

    if (this.deps.runInTransaction) {
      this.deps.runInTransaction(commitBridgeSwitch);
    } else {
      commitBridgeSwitch();
    }

    // Strictly post-commit unpin & strict-isolated-only cleanup (never touches user native files!).
    this.deps.unpinSessionAdapter?.(prevSession.sessionId, oldAdapter, oldInstanceId);
    const removedNativeFiles = prevOwned
      ? cleanupPlexusOwnedNativeSessionArtifacts({
          harnessId: prevSession.harnessId,
          nativeSessionId: prevSession.nativeSessionId,
          sessionId: prevSession.sessionId,
          plexusOwnedNativeSession: true,
          harnessStateDir: this.deps.harnessStateDir,
          strictIsolatedOnly: true,
        })
      : [];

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
      resolved,
      handoffPrepared: Boolean(pendingHandoffContext),
      ...(pendingHandoffContext ? { pendingHandoffContext } : {}),
      ...(handoffDigest ? { handoffDigest } : {}),
      ...(handoffGeneration !== undefined ? { handoffGeneration } : {}),
      removedNativeFiles,
    };
  }

  /**
   * Switches a workflow actor's model/runtime. If the actor currently has an active in-flight ask,
   * restarts that ask seamlessly on the new model after 4-layer zero-garbage cleanup.
   * For active runs' idle actors, invokes `activeDriver.switchActorRuntime()` BEFORE committing
   * journal updates so a spawn failure never desynchronizes `dwf_actor`/`dwf_driver_session` from live runtime.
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
              strictIsolatedOnly: true,
            }),
        },
      );
      if (!switched.journalUpdated) {
        const latestActor = this.deps.journal.getActor(input.runId, input.siteId, input.ordinal);
        if (latestActor) {
          this.deps.journal.putActor({
            ...latestActor,
            resolvedModel: resolved.canonicalModel,
          });
        }
        const driverRow = this.deps.journal.getDriverSession(input.runId, input.siteId, input.ordinal);
        if (driverRow) {
          this.deps.journal.upsertDriverSession({
            ...driverRow,
            harnessId: resolved.adapter.runtime.harnessId,
            resolvedModel: resolved.canonicalModel,
            updatedAt: Date.now(),
          });
        }
      }
      return {
        runId: input.runId,
        siteId: input.siteId,
        ordinal: input.ordinal,
        canonicalModel: resolved.canonicalModel,
        restartedActiveAsk: switched.switchedActiveAsk,
        ...(switched.sessionId ?? actor.sessionId ? { sessionId: switched.sessionId ?? actor.sessionId } : {}),
      };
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
