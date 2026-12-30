import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import {
  ACTIONABLE_BRIDGE_EVENT_KINDS,
  BRIDGE_TIER_RANK,
  BridgeAskRequestSchema,
  BridgeForkRequestSchema,
  BridgeInboxRequestSchema,
  BridgeMergeRequestSchema,
  BridgeRunRequestSchema,
  BridgeSendRequestSchema,
  BridgeSpawnRequestSchema,
  BridgeTaskRecordSchema,
  BridgeTellRequestSchema,
  BridgeWaitRequestSchema,
  BridgeWakeRequestSchema,
  bridgeTierToPermissions,
  canDelegateBridgeTier,
  classifyRuntimeError,
  DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS,
  DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER,
  DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
  formatUserInputAnswersSummary,
  formatUserInputQuestionsPrompt,
  normalizeTurnOutcome,
  normalizeUserInputAnswers,
  packBridgeInboxItems,
  parseCallerIdentity,
  parseModelRef,
  parseStructuredUpstreamError,
  type BridgeEventKind,
  type BridgeEventRecord,
  type BridgePermissionTier,
  type BridgeRuntimeSettings,
  type BridgeTaskRecord,
  type BridgeTaskStatus,
  type BridgeWorkspaceMode,
  type BridgeWorkspaceStatus,
  type InteractionOption,
  type ModelTarget,
  type PackedInboxItem,
  type PermissionCeiling,
  type PermissionPolicy,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeUserInputQuestion,
  type RuntimeUserInputRequest,
  type RuntimeUserInputResponse,
  type SessionRecord,
} from "@plexus/protocol";
import { permissionPolicyToBridgeTier } from "../../config/host-permissions.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import { parseNonNegativeIntEnv } from "../../gateway/timeout-policy.js";
import {
  buildSessionTranscriptHandoffPrompt,
  cleanupPlexusOwnedNativeSessionArtifacts,
} from "../../runtime/model-switch-service.js";
import {
  detectIncompleteOrDegenerateTurnOutput,
  isTransientRecoverableTurnError,
  TRANSIENT_RECOVERY_CONTINUATION_PROMPT,
} from "../../runtime/turn-recovery.js";
import { recordTurnRuntimeEvent } from "../../runtime/turn-utils.js";
import {
  createBridgeWorktree,
  inspectBridgeWorktreeDiff,
  mergeBridgeWorktree,
  removeBridgeWorktree,
  type BridgeWorktreeMergeResult,
} from "./bridge-worktree.js";
import {
  HostNotifierRegistry,
  buildPendingReminderSummary,
  type PendingReminderSummary,
} from "./host-notifier.js";

export interface BridgeServiceOptions {
  maxDepth?: number;
  /** Optional explicit override for accepted queued+running tasks per caller (`0` = unlimited). */
  maxConcurrentPerCaller?: number;
  /** Optional explicit override for simultaneously executing tasks per caller (`0` = unlimited). */
  maxActivePerCaller?: number;
  /** Optional explicit override for per-turn wall-clock timeout in ms (`0` = unlimited). */
  defaultTimeoutMs?: number;
  stallTimeoutMs?: number;
  /** Base backoff delay (ms) before resuming a task after a transient ECONNRESET/5xx crash (default `2000`). */
  transientRetryBaseMs?: number;
  env?: NodeJS.ProcessEnv;
}

function isValidPermissionPolicy(raw: unknown): raw is PermissionPolicy {
  return raw === "read-only" || raw === "ask" || raw === "auto-edit" || raw === "full-auto";
}

function resolveBridgePermissions(opts: {
  effectiveTier: BridgePermissionTier;
  explicitTier?: BridgePermissionTier;
  inheritedPolicy?: PermissionPolicy;
  storedPolicy?: unknown;
}): { permission: PermissionCeiling; permissionPolicy: PermissionPolicy } {
  const tierDefaults = bridgeTierToPermissions(opts.effectiveTier);
  if (opts.explicitTier) {
    return tierDefaults;
  }
  const candidate = isValidPermissionPolicy(opts.storedPolicy)
    ? opts.storedPolicy
    : opts.inheritedPolicy;
  if (candidate && permissionPolicyToBridgeTier(candidate) === opts.effectiveTier) {
    return {
      permission: tierDefaults.permission,
      permissionPolicy: candidate,
    };
  }
  return tierDefaults;
}

function buildBridgeSessionMetadata(opts: {
  taskId: string;
  caller: string;
  tier: BridgePermissionTier;
  permissionPolicy: PermissionPolicy;
  prevMeta?: Record<string, unknown>;
  worktreePath?: string;
  repoRoot?: string;
  baseCommit?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    ...(opts.prevMeta ?? {}),
    bridgeTaskId: opts.taskId,
    bridgeCaller: opts.caller,
    bridgeTier: opts.tier,
    bridgePermissionPolicy: opts.permissionPolicy,
    plexusOwnedNativeSession: true,
    ...(opts.worktreePath
      ? {
          worktreePath: opts.worktreePath,
          ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
          ...(opts.baseCommit ? { baseCommit: opts.baseCommit } : {}),
        }
      : {}),
    ...(opts.extra ?? {}),
  };
}

interface PendingBridgeSlot {
  taskId: string;
  sessionId: string;
  caller: string;
  harnessId: string;
  prompt: string;
  timeoutMs: number;
  cwd: string;
  workspaceMode: BridgeWorkspaceMode;
  worktreePath?: string;
  repoRoot?: string;
  baseCommit?: string;
  modelTarget: ModelTarget;
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
  effectiveTier: BridgePermissionTier;
  systemPrompt?: string;
  parentSessionId?: string;
  role: string;
}

interface RawBridgeTaskRow {
  task_id: string;
  session_id: string;
  name: string | null;
  caller: string;
  parent_task_id: string | null;
  depth: number;
  harness_id: string;
  model_ref: string | null;
  effort: string | null;
  tier: BridgePermissionTier;
  cwd: string;
  workspace_mode: BridgeWorkspaceMode | null;
  worktree_path: string | null;
  repo_root: string | null;
  base_commit: string | null;
  workspace_status: BridgeWorkspaceStatus | null;
  files_changed_json: string | null;
  diff_stat: string | null;
  status: BridgeTaskStatus;
  stalled: number;
  turns_completed: number;
  queued_json: string;
  last_result: string | null;
  last_error: string | null;
  timeout_ms: number | null;
  created_at: number;
  updated_at: number;
}

interface RawBridgeEventRow {
  seq: number;
  task_id: string;
  kind: BridgeEventKind;
  recipient: string;
  summary: string;
  body: string | null;
  turn: number | null;
  ref_id: string | null;
  from_task_id: string | null;
  wakes_wait: number;
  created_at: number;
}

type BridgeRunPhase = "starting" | "streaming" | "thinking" | "running_tool";

interface InFlightToolInfo {
  toolName: string;
  startedAt: number;
  timeoutHintMs?: number;
}

interface ActiveBridgeRun {
  abortController: AbortController;
  turnTimer?: ReturnType<typeof setTimeout>;
  stallTimer?: ReturnType<typeof setTimeout>;
  startedAt: number;
  lastProgressAt: number;
  eventCount: number;
  lastToolName?: string;
  phase: BridgeRunPhase;
  effort?: string;
  inFlightTools: Map<string, InFlightToolInfo>;
  isStalled: boolean;
  stallCount: number;
}

const HIGH_REASONING_EFFORTS = new Set(["high", "xhigh", "max"]);
const MAX_FALLBACK_REASONING_CHARS = 4_000;
const MAX_INCOMPLETE_CONTINUATION_ATTEMPTS = 2;
const MAX_TRANSIENT_CRASH_RECOVERY_ATTEMPTS = 2;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractToolTimeoutHintMs(rawArgs: unknown): number | undefined {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const obj = rawArgs as Record<string, unknown>;
  for (const key of ["timeout_ms", "timeoutMs"]) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 1_000) {
      return Math.round(val);
    }
  }
  const generic = obj.timeout;
  if (typeof generic === "number" && Number.isFinite(generic) && generic >= 1_000) {
    return Math.round(generic);
  }
  return undefined;
}

function computeEffectiveStallTimeoutMs(
  run: ActiveBridgeRun,
  baseStallMs: number,
  turnTimeoutMs: number,
): number {
  const safeBase = Math.max(1, baseStallMs);
  const ceiling = turnTimeoutMs > 0 ? Math.min(turnTimeoutMs, safeBase * 6) : Math.max(safeBase * 6, 1_800_000);
  const maxAllowed = Math.max(safeBase, ceiling);
  const isHighEffort = Boolean(run.effort && HIGH_REASONING_EFFORTS.has(run.effort.toLowerCase()));

  let threshold = safeBase;
  if (run.inFlightTools.size > 0 || run.phase === "running_tool") {
    threshold = Math.round(safeBase * 2.5);
    if (safeBase >= 10_000) {
      let maxHint = 0;
      for (const tool of run.inFlightTools.values()) {
        if (tool.timeoutHintMs && tool.timeoutHintMs > maxHint) {
          maxHint = tool.timeoutHintMs;
        }
      }
      if (maxHint > 0) {
        threshold = Math.max(threshold, maxHint + 30_000);
      }
    }
  } else if (run.phase === "thinking" && isHighEffort) {
    threshold = Math.round(safeBase * 2);
  }

  if (run.stallCount > 0) {
    threshold = Math.round(threshold * Math.min(4, 2 ** run.stallCount));
  }
  return Math.max(safeBase, Math.min(maxAllowed, threshold));
}

function buildEmptyResultFallback(opts: {
  turnNumber: number;
  toolCallCount: number;
  lastReasoning?: string;
}): string {
  const headerParts = [
    `[Subagent completed turn ${opts.turnNumber} without emitting a final visible text message`,
  ];
  if (opts.toolCallCount > 0) {
    headerParts.push(`after ${opts.toolCallCount} tool call(s)`);
  }
  const header = `${headerParts.join(" ")}. Use send() if you need it to continue.]`;
  const reasoning = opts.lastReasoning?.trim();
  if (!reasoning) return header;
  const excerpt =
    reasoning.length > MAX_FALLBACK_REASONING_CHARS
      ? `...${reasoning.slice(-MAX_FALLBACK_REASONING_CHARS)}`
      : reasoning;
  return `${header}\n\n[Final reasoning excerpt]\n${excerpt}`;
}

interface PendingBridgeApproval {
  reqId: string;
  interactionId: string;
  taskId: string;
  approver: string;
  resolve: (decision: RuntimePermissionDecision) => void;
  resolved: boolean;
}

interface PendingBridgeUserInput {
  qid: string;
  interactionId: string;
  taskId: string;
  recipient: string;
  questions: RuntimeUserInputQuestion[];
  resolve: (response: RuntimeUserInputResponse) => void;
  resolved: boolean;
}

export interface BridgeForkResult {
  task: BridgeTaskRecord;
  sourceTaskId: string;
  forkMode: "native" | "handoff";
}

export interface BridgeWakeResult {
  task: BridgeTaskRecord;
  woke: boolean;
  delivery: "steered" | "queued" | "resumed" | "tier_updated" | "already_running" | "already_queued";
}

export interface BridgeWaitTaskSummary {
  taskId: string;
  name?: string;
  harnessId: string;
  modelRef?: string;
  status: BridgeTaskStatus;
  turnsCompleted: number;
  eventCount?: number;
  lastToolName?: string;
  elapsedMs?: number;
  stalled?: boolean;
  result: string;
  error?: string;
  worktreePath?: string;
  workspaceStatus?: BridgeWorkspaceStatus;
  filesChanged?: string[];
  diffStat?: string;
}

export interface BridgeWaitResult {
  status: "ready" | "pending" | "timeout" | "idle_empty";
  timedOut?: boolean;
  exitCode: 0 | 3 | 4;
  caller: string;
  count: number;
  lines: string[];
  hint: string;
  requestedTimeoutMs?: number;
  effectiveTimeoutMs?: number;
  tasks?: BridgeWaitTaskSummary[];
}

export interface BridgeTaskListResult {
  tasks: BridgeTaskRecord[];
  totalCount: number;
  returnedCount: number;
  activeCount: number;
  truncatedCount: number;
}

export interface BridgeGcResult {
  removed: string[];
  prunedBusEvents: number;
  prunedSessionEvents: number;
  prunedBridgeEvents: number;
  dbSizeBeforeBytes: number;
  dbSizeAfterBytes: number;
  walSizeBeforeBytes: number;
  walSizeAfterBytes: number;
  walFramesCheckpointed: number;
  vacuumed: boolean;
}

export interface BridgeRunResult {
  task: BridgeTaskRecord;
  status: BridgeTaskStatus;
  result: string;
  error?: string;
  worktreePath?: string;
  workspaceStatus?: BridgeWorkspaceStatus;
  filesChanged?: string[];
  diffStat?: string;
  timedOut: boolean;
}

export interface BridgeInboxResult {
  batchId: string;
  caller: string;
  items: PackedInboxItem[];
  remainingCount: number;
  estimatedTokens: number;
  formatted: string;
}

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

function makeBatchId(): string {
  return `plexus:${randomBytes(6).toString("hex")}`;
}

function makeTaskId(harnessId: string): string {
  const clean = harnessId.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "agent";
  return `bt_${clean}_${randomBytes(4).toString("hex")}`;
}

function parseQueuedPrompts(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseFilesChanged(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : undefined;
  } catch {
    return undefined;
  }
}

function decodeTaskRow(row: RawBridgeTaskRow): BridgeTaskRecord {
  const queued = parseQueuedPrompts(row.queued_json);
  const filesChanged = parseFilesChanged(row.files_changed_json);
  return BridgeTaskRecordSchema.parse({
    taskId: row.task_id,
    sessionId: row.session_id,
    ...(row.name ? { name: row.name } : {}),
    caller: row.caller,
    ...(row.parent_task_id ? { parentTaskId: row.parent_task_id } : {}),
    depth: Number(row.depth),
    harnessId: row.harness_id,
    ...(row.model_ref ? { modelRef: row.model_ref } : {}),
    ...(row.effort ? { effort: row.effort } : {}),
    tier: row.tier,
    cwd: row.cwd,
    ...(row.workspace_mode ? { workspaceMode: row.workspace_mode } : {}),
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.repo_root ? { repoRoot: row.repo_root } : {}),
    ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
    ...(row.workspace_status ? { workspaceStatus: row.workspace_status } : {}),
    ...(filesChanged ? { filesChanged } : {}),
    ...(row.diff_stat !== null && row.diff_stat !== undefined ? { diffStat: row.diff_stat } : {}),
    status: row.status,
    stalled: Boolean(row.stalled),
    turnsCompleted: Number(row.turns_completed),
    queuedMessages: queued.length,
    ...(row.last_result !== null ? { lastResult: row.last_result } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.timeout_ms !== null ? { timeoutMs: Number(row.timeout_ms) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  });
}

function decodeEventRow(row: RawBridgeEventRow): BridgeEventRecord {
  return {
    seq: Number(row.seq),
    taskId: row.task_id,
    kind: row.kind,
    recipient: row.recipient,
    summary: row.summary,
    ...(row.body !== null ? { body: row.body } : {}),
    ...(row.turn !== null ? { turn: Number(row.turn) } : {}),
    ...(row.ref_id !== null ? { refId: row.ref_id } : {}),
    ...(row.from_task_id !== null ? { fromTaskId: row.from_task_id } : {}),
    wakesWait: Boolean(row.wakes_wait),
    createdAt: Number(row.created_at),
  };
}

/**
 * Durable WAL SQLite-backed L1 Universal Agent Bridge unified with PlexusDaemon.
 * Allows any host agent or user to spawn, steer, resume, message, approve, and inspect
 * any configured Agent Harness while mirroring 1:1 into Sessions and Needs You.
 */
export class BridgeService {
  readonly maxDepth: number;
  readonly stallTimeoutMs: number;
  readonly notifiers = new HostNotifierRegistry();

  private readonly maxConcurrentOverride?: number;
  private readonly maxActiveOverride?: number;
  private readonly defaultTimeoutOverride?: number;
  private readonly transientRetryBaseMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly activeRuns = new Map<string, ActiveBridgeRun>();
  private readonly activeSlotCallers = new Map<string, string>();
  private readonly pendingSlotQueue = new Map<string, PendingBridgeSlot>();
  private readonly activeLoops = new Set<Promise<void>>();
  private readonly pendingApprovals = new Map<string, PendingBridgeApproval>();
  private readonly pendingUserInputs = new Map<string, PendingBridgeUserInput>();
  private readonly handledReplyInteractionIds = new Set<string>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly unsubscribeInteractionResolved: () => void;
  private disposed = false;

  constructor(
    private readonly daemon: PlexusDaemon,
    opts: BridgeServiceOptions = {},
  ) {
    this.maxDepth = opts.maxDepth ?? 4;
    this.maxConcurrentOverride = opts.maxConcurrentPerCaller;
    this.maxActiveOverride = opts.maxActivePerCaller;
    this.defaultTimeoutOverride = opts.defaultTimeoutMs;
    this.transientRetryBaseMs = Math.max(0, Math.round(opts.transientRetryBaseMs ?? 2_000));
    this.env = opts.env ?? process.env;
    this.stallTimeoutMs = opts.stallTimeoutMs ?? 180_000;

    // Default bus accelerator: broadcast bridge events over PlexusDaemon SSE/WebSocket bus.
    this.notifiers.register({
      id: "plexus-bus",
      matches: () => true,
      notify: ({ event, task }) => {
        this.daemon.bus.publish({
          scope: `bridge:${task.taskId}`,
          type: `bridge.${event.kind}`,
          senderId: task.taskId,
          targetIds: [event.recipient],
          payload: { event, task },
        });
      },
    });

    // Dual-settlement bridge: when a human answers a non-blocking subagent question (e.g. Codex
    // `agentMessage.questions` or `bridge.ask`) directly in Needs You, automatically deliver the
    // formatted answer back to the bridged subagent without requiring a separate CLI/MCP `reply`.
    this.unsubscribeInteractionResolved = this.daemon.interactions.onResolved(
      (interaction, decision, responderId) => {
        if (this.disposed || !this.daemon.db.isOpen) return;
        if (!interaction.scope.startsWith("bridge:")) return;
        if (interaction.sourceKind === "acp_permission") return;
        if (decision.outcome === "cancelled") return;
        if (this.pendingUserInputs.has(interaction.interactionId)) return;
        if (this.handledReplyInteractionIds.has(interaction.interactionId)) return;
        const taskId = interaction.scope.slice("bridge:".length);
        if (!taskId) return;
        const normalized =
          interaction.questions && interaction.questions.length > 0
            ? normalizeUserInputAnswers(interaction.questions, decision)
            : undefined;
        const formatted =
          (normalized && formatUserInputAnswersSummary(interaction.questions, normalized)) ||
          decision.text?.trim() ||
          decision.label?.trim() ||
          decision.value?.trim() ||
          decision.reason?.trim() ||
          "";
        if (!formatted) return;
        const safeCaller = responderId === "human" || responderId === "ui" ? "user" : responderId;
        queueMicrotask(() => {
          if (this.disposed || !this.daemon.db.isOpen) return;
          void this.send(taskId, {
            prompt: `[Answer to ${interaction.interactionId}]\n${formatted}`,
            caller: safeCaller || "user",
          }).catch(() => {});
        });
      },
    );

    this.recoverInterruptedTasksOnStartup();
    this.daemon.registerActiveWorkCounter(() => this.activeSlotCallers.size + this.pendingSlotQueue.size);
  }

  /** Resolves live per-caller concurrency & timeout limits (constructor override > env > settings.json > default). */
  getEffectiveLimits(): BridgeRuntimeSettings {
    const persisted = this.daemon.settings.get().bridge;
    const envMaxConcurrent = parseNonNegativeIntEnv(this.env.PLEXUS_BRIDGE_MAX_CONCURRENT);
    const envMaxActive = parseNonNegativeIntEnv(this.env.PLEXUS_BRIDGE_MAX_ACTIVE);
    const envDefaultTimeout = parseNonNegativeIntEnv(this.env.PLEXUS_BRIDGE_DEFAULT_TIMEOUT_MS);
    return {
      maxConcurrentPerCaller:
        this.maxConcurrentOverride ??
        envMaxConcurrent ??
        persisted?.maxConcurrentPerCaller ??
        DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
      maxActivePerCaller:
        this.maxActiveOverride ??
        envMaxActive ??
        persisted?.maxActivePerCaller ??
        DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER,
      defaultTimeoutMs:
        this.defaultTimeoutOverride ??
        envDefaultTimeout ??
        persisted?.defaultTimeoutMs ??
        DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS,
    };
  }

  get defaultTimeoutMs(): number {
    return this.getEffectiveLimits().defaultTimeoutMs;
  }

  get maxConcurrentPerCaller(): number {
    return this.getEffectiveLimits().maxConcurrentPerCaller;
  }

  get maxActivePerCaller(): number {
    return this.getEffectiveLimits().maxActivePerCaller;
  }

  /** Called after hot-reloading `settings.json` bridge limits to immediately start eligible queued tasks. */
  onLimitsUpdated(): void {
    this.drainPendingSlotQueue();
  }

  private countActiveSlotsForCaller(caller: string): number {
    let count = 0;
    for (const c of this.activeSlotCallers.values()) {
      if (c === caller) count += 1;
    }
    return count;
  }

  /** Transitions any persisted in-flight tasks from a previous daemon lifetime to resumable `interrupted`. */
  private recoverInterruptedTasksOnStartup(): void {
    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE status IN ('running', 'queued')`)
      .all() as unknown as RawBridgeTaskRow[];
    const now = Date.now();
    for (const row of rows) {
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'interrupted', stalled = 0, updated_at = ? WHERE task_id = ?`,
        now,
        row.task_id,
      );
      this.daemon.sessions.updateStatus(row.session_id, "idle", now);
      this.recordEvent({
        taskId: row.task_id,
        kind: "interrupted",
        recipient: row.caller,
        summary: "Daemon restarted while task was in flight; use send to resume native session.",
        wakesWait: true,
      });
    }
  }

  private notifyWaiters(caller: string): void {
    const set = this.waiters.get(caller);
    if (!set) return;
    for (const fn of [...set]) {
      fn();
    }
  }

  private getTaskRow(taskId: string): RawBridgeTaskRow | undefined {
    return this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE task_id = ?`)
      .get(taskId) as RawBridgeTaskRow | undefined;
  }

  /** Resolves a task by exact `taskId` OR by caller-scoped alias `name`. */
  resolveTask(ref: string, caller?: string): BridgeTaskRecord | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const direct = this.getTaskRow(trimmed);
    if (direct) return decodeTaskRow(direct);
    if (caller) {
      const normalizedCaller = parseCallerIdentity(caller).raw;
      const byAlias = this.daemon.db
        .prepare(`SELECT * FROM plexus_bridge_tasks WHERE caller = ? AND name = ?`)
        .get(normalizedCaller, trimmed) as RawBridgeTaskRow | undefined;
      if (byAlias) return decodeTaskRow(byAlias);
    }
    const fallbackAlias = this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE name = ? ORDER BY updated_at DESC LIMIT 1`)
      .get(trimmed) as RawBridgeTaskRow | undefined;
    return fallbackAlias ? decodeTaskRow(fallbackAlias) : undefined;
  }

  listTasks(
    opts: {
      caller?: string;
      status?: BridgeTaskStatus;
      taskIds?: readonly string[];
      activeOnly?: boolean;
      limit?: number;
      truncatePreviews?: boolean;
    } = {},
  ): BridgeTaskRecord[] {
    return this.listTasksSummary(opts).tasks;
  }

  listTasksSummary(
    opts: {
      caller?: string;
      status?: BridgeTaskStatus;
      taskIds?: readonly string[];
      activeOnly?: boolean;
      limit?: number;
      truncatePreviews?: boolean;
    } = {},
  ): BridgeTaskListResult {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    const normalizedCaller = opts.caller ? parseCallerIdentity(opts.caller).raw : undefined;
    if (normalizedCaller) {
      clauses.push("caller = ?");
      params.push(normalizedCaller);
    }
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    } else if (opts.activeOnly) {
      clauses.push("status IN ('queued', 'running', 'waiting')");
    }
    if (opts.taskIds && opts.taskIds.length > 0) {
      const resolvedIds = opts.taskIds
        .map((ref) => this.resolveTask(ref, normalizedCaller)?.taskId ?? ref.trim())
        .filter(Boolean);
      if (resolvedIds.length === 0) {
        return { tasks: [], totalCount: 0, returnedCount: 0, activeCount: 0, truncatedCount: 0 };
      }
      clauses.push(`task_id IN (${resolvedIds.map(() => "?").join(", ")})`);
      params.push(...resolvedIds);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const countsRow = this.daemon.db
      .prepare(
        `SELECT
           COUNT(*) AS total_cnt,
           SUM(CASE WHEN status IN ('queued', 'running', 'waiting') THEN 1 ELSE 0 END) AS active_cnt
         FROM plexus_bridge_tasks ${where}`,
      )
      .get(...params) as { total_cnt?: number; active_cnt?: number } | undefined;
    const totalCount = Number(countsRow?.total_cnt ?? 0);
    const activeCount = Number(countsRow?.active_cnt ?? 0);

    const limitVal =
      opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.floor(opts.limit)
        : undefined;
    const limitSql = limitVal !== undefined ? " LIMIT ?" : "";
    const queryParams: SQLInputValue[] =
      limitVal !== undefined ? [...params, limitVal] : [...params];
    const rows = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_tasks ${where}
         ORDER BY CASE WHEN status IN ('running', 'queued', 'waiting') THEN 0 ELSE 1 END ASC,
                  updated_at DESC${limitSql}`,
      )
      .all(...queryParams) as unknown as RawBridgeTaskRow[];

    const capPreview = (text: string | undefined, maxChars: number): string | undefined => {
      if (!text || text.length <= maxChars) return text;
      return `${text.slice(0, maxChars)}... [truncated ${text.length - maxChars} chars; call action='result' for full text]`;
    };

    const tasks = rows.map((row) => {
      const decoded = decodeTaskRow(row);
      if (!opts.truncatePreviews) return decoded;
      return {
        ...decoded,
        ...(decoded.lastResult !== undefined
          ? { lastResult: capPreview(decoded.lastResult, 600) }
          : {}),
        ...(decoded.lastError !== undefined
          ? { lastError: capPreview(decoded.lastError, 400) }
          : {}),
      };
    });

    return {
      tasks,
      totalCount,
      returnedCount: tasks.length,
      activeCount,
      truncatedCount: Math.max(0, totalCount - tasks.length),
    };
  }

  private recordTaskModelHealth(
    task: Pick<BridgeTaskRecord, "sessionId" | "harnessId" | "modelRef" | "effort">,
    ok: boolean,
    info: { latencyMs?: number; errorText?: string },
  ): void {
    const storedTarget = this.daemon.sessions.get(task.sessionId)?.modelTarget;
    const target = storedTarget ?? this.buildModelTarget(task.harnessId, task.modelRef, task.effort);
    const providerId = target.providerId || task.harnessId;
    const modelId = target.modelId || "default";
    if (ok) {
      this.daemon.gateway.recordHealthSuccess(providerId, modelId, info.latencyMs ?? 0, {
        harnessId: task.harnessId,
      });
    } else {
      const rawErr = info.errorText ?? "Turn failed";
      const parsed = parseStructuredUpstreamError(rawErr);
      this.daemon.gateway.recordHealthFailure(providerId, modelId, rawErr, {
        harnessId: task.harnessId,
        ...(parsed.httpStatus !== undefined ? { status: parsed.httpStatus } : {}),
        ...(parsed.errorType ? { errorType: parsed.errorType } : {}),
      });
    }
  }

  private cancelPendingApprovalsForTask(
    taskId: string,
    sessionId: string,
    reason: string,
    opts?: { keepAsyncQuestions?: boolean },
  ): void {
    for (const [reqId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.taskId === taskId && !pending.resolved) {
        pending.resolved = true;
        this.pendingApprovals.delete(reqId);
        try {
          this.daemon.interactions.cancel(pending.interactionId, reason);
        } catch {
          // Ignore already resolved interaction.
        }
        pending.resolve({ outcome: "cancelled" });
      }
    }
    for (const [qid, pending] of [...this.pendingUserInputs.entries()]) {
      if (pending.taskId === taskId && !pending.resolved) {
        pending.resolved = true;
        this.pendingUserInputs.delete(qid);
        try {
          this.daemon.interactions.cancel(pending.interactionId, reason);
        } catch {
          // Ignore already resolved interaction.
        }
        pending.resolve({ outcome: "cancelled" });
      }
    }
    if (!opts?.keepAsyncQuestions && this.daemon.db.isOpen) {
      this.daemon.interactions.cancelBySession(sessionId, reason);
    }
  }

  private resolveApprover(task: BridgeTaskRecord): string {
    let cursor: BridgeTaskRecord | undefined = task;
    while (cursor?.parentTaskId) {
      const parentRow = this.getTaskRow(cursor.parentTaskId);
      if (!parentRow) break;
      const parent = decodeTaskRow(parentRow);
      if (parent.tier === "full") {
        return `task:${parent.taskId}`;
      }
      cursor = parent;
    }
    return cursor?.caller ?? task.caller;
  }

  private recordEvent(input: {
    taskId: string;
    kind: BridgeEventKind;
    recipient: string;
    summary: string;
    body?: string;
    turn?: number;
    refId?: string;
    fromTaskId?: string;
    wakesWait?: boolean;
  }): BridgeEventRecord {
    const now = Date.now();
    const wakes = input.wakesWait ?? ACTIONABLE_BRIDGE_EVENT_KINDS.has(input.kind);
    const res = this.daemon.db.run(
      `INSERT INTO plexus_bridge_events (
        task_id, kind, recipient, summary, body, turn, ref_id, from_task_id, wakes_wait, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.taskId,
      input.kind,
      input.recipient,
      input.summary,
      input.body ?? null,
      input.turn ?? null,
      input.refId ?? null,
      input.fromTaskId ?? null,
      wakes ? 1 : 0,
      now,
    );
    const seq = Number(res.lastInsertRowid);
    const event: BridgeEventRecord = {
      seq,
      taskId: input.taskId,
      kind: input.kind,
      recipient: input.recipient,
      summary: input.summary,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.turn !== undefined ? { turn: input.turn } : {}),
      ...(input.refId ? { refId: input.refId } : {}),
      ...(input.fromTaskId ? { fromTaskId: input.fromTaskId } : {}),
      wakesWait: wakes,
      createdAt: now,
    };

    const taskRow = this.getTaskRow(input.taskId);
    if (taskRow) {
      void this.notifiers.dispatch({ event, task: decodeTaskRow(taskRow) });
    }
    if (wakes) {
      this.notifyWaiters(input.recipient);
    }
    return event;
  }

  private buildModelTarget(harnessId: string, rawModel?: string, rawEffort?: string): ModelTarget {
    if (!rawModel?.trim()) {
      return {
        harnessId,
        providerId: harnessId,
        modelId: "default",
        ...(rawEffort ? { thinking: { mode: "effort", effort: rawEffort as NonNullable<ModelTarget["thinking"]>["effort"] } } : {}),
      };
    }
    const parsed = parseModelRef(rawModel, {
      knownHarnessIds: this.daemon.listAdapters().map((a) => a.harnessId),
      knownProviderIds: this.daemon.providers.list().map((p) => p.id),
      defaultExternalHarnessId: harnessId,
    });
    const effort = (rawEffort?.trim() || parsed.effort)?.toLowerCase() as
      | NonNullable<ModelTarget["thinking"]>["effort"]
      | undefined;
    return {
      harnessId,
      providerId: parsed.providerId === "default" ? harnessId : parsed.providerId,
      modelId: parsed.modelId || "default",
      ...(effort ? { thinking: { mode: "effort", effort } } : {}),
    };
  }

  private resolveAuthorizedCallerIdentity(
    rawBodyCaller: string | undefined,
    requestCtx?: {
      callerHost?: string;
      authenticatedTaskId?: string;
      authenticatedSessionId?: string;
      callerConflict?: string;
      isScopedToken?: boolean;
    },
  ): ReturnType<typeof parseCallerIdentity> {
    if (requestCtx?.callerConflict) {
      throw new BridgeError(403, requestCtx.callerConflict);
    }
    const hasExplicitBodyCaller =
      typeof rawBodyCaller === "string" && rawBodyCaller.trim().length > 0;
    const rawParsedCaller = parseCallerIdentity(rawBodyCaller ?? "user");
    const authTaskId = requestCtx?.authenticatedTaskId?.trim();
    if (authTaskId) {
      if (hasExplicitBodyCaller) {
        if (rawParsedCaller.isUser) {
          throw new BridgeError(
            403,
            `Authenticated bridge task "${authTaskId}" cannot impersonate "user" caller`,
          );
        }
        if (rawParsedCaller.taskId && rawParsedCaller.taskId !== authTaskId) {
          throw new BridgeError(
            403,
            `Authenticated bridge task "${authTaskId}" cannot spoof task "${rawParsedCaller.taskId}"`,
          );
        }
        if (!rawParsedCaller.taskId) {
          throw new BridgeError(
            403,
            `Authenticated bridge task "${authTaskId}" cannot spoof root caller "${rawParsedCaller.raw}"`,
          );
        }
      }
      return {
        raw: `task:${authTaskId}`,
        isUser: false,
        taskId: authTaskId,
        ...(rawParsedCaller.host ? { host: rawParsedCaller.host } : {}),
        ...(rawParsedCaller.hostSessionId ? { hostSessionId: rawParsedCaller.hostSessionId } : {}),
      };
    }
    if (requestCtx?.isScopedToken) {
      // INV-2: A scoped child session without a bound bridge task (e.g. a workflow child)
      // MUST NEVER default to root `"user"` or impersonate any `task:*` / root caller.
      const sessionId = requestCtx.authenticatedSessionId?.trim() || "scoped";
      if (hasExplicitBodyCaller) {
        throw new BridgeError(
          403,
          `Scoped child session "${sessionId}" cannot impersonate caller "${rawParsedCaller.raw}"`,
        );
      }
      return {
        raw: `session:${sessionId}`,
        isUser: false,
      };
    }
    return rawParsedCaller;
  }

  /**
   * Spawns a new bridged subagent task under strict caller identity, monotonic tier,
   * depth, concurrency, and alias invariants, mirroring 1:1 into `plexus_sessions`.
   */
  async spawn(
    rawInput: unknown,
    requestCtx?: {
      callerHost?: string;
      authenticatedTaskId?: string;
      authenticatedSessionId?: string;
      callerConflict?: string;
      isScopedToken?: boolean;
    },
  ): Promise<BridgeTaskRecord> {
    const input = BridgeSpawnRequestSchema.parse(rawInput);

    // INV-2: Enforce authenticated child task identity from scoped session token / header
    // so nested subagents can NEVER spoof `caller: "user"` or another task to bypass tier caps.
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);

    const caller = parsedCaller.raw;
    const effectiveCallerHost = parsedCaller.host ?? requestCtx?.callerHost?.trim() ?? undefined;
    const effectiveCallerSessionId = parsedCaller.hostSessionId;
    const routing = this.daemon.settings.get().subagentRouting;

    let resolvedHarnessId = input.harnessId?.trim() || "";
    let resolvedModel = input.model?.trim() || undefined;
    let resolvedEffort = input.effort?.trim() || undefined;

    if (!resolvedHarnessId) {
      const knownHarnesses = this.daemon.listAdapters().map((a) => a.harnessId);
      const knownProviders = this.daemon.providers.list().map((p) => p.id);
      if (!resolvedModel && routing.mode === "native") {
        throw new BridgeError(
          400,
          'Subagent routing mode is "native": pass an explicit harnessId or model when invoking Plexus Bridge, or switch subagentRouting.mode to "plexus_default" or "plexus_only".',
        );
      }
      const fallbackRef = resolvedModel || routing.defaultTarget?.trim();
      if (!fallbackRef) {
        throw new BridgeError(
          400,
          "harnessId is required unless a default subagent target is configured in Plexus Settings (subagentRouting.defaultTarget)",
        );
      }
      const parsedRef = parseModelRef(fallbackRef, {
        knownHarnessIds: knownHarnesses,
        knownProviderIds: knownProviders,
      });
      if (!parsedRef.harnessId) {
        throw new BridgeError(
          400,
          `Unable to resolve target runtime harness from "${fallbackRef}"; use canonical "harness:provider/model$effort" format`,
        );
      }
      resolvedHarnessId = parsedRef.harnessId;
      resolvedModel = parsedRef.baseValue || resolvedModel;
      resolvedEffort = resolvedEffort || parsedRef.effort;
    }

    let parentTask: BridgeTaskRecord | undefined;
    let depth = 0;

    if (parsedCaller.taskId) {
      const parentRow = this.getTaskRow(parsedCaller.taskId);
      if (!parentRow) {
        throw new BridgeError(404, `Parent bridge task "${parsedCaller.taskId}" not found`);
      }
      parentTask = decodeTaskRow(parentRow);
      depth = parentTask.depth + 1;
      if (depth > this.maxDepth) {
        throw new BridgeError(
          400,
          `Maximum bridge nesting depth (${this.maxDepth}) exceeded by task "${parentTask.taskId}"`,
        );
      }
    }

    const rawCwd =
      input.cwd?.trim() ||
      parentTask?.cwd?.trim() ||
      this.daemon.resolveHostWorkspaceCwd({
        ...(effectiveCallerHost ? { host: effectiveCallerHost } : {}),
        ...(effectiveCallerSessionId ? { sessionId: effectiveCallerSessionId } : {}),
      });
    if (!rawCwd) {
      throw new BridgeError(
        400,
        "cwd is required: pass the lead agent's active workspace directory",
      );
    }
    const resolvedCwd = resolve(rawCwd);

    const inheritedPolicy = this.daemon.getInheritedHostPermissionPolicy({
      ...(effectiveCallerHost ? { host: effectiveCallerHost } : {}),
      ...(effectiveCallerSessionId ? { sessionId: effectiveCallerSessionId } : {}),
    });
    const effectiveTier: BridgePermissionTier =
      input.tier ??
      parentTask?.tier ??
      (inheritedPolicy ? permissionPolicyToBridgeTier(inheritedPolicy) : undefined) ??
      routing.defaultTier ??
      "work";

    if (parentTask && !canDelegateBridgeTier(parentTask.tier, effectiveTier)) {
      throw new BridgeError(
        403,
        `Permission escalation denied: "${parentTask.tier}" task "${parentTask.taskId}" cannot spawn "${effectiveTier}" child`,
      );
    }

    const limits = this.getEffectiveLimits();
    const activeCountRow = this.daemon.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM plexus_bridge_tasks WHERE caller = ? AND status IN ('queued', 'running')`,
      )
      .get(caller) as { cnt: number };
    if (
      limits.maxConcurrentPerCaller > 0 &&
      Number(activeCountRow.cnt) >= limits.maxConcurrentPerCaller
    ) {
      throw new BridgeError(
        429,
        `Caller "${caller}" reached active bridge concurrency limit (${limits.maxConcurrentPerCaller})`,
      );
    }

    if (input.name) {
      const existingAlias = this.daemon.db
        .prepare(`SELECT task_id FROM plexus_bridge_tasks WHERE caller = ? AND name = ?`)
        .get(caller, input.name) as { task_id: string } | undefined;
      if (existingAlias) {
        throw new BridgeError(
          409,
          `Task alias "${input.name}" is already in use for caller "${caller}" (${existingAlias.task_id})`,
        );
      }
    }

    const adapter = await this.daemon.getAdapterWithHotReload(resolvedHarnessId);
    if (!adapter || !(await adapter.runtime.isAvailable())) {
      throw new BridgeError(400, `Harness "${resolvedHarnessId}" is not registered or unavailable`);
    }

    const taskId = makeTaskId(resolvedHarnessId);
    const sessionId = `sess_${taskId}`;
    const modelTarget = this.buildModelTarget(resolvedHarnessId, resolvedModel, resolvedEffort);
    const parentStoredPolicy = parentTask
      ? this.daemon.sessions.getWithMetadata(parentTask.sessionId)?.metadata.bridgePermissionPolicy
      : undefined;
    const { permission, permissionPolicy } = resolveBridgePermissions({
      effectiveTier,
      explicitTier: input.tier,
      inheritedPolicy,
      storedPolicy: parentStoredPolicy,
    });
    const now = Date.now();
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    const displayRole = input.role?.trim() || input.name || `${resolvedHarnessId} subagent`;
    const workspaceMode: BridgeWorkspaceMode = input.workspaceMode ?? "inherit";

    let effectiveCwd = resolvedCwd;
    let worktreePath: string | undefined;
    let repoRoot: string | undefined;
    let baseCommit: string | undefined;
    let workspaceStatus: BridgeWorkspaceStatus | undefined;

    if (workspaceMode === "worktree" || workspaceMode === "share") {
      try {
        const provisioned = await createBridgeWorktree({
          cwd: resolvedCwd,
          taskId,
          worktreesDir: this.daemon.paths.worktreesDir,
        });
        effectiveCwd = provisioned.effectiveCwd;
        worktreePath = provisioned.worktreePath;
        repoRoot = provisioned.repoRoot;
        baseCommit = provisioned.baseCommit;
        workspaceStatus = "active";
      } catch (err) {
        throw new BridgeError(400, err instanceof Error ? err.message : String(err));
      }
    }

    const sessionRecord: SessionRecord = {
      sessionId,
      harnessId: resolvedHarnessId,
      runtimeTier: adapter.runtime.tier,
      modelTarget,
      cwd: effectiveCwd,
      workspaceMode: worktreePath ? "share" : "inherit",
      ...(worktreePath ? { workspacePath: worktreePath } : {}),
      status: "idle",
      ...(parentTask ? { parentSessionId: parentTask.sessionId } : {}),
      role: displayRole,
      createdAt: now,
      updatedAt: now,
    };

    try {
      this.daemon.db.transaction(() => {
        this.daemon.db.run(
          `INSERT INTO plexus_bridge_tasks (
            task_id, session_id, name, caller, parent_task_id, depth, harness_id, model_ref, effort,
            tier, cwd, workspace_mode, worktree_path, repo_root, base_commit, workspace_status,
            status, stalled, turns_completed, queued_json, timeout_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, '[]', ?, ?, ?)`,
          taskId,
          sessionId,
          input.name ?? null,
          caller,
          parentTask?.taskId ?? null,
          depth,
          resolvedHarnessId,
          resolvedModel ?? null,
          resolvedEffort ?? null,
          effectiveTier,
          effectiveCwd,
          workspaceMode,
          worktreePath ?? null,
          repoRoot ?? null,
          baseCommit ?? null,
          workspaceStatus ?? null,
          timeoutMs,
          now,
          now,
        );
        this.daemon.sessions.upsert(sessionRecord, {
          mode: "bridge",
          scopeId: `bridge:${taskId}`,
          metadata: {
            bridgeTaskId: taskId,
            bridgeCaller: caller,
            bridgeTier: effectiveTier,
            bridgePermissionPolicy: permissionPolicy,
            plexusOwnedNativeSession: true,
            ...(worktreePath ? { worktreePath, repoRoot, baseCommit } : {}),
          },
        });
      });
    } catch (err) {
      if (worktreePath) {
        await removeBridgeWorktree({ repoRoot, worktreePath }).catch(() => {});
      }
      throw err;
    }

    this.recordEvent({
      taskId,
      kind: "spawned",
      recipient: caller,
      summary: `Spawned ${resolvedHarnessId} (${effectiveTier}${worktreePath ? ", worktree" : ""}) task ${input.name ?? taskId}`,
      wakesWait: false,
    });

    const slotSpec: PendingBridgeSlot = {
      taskId,
      sessionId,
      caller,
      harnessId: resolvedHarnessId,
      prompt: input.prompt,
      timeoutMs,
      cwd: effectiveCwd,
      workspaceMode,
      ...(worktreePath ? { worktreePath } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      modelTarget,
      permission,
      permissionPolicy,
      effectiveTier,
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      ...(parentTask ? { parentSessionId: parentTask.sessionId } : {}),
      role: displayRole,
    };

    const currentActiveForCaller = this.countActiveSlotsForCaller(caller);
    if (limits.maxActivePerCaller > 0 && currentActiveForCaller >= limits.maxActivePerCaller) {
      this.pendingSlotQueue.set(taskId, slotSpec);
      return decodeTaskRow(this.getTaskRow(taskId)!);
    }

    this.activeSlotCallers.set(taskId, caller);
    try {
      const spawned = await adapter.runtime.spawnSession({
        sessionId,
        cwd: effectiveCwd,
        modelTarget,
        permission,
        permissionPolicy,
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        ...(parentTask ? { parentSessionId: parentTask.sessionId } : {}),
        role: displayRole,
        envOverrides: {
          PLEXUS_BRIDGE_TASK_ID: taskId,
          PLEXUS_HOME: this.daemon.paths.homeDir,
        },
      });

      this.daemon.sessions.upsert(
        {
          ...spawned,
          workspaceMode: worktreePath ? "share" : spawned.workspaceMode,
          ...(worktreePath ? { workspacePath: worktreePath } : {}),
        },
        {
          mode: "bridge",
          scopeId: `bridge:${taskId}`,
          metadata: {
            bridgeTaskId: taskId,
            bridgeCaller: caller,
            bridgeTier: effectiveTier,
            bridgePermissionPolicy: permissionPolicy,
            plexusOwnedNativeSession: true,
            ...(worktreePath ? { worktreePath, repoRoot, baseCommit } : {}),
          },
        },
      );
    } catch (err) {
      this.activeSlotCallers.delete(taskId);
      const failAt = Date.now();
      const errText = err instanceof Error ? err.message : String(err);
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'failed', last_error = ?, updated_at = ? WHERE task_id = ?`,
        errText,
        failAt,
        taskId,
      );
      this.daemon.sessions.updateStatus(sessionId, "failed", failAt);
      if (worktreePath) {
        await removeBridgeWorktree({ repoRoot, worktreePath }).catch(() => {});
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET workspace_status = 'discarded', updated_at = ? WHERE task_id = ?`,
          Date.now(),
          taskId,
        );
      }
      this.drainPendingSlotQueue();
      throw err;
    }

    // Launch initial turn asynchronously without blocking caller spawn receipt.
    this.launchTurnLoop(taskId, input.prompt, timeoutMs, caller);

    return decodeTaskRow(this.getTaskRow(taskId)!);
  }

  /**
   * Sends a follow-up prompt (live steer if running & supported, queue if running without steer,
   * or native resume if idle/failed/interrupted/cancelled) and optionally updates idle permission tier.
   */
  async send(
    taskRef: string,
    rawInput: unknown,
    requestCtx?: {
      callerHost?: string;
      authenticatedTaskId?: string;
      authenticatedSessionId?: string;
      callerConflict?: string;
      isScopedToken?: boolean;
    },
  ): Promise<{ task: BridgeTaskRecord; delivery: "steered" | "queued" | "resumed" | "tier_updated" }> {
    const input = BridgeSendRequestSchema.parse(rawInput);
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    const task = this.resolveTask(taskRef, parsedCaller.raw);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }

    return this.daemon.lanes.enqueue(`bridge-task:${task.taskId}`, async () => {
      const freshRow = this.getTaskRow(task.taskId);
      if (!freshRow) throw new BridgeError(404, `Bridge task "${task.taskId}" not found`);
      const fresh = decodeTaskRow(freshRow);
      const queued = parseQueuedPrompts(freshRow.queued_json);

      if (input.tier && input.tier !== fresh.tier) {
        if (fresh.status === "running" || fresh.status === "queued" || this.activeRuns.has(fresh.taskId)) {
          throw new BridgeError(409, `Cannot change tier while task "${fresh.taskId}" is active`);
        }
        if (queued.length > 0) {
          throw new BridgeError(409, `Cannot change tier while task "${fresh.taskId}" has queued input`);
        }
        if (requestCtx?.isScopedToken && !parsedCaller.taskId) {
          throw new BridgeError(
            403,
            `Scoped child session "${requestCtx.authenticatedSessionId ?? "scoped"}" is not authorized to change bridge task tier`,
          );
        }
        if (parsedCaller.taskId) {
          const callerTaskRow = this.getTaskRow(parsedCaller.taskId);
          if (!callerTaskRow) {
            throw new BridgeError(
              403,
              `Unknown authenticated caller task "${parsedCaller.taskId}" cannot change tier`,
            );
          }
          if (!canDelegateBridgeTier(callerTaskRow.tier, input.tier)) {
            throw new BridgeError(
              403,
              `Caller task "${callerTaskRow.task_id}" (tier="${callerTaskRow.tier}") cannot raise tier to "${input.tier}"`,
            );
          }
        }
        if (fresh.parentTaskId) {
          const parentRow = this.getTaskRow(fresh.parentTaskId);
          if (parentRow && !canDelegateBridgeTier(parentRow.tier, input.tier)) {
            throw new BridgeError(
              403,
              `Cannot raise tier to "${input.tier}" above parent tier "${parentRow.tier}"`,
            );
          }
        }
        const childRows = this.daemon.db
          .prepare(`SELECT task_id, tier FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
          .all(fresh.taskId) as Array<{ task_id: string; tier: BridgePermissionTier }>;
        for (const child of childRows) {
          if (BRIDGE_TIER_RANK[child.tier] > BRIDGE_TIER_RANK[input.tier]) {
            throw new BridgeError(
              409,
              `Cannot lower tier to "${input.tier}" below child "${child.task_id}" tier "${child.tier}"`,
            );
          }
        }
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET tier = ?, updated_at = ? WHERE task_id = ?`,
          input.tier,
          Date.now(),
          fresh.taskId,
        );
      }

      if (!input.prompt?.trim()) {
        return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "tier_updated" };
      }

      const prompt = input.prompt.trim();
      const adapter = this.daemon.getAdapterForSession(fresh.sessionId, fresh.harnessId);
      if (!adapter || !(await adapter.runtime.isAvailable())) {
        throw new BridgeError(400, `Harness "${fresh.harnessId}" is unavailable`);
      }

      if (this.pendingSlotQueue.has(fresh.taskId)) {
        const nextQueue = [...queued, prompt];
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ?`,
          JSON.stringify(nextQueue),
          Date.now(),
          fresh.taskId,
        );
        return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
      }

      const active = this.activeRuns.get(fresh.taskId);
      if (active) {
        if (adapter.runtime.steerTurn) {
          try {
            await adapter.runtime.steerTurn(fresh.sessionId, prompt);
            this.daemon.transcripts.append(
              {
                sessionId: fresh.sessionId,
                turnIndex: fresh.turnsCompleted + 1,
                timestamp: Date.now(),
                kind: "user_message",
                text: prompt,
              },
              { scopeId: `bridge:${fresh.taskId}` },
            );
            this.recordEvent({
              taskId: fresh.taskId,
              kind: "steered",
              recipient: fresh.caller,
              summary: `Steered active turn on ${fresh.name ?? fresh.taskId}`,
              body: prompt,
              wakesWait: false,
            });
            return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "steered" };
          } catch {
            // Fall through cleanly to persistent queue if backend refuses mid-turn steer.
          }
        }

        const nextQueue = [...queued, prompt];
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ?`,
          JSON.stringify(nextQueue),
          Date.now(),
          fresh.taskId,
        );
        return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
      }

      // Idle / failed / interrupted / cancelled / waiting -> resume native session & launch turn.
      const updated = decodeTaskRow(this.getTaskRow(fresh.taskId)!);
      const storedMeta = this.daemon.sessions.getWithMetadata(updated.sessionId);
      const storedSession = storedMeta?.session;
      const pendingHandoff =
        typeof storedMeta?.metadata.pendingHandoffContext === "string" &&
        storedMeta.metadata.pendingHandoffContext.trim()
          ? storedMeta.metadata.pendingHandoffContext.trim()
          : undefined;
      const handoffFallbackOnly = storedMeta?.metadata.handoffFallbackOnly === true;
      let shouldInjectHandoff = Boolean(pendingHandoff && !handoffFallbackOnly);

      const liveStatus = await adapter.runtime.getSessionStatus(updated.sessionId);
      if (!liveStatus || liveStatus.status === "cancelled" || liveStatus.status === "failed") {
        const { permission, permissionPolicy } = resolveBridgePermissions({
          effectiveTier: updated.tier,
          storedPolicy: storedMeta?.metadata.bridgePermissionPolicy,
        });
        const target =
          storedSession?.modelTarget ??
          this.buildModelTarget(updated.harnessId, updated.modelRef, updated.effort);
        const bridgeEnvOverrides = {
          PLEXUS_BRIDGE_TASK_ID: updated.taskId,
          PLEXUS_HOME: this.daemon.paths.homeDir,
        };
        let revived: SessionRecord | undefined;
        if (storedSession?.nativeSessionId && adapter.runtime.resumeSession) {
          try {
            revived = await adapter.runtime.resumeSession({
              sessionId: updated.sessionId,
              nativeSessionId: storedSession.nativeSessionId,
              cwd: updated.cwd,
              modelTarget: target,
              permission,
              permissionPolicy,
              ...(storedSession.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
              ...(storedSession.role ? { role: storedSession.role } : {}),
              envOverrides: bridgeEnvOverrides,
            });
          } catch (resumeErr) {
            if (!pendingHandoff) throw resumeErr;
            revived = undefined;
            shouldInjectHandoff = true;
          }
        }
        if (!revived) {
          revived = await adapter.runtime.spawnSession({
            sessionId: updated.sessionId,
            cwd: updated.cwd,
            modelTarget: target,
            permission,
            permissionPolicy,
            ...(storedSession?.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
            ...(storedSession?.role ? { role: storedSession.role } : {}),
            envOverrides: bridgeEnvOverrides,
          });
          if (pendingHandoff) shouldInjectHandoff = true;
        }
        const nextMeta: Record<string, unknown> = {
          ...(storedMeta?.metadata ?? {}),
          bridgeTaskId: updated.taskId,
          bridgeCaller: updated.caller,
          bridgeTier: updated.tier,
          bridgePermissionPolicy: permissionPolicy,
          plexusOwnedNativeSession: true,
        };
        delete nextMeta.pendingHandoffContext;
        delete nextMeta.handoffFallbackOnly;
        this.daemon.sessions.upsert(revived, {
          mode: "bridge",
          scopeId: `bridge:${updated.taskId}`,
          metadata: nextMeta,
        });
      } else if (pendingHandoff && storedSession) {
        const nextMeta: Record<string, unknown> = { ...(storedMeta?.metadata ?? {}) };
        delete nextMeta.pendingHandoffContext;
        delete nextMeta.handoffFallbackOnly;
        this.daemon.sessions.upsert(storedSession, {
          mode: "bridge",
          scopeId: `bridge:${updated.taskId}`,
          metadata: nextMeta,
        });
      }

      const effectivePrompt =
        shouldInjectHandoff && pendingHandoff ? `${pendingHandoff}\n\n---\n${prompt}` : prompt;

      this.launchTurnLoop(
        updated.taskId,
        effectivePrompt,
        input.timeoutMs ?? updated.timeoutMs ?? this.defaultTimeoutMs,
        updated.caller,
      );
      return { task: decodeTaskRow(this.getTaskRow(updated.taskId)!), delivery: "resumed" };
    });
  }

  /**
   * Branches an existing bridge task into a sibling/child task under the same caller.
   * Uses native runtime `forkSession` (Codex `thread/fork`, ACP `session/fork`, Claude `--fork-session`,
   * ZCode `session/fork`) whenever on the same harness without mid-turn truncation, and seamlessly
   * falls back to transcript copy + `ContextHandoff` for cross-harness, cross-model, or mid-turn forks.
   */
  async fork(
    taskRef: string,
    rawInput: unknown = {},
    requestCtx?: {
      callerHost?: string;
      authenticatedTaskId?: string;
      authenticatedSessionId?: string;
      callerConflict?: string;
      isScopedToken?: boolean;
    },
  ): Promise<BridgeForkResult> {
    const input = BridgeForkRequestSchema.parse(rawInput ?? {});
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    const source = this.resolveTask(taskRef, parsedCaller.raw);
    if (!source) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    const caller = parsedCaller.taskId ? parsedCaller.raw : source.caller;
    const effectiveTier: BridgePermissionTier = input.tier ?? source.tier;

    // INV-2: Enforce monotonic tier ceiling against BOTH authenticated calling task AND source parent task.
    if (parsedCaller.taskId) {
      const authTaskRow = this.getTaskRow(parsedCaller.taskId);
      if (!authTaskRow) {
        throw new BridgeError(404, `Authenticated bridge task "${parsedCaller.taskId}" not found`);
      }
      if (!canDelegateBridgeTier(authTaskRow.tier, effectiveTier)) {
        throw new BridgeError(
          403,
          `Permission escalation denied: "${authTaskRow.tier}" task "${authTaskRow.task_id}" cannot fork "${effectiveTier}" task`,
        );
      }
    }
    if (source.parentTaskId) {
      const parentRow = this.getTaskRow(source.parentTaskId);
      if (parentRow && !canDelegateBridgeTier(parentRow.tier, effectiveTier)) {
        throw new BridgeError(
          403,
          `Permission escalation denied: "${parentRow.tier}" parent cannot fork "${effectiveTier}" task`,
        );
      }
    }

    const limits = this.getEffectiveLimits();
    const activeCountRow = this.daemon.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM plexus_bridge_tasks WHERE caller = ? AND status IN ('queued', 'running')`,
      )
      .get(caller) as { cnt: number };
    if (
      input.prompt?.trim() &&
      limits.maxConcurrentPerCaller > 0 &&
      Number(activeCountRow.cnt) >= limits.maxConcurrentPerCaller
    ) {
      throw new BridgeError(
        429,
        `Caller "${caller}" reached active bridge concurrency limit (${limits.maxConcurrentPerCaller})`,
      );
    }

    if (input.name) {
      const existingAlias = this.daemon.db
        .prepare(`SELECT task_id FROM plexus_bridge_tasks WHERE caller = ? AND name = ?`)
        .get(caller, input.name) as { task_id: string } | undefined;
      if (existingAlias) {
        throw new BridgeError(
          409,
          `Task alias "${input.name}" is already in use for caller "${caller}" (${existingAlias.task_id})`,
        );
      }
    }

    const knownHarnesses = this.daemon.listAdapters().map((a) => a.harnessId);
    const knownProviders = this.daemon.providers.list().map((p) => p.id);
    let targetHarnessId = input.harnessId?.trim() || source.harnessId;
    let targetModelRef = input.model?.trim() || source.modelRef;
    let targetEffort = input.effort?.trim() || source.effort;

    if (input.model?.trim() && !input.harnessId?.trim()) {
      const parsedRef = parseModelRef(input.model.trim(), {
        knownHarnessIds: knownHarnesses,
        knownProviderIds: knownProviders,
        defaultExternalHarnessId: source.harnessId,
      });
      if (parsedRef.harnessId) targetHarnessId = parsedRef.harnessId;
      targetModelRef = parsedRef.baseValue || targetModelRef;
      targetEffort = targetEffort || parsedRef.effort;
    }

    const adapter = this.daemon.getAdapter(targetHarnessId);
    if (!adapter || !(await adapter.runtime.isAvailable())) {
      throw new BridgeError(400, `Harness "${targetHarnessId}" is not registered or unavailable`);
    }

    const newTaskId = makeTaskId(targetHarnessId);
    const newSessionId = `sess_${newTaskId}`;
    const sourceSessionMeta = this.daemon.sessions.getWithMetadata(source.sessionId);
    const sourceSession = sourceSessionMeta?.session;
    const modelTarget =
      !input.model && !input.harnessId && !input.effort && sourceSession
        ? sourceSession.modelTarget
        : this.buildModelTarget(targetHarnessId, targetModelRef, targetEffort);
    const { permission, permissionPolicy } = resolveBridgePermissions({
      effectiveTier,
      explicitTier: input.tier,
      storedPolicy: sourceSessionMeta?.metadata.bridgePermissionPolicy,
    });
    const now = Date.now();
    const timeoutMs = input.timeoutMs ?? source.timeoutMs ?? this.defaultTimeoutMs;
    const displayRole =
      input.role?.trim() ||
      input.name ||
      `${source.name ?? source.taskId} (fork)`;
    const workspaceMode: BridgeWorkspaceMode = input.workspaceMode ?? "inherit";
    const baseCwd = resolve(input.cwd?.trim() || source.cwd);

    let effectiveCwd = baseCwd;
    let worktreePath: string | undefined;
    let repoRoot: string | undefined;
    let baseCommit: string | undefined;
    let workspaceStatus: BridgeWorkspaceStatus | undefined;

    if (workspaceMode === "worktree" || workspaceMode === "share") {
      try {
        const provisioned = await createBridgeWorktree({
          cwd: baseCwd,
          taskId: newTaskId,
          worktreesDir: this.daemon.paths.worktreesDir,
        });
        effectiveCwd = provisioned.effectiveCwd;
        worktreePath = provisioned.worktreePath;
        repoRoot = provisioned.repoRoot;
        baseCommit = provisioned.baseCommit;
        workspaceStatus = "active";
      } catch (err) {
        throw new BridgeError(400, err instanceof Error ? err.message : String(err));
      }
    }

    // Copy Plexus transcript history so the forked session has complete UI continuity immediately.
    const copiedEntries = this.daemon.transcripts.copyTranscript(source.sessionId, newSessionId, {
      ...(input.upToTurn !== undefined ? { upToTurnIndex: input.upToTurn } : {}),
      ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
      scopeId: `bridge:${newTaskId}`,
    });
    const pendingHandoffContext = sourceSession
      ? buildSessionTranscriptHandoffPrompt({
          sourceSession,
          entries: copiedEntries,
          targetModel: modelTarget,
          reason: "manual",
          policy: this.daemon.settings.get().handoff,
        })
      : undefined;

    const bridgeEnvOverrides = {
      PLEXUS_BRIDGE_TASK_ID: newTaskId,
      PLEXUS_HOME: this.daemon.paths.homeDir,
    };

    let forkMode: "native" | "handoff" = "handoff";
    let forkedRuntimeRecord: SessionRecord | undefined;
    const canTryNativeFork =
      targetHarnessId === source.harnessId &&
      input.upToTurn === undefined &&
      input.upToSeq === undefined &&
      Boolean(sourceSession?.nativeSessionId) &&
      typeof adapter.runtime.forkSession === "function";

    if (canTryNativeFork) {
      try {
        forkedRuntimeRecord = await adapter.runtime.forkSession!({
          sourceSessionId: source.sessionId,
          sourceNativeSessionId: sourceSession!.nativeSessionId!,
          newSessionId,
          cwd: effectiveCwd,
          modelTarget,
          permission,
          permissionPolicy,
          ...(source.parentTaskId ? { parentSessionId: `sess_${source.parentTaskId}` } : {}),
          role: displayRole,
          envOverrides: bridgeEnvOverrides,
        });
        forkMode = "native";
      } catch {
        forkedRuntimeRecord = undefined;
        forkMode = "handoff";
      }
    }

    const initialStatus: BridgeTaskStatus = input.prompt?.trim() ? "queued" : "idle";
    const sessionRecord: SessionRecord = {
      ...(forkedRuntimeRecord ?? {
        sessionId: newSessionId,
        harnessId: targetHarnessId,
        runtimeTier: adapter.runtime.tier,
        modelTarget,
        cwd: effectiveCwd,
        workspaceMode: worktreePath ? "share" : "inherit",
        status: "idle" as const,
        ...(source.parentTaskId ? { parentSessionId: `sess_${source.parentTaskId}` } : {}),
        role: displayRole,
        createdAt: now,
        updatedAt: now,
      }),
      workspaceMode: worktreePath ? "share" : "inherit",
      ...(worktreePath ? { workspacePath: worktreePath } : {}),
    };

    try {
      this.daemon.db.transaction(() => {
        this.daemon.db.run(
          `INSERT INTO plexus_bridge_tasks (
            task_id, session_id, name, caller, parent_task_id, depth, harness_id, model_ref, effort,
            tier, cwd, workspace_mode, worktree_path, repo_root, base_commit, workspace_status,
            status, stalled, turns_completed, queued_json, timeout_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '[]', ?, ?, ?)`,
          newTaskId,
          newSessionId,
          input.name ?? null,
          caller,
          source.parentTaskId ?? null,
          source.depth,
          targetHarnessId,
          targetModelRef ?? null,
          targetEffort ?? null,
          effectiveTier,
          effectiveCwd,
          workspaceMode,
          worktreePath ?? null,
          repoRoot ?? null,
          baseCommit ?? null,
          workspaceStatus ?? null,
          initialStatus,
          input.upToTurn !== undefined ? Math.min(source.turnsCompleted, input.upToTurn + 1) : source.turnsCompleted,
          timeoutMs,
          now,
          now,
        );
        this.daemon.sessions.upsert(sessionRecord, {
          mode: "bridge",
          scopeId: `bridge:${newTaskId}`,
          metadata: {
            bridgeTaskId: newTaskId,
            bridgeCaller: caller,
            bridgeTier: effectiveTier,
            bridgePermissionPolicy: permissionPolicy,
            plexusOwnedNativeSession: true,
            branchedFromSessionId: source.sessionId,
            forkedFromTaskId: source.taskId,
            forkMode,
            ...(pendingHandoffContext ? { pendingHandoffContext } : {}),
            ...(forkMode === "native" && pendingHandoffContext ? { handoffFallbackOnly: true } : {}),
            ...(worktreePath ? { worktreePath, repoRoot, baseCommit } : {}),
          },
        });
      });
    } catch (err) {
      if (forkedRuntimeRecord) {
        await adapter.runtime.cancelSession(newSessionId).catch(() => {});
      }
      if (worktreePath) {
        await removeBridgeWorktree({ repoRoot, worktreePath }).catch(() => {});
      }
      throw err;
    }

    this.daemon.transcripts.append(
      {
        sessionId: newSessionId,
        timestamp: now,
        kind: "system_notice",
        code: "session_branched",
        message: `Forked from "${source.name ?? source.taskId}" (${forkMode})`,
        metadata: { sourceTaskId: source.taskId, sourceSessionId: source.sessionId, forkMode },
      },
      { scopeId: `bridge:${newTaskId}` },
    );

    this.recordEvent({
      taskId: newTaskId,
      kind: "spawned",
      recipient: caller,
      summary: `Forked ${source.name ?? source.taskId} -> ${input.name ?? newTaskId} (${targetHarnessId}, ${forkMode})`,
      wakesWait: false,
    });

    if (input.prompt?.trim()) {
      const prompt = input.prompt.trim();
      if (forkMode === "handoff" && !forkedRuntimeRecord) {
        const spawned = await adapter.runtime.spawnSession({
          sessionId: newSessionId,
          cwd: effectiveCwd,
          modelTarget,
          permission,
          permissionPolicy,
          ...(source.parentTaskId ? { parentSessionId: `sess_${source.parentTaskId}` } : {}),
          role: displayRole,
          envOverrides: bridgeEnvOverrides,
        });
        this.daemon.sessions.upsert(
          {
            ...spawned,
            workspaceMode: worktreePath ? "share" : spawned.workspaceMode,
            ...(worktreePath ? { workspacePath: worktreePath } : {}),
          },
          {
            mode: "bridge",
            scopeId: `bridge:${newTaskId}`,
            metadata: {
              bridgeTaskId: newTaskId,
              bridgeCaller: caller,
              bridgeTier: effectiveTier,
              bridgePermissionPolicy: permissionPolicy,
              plexusOwnedNativeSession: true,
              branchedFromSessionId: source.sessionId,
              forkedFromTaskId: source.taskId,
              forkMode,
              ...(worktreePath ? { worktreePath, repoRoot, baseCommit } : {}),
            },
          },
        );
      } else if (forkMode === "native") {
        // Native fork already has live session memory; clear fallback handoff now that turn starts cleanly.
        const meta = this.daemon.sessions.getWithMetadata(newSessionId);
        if (meta) {
          const cleanedMeta = { ...meta.metadata };
          delete cleanedMeta.pendingHandoffContext;
          delete cleanedMeta.handoffFallbackOnly;
          this.daemon.sessions.upsert(meta.session, {
            mode: "bridge",
            scopeId: `bridge:${newTaskId}`,
            metadata: cleanedMeta,
          });
        }
      }
      const wirePrompt =
        forkMode === "handoff" && pendingHandoffContext
          ? `${pendingHandoffContext}\n\n---\n${prompt}`
          : prompt;
      this.launchTurnLoop(newTaskId, wirePrompt, timeoutMs, caller);
    }

    return {
      task: decodeTaskRow(this.getTaskRow(newTaskId)!),
      sourceTaskId: source.taskId,
      forkMode,
    };
  }

  /**
   * Proactively wakes an idle, waiting, interrupted, failed, queued, or active bridge task.
   * Resumes native sessions automatically, drains queued messages, or delivers an explicit nudge prompt.
   */
  async wake(taskRef: string, rawInput: unknown = {}): Promise<BridgeWakeResult> {
    const input = BridgeWakeRequestSchema.parse(rawInput ?? {});
    const caller = parseCallerIdentity(input.caller ?? "user").raw;
    const task = this.resolveTask(taskRef, caller);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }

    if (this.pendingSlotQueue.has(task.taskId)) {
      this.drainPendingSlotQueue();
      if (input.prompt?.trim()) {
        const res = await this.send(task.taskId, {
          prompt: input.prompt.trim(),
          caller,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
        return { task: res.task, woke: true, delivery: res.delivery };
      }
      return {
        task: decodeTaskRow(this.getTaskRow(task.taskId)!),
        woke: true,
        delivery: "already_queued",
      };
    }

    if (this.activeRuns.has(task.taskId)) {
      if (input.prompt?.trim()) {
        const res = await this.send(task.taskId, {
          prompt: input.prompt.trim(),
          caller,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
        return { task: res.task, woke: true, delivery: res.delivery };
      }
      return {
        task: decodeTaskRow(this.getTaskRow(task.taskId)!),
        woke: true,
        delivery: "already_running",
      };
    }

    const row = this.getTaskRow(task.taskId)!;
    const queued = parseQueuedPrompts(row.queued_json);
    let wakePrompt = input.prompt?.trim();
    if (!wakePrompt && queued.length > 0) {
      wakePrompt = queued.shift();
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ?`,
        JSON.stringify(queued),
        Date.now(),
        task.taskId,
      );
    }
    if (!wakePrompt) {
      wakePrompt = "Resume your assigned task and report your current progress or findings.";
    }

    const res = await this.send(task.taskId, {
      prompt: wakePrompt,
      caller,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return { task: res.task, woke: true, delivery: res.delivery };
  }

  private launchTurnLoop(
    taskId: string,
    initialPrompt: string,
    timeoutMs: number,
    caller: string,
  ): void {
    this.activeSlotCallers.set(taskId, caller);
    const loop = this.executeTurnLoop(taskId, initialPrompt, timeoutMs).finally(() => {
      this.activeLoops.delete(loop);
      this.activeSlotCallers.delete(taskId);
      this.drainPendingSlotQueue();
    });
    this.activeLoops.add(loop);
  }

  private drainPendingSlotQueue(): void {
    if (this.disposed || !this.daemon.db.isOpen || this.pendingSlotQueue.size === 0) return;
    const { maxActivePerCaller } = this.getEffectiveLimits();
    for (const [taskId, slot] of [...this.pendingSlotQueue.entries()]) {
      if (maxActivePerCaller > 0 && this.countActiveSlotsForCaller(slot.caller) >= maxActivePerCaller) {
        continue;
      }
      this.pendingSlotQueue.delete(taskId);
      this.activeSlotCallers.set(taskId, slot.caller);
      const loop = this.startQueuedSlot(slot).finally(() => {
        this.activeLoops.delete(loop);
        this.activeSlotCallers.delete(taskId);
        this.drainPendingSlotQueue();
      });
      this.activeLoops.add(loop);
    }
  }

  private async startQueuedSlot(slot: PendingBridgeSlot): Promise<void> {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const row = this.getTaskRow(slot.taskId);
    if (!row || row.status !== "queued") return;
    const adapter = this.daemon.getAdapter(slot.harnessId);
    if (!adapter || !(await adapter.runtime.isAvailable())) {
      const failAt = Date.now();
      const errText = `Harness "${slot.harnessId}" is not registered or unavailable`;
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, updated_at = ? WHERE task_id = ?`,
        errText,
        failAt,
        slot.taskId,
      );
      this.daemon.sessions.updateStatus(slot.sessionId, "failed", failAt);
      this.recordEvent({
        taskId: slot.taskId,
        kind: "failed",
        recipient: slot.caller,
        summary: errText,
        body: errText,
        wakesWait: true,
      });
      this.notifyWaiters(slot.caller);
      return;
    }

    try {
      const spawned = await adapter.runtime.spawnSession({
        sessionId: slot.sessionId,
        cwd: slot.cwd,
        modelTarget: slot.modelTarget,
        permission: slot.permission,
        permissionPolicy: slot.permissionPolicy,
        ...(slot.systemPrompt ? { systemPrompt: slot.systemPrompt } : {}),
        ...(slot.parentSessionId ? { parentSessionId: slot.parentSessionId } : {}),
        role: slot.role,
        envOverrides: {
          PLEXUS_BRIDGE_TASK_ID: slot.taskId,
          PLEXUS_HOME: this.daemon.paths.homeDir,
        },
      });
      if (this.disposed || !this.daemon.db.isOpen) {
        await adapter.runtime.cancelSession(slot.sessionId).catch(() => {});
        return;
      }
      const postSpawnRow = this.getTaskRow(slot.taskId);
      if (!postSpawnRow || postSpawnRow.status !== "queued") {
        await adapter.runtime.cancelSession(slot.sessionId).catch(() => {});
        return;
      }
      this.daemon.sessions.upsert(
        {
          ...spawned,
          workspaceMode: slot.worktreePath ? "share" : spawned.workspaceMode,
          ...(slot.worktreePath ? { workspacePath: slot.worktreePath } : {}),
        },
        {
          mode: "bridge",
          scopeId: `bridge:${slot.taskId}`,
          metadata: {
            bridgeTaskId: slot.taskId,
            bridgeCaller: slot.caller,
            bridgeTier: slot.effectiveTier,
            bridgePermissionPolicy: slot.permissionPolicy,
            plexusOwnedNativeSession: true,
            ...(slot.worktreePath
              ? {
                  worktreePath: slot.worktreePath,
                  repoRoot: slot.repoRoot,
                  baseCommit: slot.baseCommit,
                }
              : {}),
          },
        },
      );
    } catch (err) {
      if (this.disposed || !this.daemon.db.isOpen) return;
      const failAt = Date.now();
      const errText = err instanceof Error ? err.message : String(err);
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, updated_at = ? WHERE task_id = ?`,
        errText,
        failAt,
        slot.taskId,
      );
      this.daemon.sessions.updateStatus(slot.sessionId, "failed", failAt);
      this.recordEvent({
        taskId: slot.taskId,
        kind: "failed",
        recipient: slot.caller,
        summary: errText.slice(0, 180),
        body: errText,
        wakesWait: true,
      });
      this.notifyWaiters(slot.caller);
      return;
    }

    await this.executeTurnLoop(slot.taskId, slot.prompt, slot.timeoutMs);
  }

  private async executeTurnLoop(
    taskId: string,
    initialPrompt: string,
    timeoutMs: number,
  ): Promise<void> {
    let nextPrompt: string | undefined = initialPrompt;
    while (nextPrompt !== undefined) {
      if (this.disposed || !this.daemon.db.isOpen) return;
      const prompt = nextPrompt;
      nextPrompt = undefined;

      const row = this.getTaskRow(taskId);
      if (!row) return;
      const task = decodeTaskRow(row);
      const adapter = this.daemon.getAdapterForSession(task.sessionId, task.harnessId);
      if (!adapter) return;

      const turnNumber = task.turnsCompleted + 1;
      const now = Date.now();
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'running', stalled = 0, updated_at = ? WHERE task_id = ?`,
        now,
        taskId,
      );
      this.daemon.sessions.updateStatus(task.sessionId, "running", now);
      this.daemon.transcripts.append(
        {
          sessionId: task.sessionId,
          turnIndex: turnNumber,
          timestamp: now,
          kind: "user_message",
          text: prompt,
        },
        { scopeId: `bridge:${taskId}` },
      );
      this.recordEvent({
        taskId,
        kind: "turn_started",
        recipient: task.caller,
        summary: `Turn ${turnNumber} started`,
        turn: turnNumber,
        wakesWait: false,
      });

      const abortController = new AbortController();
      let timedOut = false;
      const runStartedAt = Date.now();
      const runEntry: ActiveBridgeRun = {
        abortController,
        startedAt: runStartedAt,
        lastProgressAt: runStartedAt,
        eventCount: 0,
        phase: "starting",
        ...(task.effort ? { effort: task.effort } : {}),
        inFlightTools: new Map(),
        isStalled: false,
        stallCount: 0,
      };
      this.activeRuns.set(taskId, runEntry);

      const armStallTimer = () => {
        if (runEntry.stallTimer) clearTimeout(runEntry.stallTimer);
        const delayMs = computeEffectiveStallTimeoutMs(runEntry, this.stallTimeoutMs, timeoutMs);
        runEntry.stallTimer = setTimeout(() => {
          if (this.activeRuns.get(taskId) !== runEntry || this.disposed || !this.daemon.db.isOpen) {
            return;
          }
          runEntry.isStalled = true;
          runEntry.stallCount += 1;
          const idleSec = Math.max(1, Math.round((Date.now() - runEntry.lastProgressAt) / 1000));
          const activeTools = [...runEntry.inFlightTools.values()].map((t) => t.toolName);
          const phaseDetail =
            activeTools.length > 0
              ? `running tool(s): ${activeTools.slice(0, 3).join(", ")}`
              : runEntry.phase === "starting"
                ? "awaiting initial model response"
                : `phase: ${runEntry.phase}`;
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET stalled = 1, updated_at = ? WHERE task_id = ?`,
            Date.now(),
            taskId,
          );
          this.recordEvent({
            taskId,
            kind: "stalled",
            recipient: task.caller,
            summary: `Task ${task.name ?? taskId} has reported no progress for ${idleSec}s (${phaseDetail})`,
            turn: turnNumber,
            wakesWait: runEntry.stallCount === 1 || runEntry.stallCount % 3 === 0,
          });
          armStallTimer();
        }, delayMs);
        runEntry.stallTimer.unref?.();
      };

      const markProgress = (nextPhase?: BridgeRunPhase) => {
        runEntry.lastProgressAt = Date.now();
        if (nextPhase) runEntry.phase = nextPhase;
        if (runEntry.isStalled) {
          runEntry.isStalled = false;
          runEntry.stallCount = 0;
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET stalled = 0, updated_at = ? WHERE task_id = ?`,
            runEntry.lastProgressAt,
            taskId,
          );
        }
        armStallTimer();
      };

      await this.daemon.turnRollback.beginTurn({
        sessionId: task.sessionId,
        cwd: task.cwd,
        workspaceMode: task.worktreePath ? "share" : "inherit",
        turnIndex: turnNumber,
      });

      runEntry.lastProgressAt = Date.now();
      armStallTimer();

      if (timeoutMs > 0) {
        runEntry.turnTimer = setTimeout(() => {
          timedOut = true;
          abortController.abort();
        }, timeoutMs);
        runEntry.turnTimer.unref?.();
      }

      const unsubscribeGatewayTelemetry = this.daemon.gateway.subscribeSessionTelemetry(
        task.sessionId,
        {
          onActivity: (evt) => {
            if (this.activeRuns.get(taskId) !== runEntry || this.disposed || !this.daemon.db.isOpen) {
              return;
            }
            if (evt.phase === "request_started") {
              markProgress(runEntry.inFlightTools.size > 0 ? "running_tool" : "thinking");
            } else if (evt.phase === "first_byte" || evt.phase === "streaming") {
              markProgress(runEntry.inFlightTools.size > 0 ? "running_tool" : "streaming");
            }
          },
        },
      );

      let streamedText = false;
      let turnToolCallCount = 0;
      let capturedReasoning = "";
      let resetReasoningOnNextChunk = false;

      const captureWorktreeDiff = async (): Promise<void> => {
        if (!task.worktreePath || this.disposed || !this.daemon.db.isOpen) return;
        try {
          const diff = await inspectBridgeWorktreeDiff({
            worktreePath: task.worktreePath,
            baseCommit: task.baseCommit,
          });
          if (this.disposed || !this.daemon.db.isOpen) return;
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET files_changed_json = ?, diff_stat = ?, updated_at = ? WHERE task_id = ?`,
            JSON.stringify(diff.filesChanged),
            diff.diffStat,
            Date.now(),
            taskId,
          );
        } catch {
          // Non-fatal diff inspection error.
        }
      };

      const ensureSessionAliveForRecovery = async (): Promise<void> => {
        const liveStatus = await adapter.runtime.getSessionStatus(task.sessionId).catch(() => undefined);
        if (liveStatus && liveStatus.status !== "cancelled" && liveStatus.status !== "failed") {
          return;
        }
        const storedSessionMeta = this.daemon.sessions.getWithMetadata(task.sessionId);
        const storedSession = storedSessionMeta?.session;
        const { permission, permissionPolicy } = resolveBridgePermissions({
          effectiveTier: task.tier,
          storedPolicy: storedSessionMeta?.metadata.bridgePermissionPolicy,
        });
        const target =
          storedSession?.modelTarget ??
          this.buildModelTarget(task.harnessId, task.modelRef, task.effort);
        const bridgeEnvOverrides = {
          PLEXUS_BRIDGE_TASK_ID: task.taskId,
          PLEXUS_HOME: this.daemon.paths.homeDir,
        };
        const revived =
          storedSession?.nativeSessionId && adapter.runtime.resumeSession
            ? await adapter.runtime.resumeSession({
                sessionId: task.sessionId,
                nativeSessionId: storedSession.nativeSessionId,
                cwd: task.cwd,
                modelTarget: target,
                permission,
                permissionPolicy,
                ...(storedSession.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
                ...(storedSession.role ? { role: storedSession.role } : {}),
                envOverrides: bridgeEnvOverrides,
              })
            : await adapter.runtime.spawnSession({
                sessionId: task.sessionId,
                cwd: task.cwd,
                modelTarget: target,
                permission,
                permissionPolicy,
                ...(storedSession?.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
                ...(storedSession?.role ? { role: storedSession.role } : {}),
                envOverrides: bridgeEnvOverrides,
              });
        this.daemon.sessions.upsert(
          {
            ...revived,
            workspaceMode: task.worktreePath ? "share" : revived.workspaceMode,
            ...(task.worktreePath ? { workspacePath: task.worktreePath } : {}),
          },
          {
            mode: "bridge",
            scopeId: `bridge:${task.taskId}`,
            metadata: buildBridgeSessionMetadata({
              taskId: task.taskId,
              caller: task.caller,
              tier: task.tier,
              permissionPolicy,
              prevMeta: storedSessionMeta?.metadata,
              worktreePath: task.worktreePath,
              repoRoot: task.repoRoot,
              baseCommit: task.baseCommit,
            }),
          },
        );
      };

      const handleRuntimeEvent = (evt: Parameters<NonNullable<Parameters<typeof adapter.runtime.sendTurn>[1]>>[0]) => {
        if (this.disposed || !this.daemon.db.isOpen) return;
        runEntry.eventCount += 1;
        if (evt.kind === "token") {
          streamedText = true;
          markProgress("streaming");
        } else if (evt.kind === "reasoning") {
          const delta =
            typeof evt.data.delta === "string"
              ? evt.data.delta
              : typeof evt.data.text === "string"
                ? evt.data.text
                : "";
          if (delta) {
            if (resetReasoningOnNextChunk) {
              capturedReasoning = delta;
              resetReasoningOnNextChunk = false;
            } else {
              capturedReasoning += delta;
            }
          }
          markProgress("streaming");
        } else if (evt.kind === "tool_start") {
          turnToolCallCount += 1;
          const callId = String(evt.data.toolCallId ?? `call_${turnToolCallCount}`);
          const toolName = String(evt.data.toolName ?? "tool");
          runEntry.lastToolName = toolName;
          const timeoutHintMs = extractToolTimeoutHintMs(evt.data.arguments);
          runEntry.inFlightTools.set(callId, {
            toolName,
            startedAt: Date.now(),
            ...(timeoutHintMs !== undefined ? { timeoutHintMs } : {}),
          });
          markProgress("running_tool");
          const target = typeof evt.data.target === "string" ? evt.data.target : undefined;
          if (target && /write|edit|patch|create|save|append|delete|remove|rm|move/i.test(toolName)) {
            this.daemon.turnRollback.recordBeforeWrite(task.sessionId, target);
          }
        } else if (evt.kind === "tool_end") {
          const callId = String(evt.data.toolCallId ?? "");
          if (callId) {
            runEntry.inFlightTools.delete(callId);
          } else {
            runEntry.inFlightTools.clear();
          }
          resetReasoningOnNextChunk = true;
          markProgress(runEntry.inFlightTools.size > 0 ? "running_tool" : "thinking");
        } else if (
          evt.kind === "status" &&
          evt.data.source === "gateway" &&
          (evt.data.phase === "llm_streaming" || evt.data.phase === "first_byte")
        ) {
          markProgress(runEntry.inFlightTools.size > 0 ? "running_tool" : "streaming");
        } else if (evt.kind === "user_questions") {
          const rawQuestions = Array.isArray(evt.data.questions)
            ? (evt.data.questions as RuntimeUserInputQuestion[])
            : [];
          if (rawQuestions.length > 0) {
            markProgress("streaming");
            this.recordAsyncUserQuestions(task, rawQuestions, turnNumber, typeof evt.data.text === "string" ? evt.data.text : undefined);
          }
        }

        recordTurnRuntimeEvent({
          transcripts: this.daemon.transcripts,
          sessionId: task.sessionId,
          turnIndex: turnNumber,
          scopeId: `bridge:${taskId}`,
          event: evt,
        });
      };

      try {
        let outcome: Awaited<ReturnType<typeof adapter.runtime.sendTurn>> | undefined;
        let currentTurnPrompt = prompt;
        let cumulativeToolCalls = 0;

        for (let transientAttempt = 0; transientAttempt <= MAX_TRANSIENT_CRASH_RECOVERY_ATTEMPTS; transientAttempt += 1) {
          let attemptOutcome: Awaited<ReturnType<typeof adapter.runtime.sendTurn>>;
          let thrownError: unknown;
          try {
            attemptOutcome = normalizeTurnOutcome(
              await adapter.runtime.sendTurn(
                {
                  sessionId: task.sessionId,
                  prompt: currentTurnPrompt,
                  signal: abortController.signal,
                },
                handleRuntimeEvent,
              ),
            );
          } catch (err) {
            thrownError = err;
            const classified = classifyRuntimeError(err);
            attemptOutcome = {
              status: "failed",
              text: "",
              error: classified.message.slice(0, 4_096),
              errorClass: classified.kind,
              runtimeError: classified,
            };
          }

          if (this.disposed || !this.daemon.db.isOpen) return;
          cumulativeToolCalls = Math.max(cumulativeToolCalls, turnToolCallCount, attemptOutcome.toolCallCount ?? 0);

          const isRecoverableFailure =
            !timedOut &&
            !abortController.signal.aborted &&
            attemptOutcome.status === "failed" &&
            isTransientRecoverableTurnError(
              attemptOutcome.error ?? (thrownError instanceof Error ? thrownError.message : ""),
              attemptOutcome.errorClass,
            ) &&
            transientAttempt < MAX_TRANSIENT_CRASH_RECOVERY_ATTEMPTS;

          if (!isRecoverableFailure) {
            if (
              thrownError !== undefined &&
              attemptOutcome.status === "failed" &&
              !isTransientRecoverableTurnError(attemptOutcome.error, attemptOutcome.errorClass)
            ) {
              throw thrownError;
            }
            outcome = attemptOutcome;
            break;
          }

          const errSummary = (attemptOutcome.error ?? "transient upstream error").slice(0, 200);
          const backoffMs = this.transientRetryBaseMs * 2 ** transientAttempt;
          this.daemon.transcripts.append(
            {
              sessionId: task.sessionId,
              turnIndex: turnNumber,
              timestamp: Date.now(),
              kind: "system_notice",
              code: "transient_retry",
              message: `Transient upstream interruption (${errSummary}); automatically resuming native session (attempt ${transientAttempt + 1}/${MAX_TRANSIENT_CRASH_RECOVERY_ATTEMPTS})…`,
            },
            { scopeId: `bridge:${taskId}` },
          );
          runEntry.inFlightTools.clear();
          markProgress("starting");
          await sleepAbortable(backoffMs, abortController.signal);
          if (this.disposed || !this.daemon.db.isOpen || timedOut || abortController.signal.aborted) {
            outcome = attemptOutcome;
            break;
          }
          try {
            await ensureSessionAliveForRecovery();
          } catch {
            // Let next sendTurn surface any fatal recovery error cleanly.
          }
          const hadPriorProgress =
            cumulativeToolCalls > 0 ||
            capturedReasoning.trim().length > 0 ||
            streamedText;
          currentTurnPrompt = hadPriorProgress ? TRANSIENT_RECOVERY_CONTINUATION_PROMPT : prompt;
        }

        if (!outcome || this.disposed || !this.daemon.db.isOpen) return;
        outcome = normalizeTurnOutcome(outcome);

        // Bounded continuation loop for empty-after-work, malformed DSML/patch markup, or truncated replies.
        for (
          let contAttempt = 0;
          contAttempt < MAX_INCOMPLETE_CONTINUATION_ATTEMPTS &&
          !timedOut &&
          !abortController.signal.aborted &&
          outcome.status === "completed";
          contAttempt += 1
        ) {
          const detected = detectIncompleteOrDegenerateTurnOutput({
            text: outcome.text,
            toolCallCount: Math.max(cumulativeToolCalls, turnToolCallCount, outcome.toolCallCount ?? 0),
            reasoningLength: (outcome.lastReasoning ?? capturedReasoning).trim().length,
          });
          if (!detected.incomplete || !detected.continuationPrompt) break;

          runEntry.inFlightTools.clear();
          markProgress("starting");
          try {
            const continuation = normalizeTurnOutcome(
              await adapter.runtime.sendTurn(
                {
                  sessionId: task.sessionId,
                  prompt: detected.continuationPrompt,
                  signal: abortController.signal,
                },
                handleRuntimeEvent,
              ),
            );
            if (this.disposed || !this.daemon.db.isOpen) return;
            cumulativeToolCalls = Math.max(
              cumulativeToolCalls,
              turnToolCallCount,
              (outcome.toolCallCount ?? 0) + (continuation.toolCallCount ?? 0),
            );
            if (continuation.status === "completed" && continuation.text.trim().length > 0) {
              outcome = {
                ...continuation,
                lastReasoning: continuation.lastReasoning ?? outcome.lastReasoning,
                toolCallCount: cumulativeToolCalls,
              };
            } else if (
              continuation.status === "failed" ||
              continuation.status === "cancelled" ||
              timedOut ||
              abortController.signal.aborted
            ) {
              // Never swallow a failed/cancelled continuation behind the prior empty completed outcome!
              outcome = {
                ...continuation,
                lastReasoning: continuation.lastReasoning ?? outcome.lastReasoning,
                toolCallCount: cumulativeToolCalls,
              };
              break;
            } else {
              outcome = {
                ...outcome,
                lastReasoning: continuation.lastReasoning ?? outcome.lastReasoning,
                toolCallCount: cumulativeToolCalls,
              };
              break;
            }
          } catch (contErr) {
            if (!timedOut && !abortController.signal.aborted) {
              const classifiedCont = classifyRuntimeError(contErr);
              outcome = {
                status: "failed",
                text: "",
                error: classifiedCont.message.slice(0, 4_096),
                errorClass: classifiedCont.kind,
                runtimeError: classifiedCont,
                lastReasoning: outcome.lastReasoning,
                toolCallCount: cumulativeToolCalls,
              };
            }
            break;
          }
        }
        outcome = normalizeTurnOutcome(outcome);

        const doneAt = Date.now();
        if (timedOut) {
          await captureWorktreeDiff();
          const timeoutErr = `Timed out after ${timeoutMs}ms`;
          this.recordTaskModelHealth(task, false, { errorText: timeoutErr });
          this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_timed_out");
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'interrupted', stalled = 0, last_error = ?, updated_at = ? WHERE task_id = ?`,
            timeoutErr,
            doneAt,
            taskId,
          );
          this.daemon.sessions.updateStatus(task.sessionId, "idle", doneAt);
          this.recordEvent({
            taskId,
            kind: "interrupted",
            recipient: task.caller,
            summary: `Task ${task.name ?? taskId} timed out after ${Math.round(timeoutMs / 1000)}s (resumable via send)`,
            turn: turnNumber,
            wakesWait: true,
          });
          this.notifyWaiters(task.caller);
          return;
        }

        if (outcome.status === "cancelled" || abortController.signal.aborted) {
          await captureWorktreeDiff();
          this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_cancelled");
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'cancelled', stalled = 0, updated_at = ? WHERE task_id = ?`,
            doneAt,
            taskId,
          );
          this.daemon.sessions.updateStatus(task.sessionId, "cancelled", doneAt);
          this.notifyWaiters(task.caller);
          return;
        }

        if (outcome.status === "failed") {
          await captureWorktreeDiff();
          const rawErrText = outcome.error ?? "Turn failed";
          const parsedErr = parseStructuredUpstreamError(rawErrText);
          const cleanErrText = parsedErr.errorType
            ? `[${parsedErr.errorType}] ${parsedErr.cleanMessage}`
            : parsedErr.cleanMessage;
          this.recordTaskModelHealth(task, false, { errorText: rawErrText });
          this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_failed");
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, updated_at = ? WHERE task_id = ?`,
            cleanErrText,
            doneAt,
            taskId,
          );
          this.daemon.sessions.updateStatus(task.sessionId, "failed", doneAt);
          this.recordEvent({
            taskId,
            kind: "failed",
            recipient: task.caller,
            summary: `Turn ${turnNumber} failed: ${cleanErrText.slice(0, 180)}`,
            body: cleanErrText,
            turn: turnNumber,
            wakesWait: true,
          });
          this.notifyWaiters(task.caller);
          return;
        }

        await captureWorktreeDiff();
        this.recordTaskModelHealth(task, true, { latencyMs: doneAt - runEntry.startedAt });
        this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_completed", {
          keepAsyncQuestions: true,
        });

        const finalToolCalls = Math.max(cumulativeToolCalls, turnToolCallCount, outcome.toolCallCount ?? 0);
        const finalReasoning = (outcome.lastReasoning ?? capturedReasoning).trim() || undefined;
        const finalText =
          outcome.text.trim().length > 0
            ? outcome.text
            : buildEmptyResultFallback({
                turnNumber,
                toolCallCount: finalToolCalls,
                lastReasoning: finalReasoning,
              });

        if (finalText && !streamedText) {
          this.daemon.transcripts.append(
            {
              sessionId: task.sessionId,
              turnIndex: turnNumber,
              timestamp: doneAt,
              kind: "text",
              text: finalText,
            },
            { scopeId: `bridge:${taskId}` },
          );
        }

        const pendingQuestions = this.daemon.interactions.list({
          scope: `bridge:${taskId}`,
          statuses: ["pending", "escalated"],
        });
        const nextStatus: BridgeTaskStatus = pendingQuestions.length > 0 ? "waiting" : "idle";
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks
           SET status = ?, stalled = 0, turns_completed = ?, last_result = ?, last_error = NULL, updated_at = ?
           WHERE task_id = ?`,
          nextStatus,
          turnNumber,
          finalText,
          doneAt,
          taskId,
        );
        this.daemon.sessions.updateStatus(task.sessionId, "idle", doneAt);
        const firstLine = finalText.trim().split(/\r?\n/)[0]?.slice(0, 180) || "Completed";
        this.recordEvent({
          taskId,
          kind: "turn_ended",
          recipient: task.caller,
          summary: firstLine,
          body: finalText,
          turn: turnNumber,
          wakesWait: true,
        });
      } catch (err) {
        if (this.disposed || !this.daemon.db.isOpen) return;
        await captureWorktreeDiff();
        const rawErrText = err instanceof Error ? err.message : String(err);
        const parsedErr = parseStructuredUpstreamError(rawErrText);
        const cleanErrText = parsedErr.errorType
          ? `[${parsedErr.errorType}] ${parsedErr.cleanMessage}`
          : parsedErr.cleanMessage;
        this.recordTaskModelHealth(task, false, { errorText: rawErrText });
        this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_exception");
        const failAt = Date.now();
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, updated_at = ? WHERE task_id = ?`,
          cleanErrText,
          failAt,
          taskId,
        );
        this.daemon.sessions.updateStatus(task.sessionId, "failed", failAt);
        this.recordEvent({
          taskId,
          kind: "failed",
          recipient: task.caller,
          summary: cleanErrText.slice(0, 180),
          body: cleanErrText,
          turn: turnNumber,
          wakesWait: true,
        });
      } finally {
        unsubscribeGatewayTelemetry();
        if (runEntry.turnTimer) clearTimeout(runEntry.turnTimer);
        if (runEntry.stallTimer) clearTimeout(runEntry.stallTimer);
        this.activeRuns.delete(taskId);
        this.notifyWaiters(task.caller);
      }

      // Drain next queued follow-up prompt atomically if any.
      if (this.disposed || !this.daemon.db.isOpen) return;
      const postRow = this.getTaskRow(taskId);
      if (postRow && (postRow.status === "idle" || postRow.status === "waiting")) {
        const queued = parseQueuedPrompts(postRow.queued_json);
        if (queued.length > 0) {
          nextPrompt = queued.shift();
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ?`,
            JSON.stringify(queued),
            Date.now(),
            taskId,
          );
          continue;
        }
      }
      this.notifyWaiters(task.caller);
    }
  }

  /**
   * Lists unread events for a caller WITHOUT advancing cursors.
   */
  listUnreadEvents(
    callerInput: string,
    opts: { taskIds?: readonly string[]; actionableOnly?: boolean } = {},
  ): BridgeEventRecord[] {
    const caller = parseCallerIdentity(callerInput).raw;
    const taskFilter = opts.taskIds && opts.taskIds.length > 0 ? new Set(opts.taskIds) : undefined;
    const rows = this.daemon.db
      .prepare(
        `SELECT e.*
         FROM plexus_bridge_events e
         LEFT JOIN plexus_bridge_cursors c
           ON c.caller = e.recipient AND c.task_id = e.task_id
         WHERE e.recipient = ?
           AND e.seq > COALESCE(c.last_seq, 0)
           AND e.delivered_batch_id IS NULL
           ${opts.actionableOnly ? "AND e.wakes_wait = 1" : ""}
         ORDER BY e.seq ASC`,
      )
      .all(caller) as unknown as RawBridgeEventRow[];
    const decoded = rows.map(decodeEventRow);
    return taskFilter ? decoded.filter((e) => taskFilter.has(e.taskId)) : decoded;
  }

  private hasActiveTasksForCaller(caller: string, taskIds?: readonly string[]): boolean {
    const filterSet = taskIds && taskIds.length > 0 ? new Set(taskIds) : undefined;
    for (const activeTid of this.activeRuns.keys()) {
      if (filterSet && !filterSet.has(activeTid)) continue;
      const row = this.getTaskRow(activeTid);
      if (
        row &&
        row.caller === caller &&
        (row.status === "queued" || row.status === "running" || row.status === "waiting")
      ) {
        return true;
      }
    }
    if (taskIds && taskIds.length > 0) {
      const placeholders = taskIds.map(() => "?").join(", ");
      const row = this.daemon.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM plexus_bridge_tasks
           WHERE caller = ? AND task_id IN (${placeholders}) AND status IN ('queued', 'running')`,
        )
        .get(caller, ...taskIds) as { cnt: number };
      return Number(row.cnt) > 0;
    }
    const row = this.daemon.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM plexus_bridge_tasks WHERE caller = ? AND status IN ('queued', 'running')`,
      )
      .get(caller) as { cnt: number };
    return Number(row.cnt) > 0;
  }

  private collectWaitTaskSummaries(
    caller: string,
    taskIds?: readonly string[],
    compactProgressOnly = false,
  ): BridgeWaitTaskSummary[] {
    const now = Date.now();
    const records: BridgeTaskRecord[] =
      taskIds && taskIds.length > 0
        ? taskIds
            .map((tid) => this.getTaskRow(tid))
            .filter((row): row is RawBridgeTaskRow => Boolean(row))
            .map(decodeTaskRow)
        : this.listTasks({ caller, limit: 50 });
    return records.map((t) => {
      const active = this.activeRuns.get(t.taskId);
      const elapsedMs = active
        ? Math.max(0, now - active.startedAt)
        : Math.max(0, t.updatedAt - t.createdAt);
      const resultText = compactProgressOnly && t.lastResult && t.lastResult.length > 400
        ? `${t.lastResult.slice(0, 400)}...`
        : (t.lastResult ?? "");
      return {
        taskId: t.taskId,
        ...(t.name ? { name: t.name } : {}),
        harnessId: t.harnessId,
        ...(t.modelRef ? { modelRef: t.modelRef } : {}),
        status: t.status,
        turnsCompleted: t.turnsCompleted,
        ...(active ? { eventCount: active.eventCount } : {}),
        ...(active?.lastToolName ? { lastToolName: active.lastToolName } : {}),
        elapsedMs,
        ...(t.stalled ? { stalled: true } : {}),
        result: resultText,
        ...(t.lastError ? { error: t.lastError } : {}),
        ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
        ...(t.workspaceStatus ? { workspaceStatus: t.workspaceStatus } : {}),
        ...(t.filesChanged ? { filesChanged: t.filesChanged } : {}),
        ...(t.diffStat !== undefined ? { diffStat: t.diffStat } : {}),
      };
    });
  }

  /**
   * Waits for bridge task progress or full batch settlement.
   * By default (`waitAll: false`, `consumeInbox: false`), preserves non-consuming Axiopera semantics:
   * `0` = unread actionable events ready, `3` = timed out / pending window expired, `4` = nothing unread and no active tasks.
   * When `pendingOnTimeout: true` (used by MCP to stay strictly below 180s host deadlines), window expiry
   * while tasks are still running returns graceful `status: "pending"` with live per-task telemetry.
   */
  async wait(rawInput: unknown): Promise<BridgeWaitResult> {
    const input = BridgeWaitRequestSchema.parse(rawInput);
    const caller = parseCallerIdentity(input.caller ?? "user").raw;
    const resolvedTaskIds = input.taskIds?.map((ref) => this.resolveTask(ref, caller)?.taskId ?? ref);

    const buildWindowExpiredResult = (): BridgeWaitResult => {
      const summaries = this.collectWaitTaskSummaries(caller, resolvedTaskIds, true);
      if (input.pendingOnTimeout) {
        const activeCount = summaries.filter(
          (t) => t.status === "running" || t.status === "queued" || t.status === "waiting",
        ).length;
        const lines = summaries.map((t) => {
          const label = t.name ?? t.taskId;
          const toolInfo = t.lastToolName ? `, lastTool=${t.lastToolName}` : "";
          const evInfo = t.eventCount !== undefined ? `, events=${t.eventCount}` : "";
          const sec = t.elapsedMs !== undefined ? `${Math.round(t.elapsedMs / 1000)}s` : "0s";
          return `[${t.status}] ${label} (turns=${t.turnsCompleted}${evInfo}${toolInfo}, elapsed=${sec})`;
        });
        return {
          status: "pending",
          timedOut: true,
          exitCode: 3,
          caller,
          count: 0,
          lines,
          hint: `Wait window (${input.timeoutMs}ms) elapsed with ${activeCount} active task(s) still running. Call action='wait' again to continue waiting.`,
          ...(input.requestedTimeoutMs !== undefined
            ? { requestedTimeoutMs: input.requestedTimeoutMs }
            : {}),
          effectiveTimeoutMs: input.timeoutMs,
          tasks: summaries,
        };
      }
      return {
        status: "timeout",
        timedOut: true,
        exitCode: 3,
        caller,
        count: 0,
        lines: [],
        hint: "",
        ...(input.requestedTimeoutMs !== undefined
          ? { requestedTimeoutMs: input.requestedTimeoutMs }
          : {}),
        effectiveTimeoutMs: input.timeoutMs,
      };
    };

    const finalize = async (base: BridgeWaitResult): Promise<BridgeWaitResult> => {
      const enriched: BridgeWaitResult =
        base.tasks !== undefined
          ? base
          : input.includeResults
            ? { ...base, tasks: this.collectWaitTaskSummaries(caller, resolvedTaskIds) }
            : base;
      if (input.consumeInbox && base.status === "ready") {
        await this.inbox({
          caller,
          ...(resolvedTaskIds ? { taskIds: resolvedTaskIds } : {}),
        });
      }
      return enriched;
    };

    const checkNow = (): BridgeWaitResult | undefined => {
      const unread = this.listUnreadEvents(caller, {
        taskIds: resolvedTaskIds,
        actionableOnly: true,
      });
      const active = this.hasActiveTasksForCaller(caller, resolvedTaskIds);
      const blockingUnread = unread.filter(
        (e) => e.kind === "approval_request" || e.kind === "question",
      );

      if (input.waitAll) {
        if (blockingUnread.length > 0) {
          const summary = buildPendingReminderSummary(caller, blockingUnread);
          return {
            status: "ready",
            exitCode: 0,
            caller,
            count: summary.count,
            lines: summary.lines,
            hint: summary.hint,
          };
        }
        if (active) {
          return undefined;
        }
        if (unread.length > 0) {
          const summary = buildPendingReminderSummary(caller, unread);
          return {
            status: "ready",
            exitCode: 0,
            caller,
            count: summary.count,
            lines: summary.lines,
            hint: summary.hint,
          };
        }
        return {
          status: "idle_empty",
          exitCode: 4,
          caller,
          count: 0,
          lines: [],
          hint: "",
        };
      }

      if (unread.length > 0) {
        const summary = buildPendingReminderSummary(caller, unread);
        return {
          status: "ready",
          exitCode: 0,
          caller,
          count: summary.count,
          lines: summary.lines,
          hint: summary.hint,
        };
      }
      if (!active) {
        return {
          status: "idle_empty",
          exitCode: 4,
          caller,
          count: 0,
          lines: [],
          hint: "",
        };
      }
      return undefined;
    };

    const immediate = checkNow();
    if (immediate) return finalize(immediate);
    if (input.timeoutMs === 0) {
      return finalize(buildWindowExpiredResult());
    }

    const waited = await new Promise<BridgeWaitResult>((resolveWait) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        const set = this.waiters.get(caller);
        if (set) {
          set.delete(onSignal);
          if (set.size === 0) this.waiters.delete(caller);
        }
      };
      const onSignal = () => {
        if (done) return;
        const result = checkNow();
        if (result) {
          done = true;
          cleanup();
          resolveWait(result);
        }
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        const lastCheck = checkNow();
        resolveWait(lastCheck ?? buildWindowExpiredResult());
      }, input.timeoutMs);
      timer.unref?.();

      let set = this.waiters.get(caller);
      if (!set) {
        set = new Set();
        this.waiters.set(caller, set);
      }
      set.add(onSignal);
    });

    return finalize(waited);
  }

  /**
   * One-shot convenience delegation: spawns a subagent task, waits until it settles, consumes its
   * unread inbox events, and returns the settled text, status, and optional worktree diff directly.
   */
  async run(
    rawInput: unknown,
    requestCtx?: {
      callerHost?: string;
      authenticatedTaskId?: string;
      authenticatedSessionId?: string;
      isScopedToken?: boolean;
    },
  ): Promise<BridgeRunResult> {
    const input = BridgeRunRequestSchema.parse(rawInput);
    const { waitTimeoutMs, ...spawnInput } = input;
    const spawned = await this.spawn(spawnInput, requestCtx);
    const waitRes = await this.wait({
      caller: spawned.caller,
      taskIds: [spawned.taskId],
      timeoutMs: waitTimeoutMs ?? 300_000,
      waitAll: true,
      includeResults: true,
      consumeInbox: true,
    });
    const latestRow = this.getTaskRow(spawned.taskId);
    const task = latestRow ? decodeTaskRow(latestRow) : spawned;
    return {
      task,
      status: task.status,
      result: task.lastResult ?? "",
      ...(task.lastError ? { error: task.lastError } : {}),
      ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
      ...(task.workspaceStatus ? { workspaceStatus: task.workspaceStatus } : {}),
      ...(task.filesChanged ? { filesChanged: task.filesChanged } : {}),
      ...(task.diffStat !== undefined ? { diffStat: task.diffStat } : {}),
      timedOut: waitRes.status === "timeout" || waitRes.status === "pending",
    };
  }

  /**
   * Atomically inspects (`dryRun`), applies, or discards an isolated Git worktree owned by a settled
   * bridge task back into its main repository root.
   */
  async merge(
    taskRef: string,
    rawInput: unknown = {},
  ): Promise<{ task: BridgeTaskRecord; merge: BridgeWorktreeMergeResult }> {
    const input = BridgeMergeRequestSchema.parse(rawInput ?? {});
    const caller = parseCallerIdentity(input.caller ?? "user").raw;
    const task = this.resolveTask(taskRef, caller);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    if (!task.worktreePath || !task.repoRoot) {
      throw new BridgeError(
        400,
        `Bridge task "${task.taskId}" does not have an isolated Git worktree (workspaceMode: "${task.workspaceMode ?? "inherit"}")`,
      );
    }
    if (
      task.status === "running" ||
      task.status === "queued" ||
      this.activeRuns.has(task.taskId) ||
      this.pendingSlotQueue.has(task.taskId)
    ) {
      throw new BridgeError(
        409,
        `Cannot merge worktree while task "${task.taskId}" is still active (${task.status})`,
      );
    }
    if (task.workspaceStatus === "merged" || task.workspaceStatus === "discarded") {
      throw new BridgeError(
        409,
        `Worktree for task "${task.taskId}" was already ${task.workspaceStatus}`,
      );
    }

    const mergeRes = await mergeBridgeWorktree({
      repoRoot: task.repoRoot,
      worktreePath: task.worktreePath,
      baseCommit: task.baseCommit,
      dryRun: input.dryRun,
      cleanup: input.cleanup,
      discard: input.discard,
    });

    const nextWorkspaceStatus: BridgeWorkspaceStatus = mergeRes.discarded
      ? "discarded"
      : mergeRes.conflict
        ? "conflict"
        : !input.dryRun && (mergeRes.applied || mergeRes.empty)
          ? "merged"
          : task.workspaceStatus ?? "active";

    this.daemon.db.run(
      `UPDATE plexus_bridge_tasks
       SET workspace_status = ?, files_changed_json = ?, diff_stat = ?, updated_at = ?
       WHERE task_id = ?`,
      nextWorkspaceStatus,
      JSON.stringify(mergeRes.filesChanged),
      mergeRes.diffStat,
      Date.now(),
      task.taskId,
    );

    return {
      task: decodeTaskRow(this.getTaskRow(task.taskId)!),
      merge: mergeRes,
    };
  }

  /**
   * Non-blocking exact-once inbox collection:
   * - Serialized per caller via `SessionLaneRegistry`
   * - Packs by urgency (`approval_request > question > failed > turn_ended > note`) within `maxTokens`
   * - Escapes closing envelope tags
   * - Advances `(caller, task_id)` cursors and writes an auditable delivery batch atomically
   */
  async inbox(rawInput: unknown): Promise<BridgeInboxResult> {
    const input = BridgeInboxRequestSchema.parse(rawInput);
    const caller = parseCallerIdentity(input.caller ?? "user").raw;
    const resolvedTaskIds = input.taskIds?.map((ref) => this.resolveTask(ref, caller)?.taskId ?? ref);

    return this.daemon.lanes.enqueue(`bridge-inbox:${caller}`, async () => {
      const unread = this.listUnreadEvents(caller, {
        taskIds: resolvedTaskIds,
        actionableOnly: false,
      });
      // Filter to deliverable event kinds (exclude purely internal lifecycle logs like spawned/turn_started).
      const deliverable = unread.filter(
        (e) => ACTIONABLE_BRIDGE_EVENT_KINDS.has(e.kind) || e.kind === "note",
      );

      const batchId = makeBatchId();
      if (deliverable.length === 0) {
        // Still advance cursors past non-deliverable lifecycle noise so queries stay fast.
        if (unread.length > 0) {
          const maxByTask = new Map<string, number>();
          for (const e of unread) {
            maxByTask.set(e.taskId, Math.max(maxByTask.get(e.taskId) ?? 0, e.seq));
          }
          const now = Date.now();
          this.daemon.db.transaction(() => {
            for (const [tid, seq] of maxByTask) {
              this.daemon.db.run(
                `INSERT INTO plexus_bridge_cursors (caller, task_id, last_seq, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(caller, task_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
                caller,
                tid,
                seq,
                now,
              );
            }
          });
        }
        return {
          batchId,
          caller,
          items: [],
          remainingCount: 0,
          estimatedTokens: 0,
          formatted: "",
        };
      }

      const packed = packBridgeInboxItems(deliverable, input.maxTokens);
      const deliveredSeqsByTask = new Map<string, number[]>();
      const deliveredTurnsByTask = new Map<string, number[]>();
      for (const item of packed.items) {
        const list = deliveredSeqsByTask.get(item.event.taskId) ?? [];
        list.push(item.event.seq);
        deliveredSeqsByTask.set(item.event.taskId, list);
        if (item.event.kind === "turn_ended" && item.event.turn !== undefined) {
          const turns = deliveredTurnsByTask.get(item.event.taskId) ?? [];
          turns.push(item.event.turn);
          deliveredTurnsByTask.set(item.event.taskId, turns);
        }
      }

      // Compute safe contiguous cursor advance per task (never skip an undelivered earlier event on the same task).
      const deliveredSet = new Set(packed.items.map((x) => x.event.seq));
      const allByTask = new Map<string, BridgeEventRecord[]>();
      for (const e of unread) {
        const list = allByTask.get(e.taskId) ?? [];
        list.push(e);
        allByTask.set(e.taskId, list);
      }

      const now = Date.now();
      this.daemon.db.transaction(() => {
        for (const item of packed.items) {
          this.daemon.db.run(
            `UPDATE plexus_bridge_events SET delivered_batch_id = ? WHERE seq = ?`,
            batchId,
            item.event.seq,
          );
        }
        for (const [tid, taskEvents] of allByTask) {
          let newCursor = 0;
          for (const e of taskEvents) {
            const isDeliverable = ACTIONABLE_BRIDGE_EVENT_KINDS.has(e.kind) || e.kind === "note";
            if (!isDeliverable || deliveredSet.has(e.seq)) {
              newCursor = Math.max(newCursor, e.seq);
            } else {
              break;
            }
          }
          if (newCursor > 0) {
            this.daemon.db.run(
              `INSERT INTO plexus_bridge_cursors (caller, task_id, last_seq, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(caller, task_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
              caller,
              tid,
              newCursor,
              now,
            );
          }
        }
        for (const [tid, seqs] of deliveredSeqsByTask) {
          this.daemon.db.run(
            `INSERT INTO plexus_bridge_deliveries (
              batch_id, caller, task_id, via, event_seqs_json, result_turns_json, created_at
            ) VALUES (?, ?, ?, 'inbox', ?, ?, ?)`,
            batchId,
            caller,
            tid,
            JSON.stringify(seqs),
            JSON.stringify(deliveredTurnsByTask.get(tid) ?? []),
            now,
          );
        }
      });

      const parts = packed.items.map((x) => x.formatted);
      if (packed.remainingCount > 0) {
        parts.push(`[${packed.remainingCount} more unread event(s) remaining — run \`plexus inbox\` again]`);
      }

      return {
        batchId,
        caller,
        items: packed.items,
        remainingCount: packed.remainingCount,
        estimatedTokens: packed.estimatedTokens,
        formatted: parts.join("\n\n"),
      };
    });
  }

  /** Zero-side-effect summary for lightweight host PostToolUse hooks (never advances cursors). */
  getPendingSummary(callerInput: string, maxLines = 10): PendingReminderSummary {
    const caller = parseCallerIdentity(callerInput).raw;
    const unread = this.listUnreadEvents(caller, { actionableOnly: true });
    return buildPendingReminderSummary(caller, unread, maxLines);
  }

  /** Subagent non-blocking question to parent (also visible in Plexus Needs You). */
  ask(rawInput: unknown): { qid: string; taskId: string; recipient: string } {
    const input = BridgeAskRequestSchema.parse(rawInput);
    const parsedCaller = parseCallerIdentity(input.caller ?? "user");
    if (!parsedCaller.taskId) {
      throw new BridgeError(400, "Only a running bridge subagent task can invoke `ask`");
    }
    const row = this.getTaskRow(parsedCaller.taskId);
    if (!row) {
      throw new BridgeError(404, `Bridge task "${parsedCaller.taskId}" not found`);
    }
    const task = decodeTaskRow(row);
    const qid = `bq_${randomBytes(4).toString("hex")}`;

    this.daemon.interactions.raise({
      interactionId: qid,
      scope: `bridge:${task.taskId}`,
      sourceKind: "broker_escalation",
      sessionId: task.sessionId,
      parentSessionId: task.parentTaskId ? `sess_${task.parentTaskId}` : undefined,
      actorName: task.name ?? task.taskId,
      title: `Question from ${task.name ?? task.taskId}`,
      prompt: input.question,
      ...(input.context ? { context: input.context } : {}),
    });

    this.recordEvent({
      taskId: task.taskId,
      kind: "question",
      recipient: task.caller,
      summary: input.question.slice(0, 180),
      body: input.context ? `${input.question}\n\n${input.context}` : input.question,
      refId: qid,
      wakesWait: true,
    });

    return { qid, taskId: task.taskId, recipient: task.caller };
  }

  private buildSynthesizedSingleQuestionOptions(
    questions: readonly RuntimeUserInputQuestion[],
  ): InteractionOption[] | undefined {
    const single = questions.length === 1 ? questions[0] : undefined;
    if (!single?.options || single.options.length === 0 || single.multiSelect) {
      return undefined;
    }
    return single.options.map((opt) => ({
      value: opt.value ?? opt.label,
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
    }));
  }

  private recordAsyncUserQuestions(
    task: BridgeTaskRecord,
    questions: readonly RuntimeUserInputQuestion[],
    turnNumber: number,
    leadText?: string,
  ): string {
    const qid = `bq_${randomBytes(4).toString("hex")}`;
    const parsedTaskCaller = parseCallerIdentity(task.caller);
    const resolvedParentSessionId = task.parentTaskId
      ? `sess_${task.parentTaskId}`
      : parsedTaskCaller.hostSessionId;
    const title =
      questions[0]?.header ||
      questions[0]?.question?.slice(0, 128) ||
      `Question from ${task.name ?? task.taskId}`;
    const prompt = formatUserInputQuestionsPrompt(questions, leadText);
    const options = this.buildSynthesizedSingleQuestionOptions(questions);

    this.daemon.interactions.raise({
      interactionId: qid,
      scope: `bridge:${task.taskId}`,
      sourceKind: "user_input",
      sessionId: task.sessionId,
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      actorName: task.name ?? task.taskId,
      title,
      prompt,
      questions: [...questions],
      ...(options ? { options } : {}),
    });

    const idHint =
      questions.length > 1
        ? `\n\n[Question IDs: ${questions.map((q) => q.id).join(", ")} — reply with qid="${qid}" using structured answers or plain text]`
        : "";
    this.recordEvent({
      taskId: task.taskId,
      kind: "question",
      recipient: task.caller,
      summary: title.slice(0, 180),
      body: `${prompt}${idHint}`,
      turn: turnNumber,
      refId: qid,
      wakesWait: true,
    });
    return qid;
  }

  /**
   * Routes a blocking structured user-input / elicitation request (e.g. Codex `item/tool/requestUserInput`,
   * Claude `AskUserQuestion`, ACP `elicitation/create`, ZCode `interaction/requestUserInput`) to BOTH
   * the parent caller (`wait`/`inbox` + `reply`) AND Plexus `Needs You`, settling atomically once.
   */
  routeUserInputRequest(
    taskId: string,
    req: RuntimeUserInputRequest,
    signal: AbortSignal,
  ): Promise<RuntimeUserInputResponse> {
    const row = this.getTaskRow(taskId);
    if (!row) {
      return Promise.resolve({ outcome: "cancelled" });
    }
    const task = decodeTaskRow(row);
    const qid = `bq_${randomBytes(4).toString("hex")}`;
    const parsedTaskCaller = parseCallerIdentity(task.caller);
    const resolvedParentSessionId =
      req.parentSessionId ??
      (task.parentTaskId ? `sess_${task.parentTaskId}` : parsedTaskCaller.hostSessionId);
    const prompt = formatUserInputQuestionsPrompt(req.questions, req.prompt);
    const options = this.buildSynthesizedSingleQuestionOptions(req.questions);

    const raised = this.daemon.interactions.raise({
      interactionId: qid,
      scope: `bridge:${task.taskId}`,
      sourceKind: "user_input",
      sessionId: req.sessionId,
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      actorName: task.name ?? task.taskId,
      title: req.title,
      prompt,
      questions: req.questions,
      ...(options ? { options } : {}),
    });

    const now = Date.now();
    this.daemon.db.run(
      `UPDATE plexus_bridge_tasks SET status = 'waiting', updated_at = ? WHERE task_id = ? AND status = 'running'`,
      now,
      task.taskId,
    );
    this.daemon.sessions.updateStatus(task.sessionId, "waiting", now);

    const idHint =
      req.questions.length > 1
        ? `\n\n[Question IDs: ${req.questions.map((q) => q.id).join(", ")} — reply with qid="${qid}" using structured answers or plain text]`
        : "";
    this.recordEvent({
      taskId: task.taskId,
      kind: "question",
      recipient: task.caller,
      summary: req.title.slice(0, 180),
      body: `${prompt}${idHint}`,
      refId: qid,
      wakesWait: true,
    });

    return new Promise<RuntimeUserInputResponse>((resolveResponse) => {
      const waitAc = new AbortController();
      let autoTimer: ReturnType<typeof setTimeout> | undefined;
      if (typeof req.autoResolutionMs === "number" && req.autoResolutionMs > 0) {
        autoTimer = setTimeout(() => waitAc.abort(), req.autoResolutionMs);
        autoTimer.unref?.();
      }

      const entry: PendingBridgeUserInput = {
        qid,
        interactionId: raised.record.interactionId,
        taskId: task.taskId,
        recipient: task.caller,
        questions: req.questions,
        resolve: resolveResponse,
        resolved: false,
      };
      this.pendingUserInputs.set(qid, entry);

      const finish = (response: RuntimeUserInputResponse) => {
        if (entry.resolved) return;
        entry.resolved = true;
        if (autoTimer) clearTimeout(autoTimer);
        this.pendingUserInputs.delete(qid);
        if (!this.disposed && this.daemon.db.isOpen && this.activeRuns.has(task.taskId)) {
          const ts = Date.now();
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'running', updated_at = ? WHERE task_id = ? AND status = 'waiting'`,
            ts,
            task.taskId,
          );
          this.daemon.sessions.updateStatus(task.sessionId, "running", ts);
        }
        resolveResponse(response);
      };

      if (signal.aborted) {
        this.daemon.interactions.cancel(raised.record.interactionId, "upstream_withdrawn");
        finish({ outcome: "cancelled" });
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          waitAc.abort();
          this.daemon.interactions.cancel(raised.record.interactionId, "upstream_withdrawn");
          finish({ outcome: "cancelled" });
        },
        { once: true },
      );

      // Listen to Needs You / InteractionStore settlement so human or agent replies resolve atomically.
      void raised
        .waitForDecision(waitAc.signal)
        .then((decision) => {
          if (decision.outcome === "cancelled") {
            finish({ outcome: "cancelled" });
            return;
          }
          const answers = normalizeUserInputAnswers(req.questions, decision);
          finish({ outcome: "answered", answers });
        })
        .catch(() => {
          finish({ outcome: "cancelled" });
        });
    });
  }

  /**
   * Replies to a subagent question — either resolving an active blocking native RPC
   * (`item/tool/requestUserInput`, `AskUserQuestion`, ACP `elicitation/create`, ZCode `requestUserInput`)
   * in-place, or answering a non-blocking question (`agentMessage.questions` / `bridge.ask`) and
   * delivering the reply via `send()`.
   */
  async reply(
    qid: string,
    answerOrInput:
      | string
      | { answer?: string; answers?: Record<string, string[]>; cancel?: boolean },
    callerInput = "user",
  ): Promise<{ ok: true; qid: string; taskId: string; delivery: string }> {
    const payload =
      typeof answerOrInput === "string" ? { answer: answerOrInput } : answerOrInput;
    const rawAnswerText = payload.answer?.trim() ?? "";
    const interaction = this.daemon.interactions.get(qid);
    const pendingBlocking = this.pendingUserInputs.get(qid);

    if (!interaction && !pendingBlocking) {
      throw new BridgeError(404, `Question "${qid}" not found`);
    }

    const taskId =
      pendingBlocking?.taskId ??
      (interaction?.scope.startsWith("bridge:")
        ? interaction.scope.slice("bridge:".length)
        : "");
    if (!taskId) {
      throw new BridgeError(400, `Interaction "${qid}" does not belong to a bridge task`);
    }

    const questions = pendingBlocking?.questions ?? interaction?.questions;
    const normalizedAnswers =
      questions && questions.length > 0 && !payload.cancel
        ? normalizeUserInputAnswers(questions, {
            ...(payload.answers ? { answers: payload.answers } : {}),
            ...(rawAnswerText ? { text: rawAnswerText } : {}),
          })
        : undefined;
    const flatAnswersRecord: Record<string, string[]> | undefined = normalizedAnswers
      ? Object.fromEntries(
          Object.entries(normalizedAnswers).map(([k, v]) => [k, v.answers]),
        )
      : payload.answers;
    const summaryText =
      (normalizedAnswers && formatUserInputAnswersSummary(questions, normalizedAnswers)) ||
      rawAnswerText;

    // 1. Active blocking RPC path: settle InteractionStore + pending RPC directly without double-sending.
    if (pendingBlocking && !pendingBlocking.resolved) {
      if (interaction && (interaction.status === "pending" || interaction.status === "escalated")) {
        this.daemon.interactions.respond(
          qid,
          payload.cancel
            ? { outcome: "cancelled", ...(rawAnswerText ? { reason: rawAnswerText } : {}) }
            : {
                outcome: "answered",
                ...(summaryText ? { value: summaryText.slice(0, 256), text: summaryText } : {}),
                ...(flatAnswersRecord ? { answers: flatAnswersRecord } : {}),
              },
          callerInput,
        );
      }
      if (!pendingBlocking.resolved) {
        pendingBlocking.resolved = true;
        this.pendingUserInputs.delete(qid);
        pendingBlocking.resolve(
          payload.cancel
            ? { outcome: "cancelled" }
            : { outcome: "answered", answers: normalizedAnswers ?? {} },
        );
      }
      return {
        ok: true,
        qid,
        taskId,
        delivery: payload.cancel ? "cancelled" : "answered_blocking",
      };
    }

    // 2. Non-blocking async question path (`agentMessage.questions` or `bridge.ask`).
    this.handledReplyInteractionIds.add(qid);
    try {
      if (interaction && (interaction.status === "pending" || interaction.status === "escalated")) {
        this.daemon.interactions.respond(
          qid,
          payload.cancel
            ? { outcome: "cancelled", ...(rawAnswerText ? { reason: rawAnswerText } : {}) }
            : {
                outcome: "answered",
                ...(summaryText ? { value: summaryText.slice(0, 256), text: summaryText, reason: summaryText.slice(0, 4_096) } : {}),
                ...(flatAnswersRecord ? { answers: flatAnswersRecord } : {}),
              },
          callerInput,
        );
      }
      if (payload.cancel) {
        return { ok: true, qid, taskId, delivery: "cancelled" };
      }
      const sent = await this.send(taskId, {
        prompt: `[Answer to ${qid}]\n${summaryText || rawAnswerText}`,
        caller: callerInput,
      });
      return { ok: true, qid, taskId, delivery: sent.delivery };
    } finally {
      this.handledReplyInteractionIds.delete(qid);
    }
  }

  /** Peer-to-peer note between sibling subagents with quiet (non-waking) CC to their parent. */
  async tell(rawInput: unknown): Promise<{ ok: true; targetTaskId: string; ccRecipient: string; delivery: string }> {
    const input = BridgeTellRequestSchema.parse(rawInput);
    const parsedCaller = parseCallerIdentity(input.caller ?? "user");
    const fromTaskId = input.fromTaskId ?? parsedCaller.taskId;
    const senderTask = fromTaskId ? this.resolveTask(fromTaskId) : undefined;
    const target = this.resolveTask(input.targetTask, senderTask?.caller ?? parsedCaller.raw);
    if (!target) {
      throw new BridgeError(404, `Target sibling task "${input.targetTask}" not found`);
    }

    const fromLabel = senderTask?.name ?? senderTask?.taskId ?? parsedCaller.raw;
    const sent = await this.send(target.taskId, {
      prompt: `[Note from ${fromLabel}]\n${input.message}`,
      caller: target.caller,
    });

    // Quiet CC to parent: wakesWait=false so parent gets it on next inbox without spurious wait wakeup.
    this.recordEvent({
      taskId: target.taskId,
      kind: "note",
      recipient: target.caller,
      summary: `Note from ${fromLabel} -> ${target.name ?? target.taskId}: ${input.message.slice(0, 140)}`,
      body: input.message,
      fromTaskId: senderTask?.taskId,
      wakesWait: false,
    });

    return {
      ok: true,
      targetTaskId: target.taskId,
      ccRecipient: target.caller,
      delivery: sent.delivery,
    };
  }

  /**
   * Routes a runtime permission request from a bridged session to BOTH the nearest `full`-tier
   * ancestor / lead caller (`plexus approve/deny`) AND Plexus `Needs You`, settling once.
   */
  routePermissionRequest(
    taskId: string,
    req: RuntimePermissionRequest,
    signal: AbortSignal,
  ): Promise<RuntimePermissionDecision> {
    const row = this.getTaskRow(taskId);
    if (!row) {
      return Promise.resolve({ outcome: "cancelled" });
    }
    const task = decodeTaskRow(row);
    const approver = this.resolveApprover(task);
    const reqId = `bap_${randomBytes(4).toString("hex")}`;
    const parsedTaskCaller = parseCallerIdentity(task.caller);
    const resolvedParentSessionId =
      req.parentSessionId ??
      (task.parentTaskId ? `sess_${task.parentTaskId}` : parsedTaskCaller.hostSessionId);

    const raised = this.daemon.interactions.raise({
      interactionId: reqId,
      scope: `bridge:${task.taskId}`,
      sourceKind: "acp_permission",
      sessionId: req.sessionId,
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      actorName: task.name ?? task.taskId,
      title: req.title,
      prompt: req.title,
      context: req.toolCall ? JSON.stringify(req.toolCall, null, 2) : undefined,
      options: req.options.map((opt) => ({
        value: opt.optionId,
        label: opt.name,
        optionId: opt.optionId,
        kind:
          opt.kind === "allow_once" ||
          opt.kind === "allow_always" ||
          opt.kind === "reject_once" ||
          opt.kind === "reject_always"
            ? opt.kind
            : undefined,
      })),
    });

    this.recordEvent({
      taskId: task.taskId,
      kind: "approval_request",
      recipient: approver,
      summary: req.title,
      body: req.toolCall ? `${req.title}\n${JSON.stringify(req.toolCall, null, 2)}` : req.title,
      refId: reqId,
      wakesWait: true,
    });

    return new Promise<RuntimePermissionDecision>((resolveDecision) => {
      const waitAc = new AbortController();
      const timeoutTimer = setTimeout(() => waitAc.abort(), 120_000);
      timeoutTimer.unref?.();

      const entry: PendingBridgeApproval = {
        reqId,
        interactionId: raised.record.interactionId,
        taskId: task.taskId,
        approver,
        resolve: resolveDecision,
        resolved: false,
      };
      this.pendingApprovals.set(reqId, entry);

      const finish = (decision: RuntimePermissionDecision) => {
        if (entry.resolved) return;
        entry.resolved = true;
        clearTimeout(timeoutTimer);
        this.pendingApprovals.delete(reqId);
        resolveDecision(decision);
      };

      if (signal.aborted) {
        this.daemon.interactions.cancel(raised.record.interactionId, "upstream_withdrawn");
        finish({ outcome: "cancelled" });
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          waitAc.abort();
          this.daemon.interactions.cancel(raised.record.interactionId, "upstream_withdrawn");
          finish({ outcome: "cancelled" });
        },
        { once: true },
      );

      // Also listen to Needs You resolution so human UI approval settles immediately.
      void raised
        .waitForDecision(waitAc.signal)
        .then((decision) => {
          if (decision.outcome === "selected" || decision.outcome === "answered") {
            const optionId = decision.optionId ?? decision.value ?? req.options[0]?.optionId;
            if (optionId) {
              finish({ outcome: "selected", optionId });
              return;
            }
          }
          finish({ outcome: "cancelled" });
        })
        .catch(() => {
          finish({ outcome: "cancelled" });
        });
    });
  }

  /** Approves or denies a pending bridge approval request from CLI/MCP. */
  resolveApproval(
    reqId: string,
    allow: boolean,
    opts: { caller?: string; reason?: string } = {},
  ): { ok: true; reqId: string; decision: "approved" | "denied" } {
    const parsedCaller = parseCallerIdentity(opts.caller ?? "user");
    const entry = this.pendingApprovals.get(reqId);
    const interaction = this.daemon.interactions.get(reqId);
    if (!entry && !interaction) {
      throw new BridgeError(404, `Approval request "${reqId}" not found`);
    }
    if (entry && !parsedCaller.isUser && parsedCaller.raw !== entry.approver && parsedCaller.taskId) {
      throw new BridgeError(403, `Caller "${parsedCaller.raw}" is not authorized to decide "${reqId}"`);
    }

    const optionId = allow ? "allow_once" : "reject_once";
    if (interaction && (interaction.status === "pending" || interaction.status === "escalated")) {
      this.daemon.interactions.respond(
        reqId,
        {
          outcome: "selected",
          value: optionId,
          optionId,
          ...(opts.reason ? { reason: opts.reason } : {}),
        },
        parsedCaller.raw,
      );
    }
    if (entry && !entry.resolved) {
      entry.resolved = true;
      this.pendingApprovals.delete(reqId);
      entry.resolve({ outcome: "selected", optionId });
    }
    return { ok: true, reqId, decision: allow ? "approved" : "denied" };
  }

  /** Recursively cancels a task and all of its active descendants. */
  async cancel(taskRef: string, callerInput = "user"): Promise<{ cancelled: string[] }> {
    const caller = parseCallerIdentity(callerInput).raw;
    const root = this.resolveTask(taskRef, caller);
    if (!root) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }

    // BFS collect full descendant subtree.
    const subtree: BridgeTaskRecord[] = [root];
    const queue = [root.taskId];
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      const children = this.daemon.db
        .prepare(`SELECT * FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
        .all(parentId) as unknown as RawBridgeTaskRow[];
      for (const childRow of children) {
        const child = decodeTaskRow(childRow);
        subtree.push(child);
        queue.push(child.taskId);
      }
    }

    const cancelledIds: string[] = [];
    const now = Date.now();
    // Cancel leaves first up to root so descendants stop cleanly before parent returns.
    for (const node of [...subtree].reverse()) {
      this.pendingSlotQueue.delete(node.taskId);
      const active = this.activeRuns.get(node.taskId);
      if (active) {
        active.abortController.abort();
      }
      this.cancelPendingApprovalsForTask(node.taskId, node.sessionId, "task_cancelled");
      const adapter = this.daemon.getAdapterForSession(node.sessionId, node.harnessId);
      if (adapter) {
        await adapter.runtime.cancelSession(node.sessionId).catch(() => {});
      }
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'cancelled', stalled = 0, queued_json = '[]', updated_at = ? WHERE task_id = ?`,
        now,
        node.taskId,
      );
      this.daemon.sessions.updateStatus(node.sessionId, "cancelled", now);
      // Caller-initiated cancel is quiet; third-party cancel wakes owner.
      const wakes = node.caller !== caller;
      this.recordEvent({
        taskId: node.taskId,
        kind: "cancelled",
        recipient: node.caller,
        summary: `Task ${node.name ?? node.taskId} cancelled by ${caller}`,
        wakesWait: wakes,
      });
      cancelledIds.push(node.taskId);
    }

    this.drainPendingSlotQueue();
    return { cancelled: cancelledIds };
  }

  /** Cancels any active bridge run and removes bridge SQLite state associated with a deleted session. */
  async deleteTaskBySession(sessionId: string): Promise<boolean> {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE session_id = ?`)
      .get(sessionId) as RawBridgeTaskRow | undefined;
    if (!row) return false;

    const taskId = row.task_id;
    this.pendingSlotQueue.delete(taskId);
    const active = this.activeRuns.get(taskId);
    if (active) {
      if (active.turnTimer) clearTimeout(active.turnTimer);
      if (active.stallTimer) clearTimeout(active.stallTimer);
      active.abortController.abort();
      this.activeRuns.delete(taskId);
    }
    this.activeSlotCallers.delete(taskId);

    for (const [reqId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.taskId === taskId && !pending.resolved) {
        pending.resolved = true;
        this.pendingApprovals.delete(reqId);
        pending.resolve({ outcome: "cancelled" });
      }
    }
    for (const [qid, pending] of [...this.pendingUserInputs.entries()]) {
      if (pending.taskId === taskId && !pending.resolved) {
        pending.resolved = true;
        this.pendingUserInputs.delete(qid);
        pending.resolve({ outcome: "cancelled" });
      }
    }

    if (row.worktree_path) {
      await removeBridgeWorktree({
        repoRoot: row.repo_root ?? undefined,
        worktreePath: row.worktree_path,
      }).catch(() => {});
    }

    this.daemon.db.transaction(() => {
      this.daemon.db.run(`DELETE FROM plexus_bridge_events WHERE task_id = ?`, taskId);
      this.daemon.db.run(`DELETE FROM plexus_bridge_cursors WHERE task_id = ?`, taskId);
      this.daemon.db.run(`DELETE FROM plexus_bridge_tasks WHERE task_id = ?`, taskId);
    });
    this.notifyWaiters(row.caller);
    this.drainPendingSlotQueue();
    return true;
  }

  /**
   * Garbage-collects settled tasks with no active descendants and no pending approvals,
   * prunes expired bus/session/bridge event rows according to retention policy, and
   * checkpoints/reclaims SQLite WAL + free pages.
   */
  gc(opts: { caller?: string; olderThanMs?: number; vacuum?: boolean } = {}): BridgeGcResult {
    const parsedCaller = parseCallerIdentity(opts.caller ?? "user");
    if (parsedCaller.taskId) {
      throw new BridgeError(403, `Bridge subagent "${parsedCaller.taskId}" is not allowed to run gc`);
    }
    const now = Date.now();
    const cutoff = opts.olderThanMs !== undefined ? now - opts.olderThanMs : Number.MAX_SAFE_INTEGER;
    const candidates = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_tasks
         WHERE status IN ('idle', 'failed', 'interrupted', 'cancelled')
           AND updated_at <= ?`,
      )
      .all(cutoff) as unknown as RawBridgeTaskRow[];

    const removed: string[] = [];
    for (const row of candidates) {
      const activeChildren = this.daemon.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM plexus_bridge_tasks
           WHERE parent_task_id = ? AND status IN ('queued', 'running', 'waiting')`,
        )
        .get(row.task_id) as { cnt: number };
      if (Number(activeChildren.cnt) > 0) continue;
      const pendingInts = this.daemon.interactions.list({
        scope: `bridge:${row.task_id}`,
        statuses: ["pending", "escalated"],
      });
      if (pendingInts.length > 0) continue;

      const sessionMeta = this.daemon.sessions.getWithMetadata(row.session_id);
      if (sessionMeta) {
        cleanupPlexusOwnedNativeSessionArtifacts({
          harnessId: sessionMeta.session.harnessId,
          nativeSessionId: sessionMeta.session.nativeSessionId,
          sessionId: row.session_id,
          plexusOwnedNativeSession: sessionMeta.metadata.plexusOwnedNativeSession === true,
          harnessStateDir: this.daemon.paths.harnessStateDir,
        });
        this.daemon.sessions.clearNativeSession(row.session_id);
      }

      if (row.worktree_path) {
        void removeBridgeWorktree({
          repoRoot: row.repo_root ?? undefined,
          worktreePath: row.worktree_path,
        }).catch(() => {});
      }

      this.daemon.db.run(`DELETE FROM plexus_bridge_tasks WHERE task_id = ?`, row.task_id);
      this.daemon.db.run(`DELETE FROM plexus_bridge_cursors WHERE task_id = ?`, row.task_id);
      removed.push(row.task_id);
    }

    const retention = this.daemon.settings.get().retention;
    const bridgeEventCutoff =
      opts.olderThanMs !== undefined
        ? now - opts.olderThanMs
        : now - (retention?.busEventMaxAgeDays ?? 7) * 86_400_000;
    const prunedBridgeEvents = Number(
      this.daemon.db.run(
        `DELETE FROM plexus_bridge_events
         WHERE created_at < ?
           AND (delivered_batch_id IS NOT NULL OR wakes_wait = 0)`,
        bridgeEventCutoff,
      ).changes ?? 0,
    );
    const prunedBusEvents = this.daemon.bus.pruneExpired({ now });
    const prunedSessionEvents = this.daemon.transcripts.pruneExpired({ now });
    const reclaim = this.daemon.db.checkpointAndReclaim({ vacuum: opts.vacuum });

    return {
      removed,
      prunedBusEvents,
      prunedSessionEvents,
      prunedBridgeEvents,
      ...reclaim,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubscribeInteractionResolved();
    this.pendingSlotQueue.clear();
    this.activeSlotCallers.clear();
    for (const run of this.activeRuns.values()) {
      if (run.turnTimer) clearTimeout(run.turnTimer);
      if (run.stallTimer) clearTimeout(run.stallTimer);
      run.abortController.abort();
    }
    this.activeRuns.clear();
    for (const entry of this.pendingApprovals.values()) {
      if (!entry.resolved) {
        entry.resolved = true;
        entry.resolve({ outcome: "cancelled" });
      }
    }
    this.pendingApprovals.clear();
    for (const entry of this.pendingUserInputs.values()) {
      if (!entry.resolved) {
        entry.resolved = true;
        entry.resolve({ outcome: "cancelled" });
      }
    }
    this.pendingUserInputs.clear();
    for (const set of this.waiters.values()) {
      for (const fn of [...set]) fn();
    }
    this.waiters.clear();
    if (this.activeLoops.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeLoops]),
        new Promise<void>((resolveWait) => setTimeout(resolveWait, 1_500)),
      ]);
    }
  }
}
