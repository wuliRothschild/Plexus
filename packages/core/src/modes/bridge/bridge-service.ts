import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import {
  ACTIONABLE_BRIDGE_EVENT_KINDS,
  BRIDGE_TIER_RANK,
  BridgeAskRequestSchema,
  BridgeAttachRequestSchema,
  BridgeDetachRequestSchema,
  BridgeForkRequestSchema,
  BridgeInboxRequestSchema,
  BridgeMergeRequestSchema,
  BridgeRunRequestSchema,
  BridgeSendRequestSchema,
  BridgeSpawnRequestSchema,
  BridgeStopRequestSchema,
  BridgeSwitchAgentRequestSchema,
  BridgeTaskGetResponseSchema,
  BridgeTaskRecordSchema,
  BridgeTellRequestSchema,
  BridgeWaitRequestSchema,
  BridgeWakeRequestSchema,
  DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES,
  PERMISSION_POLICY_RANK,
  QueuedBridgeTurnSchema,
  bridgeTierToPermissions,
  canDelegateBridgeTier,
  canDelegatePermissionPolicy,
  clampPermissionPolicy,
  classifyRuntimeError,
  DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS,
  DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER,
  DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
  formatUserInputAnswersSummary,
  formatUserInputQuestionsPrompt,
  normalizeOwnerHostKind,
  normalizeTurnOutcome,
  normalizeUserInputAnswers,
  packBridgeInboxItems,
  parseCallerIdentity,
  parseModelRef,
  parseStructuredUpstreamError,
  permissionPolicyToBridgeTier,
  type AgentMessage,
  type BridgeEventKind,
  type BridgeEventRecord,
  type BridgeHistoryResponse,
  type BridgeHistoryTurn,
  type BridgePermissionTier,
  type BridgeReplyDelivery,
  type BridgeRuntimeSettings,
  type BridgeTaskGetResponse,
  type BridgeTaskOrigin,
  type BridgeTaskRecord,
  type BridgeTaskStatus,
  type BridgeWorkspaceMode,
  type BridgeWorkspaceStatus,
  type HostBridgeEvent,
  type InteractionOption,
  type InteractionRequest,
  type ModelTarget,
  type OwnerHostKind,
  type PackedInboxItem,
  type PermissionCeiling,
  type PermissionPolicy,
  type QueuedBridgeTurn,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeUserInputQuestion,
  type RuntimeUserInputRequest,
  type RuntimeUserInputResponse,
  type SessionRecord,
} from "@plexus/protocol";
import { WAKEUP_CURSOR_META_KEY } from "../../bus/host-wakeup-dispatcher.js";
import { InteractionAlreadyResolvedError } from "../../bus/interactions.js";
import { formatBudgetedBridgeReplyWakeup } from "../../bus/wakeup-formatter.js";
import type { EscalationRecord, SendMessageInput } from "../../bus/message-broker.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import { parseNonNegativeIntEnv } from "../../gateway/timeout-policy.js";
import {
  discoverNativeHarnessSessionsDetailed,
  isPathWithin,
  readAntigravityTranscriptTurns,
  readKettuThreadTurns,
  resolveKettuSessionByNativeId,
} from "../../runtime/native-session-discovery.js";
import {
  buildSessionTranscriptHandoffPrompt,
  cleanupPlexusOwnedNativeSessionArtifacts,
  ModelSwitchValidationError,
} from "../../runtime/model-switch-service.js";
import {
  prepareMultimodalTurnSkills,
  stageManagedAttachments,
} from "../../runtime/turn-enrichment.js";
import {
  detectIncompleteOrDegenerateTurnOutput,
  isTransientRecoverableTurnError,
  requiresImmediateProcessTeardownAfterError,
  TRANSIENT_RECOVERY_CONTINUATION_PROMPT,
} from "../../runtime/turn-recovery.js";
import { recordTurnRuntimeEvent } from "../../runtime/turn-utils.js";
import { computeHandoffDigest } from "../../storage/migrations-v017.js";
import {
  assertNormalizedNativeWriterLockFree,
  evaluateBridgeMessageRead,
  type ProtectedOwnershipResolution,
} from "./bridge-authz.js";
import {
  BridgeTurnScheduler,
  type PendingBridgeSlot,
  type PendingInitialFailureSettlement,
  type PendingPreemptionFailureSettlement,
  type PendingSteerPersistence,
} from "./bridge-scheduler.js";
import {
  createBridgeWorktree,
  inspectBridgeWorktreeDiff,
  mergeBridgeWorktree,
  removeBridgeWorktree,
  type BridgeWorktreeMergeResult,
} from "./bridge-worktree.js";
import {
  ExternalDispatchCapacityError,
  ExternalDispatchController,
  ExternalDispatchMissingSessionError,
  ExternalDispatchUnavailableError,
  type ExternalDispatchControllerOptions,
} from "./external-dispatch.js";
import {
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
  /** Optional hooks/overrides for external attached_native dispatch controller (used in tests). */
  externalDispatchOptions?: ExternalDispatchControllerOptions;
  env?: NodeJS.ProcessEnv;
}

export interface BridgeRequestContext {
  callerHost?: string;
  authenticatedTaskId?: string;
  authenticatedSessionId?: string;
  callerConflict?: string;
  isScopedToken?: boolean;
  callerHeader?: string;
  nativeRuntimeHint?: string;
  /** Internal trusted marker set ONLY by in-process authorized callers (e.g. `tell` after sibling authorization). */
  internalBypassAuth?: boolean;
}

export { PERMISSION_POLICY_RANK, canDelegatePermissionPolicy, clampPermissionPolicy };

function isValidPermissionPolicy(raw: unknown): raw is PermissionPolicy {
  return raw === "read-only" || raw === "ask" || raw === "auto-edit" || raw === "full-auto";
}

function permissionPolicyToCeiling(policy: PermissionPolicy): PermissionCeiling {
  if (policy === "read-only") return "read-only";
  if (policy === "full-auto") return "workspace-exec";
  return "workspace-write";
}

function resolveAuthoritativeTaskPermissionPolicy(row: Pick<RawBridgeTaskRow, "tier" | "permission_policy">): PermissionPolicy {
  if (isValidPermissionPolicy(row.permission_policy)) {
    return row.permission_policy;
  }
  return bridgeTierToPermissions(row.tier).permissionPolicy;
}

function resolveBridgePermissions(opts: {
  effectiveTier: BridgePermissionTier;
  explicitTier?: BridgePermissionTier;
  explicitPolicy?: PermissionPolicy;
  parentPolicy?: PermissionPolicy;
  inheritedPolicy?: PermissionPolicy;
  storedPolicy?: unknown;
}): { permission: PermissionCeiling; permissionPolicy: PermissionPolicy; effectiveTier: BridgePermissionTier } {
  if (opts.explicitPolicy) {
    return {
      permission: permissionPolicyToCeiling(opts.explicitPolicy),
      permissionPolicy: opts.explicitPolicy,
      effectiveTier: permissionPolicyToBridgeTier(opts.explicitPolicy),
    };
  }
  const tierDefaults = bridgeTierToPermissions(opts.effectiveTier);
  if (opts.explicitTier) {
    // Under a parent policy ceiling (e.g. parent="ask"), delegating `tier="work"` clamps to parent policy ("ask")
    // rather than silently escalating to "auto-edit".
    const policy = opts.parentPolicy
      ? clampPermissionPolicy(tierDefaults.permissionPolicy, opts.parentPolicy)
      : tierDefaults.permissionPolicy;
    return {
      permission: permissionPolicyToCeiling(policy),
      permissionPolicy: policy,
      effectiveTier: permissionPolicyToBridgeTier(policy),
    };
  }
  const candidate = opts.parentPolicy
    ? opts.parentPolicy
    : isValidPermissionPolicy(opts.storedPolicy)
      ? opts.storedPolicy
      : opts.inheritedPolicy;
  if (candidate) {
    // Authoritative stored/parent policy is ALWAYS the execution ceiling (NEVER widen back to a stale higher tier).
    const effectivePolicy =
      opts.parentPolicy && isValidPermissionPolicy(opts.storedPolicy)
        ? clampPermissionPolicy(opts.storedPolicy, opts.parentPolicy)
        : PERMISSION_POLICY_RANK[candidate] <= PERMISSION_POLICY_RANK[tierDefaults.permissionPolicy]
          ? candidate
          : tierDefaults.permissionPolicy;
    return {
      permission: permissionPolicyToCeiling(effectivePolicy),
      permissionPolicy: effectivePolicy,
      effectiveTier: permissionPolicyToBridgeTier(effectivePolicy),
    };
  }
  return {
    ...tierDefaults,
    effectiveTier: opts.effectiveTier,
  };
}

function buildBridgeSessionMetadata(opts: {
  taskId: string;
  caller: string;
  tier: BridgePermissionTier;
  permissionPolicy: PermissionPolicy;
  origin?: BridgeTaskOrigin;
  plexusOwnedNativeSession?: boolean;
  prevMeta?: Record<string, unknown>;
  worktreePath?: string;
  repoRoot?: string;
  baseCommit?: string;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const origin: BridgeTaskOrigin = opts.origin ?? "spawned";
  const plexusOwned =
    origin === "attached_native"
      ? false
      : opts.plexusOwnedNativeSession !== undefined
        ? opts.plexusOwnedNativeSession
        : origin === "attached_plexus"
          ? opts.prevMeta?.plexusOwnedNativeSession === true
          : true;
  return {
    ...(opts.prevMeta ?? {}),
    bridgeTaskId: opts.taskId,
    bridgeCaller: opts.caller,
    bridgeTier: opts.tier,
    bridgePermissionPolicy: opts.permissionPolicy,
    bridgeOrigin: origin,
    plexusOwnedNativeSession: plexusOwned,
    ...(origin === "attached_native" ? { nativeUnrestricted: true } : {}),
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

function isExternalHostBridgeHarness(harnessId: string): boolean {
  const norm = normalizeOwnerHostKind(harnessId);
  return norm === "kettu" || norm === "antigravity";
}

function isDetachedTaskRow(row: { prior_owner_json?: string | null } | undefined): boolean {
  if (!row?.prior_owner_json) return false;
  try {
    const parsed = JSON.parse(row.prior_owner_json) as { detached?: unknown };
    return parsed?.detached === true;
  } catch {
    return false;
  }
}

function sliceUtf16Safe(text: string, start: number, end: number): { slice: string; nextEnd: number } {
  const len = text.length;
  let safeStart = Math.max(0, Math.min(len, start));
  if (safeStart > 0 && safeStart < len) {
    const code = text.charCodeAt(safeStart);
    if (code >= 0xdc00 && code <= 0xdfff) {
      safeStart -= 1;
    }
  }
  let safeEnd = Math.max(safeStart, Math.min(len, end));
  if (safeEnd > safeStart && safeEnd < len) {
    const prev = text.charCodeAt(safeEnd - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      safeEnd -= 1;
    }
  }
  return { slice: text.slice(safeStart, safeEnd), nextEnd: safeEnd };
}

interface RawBridgeTaskRow {
  task_id: string;
  session_id: string;
  name: string | null;
  caller: string;
  owner_host?: string | null;
  owner_session_id?: string | null;
  parent_task_id: string | null;
  depth: number;
  origin?: BridgeTaskOrigin | null;
  harness_id: string;
  native_harness_id?: string | null;
  native_session_id?: string | null;
  model_ref: string | null;
  effort: string | null;
  tier: BridgePermissionTier;
  permission_policy?: PermissionPolicy | null;
  report_on_turn_end?: number | null;
  execution_gen?: number | null;
  last_turn_seq?: number | null;
  system_prompt?: string | null;
  prior_owner_json?: string | null;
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
  bus_event_seq?: number | null;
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
  loopToken: string;
  executionGen: number;
  turnNumber: number;
  runtimeInstanceId?: string;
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
  delivery: "steered" | "queued" | "resumed" | "tier_updated" | "already_running" | "already_queued" | "already_claimed";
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
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export interface BridgeStopResult {
  stopped: string[];
  failed: Array<{ taskId: string; error: string }>;
}

export interface BridgeSwitchAgentResult {
  task: BridgeTaskRecord;
  previousModel: string;
  canonicalModel: string;
  handoffPrepared: boolean;
  delivery?: "resumed" | "queued" | "idle";
}

export interface BridgeAttachResult {
  task: BridgeTaskRecord;
  origin: "attached_plexus" | "attached_native";
}

export interface BridgeDetachResult {
  ok: true;
  taskId: string;
  sessionId: string;
  origin: BridgeTaskOrigin;
  restored: boolean;
}

function buildReplyTurnId(qid: string): string {
  // Deterministic SHA-256 digest guarantees length 38 <= 128 for every legal interactionId.
  return `reply:${createHash("sha256").update(qid, "utf8").digest("hex").slice(0, 32)}`;
}

function makeBatchId(): string {
  return `plexus:${randomBytes(6).toString("hex")}`;
}

function makeTaskId(harnessId: string): string {
  const clean = harnessId.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "agent";
  return `bt_${clean}_${randomBytes(4).toString("hex")}`;
}

function peekQueuedTurnsHead(raw: string | null | undefined): QueuedBridgeTurn | undefined {
  return parseQueuedTurns(raw)[0];
}

function parseQueuedTurns(raw: string | null | undefined): QueuedBridgeTurn[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: QueuedBridgeTurn[] = [];
    for (const item of parsed) {
      if (typeof item === "string") {
        if (item.trim()) {
          out.push({ prompt: item, report: true, enqueuedAt: 0 });
        }
      } else if (item && typeof item === "object") {
        const res = QueuedBridgeTurnSchema.safeParse(item);
        if (res.success) {
          out.push(res.data);
        }
      }
    }
    return out;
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
  const queued = parseQueuedTurns(row.queued_json);
  const filesChanged = parseFilesChanged(row.files_changed_json);
  const ownerHost = normalizeOwnerHostKind(row.owner_host ?? undefined);
  const permissionPolicy = resolveAuthoritativeTaskPermissionPolicy(row);
  // Keep projected `tier` strictly aligned with authoritative `permissionPolicy`.
  const alignedTier = permissionPolicyToBridgeTier(permissionPolicy);
  return BridgeTaskRecordSchema.parse({
    taskId: row.task_id,
    sessionId: row.session_id,
    ...(row.name ? { name: row.name } : {}),
    caller: row.caller,
    ...(ownerHost ? { ownerHost } : {}),
    ...(row.owner_session_id ? { ownerSessionId: row.owner_session_id } : {}),
    ...(row.parent_task_id ? { parentTaskId: row.parent_task_id } : {}),
    depth: Number(row.depth),
    ...(row.origin ? { origin: row.origin } : {}),
    harnessId: row.harness_id,
    ...(row.native_harness_id ? { nativeHarnessId: row.native_harness_id } : {}),
    ...(row.native_session_id ? { nativeSessionId: row.native_session_id } : {}),
    ...(row.model_ref ? { modelRef: row.model_ref } : {}),
    ...(row.effort ? { effort: row.effort } : {}),
    tier: alignedTier,
    permissionPolicy,
    ...(row.report_on_turn_end !== undefined && row.report_on_turn_end !== null
      ? { reportOnTurnEnd: Boolean(row.report_on_turn_end) }
      : {}),
    ...(row.execution_gen !== undefined && row.execution_gen !== null
      ? { executionGen: Math.max(1, Number(row.execution_gen)) }
      : {}),
    ...(row.last_turn_seq !== undefined && row.last_turn_seq !== null
      ? { lastTurnSeq: Math.max(0, Number(row.last_turn_seq)) }
      : {}),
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
    ...(row.bus_event_seq !== null && row.bus_event_seq !== undefined
      ? { busEventSeq: Number(row.bus_event_seq) }
      : {}),
    wakesWait: Boolean(row.wakes_wait),
    createdAt: Number(row.created_at),
  };
}

/**
 * Durable WAL SQLite-backed L1 Universal Agent Bridge unified with PlexusDaemon.
 * Allows any host agent or user to spawn, attach, steer, switch, resume, message, approve,
 * and inspect any configured Agent Harness while mirroring 1:1 into Sessions and Needs You.
 */
export class BridgeService {
  readonly maxDepth: number;
  readonly stallTimeoutMs: number;
  readonly externalDispatches: ExternalDispatchController;

  private readonly maxConcurrentOverride?: number;
  private readonly maxActiveOverride?: number;
  private readonly defaultTimeoutOverride?: number;
  private readonly transientRetryBaseMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly activeRuns = new Map<string, ActiveBridgeRun>();
  private readonly scheduler = new BridgeTurnScheduler();
  private readonly activeLoopTokens = new Map<string, string>();
  /** Reference-counted exclusive preparation/acquisition claims (`taskId -> Set<claim>`) closing async spawn/drain/preempt queue gaps. */
  private readonly preparingTasks = new Map<string, Set<symbol>>();

  private beginPreparingTask(taskId: string): (opts?: { reconcile?: boolean }) => void {
    const claim = Symbol("bridge_prepare_claim");
    let set = this.preparingTasks.get(taskId);
    if (!set) {
      set = new Set<symbol>();
      this.preparingTasks.set(taskId, set);
    }
    set.add(claim);
    let released = false;
    return (opts?: { reconcile?: boolean }) => {
      if (released) return;
      released = true;
      const curSet = this.preparingTasks.get(taskId);
      if (curSet) {
        curSet.delete(claim);
        if (curSet.size === 0) {
          this.preparingTasks.delete(taskId);
          if (opts?.reconcile !== false) {
            this.reconcileLiveDurableQueueRetry(taskId);
          }
        }
      }
    };
  }

  private reconcileLiveDurableQueueRetry(taskId: string, delayMs = 150): void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const liveRow = this.getTaskRow(taskId);
    if (!liveRow || isDetachedTaskRow(liveRow) || liveRow.status === "cancelled") {
      return;
    }
    this.reconcileDurableQueueRetry(
      taskId,
      Math.max(1, Number(liveRow.execution_gen ?? 1)),
      undefined,
      delayMs,
    );
  }
  private readonly activeLoops = new Set<Promise<void>>();
  private readonly injectedHandoffByRuntimeInstance = new Map<string, string>();
  /** Monotonic per-task stop/detach fence incremented synchronously before lane admission checks. */
  private readonly taskStopEpoch = new Map<string, number>();
  /** Tracks sessions whose permission policy changed so unverified live handles are never reused. */
  private readonly policyChangedSessions = new Set<string>();
  private readonly inFlightParentDeliveries = new Set<string>();
  private readonly parentDeliveryRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private startupReplyDrainTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingApprovals = new Map<string, PendingBridgeApproval>();
  private readonly pendingUserInputs = new Map<string, PendingBridgeUserInput>();
  private readonly handledReplyInteractionIds = new Set<string>();
  private readonly waiters = new Map<
    string,
    Set<{ signal: () => void; taskIds?: ReadonlySet<string> }>
  >();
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

    this.externalDispatches = new ExternalDispatchController(
      this.daemon,
      {
        getTaskMeta: (taskId) => {
          const row = this.getTaskRow(taskId);
          if (!row) return undefined;
          return {
            taskId: row.task_id,
            sessionId: row.session_id,
            caller: row.caller,
            executionGen: Math.max(1, Number(row.execution_gen ?? 1)),
            status: row.status,
            detached: isDetachedTaskRow(row),
            origin: (row.origin as BridgeTaskOrigin | null) ?? "spawned",
            reportOnTurnEnd: row.report_on_turn_end !== 0,
          };
        },
        commitDispatchSettledInTx: ({
          taskId,
          executionGen,
          dispatchTurnSeq,
          replyText,
          report,
          replyDelivery,
          maxInlineChars,
        }) =>
          this.commitExternalDispatchSettledInTx({
            taskId,
            executionGen,
            dispatchTurnSeq,
            replyText,
            report,
            replyDelivery,
            maxInlineChars,
          }),
        commitDispatchTerminalFailureInTx: ({
          taskId,
          executionGen,
          dispatchTurnSeq,
          dispatchId,
          status,
          code,
          message,
          report,
          replyDelivery,
          maxInlineChars,
        }) =>
          this.commitExternalDispatchTerminalFailureInTx({
            taskId,
            executionGen,
            dispatchTurnSeq,
            ...(dispatchId ? { expectedDispatchId: dispatchId } : {}),
            status,
            code,
            message,
            report,
            replyDelivery,
            maxInlineChars,
          }),
      },
      {
        ...(opts.externalDispatchOptions ?? {}),
        env: opts.externalDispatchOptions?.env ?? this.env,
      },
    );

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
        const replyTurnId = buildReplyTurnId(interaction.interactionId);
        const replyPrompt = `[Answer to ${interaction.interactionId}]\n${formatted}`;
        let shouldWake = false;
        let replyExpectedGen = 1;
        this.daemon.db.transaction(() => {
          const liveRow = this.getTaskRow(taskId);
          if (!liveRow || isDetachedTaskRow(liveRow) || liveRow.status === "cancelled") return;
          replyExpectedGen = Math.max(1, Number(liveRow.execution_gen ?? 1));
          const q = parseQueuedTurns(liveRow.queued_json);
          if (!q.some((t) => t.turnId === replyTurnId)) {
            const candidateTurn = QueuedBridgeTurnSchema.parse({
              turnId: replyTurnId,
              prompt: replyPrompt,
              report: liveRow.report_on_turn_end !== 0,
              enqueuedAt: Date.now(),
              source: "send",
            });
            q.push(candidateTurn);
            this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ?`,
              JSON.stringify(q),
              Date.now(),
              taskId,
            );
            shouldWake = true;
          }
        });
        if (!shouldWake) return;
        queueMicrotask(() => {
          if (this.disposed || !this.daemon.db.isOpen) return;
          const isBusy =
            this.activeRuns.has(taskId) ||
            this.preparingTasks.has(taskId) ||
            this.scheduler.hasPendingSlot(taskId) ||
            Boolean(this.externalDispatches.getActiveDispatchForTask(taskId));
          if (isBusy) return;
          void this.wakeBoundQueuedTurn(taskId, replyExpectedGen, replyTurnId, safeCaller || "user").catch(
            () => {
              this.scheduleDurableQueuedTurnRetry(taskId, replyExpectedGen, replyTurnId, 150);
            },
          );
        });
      },
    );

    this.daemon.registerActiveWorkCounter(
      () =>
        Math.max(
          this.scheduler.activeSlotCount,
          this.externalDispatches.countActiveDispatches(),
          this.preparingTasks.size,
        ) + this.scheduler.pendingSlotCount,
    );
  }

  /** Inbound host bridge event router (`POST /api/host/bridges/:id/events`). */
  async handleHostBridgeEvent(ev: HostBridgeEvent, ctx?: { bridgeId?: string }): Promise<void> {
    await this.externalDispatches.handleHostBridgeEvent(ev, ctx);
  }

  /** Runs a single deterministic verification pass over active external dispatches. */
  async runExternalDispatchVerificationOnce(): Promise<number> {
    return this.externalDispatches.runVerificationPassOnce();
  }

  /**
   * Shared boot recovery predicate returning live `attached_native` session IDs that currently have
   * an active persisted external dispatch (`pending_send` | `dispatched`) matching `execution_gen`.
   * Passed to BOTH `recoverOrphanSessionsOnBoot()` and `recoverInterruptedTasksOnStartup()`.
   */
  listActiveExternalDispatchSessions(): Set<string> {
    const out = new Set<string>();
    if (!this.daemon.db.isOpen) return out;
    const rows = this.daemon.db
      .prepare(
        `SELECT DISTINCT t.session_id
         FROM plexus_bridge_external_dispatches d
         JOIN plexus_bridge_tasks t ON t.task_id = d.task_id
         WHERE t.origin = 'attached_native'
           AND d.state IN ('pending_send', 'dispatched')
           AND d.execution_gen = COALESCE(t.execution_gen, 1)`,
      )
      .all() as Array<{ session_id: string }>;
    for (const r of rows) {
      if (r.session_id) out.add(r.session_id);
    }
    return out;
  }

  /**
   * Returns the persisted active (non-detached) Bridge `last_turn_seq` for `sessionId`,
   * used by daemon boot recovery to cancel the authoritative in-flight logical turn rather
   * than whichever transcript row was appended last physically.
   */
  getPersistedLastTurnSeqForSession(sessionId: string): number | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    const row = this.daemon.db
      .prepare(
        `SELECT last_turn_seq
         FROM plexus_bridge_tasks
         WHERE session_id = ?
           AND (prior_owner_json IS NULL OR COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1)
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId) as { last_turn_seq: number | null } | undefined;
    const seq = Number(row?.last_turn_seq ?? 0);
    return Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : undefined;
  }

  /**
   * Reconciles persisted in-flight tasks on daemon startup (called from `PlexusDaemon.start()`
   * strictly AFTER `wakeupDispatcher.initCursorBaseline()` and BEFORE `wakeupDispatcher.start()`).
   * Active `attached_native` external dispatches remain `running` with restored concurrency slots
   * and continuous-idle streaks reset; all other in-flight tasks transition to resumable `interrupted`.
   */
  recoverInterruptedTasksOnStartup(): void {
    if (!this.daemon.db.isOpen) return;
    const activeExternalRows = this.daemon.db
      .prepare(
        `SELECT DISTINCT t.task_id, t.caller, t.session_id
         FROM plexus_bridge_external_dispatches d
         JOIN plexus_bridge_tasks t ON t.task_id = d.task_id
         WHERE t.origin = 'attached_native'
           AND d.state IN ('pending_send', 'dispatched')
           AND d.execution_gen = COALESCE(t.execution_gen, 1)`,
      )
      .all() as Array<{ task_id: string; caller: string; session_id: string }>;

    const activeExternalTaskIds = new Set<string>();
    for (const ext of activeExternalRows) {
      activeExternalTaskIds.add(ext.task_id);
      this.claimActiveSlot(ext.task_id, ext.caller);
    }
    this.externalDispatches.resetIdleStreaksOnStartup();

    // Hydrate & flush all durable pending failure/rejection/steer settlements BEFORE converting
    // `running`/`queued` rows to `interrupted` or draining durable queues.
    const protectedTaskGens = this.flushAllPersistedPendingSettlementsOnStartup();

    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE status IN ('running', 'queued')`)
      .all() as unknown as RawBridgeTaskRow[];
    const now = Date.now();
    for (const row of rows) {
      if (activeExternalTaskIds.has(row.task_id)) continue;
      const rowGen = Math.max(1, Number(row.execution_gen ?? 1));
      if (protectedTaskGens.has(`${row.task_id}:${rowGen}`)) continue;
      this.daemon.db.transaction(() => {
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
      });
    }
    // Resume any durably queued non-blocking reply intents persisted before restart.
    if (this.startupReplyDrainTimer) clearTimeout(this.startupReplyDrainTimer);
    this.startupReplyDrainTimer = setTimeout(() => {
      this.startupReplyDrainTimer = undefined;
      if (!this.disposed && this.daemon.db.isOpen) {
        void this.drainPendingDurableReplies();
      }
    }, 25);
    this.startupReplyDrainTimer.unref?.();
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

  private claimActiveSlot(taskId: string, caller: string): string {
    return this.scheduler.claimSlot(taskId, caller);
  }

  private releaseActiveSlot(taskId: string, expectedToken?: string): void {
    this.scheduler.releaseSlot(taskId, expectedToken);
  }

  private clearDurableQueueRetry(taskId: string, expectedGen: number): void {
    this.scheduler.clearRetryTimer(taskId, expectedGen);
  }

  private permanentExternalMetaKey(taskId: string, executionGen: number, turnId?: string): string {
    return `bridge_perm_reject:${taskId}:${executionGen}:${turnId ?? ""}`;
  }

  private initialFailureMetaKey(taskId: string, executionGen: number): string {
    return `bridge_init_fail:${taskId}:${executionGen}`;
  }

  private preemptionFailureMetaKey(taskId: string, executionGen: number): string {
    return `bridge_preempt_fail:${taskId}:${executionGen}`;
  }

  private pendingSteerMetaKey(taskId: string, steerId: string): string {
    return `bridge_pending_steer:${taskId}:${steerId}`;
  }

  private readMetaJson<T>(key: string): T | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    const raw = this.daemon.db.getMeta(key);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private writeMetaJsonBestEffort(key: string, value: unknown): void {
    if (!this.daemon.db.isOpen) return;
    try {
      this.daemon.db.setMeta(key, JSON.stringify(value));
    } catch {
      // Keep in-memory fallback when metadata table is transiently unwritable.
    }
  }

  private readPendingPermanentExternalSettlement(
    taskId: string,
    executionGen: number,
    turnId?: string,
  ): { taskId: string; executionGen: number; queuedHead: QueuedBridgeTurn; code: string; message: string } | undefined {
    const inMem = this.scheduler.getPermanentExternalSettlement(taskId, executionGen, turnId);
    if (inMem) return inMem;
    const parsed = this.readMetaJson<{
      taskId: string;
      executionGen: number;
      queuedHead: QueuedBridgeTurn;
      code: string;
      message: string;
    }>(this.permanentExternalMetaKey(taskId, executionGen, turnId));
    if (parsed && parsed.taskId === taskId && parsed.executionGen === executionGen && parsed.queuedHead) {
      return parsed;
    }
    return undefined;
  }

  private recordPendingInitialFailureBoth(entry: PendingInitialFailureSettlement): void {
    this.scheduler.recordPendingInitialFailure(entry);
    this.writeMetaJsonBestEffort(this.initialFailureMetaKey(entry.taskId, entry.executionGen), entry);
  }

  private readPendingInitialFailure(
    taskId: string,
    executionGen: number,
  ): PendingInitialFailureSettlement | undefined {
    const inMem = this.scheduler.getPendingInitialFailure(taskId, executionGen);
    if (inMem) return inMem;
    const parsed = this.readMetaJson<PendingInitialFailureSettlement>(
      this.initialFailureMetaKey(taskId, executionGen),
    );
    if (parsed && parsed.taskId === taskId && parsed.executionGen === executionGen) {
      return parsed;
    }
    return undefined;
  }

  private recordPendingPreemptionFailureBoth(entry: PendingPreemptionFailureSettlement): void {
    this.scheduler.recordPendingPreemptionFailure(entry);
    this.writeMetaJsonBestEffort(this.preemptionFailureMetaKey(entry.taskId, entry.executionGen), entry);
  }

  private readPendingPreemptionFailure(
    taskId: string,
    executionGen: number,
  ): PendingPreemptionFailureSettlement | undefined {
    const inMem = this.scheduler.getPendingPreemptionFailure(taskId, executionGen);
    if (inMem) return inMem;
    const parsed = this.readMetaJson<PendingPreemptionFailureSettlement>(
      this.preemptionFailureMetaKey(taskId, executionGen),
    );
    if (parsed && parsed.taskId === taskId && parsed.executionGen === executionGen) {
      return parsed;
    }
    return undefined;
  }

  /**
   * Deletes mutable executable settlement metadata (`bridge_perm_reject`, `bridge_init_fail`,
   * `bridge_preempt_fail`) for `taskId`. MUST run inside an active SQLite transaction so failures
   * roll back atomically with the caller's state transition.
   * Intentionally preserves `bridge_pending_steer:*` audit obligations.
   */
  private deleteExecutablePendingSettlementMetaInTx(taskId: string): void {
    for (const prefix of ["bridge_perm_reject", "bridge_init_fail", "bridge_preempt_fail"]) {
      this.daemon.db.run(
        `DELETE FROM plexus_daemon_meta WHERE key LIKE ?`,
        `${prefix}:${taskId}:%`,
      );
    }
  }

  /**
   * Deletes ALL pending settlement metadata including `bridge_pending_steer:*` when a task's
   * history resource is permanently deleted (`deleteTaskBySession`, `gc`). MUST run inside an
   * active SQLite transaction.
   */
  private deleteAllPendingSettlementMetaInTx(taskId: string): void {
    this.deleteExecutablePendingSettlementMetaInTx(taskId);
    this.daemon.db.run(
      `DELETE FROM plexus_daemon_meta WHERE key LIKE ?`,
      `bridge_pending_steer:${taskId}:%`,
    );
  }

  private tryDeleteStaleMeta(key: string): void {
    if (!this.daemon.db.isOpen) return;
    try {
      this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, key);
    } catch {
      // Best-effort cleanup for already-obsolete metadata rows during startup recovery.
    }
  }

  /**
   * Appends an explicit idempotent `turn_status: "cancelled"` boundary for an interrupted active
   * turn inside an active SQLite transaction, never overwriting an already-terminal turn or
   * fabricating a turn number for unstarted/preparing tasks.
   */
  private appendExplicitTurnCancelledBoundaryInTx(opts: {
    taskId: string;
    sessionId: string;
    turnNumber: number | undefined;
    boundaryId: string;
    timestamp: number;
    error: string;
  }): boolean {
    if (
      opts.turnNumber === undefined ||
      !Number.isFinite(opts.turnNumber) ||
      opts.turnNumber <= 0
    ) {
      return false;
    }
    const turnIndex = Math.floor(opts.turnNumber);
    if (this.daemon.transcripts.hasTerminalTurnStatus(opts.sessionId, turnIndex)) {
      return false;
    }
    const existing = this.daemon.db
      .prepare(`SELECT 1 FROM plexus_session_events WHERE id = ? LIMIT 1`)
      .get(opts.boundaryId);
    if (existing) return false;
    this.daemon.transcripts.append(
      {
        id: opts.boundaryId,
        sessionId: opts.sessionId,
        turnIndex,
        timestamp: opts.timestamp,
        kind: "turn_status",
        status: "cancelled",
        error: opts.error,
      },
      { scopeId: `bridge:${opts.taskId}` },
    );
    return true;
  }

  /**
   * Resolves the genuine active turn number to close with `cancelled` on `stop()` / `detach()`.
   * MUST be called BEFORE `markActiveDispatchesSuperseded()` and before updating task status
   * to `'cancelled'`.
   */
  private resolveActiveTurnNumberForInterruptInTx(node: BridgeTaskRecord): number | undefined {
    const activeExt = this.externalDispatches.getActiveDispatchForTask(node.taskId);
    if (activeExt && Number(activeExt.dispatch_turn_seq ?? 0) > 0) {
      return Math.floor(Number(activeExt.dispatch_turn_seq));
    }
    const activeLocal = this.activeRuns.get(node.taskId);
    if (activeLocal && activeLocal.turnNumber > 0) {
      return activeLocal.turnNumber;
    }
    if (node.status === "running" && (node.lastTurnSeq ?? 0) > 0) {
      const seq = Math.floor(node.lastTurnSeq!);
      if (!this.daemon.transcripts.hasTerminalTurnStatus(node.sessionId, seq)) {
        const hasTx = this.daemon.transcripts.hasTurnEntry(node.sessionId, seq);
        const hasStartedEvt = Boolean(
          this.daemon.db
            .prepare(
              `SELECT 1 FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_started' AND turn = ? LIMIT 1`,
            )
            .get(node.taskId, seq),
        );
        if (hasTx || hasStartedEvt) {
          return seq;
        }
      }
    }
    return undefined;
  }

  private hasAnyPendingSteerPersistence(taskId: string): boolean {
    if (this.scheduler.hasPendingSteerPersistenceForTask(taskId)) return true;
    if (!this.daemon.db.isOpen) return false;
    try {
      const hit = this.daemon.db
        .prepare(`SELECT 1 FROM plexus_daemon_meta WHERE key LIKE ? LIMIT 1`)
        .get(`bridge_pending_steer:${taskId}:%`);
      return Boolean(hit);
    } catch {
      return false;
    }
  }

  private hasAnyPendingSettlement(taskId: string, executionGen?: number): boolean {
    if (
      this.scheduler.hasPendingInitialFailureForTask(taskId, executionGen) ||
      this.scheduler.hasPendingPreemptionFailureForTask(taskId, executionGen) ||
      this.scheduler.hasPermanentExternalSettlementForTask(taskId, executionGen)
    ) {
      return true;
    }
    if (!this.daemon.db.isOpen) return false;
    try {
      if (executionGen !== undefined) {
        if (this.daemon.db.getMeta(this.initialFailureMetaKey(taskId, executionGen))) return true;
        if (this.daemon.db.getMeta(this.preemptionFailureMetaKey(taskId, executionGen))) return true;
        const permHit = this.daemon.db
          .prepare(`SELECT 1 FROM plexus_daemon_meta WHERE key LIKE ? LIMIT 1`)
          .get(`bridge_perm_reject:${taskId}:${executionGen}:%`);
        return Boolean(permHit);
      }
      for (const prefix of ["bridge_perm_reject", "bridge_init_fail", "bridge_preempt_fail"]) {
        const hit = this.daemon.db
          .prepare(`SELECT 1 FROM plexus_daemon_meta WHERE key LIKE ? LIMIT 1`)
          .get(`${prefix}:${taskId}:%`);
        if (hit) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private hasBlockingPendingSettlement(
    taskId: string,
    executionGen: number,
    turnId?: string,
  ): boolean {
    if (this.readPendingPreemptionFailure(taskId, executionGen)) return true;
    if (this.readPendingInitialFailure(taskId, executionGen)) return true;
    if (this.readPendingPermanentExternalSettlement(taskId, executionGen, turnId)) return true;
    return false;
  }

  /**
   * Commits historical audit records (`user_message`, optional parent cursor, `steered` event)
   * for an already-accepted driver `steerTurn()` AND deletes its `plexus_daemon_meta` key in the
   * SAME SQLite transaction. Intentionally ignores `execution_gen`, `cancelled`, and `detached`
   * transitions because driver acceptance is an irreversible fact.
   */
  private persistSteeredTurnInTx(entry: PendingSteerPersistence): boolean {
    const metaKey = this.pendingSteerMetaKey(entry.taskId, entry.steerId);
    const transcriptId = `tx_steer_${entry.steerId}`;
    const eventRefId = `steer:${entry.steerId}`;
    return this.daemon.db.transaction(() => {
      const liveRow = this.getTaskRow(entry.taskId);
      if (!liveRow || !this.daemon.sessions.get(entry.sessionId)) {
        // History resource permanently deleted; retire obligation atomically.
        this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
        return false;
      }
      const existingTx = this.daemon.db
        .prepare(`SELECT 1 FROM plexus_session_events WHERE id = ? LIMIT 1`)
        .get(transcriptId);
      if (!existingTx) {
        this.daemon.transcripts.append(
          {
            id: transcriptId,
            sessionId: entry.sessionId,
            turnIndex: entry.turnIndex,
            timestamp: entry.timestamp,
            kind: "user_message",
            text: entry.rawPrompt || entry.prompt,
            ...(entry.skills.length > 0 ? { skills: entry.skills } : {}),
          },
          {
            scopeId: `bridge:${entry.taskId}`,
            ...(entry.redactBusPayload ? { redactBusPayload: true } : {}),
          },
        );
      }
      if (entry.ackCursor) {
        this.advanceInternalParentCursorInTx(entry.ackCursor);
      }
      const existingEvt = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND ref_id = ? LIMIT 1`,
        )
        .get(entry.taskId, eventRefId);
      if (!existingEvt) {
        this.recordEvent({
          taskId: entry.taskId,
          kind: "steered",
          recipient: entry.caller,
          summary: `Steered active turn on ${entry.taskName ?? entry.taskId}`,
          ...(entry.redactBusPayload ? {} : { body: entry.prompt }),
          turn: entry.turnIndex,
          refId: eventRefId,
          wakesWait: false,
        });
      }
      // Atomic deletion inside the SAME transaction — failure MUST roll back everything.
      this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
      return true;
    });
  }

  private listPendingSteerPersistencesBoth(taskId: string): PendingSteerPersistence[] {
    const byId = new Map<string, PendingSteerPersistence>();
    for (const item of this.scheduler.listPendingSteerPersistencesForTask(taskId)) {
      byId.set(item.steerId, item);
    }
    if (this.daemon.db.isOpen) {
      try {
        const rows = this.daemon.db
          .prepare(`SELECT value FROM plexus_daemon_meta WHERE key LIKE ?`)
          .all(`bridge_pending_steer:${taskId}:%`) as Array<{ value: string }>;
        for (const r of rows) {
          try {
            const parsed = JSON.parse(r.value) as PendingSteerPersistence;
            if (parsed && parsed.taskId === taskId && parsed.steerId && !byId.has(parsed.steerId)) {
              byId.set(parsed.steerId, parsed);
            }
          } catch {
            // Ignore corrupt entry.
          }
        }
      } catch {
        // Ignore transient read error.
      }
    }
    return [...byId.values()];
  }

  private scheduleSteerPersistenceRetry(taskId: string, delayMs = 150): void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    if (this.scheduler.getSteerRetryTimer(taskId)) return;
    const timer = setTimeout(() => {
      this.scheduler.deleteSteerRetryTimerIfMatch(taskId, timer);
      if (this.disposed || !this.daemon.db.isOpen) return;
      const pending = this.flushPendingSteerPersistencesForTask(taskId);
      if (pending > 0) {
        this.scheduleSteerPersistenceRetry(taskId, Math.min(2_000, delayMs * 2));
      }
    }, delayMs);
    timer.unref?.();
    this.scheduler.setSteerRetryTimer(taskId, timer);
  }

  private recordPendingSteerPersistenceAndScheduleRetry(entry: PendingSteerPersistence): void {
    this.scheduler.recordPendingSteerPersistence(entry);
    this.writeMetaJsonBestEffort(this.pendingSteerMetaKey(entry.taskId, entry.steerId), entry);
    this.scheduleSteerPersistenceRetry(entry.taskId, 150);
  }

  private flushPendingSteerPersistencesForTask(taskId: string): number {
    const entries = this.listPendingSteerPersistencesBoth(taskId);
    let remaining = 0;
    for (const entry of entries) {
      try {
        this.persistSteeredTurnInTx(entry);
        // Meta key was deleted atomically inside `persistSteeredTurnInTx` — clear memory only post-commit.
        this.scheduler.clearPendingSteerPersistence(taskId, entry.steerId);
      } catch {
        remaining += 1;
      }
    }
    if (remaining === 0) {
      this.scheduler.clearSteerRetryTimer(taskId);
    }
    return remaining;
  }

  /**
   * Commits terminal state for a failed local preemption (`interrupted` preserving queued follow-up
   * turns such as B, or `failed` when the queue is empty), allocates a monotonic `last_turn_seq`
   * without ever reusing turn numbers, and deletes its `plexus_daemon_meta` key atomically in the
   * SAME SQLite transaction.
   */
  private commitPreemptionFailureInTx(entry: PendingPreemptionFailureSettlement): {
    committed: boolean;
    hasRemainingQueue: boolean;
    remainingHeadTurnId?: string;
  } {
    const failAt = Date.now();
    const metaKey = this.preemptionFailureMetaKey(entry.taskId, entry.executionGen);
    const transcriptId = `tx_preempt_fail_${entry.taskId}_${entry.executionGen}`;
    const eventRefId = `preempt_fail:${entry.executionGen}`;
    return this.daemon.db.transaction(() => {
      const curRow = this.getTaskRow(entry.taskId);
      if (
        !curRow ||
        isDetachedTaskRow(curRow) ||
        Math.max(1, Number(curRow.execution_gen ?? 1)) !== entry.executionGen ||
        (curRow.status !== "running" && curRow.status !== "queued") ||
        Number(curRow.last_turn_seq ?? 0) !== entry.preemptedFromLastTurnSeq
      ) {
        this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
        return { committed: false, hasRemainingQueue: false };
      }
      const remainingQueue = parseQueuedTurns(curRow.queued_json);
      const hasRemainingQueue = remainingQueue.length > 0;
      const nextStatus: BridgeTaskStatus = hasRemainingQueue ? "interrupted" : "failed";
      const upd = this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = ?, stalled = 0, last_error = ?, updated_at = ?
         WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status IN ('running', 'queued') AND COALESCE(last_turn_seq, 0) = ?`,
        nextStatus,
        entry.errText,
        failAt,
        entry.taskId,
        entry.executionGen,
        entry.preemptedFromLastTurnSeq,
      );
      if (Number(upd.changes ?? 0) !== 1) {
        this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
        return { committed: false, hasRemainingQueue: false };
      }
      this.daemon.sessions.updateStatus(
        entry.sessionId,
        hasRemainingQueue ? "idle" : "failed",
        failAt,
      );
      const failTurnSeq = this.allocateNextTurnSeq(entry.taskId, entry.executionGen);
      if (failTurnSeq === undefined) {
        throw new Error(`Failed to allocate monotonic turn sequence for preemption failure on ${entry.taskId}`);
      }
      const existingTx = this.daemon.db
        .prepare(`SELECT 1 FROM plexus_session_events WHERE id = ? LIMIT 1`)
        .get(transcriptId);
      if (!existingTx) {
        this.daemon.transcripts.append(
          {
            id: transcriptId,
            sessionId: entry.sessionId,
            turnIndex: failTurnSeq,
            timestamp: failAt,
            kind: "turn_status",
            status: hasRemainingQueue ? "cancelled" : "failed",
            error: entry.errText,
          },
          { scopeId: `bridge:${entry.taskId}` },
        );
      }
      const existingEvt = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_bridge_events WHERE task_id = ? AND kind = ? AND ref_id = ? LIMIT 1`,
        )
        .get(entry.taskId, nextStatus, eventRefId);
      if (!existingEvt) {
        this.recordEvent({
          taskId: entry.taskId,
          kind: nextStatus,
          recipient: entry.caller,
          summary: entry.errText.slice(0, 180),
          body: entry.errText,
          turn: failTurnSeq,
          refId: eventRefId,
          wakesWait: true,
        });
      }
      // Atomic deletion inside the SAME transaction — failure MUST roll back everything.
      this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
      return {
        committed: true,
        hasRemainingQueue,
        ...(remainingQueue[0]?.turnId ? { remainingHeadTurnId: remainingQueue[0].turnId } : {}),
      };
    });
  }

  private settleFailedLocalPreemption(entry: PendingPreemptionFailureSettlement): void {
    try {
      const res = this.commitPreemptionFailureInTx(entry);
      this.scheduler.clearPendingPreemptionFailure(entry.taskId, entry.executionGen);
      if (res.committed) {
        this.notifyWaiters(entry.caller);
        if (res.hasRemainingQueue) {
          this.scheduleDurableQueuedTurnRetry(
            entry.taskId,
            entry.executionGen,
            res.remainingHeadTurnId,
            150,
          );
        }
      }
    } catch {
      this.recordPendingPreemptionFailureBoth(entry);
      this.scheduleDurableQueuedTurnRetry(entry.taskId, entry.executionGen, undefined, 150);
    }
  }

  private flushAllPersistedPendingSettlementsOnStartup(): Set<string> {
    const protectedTaskGens = new Set<string>();
    if (!this.daemon.db.isOpen) return protectedTaskGens;
    const metaRows = this.daemon.db
      .prepare(
        `SELECT key, value FROM plexus_daemon_meta
         WHERE key LIKE 'bridge_init_fail:%'
            OR key LIKE 'bridge_preempt_fail:%'
            OR key LIKE 'bridge_perm_reject:%'
            OR key LIKE 'bridge_pending_steer:%'`,
      )
      .all() as Array<{ key: string; value: string }>;

    const steerTaskIds = new Set<string>();
    for (const row of metaRows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (row.key.startsWith("bridge_preempt_fail:")) {
        const entry = parsed as PendingPreemptionFailureSettlement;
        if (!entry?.taskId || !entry.executionGen) continue;
        const liveRow = this.getTaskRow(entry.taskId);
        const liveGen = liveRow ? Math.max(1, Number(liveRow.execution_gen ?? 1)) : undefined;
        if (!liveRow || isDetachedTaskRow(liveRow) || liveGen !== entry.executionGen) {
          this.tryDeleteStaleMeta(row.key);
          continue;
        }
        const normalizedEntry: PendingPreemptionFailureSettlement = {
          ...entry,
          preemptedFromLastTurnSeq: Number(entry.preemptedFromLastTurnSeq ?? 0),
        };
        this.scheduler.recordPendingPreemptionFailure(normalizedEntry);
        try {
          const res = this.commitPreemptionFailureInTx(normalizedEntry);
          this.scheduler.clearPendingPreemptionFailure(normalizedEntry.taskId, normalizedEntry.executionGen);
          if (res.committed) {
            protectedTaskGens.add(`${normalizedEntry.taskId}:${normalizedEntry.executionGen}`);
            if (res.hasRemainingQueue) {
              this.scheduleDurableQueuedTurnRetry(
                normalizedEntry.taskId,
                normalizedEntry.executionGen,
                res.remainingHeadTurnId,
                150,
              );
            }
          }
        } catch {
          protectedTaskGens.add(`${normalizedEntry.taskId}:${normalizedEntry.executionGen}`);
          this.scheduleDurableQueuedTurnRetry(
            normalizedEntry.taskId,
            normalizedEntry.executionGen,
            undefined,
            150,
          );
        }
      } else if (row.key.startsWith("bridge_init_fail:")) {
        const entry = parsed as PendingInitialFailureSettlement;
        if (!entry?.taskId || !entry.executionGen) continue;
        const liveRow = this.getTaskRow(entry.taskId);
        const liveGen = liveRow ? Math.max(1, Number(liveRow.execution_gen ?? 1)) : undefined;
        if (!liveRow || isDetachedTaskRow(liveRow) || liveGen !== entry.executionGen) {
          this.tryDeleteStaleMeta(row.key);
          continue;
        }
        this.scheduler.recordPendingInitialFailure(entry);
        try {
          const markedFailed = this.commitInitialSpawnFailureInTx({
            taskId: entry.taskId,
            sessionId: entry.sessionId,
            expectedGen: entry.executionGen,
            caller: entry.caller,
            errText: entry.errText,
            ...(entry.summary ? { summary: entry.summary } : {}),
            ...(entry.expectedTurnsCompleted !== undefined
              ? { expectedTurnsCompleted: entry.expectedTurnsCompleted }
              : {}),
          });
          this.scheduler.clearPendingInitialFailure(entry.taskId, entry.executionGen);
          if (markedFailed) {
            protectedTaskGens.add(`${entry.taskId}:${entry.executionGen}`);
            this.reconcileDurableQueueRetry(entry.taskId, entry.executionGen);
            if (entry.worktreePath) {
              void removeBridgeWorktree({
                repoRoot: entry.repoRoot,
                worktreePath: entry.worktreePath,
              })
                .then(() => {
                  if (this.daemon.db.isOpen) {
                    this.daemon.db.run(
                      `UPDATE plexus_bridge_tasks SET workspace_status = 'discarded', updated_at = ?
                       WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
                      Date.now(),
                      entry.taskId,
                      entry.executionGen,
                    );
                  }
                })
                .catch(() => {});
            }
          }
        } catch {
          protectedTaskGens.add(`${entry.taskId}:${entry.executionGen}`);
          this.scheduleDurableQueuedTurnRetry(entry.taskId, entry.executionGen, undefined, 150);
        }
      } else if (row.key.startsWith("bridge_perm_reject:")) {
        const entry = parsed as {
          taskId: string;
          executionGen: number;
          queuedHead: QueuedBridgeTurn;
          code: string;
          message: string;
        };
        if (!entry?.taskId || !entry.executionGen || !entry.queuedHead) continue;
        const liveRow = this.getTaskRow(entry.taskId);
        const liveGen = liveRow ? Math.max(1, Number(liveRow.execution_gen ?? 1)) : undefined;
        if (!liveRow || isDetachedTaskRow(liveRow) || liveGen !== entry.executionGen) {
          this.tryDeleteStaleMeta(row.key);
          continue;
        }
        const curHead = peekQueuedTurnsHead(liveRow.queued_json);
        const headMatches = Boolean(
          curHead &&
            (entry.queuedHead.turnId !== undefined
              ? curHead.turnId === entry.queuedHead.turnId
              : curHead.enqueuedAt === entry.queuedHead.enqueuedAt &&
                curHead.prompt === entry.queuedHead.prompt),
        );
        if (!headMatches) {
          this.tryDeleteStaleMeta(row.key);
          continue;
        }
        this.scheduler.recordPermanentExternalSettlement(entry);
        try {
          const outcome = this.commitPermanentExternalRejection(entry);
          if (outcome === "permanent_failed") {
            protectedTaskGens.add(`${entry.taskId}:${entry.executionGen}`);
          }
        } catch {
          protectedTaskGens.add(`${entry.taskId}:${entry.executionGen}`);
          this.scheduleDurableQueuedTurnRetry(
            entry.taskId,
            entry.executionGen,
            entry.queuedHead.turnId,
            150,
          );
        }
      } else if (row.key.startsWith("bridge_pending_steer:")) {
        const entry = parsed as PendingSteerPersistence;
        if (entry?.taskId && entry.steerId) {
          this.scheduler.recordPendingSteerPersistence(entry);
          steerTaskIds.add(entry.taskId);
        }
      }
    }
    for (const tid of steerTaskIds) {
      if (this.flushPendingSteerPersistencesForTask(tid) > 0) {
        this.scheduleSteerPersistenceRetry(tid, 150);
      }
    }
    return protectedTaskGens;
  }

  /**
   * Unified persistent pending-settlement flusher invoked across ALL queue-head consumers
   * (`wakeBoundQueuedTurn`, `wake`, `send` inside task lane, `startQueuedSlot`, external post-turn
   * drain, and startup recovery).
   */
  private tryFlushPendingSettlementsForTask(
    taskId: string,
    executionGen: number,
    head?: QueuedBridgeTurn,
  ): "none" | "committed" | "retry_scheduled" {
    const pendingPreempt = this.readPendingPreemptionFailure(taskId, executionGen);
    if (pendingPreempt) {
      try {
        const res = this.commitPreemptionFailureInTx(pendingPreempt);
        this.scheduler.clearPendingPreemptionFailure(taskId, executionGen);
        if (res.committed) {
          this.notifyWaiters(pendingPreempt.caller);
          if (res.hasRemainingQueue) {
            this.scheduleDurableQueuedTurnRetry(
              taskId,
              executionGen,
              res.remainingHeadTurnId,
              150,
            );
          }
        }
        return "committed";
      } catch {
        this.scheduleDurableQueuedTurnRetry(taskId, executionGen, head?.turnId, 150);
        return "retry_scheduled";
      }
    }

    const pendingInit = this.readPendingInitialFailure(taskId, executionGen);
    if (pendingInit) {
      try {
        const markedFailed = this.commitInitialSpawnFailureInTx({
          taskId: pendingInit.taskId,
          sessionId: pendingInit.sessionId,
          expectedGen: pendingInit.executionGen,
          caller: pendingInit.caller,
          errText: pendingInit.errText,
          ...(pendingInit.summary ? { summary: pendingInit.summary } : {}),
          ...(pendingInit.expectedTurnsCompleted !== undefined
            ? { expectedTurnsCompleted: pendingInit.expectedTurnsCompleted }
            : {}),
        });
        this.scheduler.clearPendingInitialFailure(taskId, executionGen);
        if (markedFailed && pendingInit.worktreePath) {
          void removeBridgeWorktree({
            repoRoot: pendingInit.repoRoot,
            worktreePath: pendingInit.worktreePath,
          })
            .then(() => {
              if (this.daemon.db.isOpen) {
                this.daemon.db.run(
                  `UPDATE plexus_bridge_tasks SET workspace_status = 'discarded', updated_at = ?
                   WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
                  Date.now(),
                  pendingInit.taskId,
                  pendingInit.executionGen,
                );
              }
            })
            .catch(() => {});
        }
        if (markedFailed) {
          this.reconcileDurableQueueRetry(taskId, executionGen);
          this.notifyWaiters(pendingInit.caller);
        }
        return "committed";
      } catch {
        this.scheduleDurableQueuedTurnRetry(taskId, executionGen, head?.turnId, 150);
        return "retry_scheduled";
      }
    }

    if (head) {
      const pendingPerm = this.readPendingPermanentExternalSettlement(taskId, executionGen, head.turnId);
      if (pendingPerm) {
        try {
          this.commitPermanentExternalRejection(pendingPerm);
          return "committed";
        } catch {
          this.scheduleDurableQueuedTurnRetry(taskId, executionGen, head.turnId, 150);
          return "retry_scheduled";
        }
      }
    }
    return "none";
  }

  private commitPermanentExternalRejection(opts: {
    taskId: string;
    executionGen: number;
    queuedHead: QueuedBridgeTurn;
    code: string;
    message: string;
  }): "permanent_failed" | "benign_race" {
    let postFailHook: (() => void) | undefined;
    let committedPermanent = false;
    let deferredByLiveSuccessor = false;
    const metaKey = this.permanentExternalMetaKey(
      opts.taskId,
      opts.executionGen,
      opts.queuedHead.turnId,
    );
    const stableToken = opts.queuedHead.turnId ?? String(opts.queuedHead.enqueuedAt ?? 0);
    const transcriptId = `tx_perm_reject_${opts.taskId}_${opts.executionGen}_${stableToken}`;
    const eventRefId = `perm_reject:${opts.executionGen}:${stableToken}`;
    this.daemon.db.transaction(() => {
      const liveRow = this.getTaskRow(opts.taskId);
      if (
        liveRow &&
        !isDetachedTaskRow(liveRow) &&
        Math.max(1, Number(liveRow.execution_gen ?? 1)) === opts.executionGen
      ) {
        const liveActiveDispatch = this.daemon.db
          .prepare(
            `SELECT 1 FROM plexus_bridge_external_dispatches
             WHERE task_id = ? AND state IN ('pending_send', 'dispatched') LIMIT 1`,
          )
          .get(opts.taskId);
        if (liveActiveDispatch || this.activeRuns.has(opts.taskId)) {
          // Do not consume head, clear meta, or overwrite a live successor dispatch.
          deferredByLiveSuccessor = true;
          return;
        }
      }
      const consumed = this.consumeQueuedTurnHeadInTx(opts.taskId, opts.executionGen, {
        turnId: opts.queuedHead.turnId,
        enqueuedAt: opts.queuedHead.enqueuedAt,
        prompt: opts.queuedHead.prompt,
      });
      if (consumed) {
        const failTurnSeq = this.allocateNextTurnSeq(opts.taskId, opts.executionGen);
        if (failTurnSeq !== undefined) {
          committedPermanent = true;
          const hook = this.commitExternalDispatchTerminalFailureInTx({
            taskId: opts.taskId,
            executionGen: opts.executionGen,
            dispatchTurnSeq: failTurnSeq,
            expectedDispatchId: null,
            releaseSlot: false,
            status: "failed",
            code: opts.code,
            message: opts.message,
            report: opts.queuedHead.report,
            transcriptId,
            eventRefId,
            ...(opts.queuedHead.replyDelivery ? { replyDelivery: opts.queuedHead.replyDelivery } : {}),
            ...(opts.queuedHead.maxInlineChars !== undefined
              ? { maxInlineChars: opts.queuedHead.maxInlineChars }
              : {}),
          });
          if (typeof hook === "function") postFailHook = hook;
        }
      }
      // Atomic deletion inside the SAME transaction — failure MUST roll back everything.
      this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
    });
    if (deferredByLiveSuccessor) {
      return "benign_race";
    }
    this.scheduler.clearPermanentExternalSettlement(
      opts.taskId,
      opts.executionGen,
      opts.queuedHead.turnId,
    );
    this.reconcileDurableQueueRetry(opts.taskId, opts.executionGen);
    if (postFailHook) postFailHook();
    return committedPermanent ? "permanent_failed" : "benign_race";
  }

  /**
   * Shared handler for external `attached_native` queued-turn dispatch rejections across immediate
   * post-completion drains, timer retries, and delayed-slot launches.
   * Guaranteed non-throwing: SQLite rollback records a pending permanent settlement and schedules
   * a retry so caller slots never leak and already-rejected prompts are never re-sent to the host!
   */
  private handleExternalQueuedTurnDispatchError(opts: {
    taskId: string;
    executionGen: number;
    queuedHead: QueuedBridgeTurn;
    err: unknown;
    retryDelayMs?: number;
  }): "permanent_failed" | "benign_race" | "retry_scheduled" {
    const { taskId, executionGen, queuedHead, err } = opts;
    if (
      err instanceof BridgeError &&
      (err.code === "queued_turn_already_claimed" ||
        err.code === "bridge_task_generation_changed" ||
        err.code === "bridge_task_detached")
    ) {
      if (err.code === "queued_turn_already_claimed") {
        const afterRow = this.getTaskRow(taskId);
        if (
          afterRow &&
          !isDetachedTaskRow(afterRow) &&
          afterRow.status !== "cancelled" &&
          Math.max(1, Number(afterRow.execution_gen ?? 1)) === executionGen &&
          !this.activeRuns.has(taskId) &&
          !this.preparingTasks.has(taskId) &&
          !this.scheduler.hasPendingSlot(taskId) &&
          !this.externalDispatches.getActiveDispatchForTask(taskId) &&
          parseQueuedTurns(afterRow.queued_json).length > 0
        ) {
          this.scheduleDurableQueuedTurnRetry(taskId, executionGen, undefined, opts.retryDelayMs ?? 150);
        } else {
          this.clearDurableQueueRetry(taskId, executionGen);
        }
      } else {
        this.clearDurableQueueRetry(taskId, executionGen);
      }
      return "benign_race";
    }
    if (
      err instanceof BridgeError &&
      (err.status === 400 || err.status === 404 || err.status === 422)
    ) {
      const code = err.code ?? "external_queued_turn_rejected";
      try {
        return this.commitPermanentExternalRejection({
          taskId,
          executionGen,
          queuedHead,
          code,
          message: err.message,
        });
      } catch {
        const liveRow = this.getTaskRow(taskId);
        if (
          !liveRow ||
          isDetachedTaskRow(liveRow) ||
          Math.max(1, Number(liveRow.execution_gen ?? 1)) !== executionGen
        ) {
          this.clearDurableQueueRetry(taskId, executionGen);
          return "benign_race";
        }
        // Persist durable permanent-rejection settlement intent (+ in-memory fallback) so manual
        // `wake`, delayed slots, and daemon restart finish committing failure without re-POSTing!
        const entry = {
          taskId,
          executionGen,
          queuedHead,
          code,
          message: err.message,
        };
        this.scheduler.recordPermanentExternalSettlement(entry);
        try {
          this.daemon.db.setMeta(
            this.permanentExternalMetaKey(taskId, executionGen, queuedHead.turnId),
            JSON.stringify(entry),
          );
        } catch {
          // Keep in-memory fallback when metadata table is also unwritable.
        }
        this.scheduleDurableQueuedTurnRetry(
          taskId,
          executionGen,
          queuedHead.turnId,
          opts.retryDelayMs ?? 150,
        );
        return "retry_scheduled";
      }
    }
    this.scheduleDurableQueuedTurnRetry(
      taskId,
      executionGen,
      queuedHead.turnId,
      opts.retryDelayMs ?? 150,
    );
    return "retry_scheduled";
  }

  /**
   * Generation-guarded terminal initial-spawn failure commit shared across immediate and
   * delayed-slot launches: atomically retires `source === "spawn"` queue entries while preserving
   * independently accepted follow-up and reply obligations.
   */
  private commitInitialSpawnFailureInTx(opts: {
    taskId: string;
    sessionId: string;
    expectedGen: number;
    caller: string;
    errText: string;
    summary?: string;
    expectedTurnsCompleted?: number;
  }): boolean {
    const failAt = Date.now();
    const metaKey = this.initialFailureMetaKey(opts.taskId, opts.expectedGen);
    const eventRefId = `init_fail:${opts.expectedGen}`;
    return this.daemon.db.transaction(() => {
      const curRow = this.getTaskRow(opts.taskId);
      if (
        !curRow ||
        isDetachedTaskRow(curRow) ||
        Math.max(1, Number(curRow.execution_gen ?? 1)) !== opts.expectedGen ||
        (curRow.status !== "queued" && curRow.status !== "running") ||
        (opts.expectedTurnsCompleted !== undefined &&
          Number(curRow.turns_completed ?? 0) !== opts.expectedTurnsCompleted)
      ) {
        this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
        return false;
      }
      const remainingNonSpawn = parseQueuedTurns(curRow.queued_json).filter(
        (t) => t.source !== "spawn",
      );
      const upd =
        opts.expectedTurnsCompleted !== undefined
          ? this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, queued_json = ?, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status IN ('queued', 'running') AND COALESCE(turns_completed, 0) = ?`,
              opts.errText,
              JSON.stringify(remainingNonSpawn),
              failAt,
              opts.taskId,
              opts.expectedGen,
              opts.expectedTurnsCompleted,
            )
          : this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, queued_json = ?, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status IN ('queued', 'running')`,
              opts.errText,
              JSON.stringify(remainingNonSpawn),
              failAt,
              opts.taskId,
              opts.expectedGen,
            );
      if (Number(upd.changes ?? 0) !== 1) {
        this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
        return false;
      }
      this.daemon.sessions.updateStatus(opts.sessionId, "failed", failAt);
      const existingEvt = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed' AND ref_id = ? LIMIT 1`,
        )
        .get(opts.taskId, eventRefId);
      if (!existingEvt) {
        this.recordEvent({
          taskId: opts.taskId,
          kind: "failed",
          recipient: opts.caller,
          summary: opts.summary ?? opts.errText.slice(0, 180),
          body: opts.errText,
          refId: eventRefId,
          wakesWait: true,
        });
      }
      // Atomic deletion inside the SAME transaction — failure MUST roll back everything.
      this.daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, metaKey);
      return true;
    });
  }

  /**
   * Dispatches strictly the current durable FIFO queue head for `{ taskId, expectedGen }`,
   * synchronously reserving a token-owned caller slot before async admission,
   * honoring `maxActivePerCaller` via `pendingSlotQueue`, and terminating permanent
   * external rejections instead of looping forever.
   */
  private async wakeBoundQueuedTurn(
    taskId: string,
    expectedGen: number,
    _turnId?: string,
    callerOverride?: string,
  ): Promise<boolean> {
    if (this.disposed || !this.daemon.db.isOpen) return false;
    const row = this.getTaskRow(taskId);
    if (
      !row ||
      isDetachedTaskRow(row) ||
      row.status === "cancelled" ||
      Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen
    ) {
      this.clearDurableQueueRetry(taskId, expectedGen);
      return false;
    }
    if (
      this.activeRuns.has(taskId) ||
      this.preparingTasks.has(taskId) ||
      this.scheduler.hasPendingSlot(taskId) ||
      Boolean(this.externalDispatches.getActiveDispatchForTask(taskId))
    ) {
      return false;
    }
    const q = parseQueuedTurns(row.queued_json);
    const head = q[0];
    // Flush ANY persisted/in-memory preemption failure, initial spawn failure, or permanent
    // external rejection BEFORE exiting on empty queue or admitting `head`.
    const flushOutcome = this.tryFlushPendingSettlementsForTask(taskId, expectedGen, head);
    if (flushOutcome !== "none") {
      return false;
    }
    if (!head) {
      this.clearDurableQueueRetry(taskId, expectedGen);
      return false;
    }
    const origin: BridgeTaskOrigin = (row.origin as BridgeTaskOrigin | null) ?? "spawned";
    const isExt =
      origin === "attached_native" &&
      isExternalHostBridgeHarness(row.native_harness_id ?? row.harness_id);
    // Enforce `maxActivePerCaller` AND synchronously reserve a slot token BEFORE entering async
    // `send` admission via single shared scheduler gate.
    const limits = this.getEffectiveLimits();
    const reservation = this.scheduler.reserveOrEnqueue({
      taskId,
      caller: row.caller,
      executionGen: expectedGen,
      maxActivePerCaller: limits.maxActivePerCaller,
      allowExternal: isExt,
      allowNonQueuedStatus: true,
    });
    if (!reservation.reserved) {
      this.clearDurableQueueRetry(taskId, expectedGen);
      return false;
    }
    const reservedSlotToken = reservation.slotToken;
    let slotTransferred = false;
    try {
      await this.send(
        taskId,
        {
          prompt: head.prompt,
          caller: callerOverride || "user",
          report: head.report ?? true,
          ...(head.replyDelivery ? { replyDelivery: head.replyDelivery } : {}),
          ...(head.maxInlineChars !== undefined ? { maxInlineChars: head.maxInlineChars } : {}),
          ...(head.timeoutMs !== undefined ? { timeoutMs: head.timeoutMs } : {}),
        },
        { internalBypassAuth: true },
        {
          preStagedTurn: head,
          reservedSlotToken,
          onSlotTransferred: () => {
            slotTransferred = true;
          },
          consumeQueuedHead: {
            expectedGen,
            turnId: head.turnId,
            enqueuedAt: head.enqueuedAt,
            prompt: head.prompt,
          },
        },
      );
      this.reconcileDurableQueueRetry(taskId, expectedGen);
      return true;
    } catch (err) {
      if (isExt) {
        const outcome = this.handleExternalQueuedTurnDispatchError({
          taskId,
          executionGen: expectedGen,
          queuedHead: head,
          err,
        });
        if (outcome === "permanent_failed" || outcome === "benign_race") {
          return false;
        }
        return false;
      }
      if (
        err instanceof BridgeError &&
        (err.code === "bridge_task_generation_changed" || err.code === "bridge_task_detached")
      ) {
        this.clearDurableQueueRetry(taskId, expectedGen);
        return false;
      }
      if (err instanceof BridgeError && err.code === "queued_turn_already_claimed") {
        // Re-check whether another durable turn remains behind the claimed head.
        const afterRow = this.getTaskRow(taskId);
        if (
          afterRow &&
          !isDetachedTaskRow(afterRow) &&
          afterRow.status !== "cancelled" &&
          Math.max(1, Number(afterRow.execution_gen ?? 1)) === expectedGen &&
          !this.activeRuns.has(taskId) &&
          !this.preparingTasks.has(taskId) &&
          !this.scheduler.hasPendingSlot(taskId) &&
          !this.externalDispatches.getActiveDispatchForTask(taskId) &&
          parseQueuedTurns(afterRow.queued_json).length > 0
        ) {
          this.scheduleDurableQueuedTurnRetry(taskId, expectedGen, undefined, 150);
        } else {
          this.clearDurableQueueRetry(taskId, expectedGen);
        }
        return false;
      }
      throw err;
    } finally {
      if (!slotTransferred) {
        this.releaseActiveSlot(taskId, reservedSlotToken);
        this.drainPendingSlotQueue();
      }
    }
  }

  /**
   * Single authority reconciling whether a durable retry timer must be armed or cleared after
   * any wake/reply/settlement/preemption exit.
   */
  private reconcileDurableQueueRetry(
    taskId: string,
    expectedGen: number,
    hintTurnId?: string,
    delayMs = 150,
  ): void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const cur = this.getTaskRow(taskId);
    if (
      !cur ||
      isDetachedTaskRow(cur) ||
      cur.status === "cancelled" ||
      Math.max(1, Number(cur.execution_gen ?? 1)) !== expectedGen
    ) {
      this.clearDurableQueueRetry(taskId, expectedGen);
      return;
    }
    if (
      this.activeRuns.has(taskId) ||
      this.preparingTasks.has(taskId) ||
      this.scheduler.hasPendingSlot(taskId) ||
      Boolean(this.externalDispatches.getActiveDispatchForTask(taskId))
    ) {
      return;
    }
    const head = peekQueuedTurnsHead(cur.queued_json);
    const hasEligibleHead = Boolean(
      head && (cur.status !== "failed" || head.turnId?.startsWith("reply:")),
    );
    if (hasEligibleHead || this.hasAnyPendingSettlement(taskId, expectedGen)) {
      this.scheduleDurableQueuedTurnRetry(taskId, expectedGen, hintTurnId ?? head?.turnId, delayMs);
    } else {
      this.clearDurableQueueRetry(taskId, expectedGen);
    }
  }

  private scheduleDurableQueuedTurnRetry(
    taskId: string,
    expectedGen: number,
    _turnId?: string,
    delayMs = 150,
  ): void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    // Re-read live generation so a stale async callback can never replace or cancel a newer timer.
    const liveRow = this.getTaskRow(taskId);
    if (
      !liveRow ||
      isDetachedTaskRow(liveRow) ||
      liveRow.status === "cancelled" ||
      Math.max(1, Number(liveRow.execution_gen ?? 1)) !== expectedGen
    ) {
      this.clearDurableQueueRetry(taskId, expectedGen);
      return;
    }
    // Keep any existing timer bound to the same or newer generation so appending replies B/C
    // or a stale callback NEVER replaces or stalls the active retry timer.
    const prev = this.scheduler.getRetryTimer(taskId);
    if (prev && prev.expectedGen >= expectedGen) return;
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.scheduler.deleteRetryTimerIfMatch(taskId, timer);
      if (this.disposed || !this.daemon.db.isOpen) return;
      void this.wakeBoundQueuedTurn(taskId, expectedGen)
        .then((started) => {
          if (started) return;
          // Re-arm if a valid non-empty durable queue still sits idle with no scheduler entry.
          const cur = this.getTaskRow(taskId);
          if (
            cur &&
            !isDetachedTaskRow(cur) &&
            cur.status !== "cancelled" &&
            Math.max(1, Number(cur.execution_gen ?? 1)) === expectedGen &&
            !this.activeRuns.has(taskId) &&
            !this.preparingTasks.has(taskId) &&
            !this.scheduler.hasPendingSlot(taskId) &&
            !this.externalDispatches.getActiveDispatchForTask(taskId) &&
            (parseQueuedTurns(cur.queued_json).length > 0 ||
              this.hasAnyPendingSettlement(taskId, expectedGen))
          ) {
            this.scheduleDurableQueuedTurnRetry(taskId, expectedGen, undefined, 150);
          }
        })
        .catch(() => {
          const cur = this.getTaskRow(taskId);
          if (
            !cur ||
            isDetachedTaskRow(cur) ||
            cur.status === "cancelled" ||
            Math.max(1, Number(cur.execution_gen ?? 1)) !== expectedGen
          ) {
            return;
          }
          if (
            parseQueuedTurns(cur.queued_json).length > 0 ||
            this.hasAnyPendingSettlement(taskId, expectedGen)
          ) {
            this.scheduleDurableQueuedTurnRetry(
              taskId,
              expectedGen,
              undefined,
              Math.min(2_000, delayMs * 2),
            );
          }
        });
    }, delayMs);
    timer.unref?.();
    this.scheduler.setRetryTimer(taskId, expectedGen, timer);
  }

  /**
   * Automatically recovers durable queued heads after restart without synthesizing nudges or
   * auto-executing terminally failed initial spawns.
   */
  async drainPendingDurableReplies(): Promise<number> {
    if (this.disposed || !this.daemon.db.isOpen) return 0;
    const rows = this.daemon.db
      .prepare(
        `SELECT task_id, queued_json, status, execution_gen, prior_owner_json
         FROM plexus_bridge_tasks
         WHERE queued_json IS NOT NULL AND queued_json != '' AND queued_json != '[]' AND status != 'cancelled'`,
      )
      .all() as Array<{
      task_id: string;
      queued_json: string;
      status: string;
      execution_gen: number | null;
      prior_owner_json: string | null;
    }>;
    let woken = 0;
    for (const r of rows) {
      if (r.prior_owner_json) {
        try {
          if ((JSON.parse(r.prior_owner_json) as { detached?: boolean }).detached === true) continue;
        } catch {
          // Ignore malformed JSON.
        }
      }
      if (
        this.activeRuns.has(r.task_id) ||
        this.preparingTasks.has(r.task_id) ||
        this.scheduler.hasPendingSlot(r.task_id) ||
        this.externalDispatches.getActiveDispatchForTask(r.task_id)
      ) {
        continue;
      }
      const q = parseQueuedTurns(r.queued_json);
      const head = q[0];
      if (!head) continue;
      // Never auto-execute terminally failed tasks on restart UNLESS the durable head is an
      // explicitly accepted post-failure user/reply delivery obligation!
      if (r.status === "failed" && !head.turnId?.startsWith("reply:")) {
        continue;
      }
      const expectedGen = Math.max(1, Number(r.execution_gen ?? 1));
      try {
        const ok = await this.wakeBoundQueuedTurn(r.task_id, expectedGen);
        if (ok) woken += 1;
      } catch {
        this.scheduleDurableQueuedTurnRetry(r.task_id, expectedGen, undefined, 200);
      }
    }
    return woken;
  }

  private countActiveSlotsForCaller(caller: string): number {
    return this.scheduler.countActiveSlotsForCaller(caller);
  }

  private notifyWaiters(caller: string): void {
    const set = this.waiters.get(caller);
    if (!set) return;
    for (const entry of [...set]) {
      entry.signal();
    }
  }

  /** True strictly when an active `wait` registration for `caller` covers `taskId`. */
  private hasMatchingWaiter(caller: string, taskId: string): boolean {
    const set = this.waiters.get(caller);
    if (!set || set.size === 0) return false;
    for (const entry of set) {
      if (!entry.taskIds || entry.taskIds.has(taskId)) {
        return true;
      }
    }
    return false;
  }

  private getTaskRow(taskId: string): RawBridgeTaskRow | undefined {
    return this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE task_id = ?`)
      .get(taskId) as RawBridgeTaskRow | undefined;
  }

  private isActiveTaskRow(row: RawBridgeTaskRow | undefined): row is RawBridgeTaskRow {
    return Boolean(row && !isDetachedTaskRow(row) && row.status !== "cancelled");
  }

  /** Returns the current session ID of a live Bridge task only if its entire ancestry to root is active. */
  getActiveTaskSessionId(taskId: string | undefined): string | undefined {
    if (!taskId || !this.daemon.db.isOpen) return undefined;
    const targetRow = this.getTaskRow(taskId);
    if (!this.isActiveTaskRow(targetRow)) return undefined;
    const visited = new Set<string>([targetRow.task_id]);
    let cur: RawBridgeTaskRow = targetRow;
    while (cur.parent_task_id) {
      if (visited.has(cur.parent_task_id)) return undefined;
      visited.add(cur.parent_task_id);
      const anc = this.getTaskRow(cur.parent_task_id);
      if (!this.isActiveTaskRow(anc)) return undefined;
      cur = anc;
    }
    return targetRow.session_id;
  }

  /** Direct non-detached task lookup by `session_id`, independent of `plexus_sessions.mode`. */
  private getActiveTaskRowDirectBySessionId(sessionId: string): RawBridgeTaskRow | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    const sid = sessionId.trim();
    if (!sid) return undefined;
    return this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_tasks
         WHERE session_id = ?
           AND (prior_owner_json IS NULL OR COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1)
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sid) as RawBridgeTaskRow | undefined;
  }

  /** True strictly when a non-detached Bridge task currently owns `sessionId`. */
  hasActiveTaskForSession(sessionId: string): boolean {
    return Boolean(this.getActiveTaskRowDirectBySessionId(sessionId));
  }

  /**
   * Looks up the authoritative active (non-detached) Bridge task currently owning `sessionId`
   * by requiring BOTH a live `plexus_sessions` row with `mode === "bridge"` + matching
   * `metadata.bridgeTaskId` AND a non-detached `plexus_bridge_tasks` row.
   */
  getTaskRowBySessionId(sessionId: string): RawBridgeTaskRow | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    const sid = sessionId.trim();
    if (!sid) return undefined;
    const meta = this.daemon.sessions.getWithMetadata(sid);
    if (!meta || meta.mode !== "bridge") return undefined;
    const taskId =
      typeof meta.metadata.bridgeTaskId === "string" ? meta.metadata.bridgeTaskId.trim() : "";
    if (!taskId) return undefined;
    const row = this.getTaskRow(taskId);
    if (!row || row.session_id !== sid || isDetachedTaskRow(row)) return undefined;
    return row;
  }

  /** Explicit historical lookup returning all Bridge task rows (including detached) ever bound to `sessionId`. */
  getHistoricalTaskRowsBySessionId(sessionId: string): RawBridgeTaskRow[] {
    if (!this.daemon.db.isOpen) return [];
    return this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_tasks WHERE session_id = ? ORDER BY created_at DESC`)
      .all(sessionId) as unknown as RawBridgeTaskRow[];
  }

  /** Returns true whenever the caller is a scoped session token or child `task:*` caller. */
  isRestrictedCaller(ctx?: BridgeRequestContext): boolean {
    if (!ctx || ctx.internalBypassAuth) return false;
    return Boolean(
      ctx.isScopedToken ||
        ctx.authenticatedTaskId ||
        ctx.authenticatedSessionId ||
        ctx.callerConflict ||
        ctx.callerHeader?.startsWith("task:"),
    );
  }

  /** True iff `targetTaskId === authTaskId` or `targetTaskId` descends from `authTaskId` via `parent_task_id`. */
  isTaskInAuthorizedSubtree(authTaskId: string, targetTaskId: string): boolean {
    if (!authTaskId || !targetTaskId) return false;
    if (authTaskId === targetTaskId) return true;
    const visited = new Set<string>([targetTaskId]);
    let current = this.getTaskRow(targetTaskId);
    for (let depth = 0; depth < 64 && current?.parent_task_id; depth += 1) {
      const parentId = current.parent_task_id;
      if (parentId === authTaskId) return true;
      if (visited.has(parentId)) break;
      visited.add(parentId);
      current = this.getTaskRow(parentId);
    }
    return false;
  }

  /** True iff two distinct Bridge tasks share the exact same owning `caller` and `parent_task_id`. */
  isSiblingTask(authTaskId: string, targetTaskId: string): boolean {
    if (!authTaskId || !targetTaskId || authTaskId === targetTaskId) return false;
    const a = this.getTaskRow(authTaskId);
    const b = this.getTaskRow(targetTaskId);
    if (!a || !b) return false;
    return a.caller === b.caller && (a.parent_task_id ?? null) === (b.parent_task_id ?? null);
  }

  /** Non-throwing check for whether `ctx` may access Bridge task `targetTaskId`. */
  canAccessBridgeTask(
    targetTaskId: string,
    ctx?: BridgeRequestContext,
    opts?: { requireChildOnly?: boolean; allowSibling?: boolean },
  ): boolean {
    if (!this.isRestrictedCaller(ctx)) return true;
    if (ctx?.callerConflict) return false;
    const authTaskId = ctx?.authenticatedTaskId?.trim();
    if (!authTaskId) return false;
    if (targetTaskId === authTaskId) {
      return !opts?.requireChildOnly;
    }
    if (this.isTaskInAuthorizedSubtree(authTaskId, targetTaskId)) {
      return true;
    }
    if (opts?.allowSibling && this.isSiblingTask(authTaskId, targetTaskId)) {
      return true;
    }
    return false;
  }

  /** Single authorization gateway for Bridge tasks: throws `BridgeError(403)` on cross-tree access. */
  authorizeBridgeTaskAccess(
    targetTaskId: string,
    ctx?: BridgeRequestContext,
    opts?: { requireChildOnly?: boolean; allowSibling?: boolean },
  ): void {
    if (!this.isRestrictedCaller(ctx)) return;
    if (ctx?.callerConflict) {
      throw new BridgeError(403, ctx.callerConflict);
    }
    if (!this.canAccessBridgeTask(targetTaskId, ctx, opts)) {
      const actor = ctx?.authenticatedTaskId
        ? `task "${ctx.authenticatedTaskId}"`
        : `scoped caller "${ctx?.authenticatedSessionId ?? "scoped"}"`;
      throw new BridgeError(
        403,
        `Bridge authorization denied: ${actor} cannot access task "${targetTaskId}"`,
      );
    }
  }

  /**
   * Shared ownership resolution across tasks and sessions (`task:<id>`, `<taskId>`, or `<sessionId>`).
   * Flags `inconsistent: true` strictly when a non-detached `plexus_bridge_tasks` row still owns
   * a session whose `plexus_sessions` metadata diverged — callers MUST fail closed.
   */
  private resolveProtectedOwnershipFromToken(
    token: string | undefined,
  ): ProtectedOwnershipResolution | undefined {
    const trimmed = token?.trim();
    if (!trimmed || !this.daemon.db.isOpen) return undefined;
    const maybeTask = trimmed.startsWith("task:")
      ? trimmed.slice("task:".length).split("/")[0]?.trim()
      : trimmed;
    if (maybeTask) {
      const direct = this.getTaskRow(maybeTask);
      if (direct) return { taskId: direct.task_id, inconsistent: false };
    }
    const bySession = this.getTaskRowBySessionId(trimmed);
    if (bySession) return { taskId: bySession.task_id, inconsistent: false };
    const directActive = this.getActiveTaskRowDirectBySessionId(trimmed);
    if (directActive) {
      return { taskId: directActive.task_id, inconsistent: true };
    }
    const meta = this.daemon.sessions.getWithMetadata(trimmed);
    if (meta?.mode === "bridge") {
      if (typeof meta.metadata.bridgeTaskId === "string" && meta.metadata.bridgeTaskId.trim()) {
        const row = this.getTaskRow(meta.metadata.bridgeTaskId.trim());
        if (row && !isDetachedTaskRow(row)) return { taskId: row.task_id, inconsistent: false };
      }
      if (meta.scopeId?.startsWith("bridge:")) {
        const candidateId = meta.scopeId.slice("bridge:".length).trim();
        const row = candidateId ? this.getTaskRow(candidateId) : undefined;
        if (row && !isDetachedTaskRow(row)) return { taskId: row.task_id, inconsistent: false };
      }
    }
    return undefined;
  }

  /** Resolves a task ID from a candidate token (`task:<id>`, `<taskId>`, or `<sessionId>`). */
  private resolveTaskIdFromToken(token: string | undefined): string | undefined {
    return this.resolveProtectedOwnershipFromToken(token)?.taskId;
  }

  /**
   * Single authorization gateway for `/api/sessions*` and `session.*` events.
   * Bridge sessions NEVER fall through to `allowedCwd` matching: cross-tree access on identical `cwd` is blocked.
   */
  authorizeBridgeSession(
    session: SessionRecord | undefined,
    ctx: BridgeRequestContext,
    allowedCwd?: string,
  ): boolean {
    if (!this.isRestrictedCaller(ctx)) return true;
    if (ctx.callerConflict) return false;
    if (!session) return false;
    if (ctx.authenticatedSessionId && session.sessionId === ctx.authenticatedSessionId) {
      return true;
    }
    const meta = this.daemon.db.isOpen
      ? this.daemon.sessions.getWithMetadata(session.sessionId)
      : undefined;
    const taskRow = this.getTaskRowBySessionId(session.sessionId);
    // Also detect inconsistent rows where `plexus_bridge_tasks` still has a non-detached owner
    // even if `plexus_sessions.mode` / `metadata.bridgeTaskId` diverged — fail closed!
    const directActiveTaskRow = taskRow ?? this.getActiveTaskRowDirectBySessionId(session.sessionId);
    const isBridgeSession = Boolean(
      directActiveTaskRow ||
        meta?.mode === "bridge" ||
        (typeof meta?.metadata.bridgeTaskId === "string" && meta.metadata.bridgeTaskId.trim()) ||
        meta?.scopeId?.startsWith("bridge:") ||
        session.sessionId.startsWith("sess_bt_"),
    );
    if (isBridgeSession) {
      if (directActiveTaskRow && !taskRow) {
        // Metadata disagrees with active Bridge task ownership: strictly fail closed.
        return false;
      }
      const targetTaskId =
        taskRow?.task_id ??
        (typeof meta?.metadata.bridgeTaskId === "string" ? meta.metadata.bridgeTaskId.trim() : "") ??
        (meta?.scopeId?.startsWith("bridge:") ? meta.scopeId.slice("bridge:".length).trim() : "");
      if (!targetTaskId) return false;
      return this.canAccessBridgeTask(targetTaskId, ctx);
    }
    if (meta?.mode === "group") {
      return false;
    }
    if (!allowedCwd || !session.cwd) return false;
    return isPathWithin(session.cwd, allowedCwd);
  }

  /**
   * Single authorization gateway for ALL `/api/interactions*` endpoints and `interaction.*` bus events.
   * Authorizes strictly against persisted `scope`, `sessionId`, `parentSessionId`, `runId`, and `responderId`
   * (never gating solely on `scope.startsWith("bridge:")` and never allowing cross-tree `cwd` fallback).
   */
  authorizeBridgeInteraction(
    interaction: InteractionRequest,
    ctx: BridgeRequestContext,
    action: "read" | "respond" | "escalate",
  ): boolean {
    if (!this.isRestrictedCaller(ctx)) return true;
    if (ctx.callerConflict) return false;

    const scopeTaskId = interaction.scope.startsWith("bridge:")
      ? interaction.scope.slice("bridge:".length).trim() || undefined
      : undefined;
    const sessionOwn = this.resolveProtectedOwnershipFromToken(interaction.sessionId);
    const parentOwn = this.resolveProtectedOwnershipFromToken(interaction.parentSessionId);
    const responderOwn = this.resolveProtectedOwnershipFromToken(interaction.responderId);
    if (sessionOwn?.inconsistent || parentOwn?.inconsistent || responderOwn?.inconsistent) {
      return false;
    }
    const sessionTaskId = sessionOwn?.taskId;
    const parentTaskId = parentOwn?.taskId;
    const responderTaskId = responderOwn?.taskId;
    const ownerTaskId = scopeTaskId ?? sessionTaskId;

    if (ownerTaskId) {
      if (!ctx.authenticatedTaskId) return false;
      if (action === "respond") {
        // Must be a strict ancestor of the requesting task (never self or foreign tree).
        if (
          ownerTaskId === ctx.authenticatedTaskId ||
          !this.isTaskInAuthorizedSubtree(ctx.authenticatedTaskId, ownerTaskId)
        ) {
          return false;
        }
        // Enforce the persisted designated approver authority (`responderId` / `resolveApprover`)
        // across BOTH Bridge approval routes AND generic Interaction APIs! An `ask` intermediate parent
        // MUST NOT bypass a full-permission ancestor or top-level human owner.
        const persistedApprover = interaction.responderId?.trim();
        if (interaction.sourceKind === "acp_permission" || persistedApprover) {
          let designatedApprover = persistedApprover;
          if (!designatedApprover) {
            const ownerRow = this.getTaskRow(ownerTaskId);
            if (ownerRow) {
              designatedApprover = this.resolveApprover(decodeTaskRow(ownerRow));
            }
          }
          if (!designatedApprover || designatedApprover !== `task:${ctx.authenticatedTaskId}`) {
            return false;
          }
        }
        return true;
      }
      return this.isTaskInAuthorizedSubtree(ctx.authenticatedTaskId, ownerTaskId);
    }
    if (parentTaskId) {
      if (!ctx.authenticatedTaskId) return false;
      return this.isTaskInAuthorizedSubtree(ctx.authenticatedTaskId, parentTaskId);
    }
    if (responderTaskId && ctx.authenticatedTaskId) {
      if (this.isTaskInAuthorizedSubtree(ctx.authenticatedTaskId, responderTaskId)) {
        return action === "read";
      }
    }

    // Non-bridge interactions: allow only the requesting session (read/escalate) or its explicit parent session.
    if (ctx.authenticatedSessionId) {
      if (interaction.parentSessionId === ctx.authenticatedSessionId) {
        return true;
      }
      if (interaction.sessionId === ctx.authenticatedSessionId) {
        return action !== "respond";
      }
    }
    return false;
  }

  /**
   * Single authorization gateway for ALL `/api/escalations*` endpoints and `escalation.*` bus events.
   */
  authorizeBridgeEscalation(
    escalation: EscalationRecord,
    ctx: BridgeRequestContext,
    action: "read" | "reply" | "dismiss",
  ): boolean {
    if (!this.isRestrictedCaller(ctx)) return true;
    if (ctx.callerConflict) return false;

    const mirrored = this.daemon.interactions.get(escalation.qid);
    if (mirrored) {
      return this.authorizeBridgeInteraction(
        mirrored,
        ctx,
        action === "read" ? "read" : "respond",
      );
    }

    const scopeTaskId = escalation.scope.startsWith("bridge:")
      ? escalation.scope.slice("bridge:".length).trim() || undefined
      : undefined;
    const actorOwn = this.resolveProtectedOwnershipFromToken(escalation.actorId);
    if (actorOwn?.inconsistent) return false;
    const actorTaskId = actorOwn?.taskId;
    const ownerTaskId = scopeTaskId ?? actorTaskId;
    if (ownerTaskId) {
      if (!ctx.authenticatedTaskId) return false;
      if (action === "read") {
        return this.isTaskInAuthorizedSubtree(ctx.authenticatedTaskId, ownerTaskId);
      }
      return (
        ownerTaskId !== ctx.authenticatedTaskId &&
        this.isTaskInAuthorizedSubtree(ctx.authenticatedTaskId, ownerTaskId)
      );
    }

    if (ctx.authenticatedSessionId && escalation.actorId === ctx.authenticatedSessionId) {
      return action === "read";
    }
    return false;
  }

  /**
   * Visibility predicate for `/api/messages`, `/api/messages/read`, `/api/messages/wait`, and `message.*` events.
   * Protected messages (Bridge tasks/sessions, Interactions, Escalations) are authorized strictly by
   * persisted resource ownership; non-protected sibling/general messages remain visible.
   */
  authorizeBridgeMessageRead(msg: AgentMessage, ctx: BridgeRequestContext): boolean {
    return evaluateBridgeMessageRead(msg, {
      isRestrictedCaller: () => this.isRestrictedCaller(ctx),
      callerConflict: ctx.callerConflict,
      authenticatedSessionId: ctx.authenticatedSessionId,
      canAccessBridgeTask: (taskId, opts) => this.canAccessBridgeTask(taskId, ctx, opts),
      authorizeEscalationRead: (qid) => {
        const esc = this.daemon.broker.getEscalation(qid);
        return esc ? this.authorizeBridgeEscalation(esc, ctx, "read") : false;
      },
      authorizeInteractionRead: (qid) => {
        const inter = this.daemon.interactions.get(qid);
        return inter ? this.authorizeBridgeInteraction(inter, ctx, "read") : false;
      },
      isLegitimateQidReplySender: (qid, senderToken) => {
        const inter = this.daemon.interactions.get(qid);
        const trimmed = senderToken.trim();
        if (inter?.responderId && inter.responderId.trim() === trimmed) return true;
        if (!inter?.responderId && inter?.parentSessionId && inter.parentSessionId.trim() === trimmed) {
          return true;
        }
        return false;
      },
      getCallerScopeId: () =>
        ctx.authenticatedSessionId
          ? this.daemon.sessions.getWithMetadata(ctx.authenticatedSessionId)?.scopeId
          : undefined,
      resolveOwnership: (token) => this.resolveProtectedOwnershipFromToken(token),
    });
  }

  /**
   * Transactional send authorization guard invoked inside `MessageBroker.send()` BEFORE any DB/bus write.
   * Authorizes `fromSessionId`, `qid`, `scope`, and EVERY target in `effectiveTargets` (including
   * `@mention` tokens extracted from `body`!).
   */
  authorizeBridgeMessageSend(
    params: { input: SendMessageInput; effectiveTargets: string[]; mergedMentions: string[] },
    ctx: BridgeRequestContext,
  ): void {
    if (!this.isRestrictedCaller(ctx)) return;
    if (ctx.callerConflict) {
      throw new BridgeError(403, ctx.callerConflict);
    }

    const authTaskId = ctx.authenticatedTaskId?.trim();
    const authTaskRow = authTaskId ? this.getTaskRow(authTaskId) : undefined;
    const authSessionId = ctx.authenticatedSessionId?.trim() || authTaskRow?.session_id;
    if (!authSessionId && !authTaskId) {
      throw new BridgeError(403, "Scoped caller lacks an authoritative session or task identity");
    }

    const { input, effectiveTargets } = params;

    // 1. Prevent sender impersonation (`fromSessionId` must match caller or authorized subtree).
    const fromId = input.fromSessionId.trim();
    const fromMatchesSelf =
      (authSessionId && fromId === authSessionId) ||
      (authTaskId && (fromId === authTaskId || fromId === `task:${authTaskId}`));
    if (!fromMatchesSelf) {
      const fromOwn = this.resolveProtectedOwnershipFromToken(fromId);
      if (fromOwn?.inconsistent || !fromOwn || !this.canAccessBridgeTask(fromOwn.taskId, ctx)) {
        throw new BridgeError(
          403,
          `Scoped caller cannot impersonate sender "${input.fromSessionId}" in POST /api/messages`,
        );
      }
    }

    // 2. Authorize `qid` if targeting an escalation or interaction.
    if (input.qid) {
      const esc = this.daemon.broker.getEscalation(input.qid);
      if (esc) {
        if (!this.authorizeBridgeEscalation(esc, ctx, "reply")) {
          throw new BridgeError(
            403,
            `Scoped caller is not authorized to message escalation "${input.qid}"`,
          );
        }
      } else {
        const inter = this.daemon.interactions.get(input.qid);
        if (!inter || !this.authorizeBridgeInteraction(inter, ctx, "respond")) {
          throw new BridgeError(
            403,
            `Scoped caller is not authorized to message interaction "${input.qid}"`,
          );
        }
      }
    }

    // 3. Authorize protected `scope`.
    if (input.scope.startsWith("bridge:")) {
      const scopeTaskId = input.scope.slice("bridge:".length).trim();
      if (!scopeTaskId || !this.canAccessBridgeTask(scopeTaskId, ctx)) {
        throw new BridgeError(
          403,
          `Scoped caller cannot send messages into protected scope "${input.scope}"`,
        );
      }
    } else if (input.scope.startsWith("session:")) {
      const scopeSessId = input.scope.slice("session:".length).trim();
      if (scopeSessId && scopeSessId !== authSessionId) {
        const scopeOwn = this.resolveProtectedOwnershipFromToken(scopeSessId);
        if (scopeOwn?.inconsistent) {
          throw new BridgeError(
            403,
            `Scoped caller cannot send messages into protected session scope "${input.scope}"`,
          );
        }
        if (scopeOwn) {
          if (!this.canAccessBridgeTask(scopeOwn.taskId, ctx, { allowSibling: true })) {
            throw new BridgeError(
              403,
              `Scoped caller cannot send messages into foreign bridge session scope "${input.scope}"`,
            );
          }
        } else {
          const scopeMeta = this.daemon.sessions.getWithMetadata(scopeSessId);
          if (scopeMeta && (scopeMeta.mode === "group" || scopeMeta.mode === "workflow")) {
            throw new BridgeError(
              403,
              `Scoped caller cannot send messages into protected session scope "${input.scope}"`,
            );
          }
        }
      }
    } else if (input.scope.startsWith("run:")) {
      const callerMeta = authSessionId ? this.daemon.sessions.getWithMetadata(authSessionId) : undefined;
      if (callerMeta?.scopeId !== input.scope) {
        throw new BridgeError(
          403,
          `Scoped caller cannot send messages into foreign workflow scope "${input.scope}"`,
        );
      }
    }

    // 4. Authorize EVERY resolved target in `effectiveTargets` (including `@mentions` extracted from `body`!).
    for (const target of effectiveTargets) {
      const trimmed = target.trim();
      if (!trimmed) continue;
      if (
        (authSessionId && trimmed === authSessionId) ||
        (authTaskId && (trimmed === authTaskId || trimmed === `task:${authTaskId}`))
      ) {
        continue;
      }

      const directOwn = this.resolveProtectedOwnershipFromToken(trimmed);
      if (directOwn?.inconsistent) {
        throw new BridgeError(
          403,
          `Scoped caller is not authorized to target protected bridge resource "${trimmed}"`,
        );
      }
      if (directOwn) {
        if (!this.canAccessBridgeTask(directOwn.taskId, ctx, { allowSibling: true })) {
          throw new BridgeError(
            403,
            `Scoped caller is not authorized to target protected bridge resource "${trimmed}"`,
          );
        }
        continue;
      }

      const targetSessionMeta = this.daemon.sessions.getWithMetadata(trimmed);
      if (targetSessionMeta) {
        if (targetSessionMeta.mode === "bridge" || targetSessionMeta.mode === "group") {
          throw new BridgeError(
            403,
            `Scoped caller is not authorized to target protected session "${trimmed}"`,
          );
        }
        if (targetSessionMeta.mode === "workflow") {
          const callerMeta = authSessionId
            ? this.daemon.sessions.getWithMetadata(authSessionId)
            : undefined;
          if (!callerMeta || callerMeta.scopeId !== targetSessionMeta.scopeId) {
            throw new BridgeError(
              403,
              `Scoped caller is not authorized to target foreign workflow session "${trimmed}"`,
            );
          }
        }
        continue;
      }

      // Check Bridge task alias collisions: allow if ANY task with that alias is in caller's subtree or sibling;
      // reject with 403 if the alias belongs exclusively to a foreign Bridge tree.
      const aliasMatches = this.daemon.db
        .prepare(`SELECT task_id FROM plexus_bridge_tasks WHERE name = ?`)
        .all(trimmed) as Array<{ task_id: string }>;
      if (aliasMatches.length > 0) {
        const hasAuthorizedAlias = aliasMatches.some((row) =>
          this.canAccessBridgeTask(row.task_id, ctx, { allowSibling: true }),
        );
        if (!hasAuthorizedAlias) {
          throw new BridgeError(
            403,
            `Scoped caller is not authorized to mention protected bridge task alias "${trimmed}"`,
          );
        }
      }
    }
  }

  private assertTaskNotDetached(row: RawBridgeTaskRow | undefined, ref?: string): asserts row is RawBridgeTaskRow {
    if (!row) {
      throw new BridgeError(404, `Bridge task "${ref ?? "unknown"}" not found`);
    }
    if (isDetachedTaskRow(row)) {
      throw new BridgeError(
        409,
        `Bridge task "${row.task_id}" has been detached and is an immutable historical record`,
        "bridge_task_detached",
      );
    }
  }

  private recordRuntimePolicy(sessionId: string, policy: PermissionPolicy): void {
    const inst = this.daemon.getSessionRuntimeInstanceId(sessionId);
    if (inst) {
      this.daemon.recordSessionRuntimePolicy(sessionId, policy, inst);
      this.policyChangedSessions.delete(sessionId);
    }
  }

  /**
   * Authoritative transactional permission hierarchy validation: re-reads live caller,
   * live parent, and all non-detached live children inside the active SQLite transaction so
   * concurrent parent downgrades or child creations/upgrades can NEVER violate `INV-2`.
   */
  private validatePermissionChangeInTx(
    taskId: string,
    nextPolicy: PermissionPolicy,
    opts: { parsedCallerTaskId?: string; isScopedToken?: boolean },
  ): void {
    const liveRow = this.getTaskRow(taskId);
    this.assertTaskNotDetached(liveRow, taskId);
    if (opts.isScopedToken && !opts.parsedCallerTaskId) {
      throw new BridgeError(
        403,
        `Scoped child session is not authorized to change bridge task permission policy`,
      );
    }
    if (opts.parsedCallerTaskId) {
      const liveCaller = this.getTaskRow(opts.parsedCallerTaskId);
      if (!liveCaller || isDetachedTaskRow(liveCaller) || liveCaller.status === "cancelled") {
        throw new BridgeError(
          403,
          `Authenticated caller task "${opts.parsedCallerTaskId}" is not active to change permission policy`,
        );
      }
      const liveCallerPolicy = resolveAuthoritativeTaskPermissionPolicy(liveCaller);
      if (!canDelegatePermissionPolicy(liveCallerPolicy, nextPolicy)) {
        throw new BridgeError(
          403,
          `Caller task "${liveCaller.task_id}" (policy="${liveCallerPolicy}") cannot raise policy to "${nextPolicy}"`,
        );
      }
    }
    if (liveRow.parent_task_id) {
      const liveParent = this.getTaskRow(liveRow.parent_task_id);
      if (!liveParent || isDetachedTaskRow(liveParent)) {
        throw new BridgeError(
          409,
          `Parent task "${liveRow.parent_task_id}" is no longer available`,
        );
      }
      const liveParentPolicy = resolveAuthoritativeTaskPermissionPolicy(liveParent);
      if (!canDelegatePermissionPolicy(liveParentPolicy, nextPolicy)) {
        throw new BridgeError(
          403,
          `Cannot raise permission policy to "${nextPolicy}" above parent policy "${liveParentPolicy}"`,
        );
      }
    }
    const childRows = this.daemon.db
      .prepare(
        `SELECT task_id, tier, permission_policy FROM plexus_bridge_tasks
         WHERE parent_task_id = ?
           AND COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1`,
      )
      .all(taskId) as Array<{
      task_id: string;
      tier: BridgePermissionTier;
      permission_policy?: PermissionPolicy | null;
    }>;
    for (const child of childRows) {
      const cp = resolveAuthoritativeTaskPermissionPolicy(child);
      if (PERMISSION_POLICY_RANK[cp] > PERMISSION_POLICY_RANK[nextPolicy]) {
        throw new BridgeError(
          409,
          `Cannot lower permission policy to "${nextPolicy}" below child "${child.task_id}" policy "${cp}"`,
        );
      }
    }
  }

  /**
   * Marks an individual internal parent delivery event admitted and advances the per-child
   * `__internal_parent__:<parentId>` cursor STRICTLY across the contiguous delivered prefix so
   * an earlier failed delivery (E1) is NEVER skipped when a later event (E2) succeeds first.
   */
  private advanceInternalParentCursorInTx(ack: {
    parentTaskId: string;
    childTaskId: string;
    eventSeq: number;
  }): void {
    const now = Date.now();
    const recipient = `task:${ack.parentTaskId}`;
    const internalCursorCaller = `__internal_parent__:${ack.parentTaskId}`;
    const batchMarker = `internal_parent:${ack.parentTaskId}`;

    const claimUpd = this.daemon.db.run(
      `UPDATE plexus_bridge_events
       SET delivered_batch_id = ?
       WHERE seq = ? AND task_id = ? AND recipient = ? AND delivered_batch_id IS NULL`,
      batchMarker,
      ack.eventSeq,
      ack.childTaskId,
      recipient,
    );
    if (Number(claimUpd.changes ?? 0) !== 1) {
      throw new BridgeError(
        409,
        `Bridge event #${ack.eventSeq} was already delivered or consumed by inbox()`,
        "bridge_event_already_delivered",
      );
    }

    const curRow = this.daemon.db
      .prepare(`SELECT last_seq FROM plexus_bridge_cursors WHERE caller = ? AND task_id = ?`)
      .get(internalCursorCaller, ack.childTaskId) as { last_seq?: number } | undefined;
    const prevCursor = Number(curRow?.last_seq ?? 0);

    const tailEvents = this.daemon.db
      .prepare(
        `SELECT seq, kind, wakes_wait, delivered_batch_id
         FROM plexus_bridge_events
         WHERE recipient = ? AND task_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(recipient, ack.childTaskId, prevCursor) as Array<{
      seq: number;
      kind: string;
      wakes_wait: number;
      delivered_batch_id: string | null;
    }>;

    let contiguousCursor = prevCursor;
    for (const ev of tailEvents) {
      const isReportable =
        ev.wakes_wait === 1 &&
        (ev.kind === "turn_ended" ||
          ev.kind === "failed" ||
          ev.kind === "interrupted" ||
          ev.kind === "question" ||
          ev.kind === "approval_request");
      if (!isReportable || ev.delivered_batch_id !== null) {
        contiguousCursor = Math.max(contiguousCursor, Number(ev.seq));
      } else {
        break;
      }
    }

    if (contiguousCursor > prevCursor) {
      this.daemon.db.run(
        `INSERT INTO plexus_bridge_cursors (caller, task_id, last_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(caller, task_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
        internalCursorCaller,
        ack.childTaskId,
        contiguousCursor,
        now,
      );
    }
  }

  /** Atomically reads, appends, and updates `queued_json` under an execution_gen CAS. */
  private appendQueuedTurnAtomic(
    taskId: string,
    expectedGen: number,
    turn: QueuedBridgeTurn,
    now = Date.now(),
    ackParentCursor?: { parentTaskId: string; childTaskId: string; eventSeq: number },
    opts?: { allowCancelledResumeBump?: boolean },
  ): number | undefined {
    return this.daemon.db.transaction(() => {
      const row = this.getTaskRow(taskId);
      if (!row || isDetachedTaskRow(row)) return undefined;
      if (Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) return undefined;
      const isCancelled = row.status === "cancelled";
      if (isCancelled && !opts?.allowCancelledResumeBump) return undefined;
      const nextGen = isCancelled ? expectedGen + 1 : expectedGen;
      const currentQueue = parseQueuedTurns(row.queued_json);
      currentQueue.push(turn);
      const upd = this.daemon.db.run(
        isCancelled
          ? `UPDATE plexus_bridge_tasks SET execution_gen = ?, status = 'queued', queued_json = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status = 'cancelled'`
          : `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
        ...(isCancelled
          ? [nextGen, JSON.stringify(currentQueue), now, taskId, expectedGen]
          : [JSON.stringify(currentQueue), now, taskId, expectedGen]),
      );
      if (Number(upd.changes ?? 0) !== 1) return undefined;
      if (ackParentCursor) {
        this.advanceInternalParentCursorInTx(ackParentCursor);
      }
      return nextGen;
    });
  }

  private scheduleParentDeliveryRetry(parentTaskId: string, delayMs = 200): void {
    if (this.disposed || this.parentDeliveryRetryTimers.has(parentTaskId)) return;
    const timer = setTimeout(() => {
      this.parentDeliveryRetryTimers.delete(parentTaskId);
      void this.drainPendingInternalParentDeliveries(parentTaskId);
    }, delayMs);
    timer.unref?.();
    this.parentDeliveryRetryTimers.set(parentTaskId, timer);
  }

  /**
   * Drains any unacknowledged reportable child Bridge events addressed to nested parent `parentTaskId`
   * (e.g. after temporary parent adapter unavailability).
   */
  async drainPendingInternalParentDeliveries(parentTaskId: string): Promise<number> {
    if (this.disposed || !this.daemon.db.isOpen) return 0;
    const parentRow = this.getTaskRow(parentTaskId);
    if (!parentRow || isDetachedTaskRow(parentRow) || parentRow.status === "cancelled") {
      return 0;
    }
    const internalCursorCaller = `__internal_parent__:${parentTaskId}`;
    const pendingRows = this.daemon.db
      .prepare(
        `SELECT e.*
         FROM plexus_bridge_events e
         LEFT JOIN plexus_bridge_cursors c
           ON c.caller = ? AND c.task_id = e.task_id
         WHERE e.recipient = ?
           AND e.wakes_wait = 1
           AND e.kind IN ('turn_ended', 'failed', 'interrupted', 'question', 'approval_request')
           AND e.seq > COALESCE(c.last_seq, 0)
           AND e.delivered_batch_id IS NULL
         ORDER BY e.seq ASC`,
      )
      .all(internalCursorCaller, `task:${parentTaskId}`) as unknown as RawBridgeEventRow[];
    let deliveredCount = 0;
    for (const rawEv of pendingRows) {
      const ev = decodeEventRow(rawEv);
      if (this.hasMatchingWaiter(`task:${parentTaskId}`, ev.taskId)) continue;
      let replyDelivery: BridgeReplyDelivery | undefined;
      let maxInlineChars: number | undefined;
      let reportOnTurnEnd: boolean | undefined;
      if (ev.busEventSeq !== undefined) {
        const busRow = this.daemon.db
          .prepare(`SELECT payload_json FROM plexus_bus_events WHERE sequence = ? LIMIT 1`)
          .get(ev.busEventSeq) as { payload_json?: string } | undefined;
        if (busRow?.payload_json) {
          try {
            const p = JSON.parse(busRow.payload_json) as Record<string, unknown>;
            if (p.reportOnTurnEnd === false) reportOnTurnEnd = false;
            if (p.replyDelivery === "notify_only" || p.replyDelivery === "inline") {
              replyDelivery = p.replyDelivery;
            }
            if (typeof p.maxInlineChars === "number") maxInlineChars = p.maxInlineChars;
          } catch {
            // Ignore malformed bus payload.
          }
        }
      }
      const ok = await this.deliverChildEventToBridgeParent(parentTaskId, ev, {
        ...(reportOnTurnEnd !== undefined ? { reportOnTurnEnd } : {}),
        ...(replyDelivery ? { replyDelivery } : {}),
        ...(maxInlineChars !== undefined ? { maxInlineChars } : {}),
      });
      if (ok) deliveredCount += 1;
    }
    return deliveredCount;
  }

  /**
   * Proactively delivers a reportable child Bridge event (`turn_ended`, `failed`, `interrupted`,
   * `question`, `approval_request`) to a nested parent Bridge task (`task:<parentTaskId>`) through
   * the existing Bridge queue, advancing `__internal_parent__:<parentId>` ONLY when queue/turn
   * admission actually succeeds so failed admission stays recoverable.
   */
  private async deliverChildEventToBridgeParent(
    parentTaskId: string,
    event: BridgeEventRecord,
    opts?: {
      reportOnTurnEnd?: boolean;
      replyDelivery?: BridgeReplyDelivery;
      maxInlineChars?: number;
    },
  ): Promise<boolean> {
    if (this.disposed || !this.daemon.db.isOpen) return false;
    if (event.kind === "turn_ended" && opts?.reportOnTurnEnd === false) return false;
    if (
      event.kind !== "turn_ended" &&
      event.kind !== "failed" &&
      event.kind !== "interrupted" &&
      event.kind !== "question" &&
      event.kind !== "approval_request"
    ) {
      return false;
    }

    // Confirm the event transaction actually committed AND was not already admitted.
    const committedRow = this.daemon.db
      .prepare(`SELECT delivered_batch_id FROM plexus_bridge_events WHERE seq = ? LIMIT 1`)
      .get(event.seq) as { delivered_batch_id: string | null } | undefined;
    if (!committedRow || committedRow.delivered_batch_id !== null) return false;

    const parentRow = this.getTaskRow(parentTaskId);
    if (!parentRow || isDetachedTaskRow(parentRow) || parentRow.status === "cancelled") {
      return false;
    }

    const internalCursorCaller = `__internal_parent__:${parentTaskId}`;
    const existingCursor = this.daemon.db
      .prepare(`SELECT last_seq FROM plexus_bridge_cursors WHERE caller = ? AND task_id = ?`)
      .get(internalCursorCaller, event.taskId) as { last_seq?: number } | undefined;
    if (existingCursor && Number(existingCursor.last_seq ?? 0) >= event.seq) {
      return false;
    }

    const dedupKey = `${parentTaskId}:${event.seq}`;
    if (this.inFlightParentDeliveries.has(dedupKey)) return false;
    this.inFlightParentDeliveries.add(dedupKey);

    try {
      const childRow = this.getTaskRow(event.taskId);
      const childName = childRow?.name ?? undefined;
      const safeBody = (event.body ?? event.summary)
        .replace(/<\/bridge-approval-request>/gi, "<\\/bridge-approval-request>")
        .replace(/<\/bridge-question>/gi, "<\\/bridge-question>");
      let promptText: string;
      if (event.kind === "turn_ended" || event.kind === "failed" || event.kind === "interrupted") {
        promptText = formatBudgetedBridgeReplyWakeup({
          taskId: event.taskId,
          ...(childName ? { name: childName } : {}),
          kind: event.kind,
          ...(event.turn !== undefined ? { turn: event.turn } : {}),
          eventSeq: event.seq,
          rawBody: event.body ?? event.summary,
          summary: event.summary,
          replyDelivery: opts?.replyDelivery,
          maxInlineChars: opts?.maxInlineChars,
        });
      } else if (event.kind === "approval_request") {
        promptText = [
          `<bridge-approval-request task="${event.taskId}"${childName ? ` name="${childName}"` : ""} req_id="${event.refId ?? ""}" event_seq="${event.seq}">`,
          safeBody,
          `Use plexus_bridge(action: "approve" | "deny", reqId: "${event.refId ?? ""}") to respond.`,
          `</bridge-approval-request>`,
        ].join("\n");
      } else {
        promptText = [
          `<bridge-question task="${event.taskId}"${childName ? ` name="${childName}"` : ""} qid="${event.refId ?? ""}" event_seq="${event.seq}">`,
          safeBody,
          `Use plexus_bridge(action: "reply", qid: "${event.refId ?? ""}", answer: "...") to respond.`,
          `</bridge-question>`,
        ].join("\n");
      }

      await this.send(
        parentTaskId,
        {
          prompt: promptText,
          now: false,
          report: parentRow.report_on_turn_end !== 0,
        },
        { internalBypassAuth: true },
        {
          redactBusPayload: false,
          acknowledgeInternalParentCursor: {
            parentTaskId,
            childTaskId: event.taskId,
            eventSeq: event.seq,
          },
        },
      );
      return true;
    } catch (err) {
      // Another consumer (e.g. `inbox`) already claimed this event exclusively: do not retry.
      if (err instanceof BridgeError && err.code === "bridge_event_already_delivered") {
        return false;
      }
      // Admission failed (e.g. parent adapter temporarily unavailable): cursor was NOT advanced,
      // so the pending delivery obligation stays intact and retries automatically.
      this.scheduleParentDeliveryRetry(parentTaskId, 200);
      return false;
    } finally {
      this.inFlightParentDeliveries.delete(dedupKey);
    }
  }

  /** Resolves a task by exact `taskId` OR by caller-scoped alias `name` (confined to authorized subtree for restricted callers). */
  resolveTask(
    ref: string,
    caller?: string,
    requestCtx?: BridgeRequestContext,
    opts?: { allowSibling?: boolean },
  ): BridgeTaskRecord | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;

    const restricted = this.isRestrictedCaller(requestCtx);
    if (restricted && requestCtx?.callerConflict) {
      throw new BridgeError(403, requestCtx.callerConflict);
    }

    const direct = this.getTaskRow(trimmed);
    if (direct) {
      if (restricted) {
        this.authorizeBridgeTaskAccess(direct.task_id, requestCtx, {
          allowSibling: opts?.allowSibling,
        });
      }
      return decodeTaskRow(direct);
    }

    if (restricted) {
      const authTaskId = requestCtx?.authenticatedTaskId?.trim();
      if (!authTaskId) return undefined;
      const byDirectChild = this.daemon.db
        .prepare(`SELECT * FROM plexus_bridge_tasks WHERE caller = ? AND name = ?`)
        .get(`task:${authTaskId}`, trimmed) as RawBridgeTaskRow | undefined;
      if (byDirectChild) return decodeTaskRow(byDirectChild);

      const candidates = this.daemon.db
        .prepare(`SELECT * FROM plexus_bridge_tasks WHERE name = ? ORDER BY updated_at DESC`)
        .all(trimmed) as unknown as RawBridgeTaskRow[];
      for (const candidate of candidates) {
        if (this.canAccessBridgeTask(candidate.task_id, requestCtx, { allowSibling: opts?.allowSibling })) {
          return decodeTaskRow(candidate);
        }
      }
      if (candidates.length > 0) {
        throw new BridgeError(
          403,
          `Bridge authorization denied: task "${authTaskId}" cannot access foreign task alias "${trimmed}"`,
        );
      }
      return undefined;
    }

    if (caller) {
      const normalizedCaller = this.normalizeCallerForLookup(caller);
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
    requestCtx?: BridgeRequestContext,
  ): BridgeTaskRecord[] {
    return this.listTasksSummary(opts, requestCtx).tasks;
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
    requestCtx?: BridgeRequestContext,
  ): BridgeTaskListResult {
    const restricted = this.isRestrictedCaller(requestCtx);
    if (restricted) {
      if (requestCtx?.callerConflict) {
        throw new BridgeError(403, requestCtx.callerConflict);
      }
      if (opts.caller) {
        // Validate that restricted callers cannot query another caller's task list.
        this.resolveAuthorizedCallerIdentity(opts.caller, requestCtx);
      }
      if (!requestCtx?.authenticatedTaskId) {
        if (opts.taskIds && opts.taskIds.length > 0) {
          throw new BridgeError(
            403,
            `Scoped caller "${requestCtx?.authenticatedSessionId ?? "scoped"}" cannot query bridge tasks`,
          );
        }
        return { tasks: [], totalCount: 0, returnedCount: 0, activeCount: 0, truncatedCount: 0 };
      }
    }

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    const normalizedCaller = restricted
      ? opts.taskIds && opts.taskIds.length > 0
        ? undefined
        : `task:${requestCtx!.authenticatedTaskId}`
      : opts.caller
        ? this.normalizeCallerForLookup(opts.caller)
        : undefined;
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
        .map((ref) => {
          const resolved = this.resolveTask(ref, normalizedCaller, requestCtx);
          if (restricted && !resolved) {
            // Confirm nonexistent ref wasn't a foreign task (resolveTask already throws 403 for existing foreign tasks).
            return "";
          }
          return resolved?.taskId ?? ref.trim();
        })
        .filter(Boolean);
      if (resolvedIds.length === 0) {
        return { tasks: [], totalCount: 0, returnedCount: 0, activeCount: 0, truncatedCount: 0 };
      }
      clauses.push(`task_id IN (${resolvedIds.map(() => "?").join(", ")})`);
      params.push(...resolvedIds);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const allMatchingRows = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_tasks ${where}
         ORDER BY CASE WHEN status IN ('running', 'queued', 'waiting') THEN 0 ELSE 1 END ASC,
                  updated_at DESC`,
      )
      .all(...params) as unknown as RawBridgeTaskRow[];
    const visibleRows = restricted
      ? allMatchingRows.filter((row) => this.canAccessBridgeTask(row.task_id, requestCtx))
      : allMatchingRows;
    const totalCount = visibleRows.length;
    const activeCount = visibleRows.filter(
      (row) => row.status === "queued" || row.status === "running" || row.status === "waiting",
    ).length;

    const limitVal =
      opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.floor(opts.limit)
        : undefined;
    const rows = limitVal !== undefined ? visibleRows.slice(0, limitVal) : visibleRows;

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

  /**
   * Resolves the designated approval authority into one authoritative tuple (principal, optional
   * internal ancestor taskId, and external ownerHost / parentSessionId) using authoritative
   * `permission_policy === "full-auto"` rather than potentially stale tier strings.
   */
  private resolveApproverTarget(task: BridgeTaskRecord): {
    principal: string;
    taskId?: string;
    ownerHost?: OwnerHostKind;
    parentSessionId?: string;
  } {
    const selfRow = this.getTaskRow(task.taskId);
    if (!selfRow || isDetachedTaskRow(selfRow)) {
      return { principal: "user" };
    }
    // Validate the FULL ancestry chain to root before picking any `task:*` or external approver:
    // a cancelled, detached, or missing ancestor breaks the chain and falls back to `"user"`.
    const visited = new Set<string>([task.taskId]);
    let nearestFullAuto:
      | { principal: string; taskId: string; parentSessionId: string }
      | undefined;
    let cursor: BridgeTaskRecord = task;
    while (cursor.parentTaskId) {
      if (visited.has(cursor.parentTaskId)) {
        return { principal: "user" };
      }
      visited.add(cursor.parentTaskId);
      const parentRow = this.getTaskRow(cursor.parentTaskId);
      if (!this.isActiveTaskRow(parentRow)) {
        return { principal: "user" };
      }
      const parent = decodeTaskRow(parentRow);
      if (
        !nearestFullAuto &&
        resolveAuthoritativeTaskPermissionPolicy(parentRow) === "full-auto"
      ) {
        nearestFullAuto = {
          principal: `task:${parent.taskId}`,
          taskId: parent.taskId,
          parentSessionId: parent.sessionId,
        };
      }
      cursor = parent;
    }
    if (nearestFullAuto) {
      return nearestFullAuto;
    }
    const parsedRootCaller = parseCallerIdentity(cursor.caller);
    const ownerHost =
      cursor.ownerHost ?? normalizeOwnerHostKind(parsedRootCaller.host);
    const parentSessionId =
      cursor.ownerSessionId ?? parsedRootCaller.hostSessionId;
    return {
      principal: cursor.caller,
      ...(ownerHost ? { ownerHost } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
    };
  }

  /** Public authoritative approver resolver shared by generic interaction endpoints. */
  resolveApproverForTask(taskId: string): {
    principal: string;
    taskId?: string;
    ownerHost?: OwnerHostKind;
    parentSessionId?: string;
  } {
    const row = this.getTaskRow(taskId);
    if (!row || isDetachedTaskRow(row)) return { principal: "user" };
    return this.resolveApproverTarget(decodeTaskRow(row));
  }

  /** Records the single authoritative Bridge event for a generic Bridge-scoped interaction/escalation. */
  recordInteractionBridgeEvent(
    taskId: string,
    interaction: InteractionRequest,
    recipient: string,
  ): void {
    const kind: BridgeEventKind =
      interaction.sourceKind === "acp_permission" ? "approval_request" : "question";
    this.recordEvent({
      taskId,
      kind,
      recipient,
      summary: (interaction.title || interaction.prompt).slice(0, 180),
      body: interaction.prompt,
      refId: interaction.interactionId,
      wakesWait: true,
    });
  }

  private resolveApprover(task: BridgeTaskRecord): string {
    return this.resolveApproverTarget(task).principal;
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
    reportOnTurnEnd?: boolean;
    replyDelivery?: BridgeReplyDelivery;
    maxInlineChars?: number;
  }): BridgeEventRecord {
    const now = Date.now();
    const wakes = input.wakesWait ?? ACTIONABLE_BRIDGE_EVENT_KINDS.has(input.kind);
    const maxBusBytes = Math.max(
      4096,
      this.daemon.settings.get().retention?.maxBusPayloadBytes ?? DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES,
    );

    const event = this.daemon.db.transaction<BridgeEventRecord>(() => {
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
      const taskRow = this.getTaskRow(input.taskId);
      const decodedTask = taskRow ? decodeTaskRow(taskRow) : undefined;
      const reportOnTurnEnd =
        input.reportOnTurnEnd !== undefined
          ? input.reportOnTurnEnd
          : (decodedTask?.reportOnTurnEnd ?? true);

      // Build compact, un-truncatable SQLite pointer bus envelope strictly within `maxBusPayloadBytes`
      // so cold replay & HostWakeupDispatcher NEVER observe `_payloadTruncated`!
      const basePayload: Record<string, unknown> = {
        bridgeEventSeq: seq,
        taskId: input.taskId,
        eventKind: input.kind,
        ...(input.turn !== undefined ? { dispatchTurnSeq: input.turn } : {}),
        ...(decodedTask?.ownerHost ? { ownerHost: decodedTask.ownerHost } : {}),
        ...(decodedTask?.ownerSessionId ? { ownerSessionId: decodedTask.ownerSessionId } : {}),
        reportOnTurnEnd,
        ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
        ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
        ...(decodedTask ? { status: decodedTask.status } : {}),
        ...(decodedTask?.name ? { name: decodedTask.name } : {}),
        ...(input.refId ? { refId: input.refId } : {}),
        ...(input.fromTaskId ? { fromTaskId: input.fromTaskId } : {}),
      };

      const baseBytes = Buffer.byteLength(JSON.stringify(basePayload), "utf8");
      const remainingBytes = maxBusBytes - baseBytes - 96;
      const rawPreview = input.summary.trim();
      if (rawPreview && remainingBytes > 32) {
        let preview = rawPreview;
        if (Buffer.byteLength(preview, "utf8") > remainingBytes) {
          let end = Math.min(preview.length, remainingBytes);
          while (end > 8 && Buffer.byteLength(preview.slice(0, end), "utf8") > remainingBytes - 8) {
            end = Math.floor(end * 0.85);
          }
          preview = sliceUtf16Safe(preview, 0, Math.max(1, end)).slice;
        }
        basePayload.preview = preview;
      }

      const busEnvelope = this.daemon.bus.publish({
        scope: `bridge:${input.taskId}`,
        type: `bridge.${input.kind}`,
        senderId: input.taskId,
        targetIds: [input.recipient],
        payload: basePayload,
      });

      this.daemon.db.run(
        `UPDATE plexus_bridge_events SET bus_event_seq = ? WHERE seq = ?`,
        busEnvelope.sequence,
        seq,
      );

      return {
        seq,
        taskId: input.taskId,
        kind: input.kind,
        recipient: input.recipient,
        summary: input.summary,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.turn !== undefined ? { turn: input.turn } : {}),
        ...(input.refId ? { refId: input.refId } : {}),
        ...(input.fromTaskId ? { fromTaskId: input.fromTaskId } : {}),
        busEventSeq: busEnvelope.sequence,
        wakesWait: wakes,
        createdAt: now,
      };
    });

    if (wakes) {
      const parsedRecipient = parseCallerIdentity(input.recipient);
      const deliveryMeta = {
        ...(input.reportOnTurnEnd !== undefined ? { reportOnTurnEnd: input.reportOnTurnEnd } : {}),
        ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
        ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
      };
      this.daemon.db.afterCommit(() => {
        // Suppress proactive delivery ONLY when a registered waiter actually covers `event.taskId`.
        const hasCoveringWaiter = this.hasMatchingWaiter(input.recipient, event.taskId);
        this.notifyWaiters(input.recipient);
        if (parsedRecipient.taskId && !hasCoveringWaiter) {
          const targetParentTaskId = parsedRecipient.taskId;
          queueMicrotask(() => {
            void this.deliverChildEventToBridgeParent(targetParentTaskId, event, deliveryMeta);
          });
        }
      });
    }
    return event;
  }

  /**
   * Decouples three orthogonal caller identity axes:
   * 1. `principalKey`: canonical owner/namespace key (`user`, `<ownerHost>:<ownerSessionId>`, `task:<id>`).
   * 2. `ownerHost` / `ownerSessionId`: authoritative wakeup routing target (unset for nested `task:*` children).
   * 3. `nativeRuntimeHint`: read-only Kettu `acpSessionId` lookup without borrowing foreign hosts.
   */
  private resolveThreeAxisCaller(opts: {
    rawCaller?: string;
    explicitOwnerHost?: OwnerHostKind;
    explicitOwnerSessionId?: string;
    requestCtx?: BridgeRequestContext;
  }): {
    principalKey: string;
    isUser: boolean;
    taskId?: string;
    ownerHost?: OwnerHostKind;
    ownerSessionId?: string;
    callerHost?: string;
    callerSessionId?: string;
    hintCwd?: string;
    hintPermissionPolicy?: PermissionPolicy;
  } {
    const parsed = this.resolveAuthorizedCallerIdentity(opts.rawCaller, opts.requestCtx);

    if (parsed.taskId) {
      return {
        principalKey: `task:${parsed.taskId}`,
        isUser: false,
        taskId: parsed.taskId,
        ...(parsed.host ? { callerHost: parsed.host } : {}),
        ...(parsed.hostSessionId ? { callerSessionId: parsed.hostSessionId } : {}),
      };
    }

    let ownerHost =
      normalizeOwnerHostKind(opts.explicitOwnerHost) ??
      normalizeOwnerHostKind(parsed.host) ??
      normalizeOwnerHostKind(opts.requestCtx?.callerHost);
    let ownerSessionId =
      opts.explicitOwnerSessionId?.trim() || parsed.hostSessionId?.trim() || undefined;
    let hintCwd: string | undefined;
    let hintPermissionPolicy: PermissionPolicy | undefined;

    if (
      !ownerSessionId &&
      opts.requestCtx?.nativeRuntimeHint?.trim() &&
      (!ownerHost || ownerHost === "kettu")
    ) {
      const kettuMatch = resolveKettuSessionByNativeId(opts.requestCtx.nativeRuntimeHint, {
        env: this.env,
      });
      if (kettuMatch) {
        ownerHost = "kettu";
        ownerSessionId = kettuMatch.kettuSessionId;
        hintCwd = kettuMatch.cwd;
        if (isValidPermissionPolicy(kettuMatch.permissionPolicy)) {
          hintPermissionPolicy = kettuMatch.permissionPolicy;
        }
      }
    }

    if (ownerHost === "unknown") ownerHost = undefined;

    // Canonicalize principalKey: `agy:<sid>` -> `antigravity:<sid>`, and promote hint-resolved kettu owner.
    let principalKey = parsed.raw;
    if (parsed.host && parsed.hostSessionId) {
      const normHost = normalizeOwnerHostKind(parsed.host);
      principalKey =
        normHost && normHost !== "unknown"
          ? `${normHost}:${parsed.hostSessionId}`
          : `${parsed.host}:${parsed.hostSessionId}`;
    } else if (parsed.isUser && ownerHost && ownerSessionId) {
      principalKey = `${ownerHost}:${ownerSessionId}`;
    }

    return {
      principalKey,
      isUser: principalKey === "user",
      ...(ownerHost ? { ownerHost } : {}),
      ...(ownerSessionId ? { ownerSessionId } : {}),
      ...(ownerHost ? { callerHost: ownerHost } : opts.requestCtx?.callerHost ? { callerHost: opts.requestCtx.callerHost } : {}),
      ...(ownerSessionId ? { callerSessionId: ownerSessionId } : {}),
      ...(hintCwd ? { hintCwd } : {}),
      ...(hintPermissionPolicy ? { hintPermissionPolicy } : {}),
    };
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

  private normalizeCallerForLookup(rawCaller: string): string {
    const parsed = parseCallerIdentity(rawCaller);
    if (parsed.taskId) return `task:${parsed.taskId}`;
    if (parsed.host && parsed.hostSessionId) {
      const norm = normalizeOwnerHostKind(parsed.host);
      if (norm && norm !== "unknown") return `${norm}:${parsed.hostSessionId}`;
    }
    return parsed.raw;
  }

  private resolveAuthorizedCallerIdentity(
    rawBodyCaller: string | undefined,
    requestCtx?: BridgeRequestContext,
  ): ReturnType<typeof parseCallerIdentity> {
    if (requestCtx?.internalBypassAuth) {
      const parsed = parseCallerIdentity(rawBodyCaller ?? "user");
      return { ...parsed, raw: this.normalizeCallerForLookup(parsed.raw) };
    }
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
    return {
      ...rawParsedCaller,
      raw: this.normalizeCallerForLookup(rawParsedCaller.raw),
    };
  }

  /**
   * Spawns a new bridged subagent task under strict caller identity, monotonic tier/policy,
   * depth, concurrency, and alias invariants, persisting the initial turn durably in `queued_json`
   * and mirroring 1:1 into `plexus_sessions`.
   */
  async spawn(
    rawInput: unknown,
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeTaskRecord> {
    const input = BridgeSpawnRequestSchema.parse(rawInput);

    // INV-2: Enforce authenticated child task identity from scoped session token / header
    // so nested subagents can NEVER spoof `caller: "user"` or another task to bypass policy caps.
    const resolvedCaller = this.resolveThreeAxisCaller({
      rawCaller: input.caller,
      explicitOwnerHost: input.ownerHost,
      explicitOwnerSessionId: input.ownerSessionId,
      requestCtx,
    });

    const caller = resolvedCaller.principalKey;
    const ownerHost = resolvedCaller.ownerHost;
    const ownerSessionId = resolvedCaller.ownerSessionId;
    const effectiveCallerHost = resolvedCaller.callerHost;
    const effectiveCallerSessionId = resolvedCaller.callerSessionId;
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
    let parentRowSnapshot: RawBridgeTaskRow | undefined;
    let parentPolicySnapshot: PermissionPolicy | undefined;
    let parentExecutionGenSnapshot: number | undefined;
    let depth = 0;

    if (resolvedCaller.taskId) {
      const parentRow = this.getTaskRow(resolvedCaller.taskId);
      if (!parentRow) {
        throw new BridgeError(404, `Parent bridge task "${resolvedCaller.taskId}" not found`);
      }
      if (parentRow.status === "cancelled" || parentRow.status === "failed") {
        throw new BridgeError(
          409,
          `Parent bridge task "${resolvedCaller.taskId}" is "${parentRow.status}" and cannot spawn children`,
        );
      }
      parentRowSnapshot = parentRow;
      parentTask = decodeTaskRow(parentRow);
      parentPolicySnapshot = resolveAuthoritativeTaskPermissionPolicy(parentRow);
      parentExecutionGenSnapshot = Math.max(1, Number(parentRow.execution_gen ?? 1));
      depth = parentTask.depth + 1;
      if (depth > this.maxDepth) {
        throw new BridgeError(
          400,
          `Maximum bridge nesting depth (${this.maxDepth}) exceeded by task "${parentTask.taskId}"`,
        );
      }
    }

    if (input.permissionPolicy && input.tier && permissionPolicyToBridgeTier(input.permissionPolicy) !== input.tier) {
      throw new BridgeError(
        400,
        `Conflicting tier "${input.tier}" and permissionPolicy "${input.permissionPolicy}"`,
      );
    }

    const rawCwd =
      input.cwd?.trim() ||
      parentTask?.cwd?.trim() ||
      this.daemon.resolveHostWorkspaceCwd({
        ...(effectiveCallerHost ? { host: effectiveCallerHost } : {}),
        ...(effectiveCallerSessionId ? { sessionId: effectiveCallerSessionId } : {}),
      }) ||
      resolvedCaller.hintCwd ||
      input.fallbackCwd?.trim();
    if (!rawCwd) {
      throw new BridgeError(
        400,
        "cwd is required: pass the lead agent's active workspace directory",
      );
    }
    const resolvedCwd = resolve(rawCwd);

    const inheritedPolicy = !parentTask
      ? this.daemon.getInheritedHostPermissionPolicy({
          ...(effectiveCallerHost ? { host: effectiveCallerHost } : {}),
          ...(effectiveCallerSessionId ? { sessionId: effectiveCallerSessionId } : {}),
        }) ?? resolvedCaller.hintPermissionPolicy
      : undefined;
    const requestedTier: BridgePermissionTier =
      (input.permissionPolicy ? permissionPolicyToBridgeTier(input.permissionPolicy) : undefined) ??
      input.tier ??
      parentTask?.tier ??
      (inheritedPolicy ? permissionPolicyToBridgeTier(inheritedPolicy) : undefined) ??
      routing.defaultTier ??
      "work";

    if (parentTask && !canDelegateBridgeTier(parentTask.tier, requestedTier)) {
      throw new BridgeError(
        403,
        `Permission escalation denied: "${parentTask.tier}" task "${parentTask.taskId}" cannot spawn "${requestedTier}" child`,
      );
    }
    if (
      parentTask &&
      parentPolicySnapshot &&
      input.permissionPolicy &&
      !canDelegatePermissionPolicy(parentPolicySnapshot, input.permissionPolicy)
    ) {
      throw new BridgeError(
        403,
        `Permission escalation denied: "${parentPolicySnapshot}" task "${parentTask.taskId}" cannot spawn "${input.permissionPolicy}" child`,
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
    const parentStoredPolicy =
      parentPolicySnapshot ??
      (parentTask
        ? this.daemon.sessions.getWithMetadata(parentTask.sessionId)?.metadata.bridgePermissionPolicy
        : undefined);
    const { permission, permissionPolicy, effectiveTier } = resolveBridgePermissions({
      effectiveTier: requestedTier,
      explicitTier: input.tier,
      explicitPolicy: input.permissionPolicy,
      parentPolicy: parentPolicySnapshot,
      inheritedPolicy,
      storedPolicy: parentStoredPolicy,
    });
    if (
      parentTask &&
      parentPolicySnapshot &&
      !canDelegatePermissionPolicy(parentPolicySnapshot, permissionPolicy)
    ) {
      throw new BridgeError(
        403,
        `Permission escalation denied: "${parentPolicySnapshot}" task "${parentTask.taskId}" cannot spawn "${permissionPolicy}" child`,
      );
    }
    const now = Date.now();
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    const displayRole = input.role?.trim() || input.name || `${resolvedHarnessId} subagent`;
    const workspaceMode: BridgeWorkspaceMode = input.workspaceMode ?? "inherit";
    const reportOnTurnEnd = input.report !== false;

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

    // Link local Plexus bridge tasks to their owning local Plexus session via `parentSessionId`
    // so Sessions Inspector renders collapsible parent-child trees cleanly.
    const linkedParentSessionId =
      parentTask?.sessionId ??
      (ownerHost === "plexus" && ownerSessionId && this.daemon.sessions.get(ownerSessionId)
        ? ownerSessionId
        : undefined);

    const sessionRecord: SessionRecord = {
      sessionId,
      harnessId: resolvedHarnessId,
      runtimeTier: adapter.runtime.tier,
      modelTarget,
      cwd: effectiveCwd,
      workspaceMode: worktreePath ? "share" : "inherit",
      ...(worktreePath ? { workspacePath: worktreePath } : {}),
      status: "idle",
      ...(linkedParentSessionId ? { parentSessionId: linkedParentSessionId } : {}),
      bridgeTaskId: taskId,
      role: displayRole,
      createdAt: now,
      updatedAt: now,
    };

    const initialQueuedTurn: QueuedBridgeTurn = {
      turnId: `qt_${randomUUID()}`,
      prompt: input.prompt,
      report: reportOnTurnEnd,
      timeoutMs,
      ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
      ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
      enqueuedAt: now,
      source: "spawn",
    };

    try {
      this.daemon.db.transaction(() => {
        if (parentRowSnapshot) {
          const liveParent = this.getTaskRow(parentRowSnapshot.task_id);
          if (!liveParent) {
            throw new BridgeError(
              409,
              `Parent bridge task "${parentRowSnapshot.task_id}" no longer exists`,
            );
          }
          if (liveParent.status === "cancelled" || liveParent.status === "failed") {
            throw new BridgeError(
              409,
              `Parent bridge task "${liveParent.task_id}" transitioned to "${liveParent.status}" before child commit`,
            );
          }
          const liveParentGen = Math.max(1, Number(liveParent.execution_gen ?? 1));
          if (parentExecutionGenSnapshot !== undefined && liveParentGen !== parentExecutionGenSnapshot) {
            throw new BridgeError(
              409,
              `Parent bridge task "${liveParent.task_id}" changed execution generation (${parentExecutionGenSnapshot} -> ${liveParentGen}) concurrently`,
            );
          }
          const liveParentPolicy = resolveAuthoritativeTaskPermissionPolicy(liveParent);
          if (!canDelegatePermissionPolicy(liveParentPolicy, permissionPolicy)) {
            throw new BridgeError(
              403,
              `Permission escalation denied: parent "${liveParent.task_id}" policy "${liveParentPolicy}" cannot delegate "${permissionPolicy}"`,
            );
          }
        }
        this.daemon.db.run(
          `INSERT INTO plexus_bridge_tasks (
            task_id, session_id, name, caller, owner_host, owner_session_id, parent_task_id, depth,
            origin, harness_id, model_ref, effort, tier, permission_policy, report_on_turn_end,
            execution_gen, last_turn_seq, system_prompt, cwd, workspace_mode, worktree_path,
            repo_root, base_commit, workspace_status, status, stalled, turns_completed,
            queued_json, timeout_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'spawned', ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?, ?, ?)`,
          taskId,
          sessionId,
          input.name ?? null,
          caller,
          ownerHost ?? null,
          ownerSessionId ?? null,
          parentTask?.taskId ?? null,
          depth,
          resolvedHarnessId,
          resolvedModel ?? null,
          resolvedEffort ?? null,
          effectiveTier,
          permissionPolicy,
          reportOnTurnEnd ? 1 : 0,
          input.systemPrompt ?? null,
          effectiveCwd,
          workspaceMode,
          worktreePath ?? null,
          repoRoot ?? null,
          baseCommit ?? null,
          workspaceStatus ?? null,
          JSON.stringify([initialQueuedTurn]),
          timeoutMs,
          now,
          now,
        );
        this.daemon.sessions.upsert(sessionRecord, {
          mode: "bridge",
          scopeId: `bridge:${taskId}`,
          metadata: buildBridgeSessionMetadata({
            taskId,
            caller,
            tier: effectiveTier,
            permissionPolicy,
            origin: "spawned",
            worktreePath,
            repoRoot,
            baseCommit,
          }),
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

    await this.acquireAndLaunchInitialSpawnedTurn({
      taskId,
      sessionId,
      caller,
      adapter,
      cwd: effectiveCwd,
      modelTarget,
      permission,
      permissionPolicy,
      effectiveTier,
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      ...(linkedParentSessionId ? { parentSessionId: linkedParentSessionId } : {}),
      role: displayRole,
      ...(worktreePath ? { worktreePath } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      ...(baseCommit ? { baseCommit } : {}),
    });

    return decodeTaskRow(this.getTaskRow(taskId)!);
  }

  /**
   * Unified preparation-claimed, acquisition-scoped, generation-fenced initial runtime launcher
   * shared by BOTH `spawn` AND handoff-mode `fork`.
   */
  private async acquireAndLaunchInitialSpawnedTurn(opts: {
    taskId: string;
    sessionId: string;
    caller: string;
    adapter: NonNullable<ReturnType<PlexusDaemon["getAdapter"]>>;
    cwd: string;
    modelTarget: ModelTarget;
    permission: PermissionCeiling;
    permissionPolicy: PermissionPolicy;
    effectiveTier: BridgePermissionTier;
    systemPrompt?: string;
    parentSessionId?: string;
    role: string;
    worktreePath?: string;
    repoRoot?: string;
    baseCommit?: string;
    extraSessionMetadata?: Record<string, unknown>;
  }): Promise<void> {
    const limits = this.getEffectiveLimits();
    const initialReservation = this.scheduler.reserveOrEnqueue({
      taskId: opts.taskId,
      caller: opts.caller,
      executionGen: 1,
      maxActivePerCaller: limits.maxActivePerCaller,
    });
    if (!initialReservation.reserved) {
      return;
    }

    const isStillInitialGen = (): boolean => {
      if (this.disposed || !this.daemon.db.isOpen) return false;
      const liveRow = this.getTaskRow(opts.taskId);
      return Boolean(
        liveRow &&
          !isDetachedTaskRow(liveRow) &&
          liveRow.status !== "cancelled" &&
          Math.max(1, Number(liveRow.execution_gen ?? 1)) === 1,
      );
    };

    // Token-owned slot + exclusive preparation claim are already held synchronously BEFORE `await spawnSession()`
    // so concurrent `send(taskId)` calls append behind initial turn A AND stale cleanup cannot release G2's slot.
    const slotToken = initialReservation.slotToken;
    const initialTurnsCompleted = Number(this.getTaskRow(opts.taskId)?.turns_completed ?? 0);
    const endPreparing = this.beginPreparingTask(opts.taskId);
    try {
      let acquiredScope!: import("../../daemon/server.js").SessionAcquisitionScope;
      const spawned = await this.daemon.withSessionAcquisitionScope(
        opts.sessionId,
        isStillInitialGen,
        async (scope) => {
          acquiredScope = scope;
          return opts.adapter.runtime.spawnSession({
            sessionId: opts.sessionId,
            cwd: opts.cwd,
            modelTarget: opts.modelTarget,
            permission: opts.permission,
            permissionPolicy: opts.permissionPolicy,
            ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
            ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
            role: opts.role,
            envOverrides: {
              PLEXUS_BRIDGE_TASK_ID: opts.taskId,
              PLEXUS_HOME: this.daemon.paths.homeDir,
            },
          });
        },
      );

      // Generation-fenced spawn finalizer: if `stop` or replacement superseded
      // gen 1 while `spawnSession()` was awaiting, retire ONLY instances owned by THIS scope!
      const accepted = this.daemon.db.transaction(() => {
        if (!isStillInitialGen()) {
          return false;
        }
        this.daemon.sessions.upsert(
          {
            ...spawned,
            workspaceMode: opts.worktreePath ? "share" : spawned.workspaceMode,
            ...(opts.worktreePath ? { workspacePath: opts.worktreePath } : {}),
            ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
            bridgeTaskId: opts.taskId,
          },
          {
            mode: "bridge",
            scopeId: `bridge:${opts.taskId}`,
            metadata: buildBridgeSessionMetadata({
              taskId: opts.taskId,
              caller: opts.caller,
              tier: opts.effectiveTier,
              permissionPolicy: opts.permissionPolicy,
              origin: "spawned",
              worktreePath: opts.worktreePath,
              repoRoot: opts.repoRoot,
              baseCommit: opts.baseCommit,
              ...(opts.extraSessionMetadata ? { extra: opts.extraSessionMetadata } : {}),
            }),
          },
        );
        return true;
      });
      if (!accepted) {
        endPreparing({ reconcile: false });
        this.releaseActiveSlot(opts.taskId, slotToken);
        await this.daemon.retireSessionRuntimeIfInstanceOwned(
          opts.sessionId,
          opts.adapter,
          acquiredScope.boundInstanceIds,
          acquiredScope.acquireEpoch,
        );
        this.drainPendingSlotQueue();
        const latest = this.getTaskRow(opts.taskId);
        if (!latest) {
          throw new BridgeError(409, `Bridge task "${opts.taskId}" was removed during spawn`);
        }
        return;
      }
      this.recordRuntimePolicy(opts.sessionId, opts.permissionPolicy);
    } catch (err) {
      endPreparing({ reconcile: false });
      this.releaseActiveSlot(opts.taskId, slotToken);
      const errText = err instanceof Error ? err.message : String(err);
      // Generation-fenced failure commit + retire failed initial spawn prompt + durable `bridge.failed` notification.
      let markedFailed = false;
      try {
        markedFailed = this.commitInitialSpawnFailureInTx({
          taskId: opts.taskId,
          sessionId: opts.sessionId,
          expectedGen: 1,
          caller: opts.caller,
          errText,
          expectedTurnsCompleted: initialTurnsCompleted,
        });
        this.scheduler.clearPendingInitialFailure(opts.taskId, 1);
      } catch {
        this.recordPendingInitialFailureBoth({
          taskId: opts.taskId,
          sessionId: opts.sessionId,
          executionGen: 1,
          caller: opts.caller,
          errText,
          expectedTurnsCompleted: initialTurnsCompleted,
          ...(opts.worktreePath ? { worktreePath: opts.worktreePath } : {}),
          ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
        });
        this.scheduleDurableQueuedTurnRetry(opts.taskId, 1, undefined, 150);
      }
      if (markedFailed && opts.worktreePath) {
        await removeBridgeWorktree({ repoRoot: opts.repoRoot, worktreePath: opts.worktreePath }).catch(
          () => {},
        );
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET workspace_status = 'discarded', updated_at = ?
           WHERE task_id = ? AND COALESCE(execution_gen, 1) = 1`,
          Date.now(),
          opts.taskId,
        );
      }
      this.drainPendingSlotQueue();
      throw err;
    }

    // Atomically claim & admit the durable initial turn before removing it from `queued_json`.
    const headTurn = this.peekNextQueuedTurn(opts.taskId, 1);
    if (headTurn) {
      let committedTurnSeq: number | undefined;
      let admissionErr: unknown;
      try {
        committedTurnSeq = this.commitLocalTurnAdmittedInTx({
          taskId: opts.taskId,
          expectedGen: 1,
          turn: headTurn,
          rawPrompt: headTurn.prompt,
          now: Date.now(),
          consumeQueuedHead: {
            expectedGen: 1,
            turnId: headTurn.turnId,
            enqueuedAt: headTurn.enqueuedAt,
            prompt: headTurn.prompt,
          },
        });
      } catch (err) {
        admissionErr = err;
        committedTurnSeq = undefined;
      }
      if (committedTurnSeq !== undefined) {
        this.clearDurableQueueRetry(opts.taskId, 1);
        this.launchTurnLoop(opts.taskId, headTurn, 1, opts.caller, {
          preCommittedTurnNumber: committedTurnSeq,
          slotToken,
        });
        endPreparing({ reconcile: false });
        return;
      }
      endPreparing({ reconcile: true });
      this.releaseActiveSlot(opts.taskId, slotToken);
      const benignRace =
        admissionErr instanceof BridgeError &&
        (admissionErr.code === "queued_turn_already_claimed" ||
          admissionErr.code === "bridge_task_generation_changed" ||
          admissionErr.code === "bridge_task_detached");
      if (!benignRace) {
        // Recoverable storage/admission failure: preserve durable queued head AND bind a retry!
        this.scheduleDurableQueuedTurnRetry(opts.taskId, 1, headTurn.turnId ?? "", 150);
      }
      this.drainPendingSlotQueue();
      return;
    }
    endPreparing({ reconcile: true });
    this.releaseActiveSlot(opts.taskId, slotToken);
    this.drainPendingSlotQueue();
  }

  /** Non-destructively peeks the head queued turn without removing it. */
  private peekNextQueuedTurn(taskId: string, expectedGen: number): QueuedBridgeTurn | undefined {
    const row = this.getTaskRow(taskId);
    if (!row || isDetachedTaskRow(row)) return undefined;
    if (Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) return undefined;
    const turns = parseQueuedTurns(row.queued_json);
    return turns[0];
  }

  /** Removes the head queued turn strictly inside an active admission transaction matching `turnId`. */
  private consumeQueuedTurnHeadInTx(
    taskId: string,
    expectedGen: number,
    expectedHead?: { turnId?: string; enqueuedAt?: number; prompt?: string },
  ): boolean {
    const row = this.getTaskRow(taskId);
    if (!row || isDetachedTaskRow(row)) return false;
    if (Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) return false;
    const turns = parseQueuedTurns(row.queued_json);
    if (turns.length === 0) return false;
    const head = turns[0]!;
    if (expectedHead?.turnId) {
      if (head.turnId !== expectedHead.turnId) return false;
    } else if (expectedHead?.enqueuedAt !== undefined) {
      if (head.enqueuedAt !== expectedHead.enqueuedAt) return false;
      if (expectedHead.prompt !== undefined && head.prompt !== expectedHead.prompt) return false;
    }
    turns.shift();
    const upd = this.daemon.db.run(
      `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ?
       WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
      JSON.stringify(turns),
      Date.now(),
      taskId,
      expectedGen,
    );
    return Number(upd.changes ?? 0) === 1;
  }

  /**
   * Atomically admits a local Bridge turn (allocating turnSeq, marking task/session `running`,
   * strictly claiming any queued head, appending transcript `user_message`, acknowledging internal
   * parent delivery cursor, and recording `turn_started`) in ONE SQLite transaction.
   */
  private commitLocalTurnAdmittedInTx(opts: {
    taskId: string;
    expectedGen: number;
    turn: QueuedBridgeTurn;
    rawPrompt: string;
    now: number;
    consumeQueuedHead?: { expectedGen: number; turnId?: string; enqueuedAt?: number; prompt?: string };
    ackCursor?: { parentTaskId: string; childTaskId: string; eventSeq: number };
  }): number {
    return this.daemon.db.transaction(() => {
      const liveRow = this.getTaskRow(opts.taskId);
      this.assertTaskNotDetached(liveRow, opts.taskId);
      if (Math.max(1, Number(liveRow.execution_gen ?? 1)) !== opts.expectedGen) {
        throw new BridgeError(
          409,
          `Bridge task "${opts.taskId}" was stopped or superseded before turn admission`,
          "bridge_task_generation_changed",
        );
      }
      if (
        opts.consumeQueuedHead
          ? this.hasBlockingPendingSettlement(
              opts.taskId,
              opts.expectedGen,
              opts.consumeQueuedHead.turnId,
            )
          : this.hasAnyPendingSettlement(opts.taskId, opts.expectedGen)
      ) {
        throw new BridgeError(
          503,
          `Bridge task "${opts.taskId}" has an unresolved pending failure settlement`,
          "bridge_pending_settlement_unresolved",
        );
      }
      if (opts.consumeQueuedHead) {
        if (
          this.hasBlockingPendingSettlement(
            opts.taskId,
            opts.expectedGen,
            opts.consumeQueuedHead.turnId,
          )
        ) {
          throw new BridgeError(
            409,
            `Queued turn for bridge task "${opts.taskId}" has a pending terminal settlement`,
            "queued_turn_already_claimed",
          );
        }
        const consumed = this.consumeQueuedTurnHeadInTx(
          opts.taskId,
          opts.consumeQueuedHead.expectedGen,
          opts.consumeQueuedHead,
        );
        if (!consumed) {
          throw new BridgeError(
            409,
            `Queued turn for bridge task "${opts.taskId}" was already claimed by another wake or drain`,
            "queued_turn_already_claimed",
          );
        }
      }
      const turnNumber = this.allocateNextTurnSeq(opts.taskId, opts.expectedGen);
      if (turnNumber === undefined) {
        throw new BridgeError(
          409,
          `Bridge task "${opts.taskId}" changed generation during turn allocation`,
          "bridge_task_generation_changed",
        );
      }
      const statusUpd = this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'running', stalled = 0, updated_at = ?
         WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
        opts.now,
        opts.taskId,
        opts.expectedGen,
      );
      if (Number(statusUpd.changes ?? 0) !== 1) {
        throw new BridgeError(
          409,
          `Bridge task "${opts.taskId}" changed generation during turn admission`,
          "bridge_task_generation_changed",
        );
      }
      this.daemon.sessions.updateStatus(liveRow.session_id, "running", opts.now);
      if (!opts.turn.transcriptPreAppended) {
        this.daemon.transcripts.append(
          {
            sessionId: liveRow.session_id,
            turnIndex: turnNumber,
            timestamp: opts.now,
            kind: "user_message",
            text: opts.rawPrompt,
            ...(opts.turn.skills && opts.turn.skills.length > 0 ? { skills: opts.turn.skills } : {}),
            ...(opts.turn.persistedImages && opts.turn.persistedImages.length > 0
              ? { images: opts.turn.persistedImages }
              : {}),
            ...(opts.turn.persistedFiles && opts.turn.persistedFiles.length > 0
              ? { files: opts.turn.persistedFiles }
              : {}),
          },
          {
            scopeId: `bridge:${opts.taskId}`,
            ...(opts.turn.redactBusPayload ? { redactBusPayload: true } : {}),
          },
        );
      }
      if (opts.ackCursor) {
        this.advanceInternalParentCursorInTx(opts.ackCursor);
      }
      this.recordEvent({
        taskId: opts.taskId,
        kind: "turn_started",
        recipient: liveRow.caller,
        summary: `Turn ${turnNumber} started`,
        turn: turnNumber,
        wakesWait: false,
      });
      // Clear pre-admission retry timers strictly on admission commit, never post-await.
      this.daemon.db.afterCommit(() => {
        this.clearDurableQueueRetry(opts.taskId, opts.expectedGen);
      });
      return turnNumber;
    });
  }

  private dequeueNextQueuedTurn(taskId: string, expectedGen: number): QueuedBridgeTurn | undefined {
    return this.daemon.db.transaction(() => {
      const row = this.getTaskRow(taskId);
      if (!row) return undefined;
      if (Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) return undefined;
      const turns = parseQueuedTurns(row.queued_json);
      if (turns.length === 0) return undefined;
      const next = turns.shift()!;
      this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
        JSON.stringify(turns),
        Date.now(),
        taskId,
        expectedGen,
      );
      return next;
    });
  }

  private allocateNextTurnSeq(taskId: string, expectedGen: number): number | undefined {
    return this.daemon.db.transaction(() => {
      const row = this.getTaskRow(taskId);
      if (!row) return undefined;
      if (Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) return undefined;
      const prev = Math.max(
        Number(row.last_turn_seq ?? 0),
        Number(row.turns_completed ?? 0),
      );
      const next = prev + 1;
      const upd = this.daemon.db.run(
        `UPDATE plexus_bridge_tasks SET last_turn_seq = ?, updated_at = ? WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
        next,
        Date.now(),
        taskId,
        expectedGen,
      );
      return Number(upd.changes ?? 0) === 1 ? next : undefined;
    });
  }

  private commitExternalDispatchSettledInTx(opts: {
    taskId: string;
    executionGen: number;
    dispatchTurnSeq: number;
    replyText: string;
    report: boolean;
    replyDelivery?: BridgeReplyDelivery;
    maxInlineChars?: number;
  }): (() => void) | void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const row = this.getTaskRow(opts.taskId);
    if (!row || isDetachedTaskRow(row)) return;
    if (Math.max(1, Number(row.execution_gen ?? 1)) !== opts.executionGen) return;
    const task = decodeTaskRow(row);
    const doneAt = Date.now();
    const nextTurnsCompleted = Math.max(task.turnsCompleted + 1, opts.dispatchTurnSeq);

    const upd = this.daemon.db.run(
      `UPDATE plexus_bridge_tasks
       SET status = 'idle', stalled = 0, turns_completed = ?, last_result = ?, last_error = NULL, updated_at = ?
       WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
      nextTurnsCompleted,
      opts.replyText,
      doneAt,
      opts.taskId,
      opts.executionGen,
    );
    if (Number(upd.changes ?? 0) !== 1) return;
    this.daemon.sessions.updateStatus(task.sessionId, "idle", doneAt);
    this.daemon.transcripts.append(
      {
        sessionId: task.sessionId,
        turnIndex: opts.dispatchTurnSeq,
        timestamp: doneAt,
        kind: "text",
        text: opts.replyText,
      },
      { scopeId: `bridge:${task.taskId}` },
    );
    this.daemon.transcripts.append(
      {
        sessionId: task.sessionId,
        turnIndex: opts.dispatchTurnSeq,
        timestamp: doneAt,
        kind: "turn_status",
        status: "completed",
      },
      { scopeId: `bridge:${task.taskId}` },
    );
    const firstLine = opts.replyText.trim().split(/\r?\n/)[0]?.slice(0, 180) || "Completed";
    this.recordEvent({
      taskId: task.taskId,
      kind: "turn_ended",
      recipient: task.caller,
      summary: firstLine,
      body: opts.replyText,
      turn: opts.dispatchTurnSeq,
      wakesWait: opts.report,
      reportOnTurnEnd: opts.report,
      ...(opts.replyDelivery ? { replyDelivery: opts.replyDelivery } : {}),
      ...(opts.maxInlineChars !== undefined ? { maxInlineChars: opts.maxInlineChars } : {}),
    });

    return () => {
      this.releaseActiveSlot(opts.taskId);
      this.notifyWaiters(task.caller);

      // Non-destructively peek next queued turn for attached_native external task; only remove it
      // inside the successful admission transaction, and surface permanent rejections durably!
      const nextQueued = this.peekNextQueuedTurn(opts.taskId, opts.executionGen);
      if (nextQueued) {
        if (
          this.tryFlushPendingSettlementsForTask(opts.taskId, opts.executionGen, nextQueued) !==
          "none"
        ) {
          this.drainPendingSlotQueue();
          return;
        }
        const endDrainPreparing = this.beginPreparingTask(opts.taskId);
        const drainSlotToken = this.claimActiveSlot(opts.taskId, task.caller);
        void this.dispatchAttachedNativeTurn(opts.taskId, nextQueued, opts.executionGen, {
          slotToken: drainSlotToken,
          consumeQueuedHead: {
            turnId: nextQueued.turnId,
            enqueuedAt: nextQueued.enqueuedAt,
            prompt: nextQueued.prompt,
          },
        })
          .catch((drainErr) => {
            try {
              this.handleExternalQueuedTurnDispatchError({
                taskId: opts.taskId,
                executionGen: opts.executionGen,
                queuedHead: nextQueued,
                err: drainErr,
                retryDelayMs: 150,
              });
            } finally {
              // Guaranteed slot release even if SQLite rolled back during terminal rejection!
              this.releaseActiveSlot(opts.taskId, drainSlotToken);
              this.drainPendingSlotQueue();
            }
          })
          .finally(() => {
            endDrainPreparing({ reconcile: true });
          });
        return;
      }
      this.drainPendingSlotQueue();
    };
  }

  private commitExternalDispatchTerminalFailureInTx(opts: {
    taskId: string;
    executionGen: number;
    dispatchTurnSeq: number;
    expectedDispatchId?: string | null;
    releaseSlot?: boolean;
    status: "failed" | "interrupted";
    code: string;
    message: string;
    report: boolean;
    replyDelivery?: BridgeReplyDelivery;
    maxInlineChars?: number;
    transcriptId?: string;
    eventRefId?: string;
  }): (() => void) | void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const row = this.getTaskRow(opts.taskId);
    if (!row || isDetachedTaskRow(row)) return;
    if (Math.max(1, Number(row.execution_gen ?? 1)) !== opts.executionGen) return;
    if (opts.expectedDispatchId === null) {
      const liveDispatch = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_bridge_external_dispatches
           WHERE task_id = ? AND state IN ('pending_send', 'dispatched') LIMIT 1`,
        )
        .get(opts.taskId);
      if (liveDispatch || this.activeRuns.has(opts.taskId)) return;
    } else if (typeof opts.expectedDispatchId === "string") {
      const otherActive = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_bridge_external_dispatches
           WHERE task_id = ? AND dispatch_id != ? AND state IN ('pending_send', 'dispatched') LIMIT 1`,
        )
        .get(opts.taskId, opts.expectedDispatchId);
      if (otherActive) return;
    }
    const task = decodeTaskRow(row);
    const doneAt = Date.now();
    const errText = `${opts.code}: ${opts.message}`;

    const upd = this.daemon.db.run(
      `UPDATE plexus_bridge_tasks
       SET status = ?, stalled = 0, last_error = ?, updated_at = ?
       WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
      opts.status,
      errText,
      doneAt,
      opts.taskId,
      opts.executionGen,
    );
    if (Number(upd.changes ?? 0) !== 1) return;
    this.daemon.sessions.updateStatus(
      task.sessionId,
      opts.status === "failed" ? "failed" : "idle",
      doneAt,
    );
    const existingTx = opts.transcriptId
      ? this.daemon.db
          .prepare(`SELECT 1 FROM plexus_session_events WHERE id = ? LIMIT 1`)
          .get(opts.transcriptId)
      : undefined;
    if (!existingTx) {
      this.daemon.transcripts.append(
        {
          ...(opts.transcriptId ? { id: opts.transcriptId } : {}),
          sessionId: task.sessionId,
          turnIndex: opts.dispatchTurnSeq,
          timestamp: doneAt,
          kind: "turn_status",
          status: opts.status === "failed" ? "failed" : "cancelled",
          error: errText,
        },
        { scopeId: `bridge:${task.taskId}` },
      );
    }
    const existingEvt = opts.eventRefId
      ? this.daemon.db
          .prepare(
            `SELECT 1 FROM plexus_bridge_events WHERE task_id = ? AND kind = ? AND ref_id = ? LIMIT 1`,
          )
          .get(task.taskId, opts.status, opts.eventRefId)
      : undefined;
    if (!existingEvt) {
      this.recordEvent({
        taskId: task.taskId,
        kind: opts.status,
        recipient: task.caller,
        summary: errText.slice(0, 180),
        body: errText,
        turn: opts.dispatchTurnSeq,
        ...(opts.eventRefId ? { refId: opts.eventRefId } : {}),
        wakesWait: true,
        reportOnTurnEnd: opts.report,
        ...(opts.replyDelivery ? { replyDelivery: opts.replyDelivery } : {}),
        ...(opts.maxInlineChars !== undefined ? { maxInlineChars: opts.maxInlineChars } : {}),
      });
    }

    return () => {
      if (opts.releaseSlot !== false) {
        this.releaseActiveSlot(opts.taskId);
      }
      this.notifyWaiters(task.caller);
      if (opts.releaseSlot !== false) {
        this.drainPendingSlotQueue();
      }
    };
  }

  private async dispatchAttachedNativeTurn(
    taskId: string,
    turn: QueuedBridgeTurn,
    expectedGen: number,
    opts?: {
      interrupt?: boolean;
      preemptFromGen?: number;
      resumeCancelledFromGen?: number;
      preemptDispatchId?: string;
      expectedPreemptSlotToken?: string;
      slotToken?: string;
      consumeQueuedHead?: { turnId?: string; enqueuedAt?: number; prompt?: string };
      acknowledgeInternalParentCursor?: {
        parentTaskId: string;
        childTaskId: string;
        eventSeq: number;
      };
    },
  ): Promise<{ dispatchId: string; deliveryMode: string; settledBeforePreempt?: boolean }> {
    const row = this.getTaskRow(taskId);
    this.assertTaskNotDetached(row, taskId);
    const hostKind = normalizeOwnerHostKind(row.native_harness_id ?? row.harness_id);
    const hostSessionId = row.native_session_id?.trim() || "";
    if (!hostKind || !hostSessionId) {
      throw new BridgeError(400, `Attached native task "${taskId}" is missing host binding`);
    }
    if ((turn.images && turn.images.length > 0) || (turn.files && turn.files.length > 0)) {
      throw new BridgeError(
        422,
        `External host "${hostKind}" attached Bridge tasks do not support image/file attachments`,
        "bridge_attachments_unsupported_on_external_host",
      );
    }

    const effectiveClaimGen =
      opts?.preemptFromGen !== undefined
        ? opts.preemptFromGen + 1
        : opts?.resumeCancelledFromGen !== undefined
          ? opts.resumeCancelledFromGen + 1
          : expectedGen;
    if (
      opts?.consumeQueuedHead &&
      this.hasBlockingPendingSettlement(taskId, expectedGen, opts.consumeQueuedHead.turnId)
    ) {
      this.tryFlushPendingSettlementsForTask(taskId, expectedGen, {
        ...turn,
        turnId: opts.consumeQueuedHead.turnId,
      });
      throw new BridgeError(
        409,
        `Queued turn for bridge task "${taskId}" has a pending terminal settlement`,
        "queued_turn_already_claimed",
      );
    }
    // Hold exclusive preparation claim BEFORE live watermark & capacity validation.
    // On preemption, keep the existing active dispatch's slot intact so a failed preemption
    // (offline/missing/capacity) NEVER drops A's concurrency slot!
    const endPreparing = this.beginPreparingTask(taskId);
    let ownedSlotToken: string | undefined;
    let blockedByPendingSettlement = false;
    if (!opts?.slotToken && !opts?.preemptFromGen && !this.scheduler.hasActiveSlot(taskId)) {
      ownedSlotToken = this.claimActiveSlot(taskId, row.caller);
    }
    try {
      const res = await this.externalDispatches.dispatchTurn({
        taskId,
        hostKind,
        hostSessionId,
        executionGen: expectedGen,
        ...(opts?.preemptFromGen !== undefined ? { preemptFromGen: opts.preemptFromGen } : {}),
        ...(opts?.resumeCancelledFromGen !== undefined
          ? { resumeCancelledFromGen: opts.resumeCancelledFromGen }
          : {}),
        ...(opts?.preemptDispatchId ? { preemptDispatchId: opts.preemptDispatchId } : {}),
        commitTurnStartedInTx: (committedGen, txMeta) => {
          const latestRow = this.getTaskRow(taskId);
          if (!latestRow || isDetachedTaskRow(latestRow)) return undefined;
          if (Math.max(1, Number(latestRow.execution_gen ?? 1)) !== committedGen) return undefined;
          if (opts?.consumeQueuedHead) {
            if (
              this.hasBlockingPendingSettlement(
                taskId,
                committedGen,
                opts.consumeQueuedHead.turnId,
              )
            ) {
              return undefined;
            }
            const consumed = this.consumeQueuedTurnHeadInTx(
              taskId,
              committedGen,
              opts.consumeQueuedHead,
            );
            if (!consumed) return undefined;
          } else if (
            this.hasAnyPendingSettlement(taskId, committedGen) ||
            (opts?.preemptFromGen !== undefined &&
              this.hasAnyPendingSettlement(taskId, opts.preemptFromGen))
          ) {
            blockedByPendingSettlement = true;
            return undefined;
          }
          const turnSeq = this.allocateNextTurnSeq(taskId, committedGen);
          if (turnSeq === undefined) return undefined;
          const now = Date.now();
          const upd = this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'running', stalled = 0, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
            now,
            taskId,
            committedGen,
          );
          if (Number(upd.changes ?? 0) !== 1) return undefined;
          this.daemon.sessions.updateStatus(latestRow.session_id, "running", now);
          if (opts?.preemptFromGen !== undefined) {
            const prevSlot = this.scheduler.getSlot(taskId);
            if (
              prevSlot &&
              (!opts.expectedPreemptSlotToken || prevSlot.token === opts.expectedPreemptSlotToken)
            ) {
              const nextToken = this.scheduler.rotateSlotToken(taskId, latestRow.caller);
              if (!nextToken) return "settled_before_preempt";
              ownedSlotToken = nextToken;
              this.daemon.db.afterRollback(() => {
                this.scheduler.restoreSlotIfTokenMatches(taskId, nextToken, prevSlot);
              });
            } else if (!prevSlot && !opts.expectedPreemptSlotToken) {
              const { maxActivePerCaller } = this.getEffectiveLimits();
              if (
                maxActivePerCaller > 0 &&
                this.countActiveSlotsForCaller(latestRow.caller) >= maxActivePerCaller
              ) {
                return "settled_before_preempt";
              }
              const nextToken = this.claimActiveSlot(taskId, latestRow.caller);
              ownedSlotToken = nextToken;
              this.daemon.db.afterRollback(() => {
                this.scheduler.restoreSlotIfTokenMatches(taskId, nextToken, undefined);
              });
            } else {
              // Target slot was released (failed/settled) or claimed by a successor dispatch.
              return "settled_before_preempt";
            }
          }
          if (txMeta?.supersededTurnSeq !== undefined) {
            this.appendExplicitTurnCancelledBoundaryInTx({
              taskId,
              sessionId: latestRow.session_id,
              turnNumber: txMeta.supersededTurnSeq,
              boundaryId: `tx_ext_preempt_cancel_${taskId}_${committedGen}_${txMeta.supersededTurnSeq}`,
              timestamp: now,
              error: "Preempted by urgent instruction",
            });
          }
          if (!turn.transcriptPreAppended) {
            this.daemon.transcripts.append(
              {
                sessionId: latestRow.session_id,
                turnIndex: turnSeq,
                timestamp: now,
                kind: "user_message",
                text: turn.prompt,
              },
              {
                scopeId: `bridge:${taskId}`,
                ...(turn.redactBusPayload ? { redactBusPayload: true } : {}),
              },
            );
          }
          if (opts?.acknowledgeInternalParentCursor) {
            this.advanceInternalParentCursorInTx(opts.acknowledgeInternalParentCursor);
          }
          this.recordEvent({
            taskId,
            kind: "turn_started",
            recipient: latestRow.caller,
            summary: `Turn ${turnSeq} started`,
            turn: turnSeq,
            wakesWait: false,
          });
          // Clear pre-admission retry timers strictly on admission commit, never after late HTTP ACK.
          this.daemon.db.afterCommit(() => {
            this.clearDurableQueueRetry(taskId, committedGen);
          });
          return turnSeq;
        },
        prompt: turn.prompt,
        ...(opts?.interrupt ? { interrupt: true } : {}),
        report: turn.report,
        ...(turn.replyDelivery ? { replyDelivery: turn.replyDelivery } : {}),
        ...(turn.maxInlineChars !== undefined ? { maxInlineChars: turn.maxInlineChars } : {}),
      });
      if (res.settledBeforePreempt) {
        return { dispatchId: res.dispatchId, deliveryMode: res.deliveryMode, settledBeforePreempt: true };
      }
      if (res.aborted) {
        if (ownedSlotToken) this.releaseActiveSlot(taskId, ownedSlotToken);
        else if (!opts?.preemptFromGen && opts?.slotToken) this.releaseActiveSlot(taskId, opts.slotToken);
        if (blockedByPendingSettlement) {
          throw new BridgeError(
            503,
            `Bridge task "${taskId}" has an unresolved pending failure settlement; retry after settlement completes`,
            "bridge_pending_settlement_unresolved",
          );
        }
        const postRow = this.getTaskRow(taskId);
        const detached = Boolean(!postRow || isDetachedTaskRow(postRow));
        throw new BridgeError(
          409,
          detached
            ? `Bridge task "${taskId}" was detached while preparing external dispatch`
            : `Bridge task "${taskId}" was stopped or superseded while preparing external dispatch`,
          detached ? "bridge_task_detached" : "bridge_task_generation_changed",
        );
      }
      return res;
    } catch (err) {
      if (ownedSlotToken) this.releaseActiveSlot(taskId, ownedSlotToken);
      if (err instanceof ExternalDispatchCapacityError) {
        throw new BridgeError(400, err.message, err.code, err.details);
      }
      if (err instanceof ExternalDispatchMissingSessionError) {
        throw new BridgeError(404, err.message, err.code);
      }
      if (err instanceof ExternalDispatchUnavailableError) {
        throw new BridgeError(503, err.message, err.code);
      }
      throw err;
    } finally {
      endPreparing({ reconcile: true });
    }
  }

  /**
   * Sends a follow-up prompt (default `now=false` queues when busy; `now=true` steers via honest
   * boolean `steerTurn` or preempts cleanly; resumes idle/failed/interrupted/cancelled tasks)
   * and optionally updates idle permission tier/policy.
   */
  async send(
    taskRef: string,
    rawInput: unknown,
    requestCtx?: BridgeRequestContext,
    internalOpts?: {
      redactBusPayload?: boolean;
      preStagedTurn?: QueuedBridgeTurn;
      reservedSlotToken?: string;
      onSlotTransferred?: () => void;
      consumeQueuedHead?: { expectedGen: number; turnId?: string; enqueuedAt?: number; prompt?: string };
      acknowledgeInternalParentCursor?: {
        parentTaskId: string;
        childTaskId: string;
        eventSeq: number;
      };
    },
  ): Promise<{ task: BridgeTaskRecord; delivery: "steered" | "queued" | "resumed" | "tier_updated" }> {
    const input = BridgeSendRequestSchema.parse(rawInput);
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    const task = this.resolveTask(taskRef, parsedCaller.raw, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(task.taskId, requestCtx);
    this.assertTaskNotDetached(this.getTaskRow(task.taskId), task.taskId);

    if (input.permissionPolicy && input.tier && permissionPolicyToBridgeTier(input.permissionPolicy) !== input.tier) {
      throw new BridgeError(
        400,
        `Conflicting tier "${input.tier}" and permissionPolicy "${input.permissionPolicy}"`,
      );
    }

    // Capture per-task stop/detach admission fence BEFORE enqueueing onto the task lane so a `send()`
    // waiting in memory behind a busy lane cannot survive a concurrent `stop` or `detach`.
    const preLaneStopEpoch = this.taskStopEpoch.get(task.taskId) ?? 0;

    return this.daemon.lanes.enqueue(`bridge-task:${task.taskId}`, async () => {
      if ((this.taskStopEpoch.get(task.taskId) ?? 0) !== preLaneStopEpoch) {
        throw new BridgeError(
          409,
          `Bridge task "${task.taskId}" was stopped or detached while send was waiting in lane`,
          "bridge_task_generation_changed",
        );
      }
      let freshRow = this.getTaskRow(task.taskId);
      this.assertTaskNotDetached(freshRow, task.taskId);
      let fresh = decodeTaskRow(freshRow);
      const origin: BridgeTaskOrigin = fresh.origin ?? "spawned";
      const queued = parseQueuedTurns(freshRow.queued_json);
      // Capture authoritative generation BEFORE any policy bump or async retirement.
      let capturedGen = Math.max(1, Number(freshRow.execution_gen ?? 1));

      const currentPolicy = resolveAuthoritativeTaskPermissionPolicy(freshRow);
      const callerTaskRow = parsedCaller.taskId ? this.getTaskRow(parsedCaller.taskId) : undefined;
      const callerPolicy = callerTaskRow ? resolveAuthoritativeTaskPermissionPolicy(callerTaskRow) : undefined;
      const parentRowForSend = fresh.parentTaskId ? this.getTaskRow(fresh.parentTaskId) : undefined;
      const parentPolicyForSend = parentRowForSend
        ? resolveAuthoritativeTaskPermissionPolicy(parentRowForSend)
        : undefined;

      let requestedPolicy: PermissionPolicy | undefined;
      if (input.permissionPolicy) {
        requestedPolicy = input.permissionPolicy;
      } else if (input.tier) {
        let tierDefault = bridgeTierToPermissions(input.tier).permissionPolicy;
        if (callerPolicy && permissionPolicyToBridgeTier(callerPolicy) === input.tier) {
          tierDefault = clampPermissionPolicy(tierDefault, callerPolicy);
        }
        if (parentPolicyForSend && permissionPolicyToBridgeTier(parentPolicyForSend) === input.tier) {
          tierDefault = clampPermissionPolicy(tierDefault, parentPolicyForSend);
        }
        requestedPolicy = tierDefault;
      }

      if (requestedPolicy && (requestedPolicy !== currentPolicy || permissionPolicyToBridgeTier(requestedPolicy) !== fresh.tier)) {
        if (origin === "attached_native") {
          throw new BridgeError(
            400,
            `Cannot override permission policy on attached native session "${fresh.taskId}"`,
          );
        }
        const nextTier = permissionPolicyToBridgeTier(requestedPolicy);
        if (
          fresh.status === "running" ||
          fresh.status === "queued" ||
          this.activeRuns.has(fresh.taskId) ||
          this.preparingTasks.has(fresh.taskId)
        ) {
          throw new BridgeError(409, `Cannot change permission policy while task "${fresh.taskId}" is active`);
        }
        if (queued.length > 0) {
          throw new BridgeError(409, `Cannot change permission policy while task "${fresh.taskId}" has queued input`);
        }
        if (requestCtx?.isScopedToken && !parsedCaller.taskId) {
          throw new BridgeError(
            403,
            `Scoped child session "${requestCtx.authenticatedSessionId ?? "scoped"}" is not authorized to change bridge task tier`,
          );
        }
        if (parsedCaller.taskId) {
          if (!callerTaskRow || !callerPolicy) {
            throw new BridgeError(
              403,
              `Unknown authenticated caller task "${parsedCaller.taskId}" cannot change permission policy`,
            );
          }
          if (!canDelegatePermissionPolicy(callerPolicy, requestedPolicy)) {
            throw new BridgeError(
              403,
              `Caller task "${callerTaskRow.task_id}" (policy="${callerPolicy}") cannot raise policy to "${requestedPolicy}"`,
            );
          }
        }
        if (parentRowForSend && parentPolicyForSend && !canDelegatePermissionPolicy(parentPolicyForSend, requestedPolicy)) {
          throw new BridgeError(
            403,
            `Cannot raise permission policy to "${requestedPolicy}" above parent policy "${parentPolicyForSend}"`,
          );
        }
        const childRows = this.daemon.db
          .prepare(`SELECT task_id, tier, permission_policy FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
          .all(fresh.taskId) as Array<{
          task_id: string;
          tier: BridgePermissionTier;
          permission_policy?: PermissionPolicy | null;
        }>;
        for (const child of childRows) {
          const childPolicy = resolveAuthoritativeTaskPermissionPolicy(child);
          if (PERMISSION_POLICY_RANK[childPolicy] > PERMISSION_POLICY_RANK[requestedPolicy]) {
            throw new BridgeError(
              409,
              `Cannot lower permission policy to "${requestedPolicy}" below child "${child.task_id}" policy "${childPolicy}"`,
            );
          }
        }
        const nowTs = Date.now();
        const bumpedGen = capturedGen + 1;
        this.daemon.db.transaction(() => {
          // Re-verify caller, parent, and all non-detached children strictly inside the commit transaction.
          this.validatePermissionChangeInTx(fresh.taskId, requestedPolicy, {
            ...(parsedCaller.taskId ? { parsedCallerTaskId: parsedCaller.taskId } : {}),
            ...(requestCtx?.isScopedToken ? { isScopedToken: true } : {}),
          });
          const upd = this.daemon.db.run(
            `UPDATE plexus_bridge_tasks
             SET tier = ?, permission_policy = ?, execution_gen = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status NOT IN ('running', 'queued')`,
            nextTier,
            requestedPolicy,
            bumpedGen,
            nowTs,
            fresh.taskId,
            capturedGen,
          );
          if (Number(upd.changes ?? 0) !== 1) {
            throw new BridgeError(409, `Cannot change permission policy while task "${fresh.taskId}" is active`);
          }
          const sessMeta = this.daemon.sessions.getWithMetadata(fresh.sessionId);
          if (sessMeta) {
            this.daemon.sessions.upsert(
              { ...sessMeta.session, updatedAt: nowTs },
              {
                mode: "bridge",
                scopeId: `bridge:${fresh.taskId}`,
                metadata: {
                  ...sessMeta.metadata,
                  bridgeTier: nextTier,
                  bridgePermissionPolicy: requestedPolicy,
                },
              },
            );
          }
        });
        capturedGen = bumpedGen;
        this.policyChangedSessions.add(fresh.sessionId);
        // Fail-closed runtime retirement after permission change: NEVER swallow teardown errors
        // and NEVER let subsequent turns reuse the old elevated process!
        try {
          await this.daemon.retireSessionRuntimeForPolicyChange(fresh.sessionId, fresh.harnessId);
        } catch (retireErr) {
          const errObj = retireErr as { status?: number; code?: string };
          throw new BridgeError(
            typeof errObj?.status === "number" ? errObj.status : 409,
            retireErr instanceof Error ? retireErr.message : String(retireErr),
            typeof errObj?.code === "string" ? errObj.code : "stale_permission_runtime_teardown_failed",
          );
        }
      }

      // Helper verifying that `capturedGen` committed by us (including any policy bump) was NOT
      // superseded by a concurrent `stop` or `detach` during async awaits.
      const assertCapturedGenStillCurrent = (): RawBridgeTaskRow => {
        const liveRow = this.getTaskRow(fresh.taskId);
        this.assertTaskNotDetached(liveRow, fresh.taskId);
        if (Math.max(1, Number(liveRow.execution_gen ?? 1)) !== capturedGen) {
          throw new BridgeError(
            409,
            `Bridge task "${fresh.taskId}" was stopped or superseded while preparing send`,
            "bridge_task_generation_changed",
          );
        }
        return liveRow;
      };

      const preStaged = internalOpts?.preStagedTurn;
      const rawPromptInput = preStaged
        ? preStaged.prompt
        : typeof input.prompt === "string"
          ? input.prompt.trim()
          : "";
      const hasInputAttachments = preStaged
        ? Boolean((preStaged.images && preStaged.images.length > 0) || (preStaged.files && preStaged.files.length > 0))
        : (input.images !== undefined && input.images.length > 0) ||
          (input.files !== undefined && input.files.length > 0);
      if (!rawPromptInput && !hasInputAttachments) {
        return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "tier_updated" };
      }

      // Validate that a concurrent stop/detach did not supersede our policy generation before continuing.
      assertCapturedGenStillCurrent();

      const now = Date.now();
      const redactBusPayload =
        internalOpts?.redactBusPayload === true || preStaged?.redactBusPayload === true;
      const effectiveReport = preStaged?.report ?? input.report ?? fresh.reportOnTurnEnd ?? true;
      const ackCursor = internalOpts?.acknowledgeInternalParentCursor;

      // Re-check unified pending settlements INSIDE the serialized `bridge-task:${taskId}` lane
      // BEFORE Path A/B admission AND across every async re-entry boundary.
      const recheckPendingSettlementsInLane = (
        targetGen: number,
      ): { row: RawBridgeTaskRow; task: BridgeTaskRecord } => {
        const laneHeadForCheck = internalOpts?.consumeQueuedHead
          ? {
              ...(preStaged ??
                this.peekNextQueuedTurn(fresh.taskId, targetGen) ?? {
                  prompt: rawPromptInput,
                  report: effectiveReport,
                  enqueuedAt: now,
                }),
              turnId: internalOpts.consumeQueuedHead.turnId,
            }
          : this.peekNextQueuedTurn(fresh.taskId, targetGen);
        const laneFlush = this.tryFlushPendingSettlementsForTask(
          fresh.taskId,
          targetGen,
          laneHeadForCheck,
        );
        if (internalOpts?.consumeQueuedHead) {
          if (
            laneFlush !== "none" ||
            this.hasBlockingPendingSettlement(
              fresh.taskId,
              targetGen,
              internalOpts.consumeQueuedHead.turnId,
            )
          ) {
            throw new BridgeError(
              409,
              `Queued turn for bridge task "${fresh.taskId}" has a pending terminal settlement`,
              "queued_turn_already_claimed",
            );
          }
        } else if (
          laneFlush === "retry_scheduled" ||
          this.hasAnyPendingSettlement(fresh.taskId, targetGen)
        ) {
          // Hard-block ALL direct admissions (including explicit prompts and `now: true`) while a
          // prior failure/rejection settlement on this generation remains uncommitted!
          throw new BridgeError(
            503,
            `Bridge task "${fresh.taskId}" has an unresolved pending failure settlement; retry after settlement completes`,
            "bridge_pending_settlement_unresolved",
          );
        }
        const verifiedRow = assertCapturedGenStillCurrent();
        return { row: verifiedRow, task: decodeTaskRow(verifiedRow) };
      };
      const laneVerified = recheckPendingSettlementsInLane(capturedGen);
      freshRow = laneVerified.row;
      fresh = laneVerified.task;

      // ---- Path A: External Host-Bridge `attached_native` (Kettu / Antigravity) ----
      const isExternalBridgeNative =
        origin === "attached_native" &&
        isExternalHostBridgeHarness(fresh.nativeHarnessId ?? fresh.harnessId);
      if (isExternalBridgeNative) {
        const hostKind = normalizeOwnerHostKind(fresh.nativeHarnessId ?? fresh.harnessId)!;
        const hostSessionId = fresh.nativeSessionId?.trim() || "";
        // Reject unsupported attachments deterministically BEFORE mutating DB or acknowledging delivery.
        if (hasInputAttachments) {
          throw new BridgeError(
            422,
            `External host "${hostKind}" attached Bridge tasks do not support image/file attachments`,
            "bridge_attachments_unsupported_on_external_host",
          );
        }
        const { requestedSkills, skillPromptPrefix } = prepareMultimodalTurnSkills(
          rawPromptInput,
          preStaged?.skills ?? input.skills,
          fresh.cwd,
        );
        const prompt = preStaged ? preStaged.prompt : `${skillPromptPrefix}${rawPromptInput}`.trim();
        const queuedTurn: QueuedBridgeTurn = preStaged
          ? { ...preStaged, report: effectiveReport }
          : {
              turnId: `qt_${randomUUID()}`,
              prompt,
              ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
              report: effectiveReport,
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
              ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
              enqueuedAt: now,
              source: redactBusPayload ? "wake" : "send",
              ...(redactBusPayload ? { redactBusPayload: true } : {}),
            };

        // Early pre-resolve capacity gate: ONLY fast-fails when EVERY active candidate bridge rejects
        // the payload; exact live-owner validation runs inside `dispatchTurn` BEFORE any DB commit.
        const activeExt = this.externalDispatches.getActiveDispatchForTask(fresh.taskId);
        const isPreparingExt = this.preparingTasks.has(fresh.taskId);
        const isExtActiveOrPreparing = Boolean(activeExt || isPreparingExt);
        const isExtPendingQueue = (): boolean => {
          const liveRow = this.getTaskRow(fresh.taskId);
          const head = liveRow ? peekQueuedTurnsHead(liveRow.queued_json) : undefined;
          return this.scheduler.hasAuthoritativePendingHead({
            taskId: fresh.taskId,
            rowStatus: liveRow?.status,
            queuedHead: head,
            isConsumingQueuedHead: Boolean(internalOpts?.consumeQueuedHead),
          });
        };
        const hasPendingExtQueue = isExtPendingQueue();
        const isExtBusy = Boolean(isExtActiveOrPreparing || hasPendingExtQueue);
        const willInterrupt = Boolean(input.now && isExtActiveOrPreparing);
        const computeExternalQueuedTargetGen = (row: RawBridgeTaskRow, baseGen: number): number =>
          row.status === "cancelled" ? baseGen + 1 : baseGen;
        const budgetGen = willInterrupt
          ? capturedGen + 1
          : computeExternalQueuedTargetGen(freshRow, capturedGen);

        const enqueueExternalBehindSlotLimit = (targetRow: RawBridgeTaskRow, targetGen: number) => {
          const isCancelledResume = targetRow.status === "cancelled";
          let effectiveQueuedGen = targetGen;
          if (!internalOpts?.consumeQueuedHead) {
            const bumpedGen = this.appendQueuedTurnAtomic(
              fresh.taskId,
              targetGen,
              queuedTurn,
              now,
              ackCursor,
              isCancelledResume ? { allowCancelledResumeBump: true } : undefined,
            );
            if (bumpedGen === undefined) {
              this.scheduler.deletePendingSlot(fresh.taskId);
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                "bridge_task_generation_changed",
              );
            }
            effectiveQueuedGen = bumpedGen;
          }
          if (!isCancelledResume) {
            this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'queued', updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status != 'cancelled'`,
              now,
              fresh.taskId,
              effectiveQueuedGen,
            );
          }
          this.scheduler.setPendingSlot({
            taskId: fresh.taskId,
            caller: targetRow.caller,
            executionGen: effectiveQueuedGen,
            allowExternal: true,
            allowNonQueuedStatus: true,
          });
          return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" as const };
        };

        try {
          this.externalDispatches.validateOutboundCapacity({
            hostKind,
            hostSessionId,
            prompt,
            dispatchId: "dsp_000000000000",
            taskId: fresh.taskId,
            executionGen: budgetGen,
            ...(willInterrupt ? { interrupt: true } : {}),
            preResolve: true,
          });
        } catch (err) {
          if (err instanceof ExternalDispatchCapacityError) {
            throw new BridgeError(400, err.message, err.code, err.details);
          }
          throw err;
        }

        if (isExtBusy) {
          if (!input.now || !isExtActiveOrPreparing) {
            if (internalOpts?.consumeQueuedHead) {
              return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
            }
            // Validate exact live destination capacity BEFORE durably enqueueing onto a busy
            // or slot-waiting external task so an unrelated larger bridge cannot hide a smaller target's limit!
            const preBusyValidateRow = assertCapturedGenStillCurrent();
            const busyTargetGen = computeExternalQueuedTargetGen(preBusyValidateRow, capturedGen);
            try {
              await this.externalDispatches.validateTargetCapacityLive({
                hostKind,
                hostSessionId,
                prompt,
                dispatchId: "dsp_000000000000",
                taskId: fresh.taskId,
                executionGen: busyTargetGen,
              });
            } catch (err) {
              if (err instanceof ExternalDispatchCapacityError) {
                throw new BridgeError(400, err.message, err.code, err.details);
              }
              if (err instanceof ExternalDispatchMissingSessionError) {
                throw new BridgeError(404, err.message, err.code);
              }
              if (err instanceof ExternalDispatchUnavailableError) {
                throw new BridgeError(503, err.message, err.code);
              }
              throw err;
            }
            let curExtRow = assertCapturedGenStillCurrent();
            const stillBusy = Boolean(
              this.externalDispatches.getActiveDispatchForTask(fresh.taskId) ||
                this.preparingTasks.has(fresh.taskId) ||
                isExtPendingQueue(),
            );
            if (!stillBusy) {
              curExtRow = recheckPendingSettlementsInLane(capturedGen).row;
              const extRes = this.scheduler.reserveOrEnqueue({
                taskId: fresh.taskId,
                caller: curExtRow.caller,
                executionGen: capturedGen,
                maxActivePerCaller: this.getEffectiveLimits().maxActivePerCaller,
                reservedSlotToken: internalOpts?.reservedSlotToken,
                allowExternal: true,
                allowNonQueuedStatus: true,
              });
              if (!extRes.reserved) {
                if (extRes.alreadyActiveOnTask) {
                  if (internalOpts?.consumeQueuedHead) {
                    return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
                  }
                  const enqueued = this.appendQueuedTurnAtomic(
                    fresh.taskId,
                    capturedGen,
                    queuedTurn,
                    now,
                    ackCursor,
                  );
                  if (!enqueued) {
                    throw new BridgeError(
                      409,
                      `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                      "bridge_task_generation_changed",
                    );
                  }
                  return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
                }
                return enqueueExternalBehindSlotLimit(curExtRow, capturedGen);
              }
              let transferred = false;
              try {
                await this.dispatchAttachedNativeTurn(fresh.taskId, queuedTurn, capturedGen, {
                  slotToken: extRes.slotToken,
                  ...(curExtRow.status === "cancelled"
                    ? { resumeCancelledFromGen: capturedGen }
                    : {}),
                  ...(ackCursor ? { acknowledgeInternalParentCursor: ackCursor } : {}),
                });
                transferred = true;
                internalOpts?.onSlotTransferred?.();
                return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "resumed" };
              } finally {
                if (!transferred && !extRes.reused) {
                  this.releaseActiveSlot(fresh.taskId, extRes.slotToken);
                  this.drainPendingSlotQueue();
                }
              }
            }
            const enqueued = this.appendQueuedTurnAtomic(
              fresh.taskId,
              capturedGen,
              queuedTurn,
              now,
              ackCursor,
            );
            if (!enqueued) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                "bridge_task_generation_changed",
              );
            }
            return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
          }
          // `now: true` atomic preemption: verify exact active dispatch
          // AND slot token identity; if A settled or a successor started during probe, re-admit cleanly!
          const capturedPreemptSlotToken = this.scheduler.getSlot(fresh.taskId)?.token;
          const res = await this.dispatchAttachedNativeTurn(fresh.taskId, queuedTurn, capturedGen, {
            interrupt: true,
            preemptFromGen: capturedGen,
            ...(activeExt?.dispatch_id ? { preemptDispatchId: activeExt.dispatch_id } : {}),
            ...(capturedPreemptSlotToken ? { expectedPreemptSlotToken: capturedPreemptSlotToken } : {}),
            ...(internalOpts?.consumeQueuedHead ? { consumeQueuedHead: internalOpts.consumeQueuedHead } : {}),
            ...(ackCursor ? { acknowledgeInternalParentCursor: ackCursor } : {}),
          });
          if (res.settledBeforePreempt) {
            const refreshedRow = recheckPendingSettlementsInLane(capturedGen).row;
            const refreshedGen = Math.max(1, Number(refreshedRow.execution_gen ?? 1));
            const hasLiveSuccessor = Boolean(
              this.externalDispatches.getActiveDispatchForTask(fresh.taskId) ||
                this.preparingTasks.has(fresh.taskId) ||
                this.scheduler.hasActiveSlot(fresh.taskId),
            );
            if (hasLiveSuccessor) {
              if (internalOpts?.consumeQueuedHead) {
                return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
              }
              const enqueued = this.appendQueuedTurnAtomic(
                fresh.taskId,
                refreshedGen,
                queuedTurn,
                now,
                ackCursor,
              );
              if (!enqueued) {
                throw new BridgeError(
                  409,
                  `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                  "bridge_task_generation_changed",
                );
              }
              return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
            }
            const fallbackSlot = this.scheduler.reserveOrEnqueue({
              taskId: fresh.taskId,
              caller: refreshedRow.caller,
              executionGen: refreshedGen,
              maxActivePerCaller: this.getEffectiveLimits().maxActivePerCaller,
              reservedSlotToken: internalOpts?.reservedSlotToken,
              allowExternal: true,
              allowNonQueuedStatus: true,
            });
            if (!fallbackSlot.reserved) {
              if (fallbackSlot.alreadyActiveOnTask) {
                if (internalOpts?.consumeQueuedHead) {
                  return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
                }
                const enqueued = this.appendQueuedTurnAtomic(
                  fresh.taskId,
                  refreshedGen,
                  queuedTurn,
                  now,
                  ackCursor,
                );
                if (!enqueued) {
                  throw new BridgeError(
                    409,
                    `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                    "bridge_task_generation_changed",
                  );
                }
                return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
              }
              return enqueueExternalBehindSlotLimit(refreshedRow, refreshedGen);
            }
            let transferred = false;
            try {
              const fallbackRes = await this.dispatchAttachedNativeTurn(
                fresh.taskId,
                queuedTurn,
                refreshedGen,
                {
                  slotToken: fallbackSlot.slotToken,
                  ...(internalOpts?.consumeQueuedHead
                    ? { consumeQueuedHead: internalOpts.consumeQueuedHead }
                    : {}),
                  ...(ackCursor ? { acknowledgeInternalParentCursor: ackCursor } : {}),
                },
              );
              transferred = true;
              internalOpts?.onSlotTransferred?.();
              return {
                task: decodeTaskRow(this.getTaskRow(fresh.taskId)!),
                delivery: fallbackRes.deliveryMode === "steered" ? "steered" : "resumed",
              };
            } finally {
              if (!transferred && !fallbackSlot.reused) {
                this.releaseActiveSlot(fresh.taskId, fallbackSlot.slotToken);
                this.drainPendingSlotQueue();
              }
            }
          }
          internalOpts?.onSlotTransferred?.();
          return {
            task: decodeTaskRow(this.getTaskRow(fresh.taskId)!),
            delivery: res.deliveryMode === "steered" ? "steered" : "resumed",
          };
        }

        const idleExtSlot = this.scheduler.reserveOrEnqueue({
          taskId: fresh.taskId,
          caller: freshRow.caller,
          executionGen: computeExternalQueuedTargetGen(freshRow, capturedGen),
          maxActivePerCaller: this.getEffectiveLimits().maxActivePerCaller,
          reservedSlotToken: internalOpts?.reservedSlotToken,
          allowExternal: true,
          allowNonQueuedStatus: true,
        });
        if (!idleExtSlot.reserved) {
          if (idleExtSlot.alreadyActiveOnTask) {
            if (internalOpts?.consumeQueuedHead) {
              return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
            }
            const enqueued = this.appendQueuedTurnAtomic(
              fresh.taskId,
              capturedGen,
              queuedTurn,
              now,
              ackCursor,
            );
            if (!enqueued) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                "bridge_task_generation_changed",
              );
            }
            return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
          }
          // Validate live destination capacity using the exact target `executionGen` (including
          // cancelled `G -> G+1` resume bump) BEFORE durably enqueueing behind caller slot limit!
          this.scheduler.deletePendingSlot(fresh.taskId);
          const preValidateRow = assertCapturedGenStillCurrent();
          const targetQueuedGen = computeExternalQueuedTargetGen(preValidateRow, capturedGen);
          try {
            await this.externalDispatches.validateTargetCapacityLive({
              hostKind,
              hostSessionId,
              prompt,
              dispatchId: "dsp_000000000000",
              taskId: fresh.taskId,
              executionGen: targetQueuedGen,
            });
          } catch (err) {
            if (err instanceof ExternalDispatchCapacityError) {
              throw new BridgeError(400, err.message, err.code, err.details);
            }
            if (err instanceof ExternalDispatchMissingSessionError) {
              throw new BridgeError(404, err.message, err.code);
            }
            if (err instanceof ExternalDispatchUnavailableError) {
              throw new BridgeError(503, err.message, err.code);
            }
            throw err;
          }
          let latestIdleRow = assertCapturedGenStillCurrent();
          if (computeExternalQueuedTargetGen(latestIdleRow, capturedGen) !== targetQueuedGen) {
            throw new BridgeError(
              409,
              `Bridge task "${fresh.taskId}" changed state while validating transport budget`,
              "bridge_task_generation_changed",
            );
          }
          const recheckExtSlot = this.scheduler.reserveOrEnqueue({
            taskId: fresh.taskId,
            caller: latestIdleRow.caller,
            executionGen: targetQueuedGen,
            maxActivePerCaller: this.getEffectiveLimits().maxActivePerCaller,
            reservedSlotToken: internalOpts?.reservedSlotToken,
            allowExternal: true,
            allowNonQueuedStatus: true,
          });
          if (!recheckExtSlot.reserved) {
            if (recheckExtSlot.alreadyActiveOnTask) {
              if (internalOpts?.consumeQueuedHead) {
                return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
              }
              const enqueued = this.appendQueuedTurnAtomic(
                fresh.taskId,
                capturedGen,
                queuedTurn,
                now,
                ackCursor,
              );
              if (!enqueued) {
                throw new BridgeError(
                  409,
                  `Bridge task "${fresh.taskId}" changed state or generation concurrently`,
                  "bridge_task_generation_changed",
                );
              }
              return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
            }
            return enqueueExternalBehindSlotLimit(latestIdleRow, capturedGen);
          }
          let recheckTransferred = false;
          try {
            latestIdleRow = recheckPendingSettlementsInLane(capturedGen).row;
            await this.dispatchAttachedNativeTurn(fresh.taskId, queuedTurn, capturedGen, {
              slotToken: recheckExtSlot.slotToken,
              ...(latestIdleRow.status === "cancelled"
                ? { resumeCancelledFromGen: capturedGen }
                : {}),
              ...(internalOpts?.consumeQueuedHead ? { consumeQueuedHead: internalOpts.consumeQueuedHead } : {}),
              ...(ackCursor ? { acknowledgeInternalParentCursor: ackCursor } : {}),
            });
            recheckTransferred = true;
            internalOpts?.onSlotTransferred?.();
            return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "resumed" };
          } finally {
            if (!recheckTransferred && !recheckExtSlot.reused) {
              this.releaseActiveSlot(fresh.taskId, recheckExtSlot.slotToken);
              this.drainPendingSlotQueue();
            }
          }
        }
        let idleTransferred = false;
        try {
          await this.dispatchAttachedNativeTurn(fresh.taskId, queuedTurn, capturedGen, {
            slotToken: idleExtSlot.slotToken,
            ...(freshRow.status === "cancelled"
              ? { resumeCancelledFromGen: capturedGen }
              : {}),
            ...(internalOpts?.consumeQueuedHead ? { consumeQueuedHead: internalOpts.consumeQueuedHead } : {}),
            ...(ackCursor ? { acknowledgeInternalParentCursor: ackCursor } : {}),
          });
          idleTransferred = true;
          internalOpts?.onSlotTransferred?.();
          return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "resumed" };
        } finally {
          if (!idleTransferred && !idleExtSlot.reused) {
            this.releaseActiveSlot(fresh.taskId, idleExtSlot.slotToken);
            this.drainPendingSlotQueue();
          }
        }
      }

      // ---- Path B: Local Runtime (`spawned`, `attached_plexus`, CLI `attached_native`) ----
      let queuedTurn: QueuedBridgeTurn;
      let requestedSkills: string[] = [];
      let prompt: string;
      let stagedPersistedImages: QueuedBridgeTurn["persistedImages"];
      let stagedPersistedFiles: QueuedBridgeTurn["persistedFiles"];
      if (preStaged) {
        // Preserve full pre-staged multimodal turn (e.g. from `wake` queue recovery).
        queuedTurn = {
          ...preStaged,
          report: effectiveReport,
        };
        requestedSkills = preStaged.skills ?? [];
        prompt = preStaged.prompt;
        stagedPersistedImages = preStaged.persistedImages;
        stagedPersistedFiles = preStaged.persistedFiles;
      } else {
        const preparedSkills = prepareMultimodalTurnSkills(
          rawPromptInput,
          input.skills,
          fresh.cwd,
        );
        requestedSkills = preparedSkills.requestedSkills;
        prompt = `${preparedSkills.skillPromptPrefix}${rawPromptInput}`;
        const attachmentBatchId = `bturn_${randomUUID()}`;
        const staged = hasInputAttachments
          ? stageManagedAttachments({
              baseDir: this.daemon.paths.sessionAttachmentsDir,
              scopeId: fresh.sessionId,
              messageId: attachmentBatchId,
              images: input.images,
              files: input.files,
              buildAttachmentUrl: (fileName) =>
                `/api/sessions/${encodeURIComponent(fresh.sessionId)}/attachments/${encodeURIComponent(attachmentBatchId)}/${encodeURIComponent(fileName)}`,
            })
          : undefined;
        stagedPersistedImages = staged?.persistedImages;
        stagedPersistedFiles = staged?.persistedFiles;
        queuedTurn = {
          turnId: `qt_${randomUUID()}`,
          prompt,
          ...(staged && staged.runtimeImages.length > 0 ? { images: staged.runtimeImages } : {}),
          ...(staged && staged.runtimeFiles.length > 0 ? { files: staged.runtimeFiles } : {}),
          ...(staged && staged.persistedImages.length > 0 ? { persistedImages: staged.persistedImages } : {}),
          ...(staged && staged.persistedFiles.length > 0 ? { persistedFiles: staged.persistedFiles } : {}),
          ...(requestedSkills.length > 0 ? { skills: requestedSkills } : {}),
          report: effectiveReport,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          enqueuedAt: now,
          source: redactBusPayload ? "wake" : "send",
          ...(redactBusPayload ? { redactBusPayload: true } : {}),
        };
      }

      // Check authoritative durable queue head / preparation ownership BEFORE `isAvailable()` when `!input.now`
      // so neither an unresolved initial `spawnSession` nor a pending durable retry head can be overtaken.
      const hasLocalPendingQueue = (): boolean => {
        const liveRow = this.getTaskRow(fresh.taskId);
        const head = liveRow ? peekQueuedTurnsHead(liveRow.queued_json) : undefined;
        return this.scheduler.hasAuthoritativePendingHead({
          taskId: fresh.taskId,
          rowStatus: liveRow?.status,
          queuedHead: head,
          isConsumingQueuedHead: Boolean(internalOpts?.consumeQueuedHead),
        });
      };
      if (
        (!input.now && hasLocalPendingQueue() && !this.activeRuns.has(fresh.taskId)) ||
        (this.preparingTasks.has(fresh.taskId) && !input.now)
      ) {
        if (internalOpts?.consumeQueuedHead) {
          return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
        }
        const enqueued = this.appendQueuedTurnAtomic(
          fresh.taskId,
          capturedGen,
          queuedTurn,
          now,
          ackCursor,
        );
        if (!enqueued) {
          throw new BridgeError(
            409,
            `Bridge task "${fresh.taskId}" was stopped or superseded while enqueueing`,
            "bridge_task_generation_changed",
          );
        }
        return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
      }

      const adapter = this.daemon.getAdapterForSession(fresh.sessionId, fresh.harnessId);
      if (!adapter || !(await adapter.runtime.isAvailable())) {
        throw new BridgeError(400, `Harness "${fresh.harnessId}" is unavailable`);
      }

      assertCapturedGenStillCurrent();

      // Ordinary submissions respect durable FIFO precedence; urgent `now: true` reaches steer/preempt!
      if (!input.now && (hasLocalPendingQueue() || this.preparingTasks.has(fresh.taskId))) {
        if (internalOpts?.consumeQueuedHead) {
          return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
        }
        const enqueued = this.appendQueuedTurnAtomic(
          fresh.taskId,
          capturedGen,
          queuedTurn,
          now,
          ackCursor,
        );
        if (!enqueued) {
          throw new BridgeError(
            409,
            `Bridge task "${fresh.taskId}" was stopped or superseded while enqueueing`,
            "bridge_task_generation_changed",
          );
        }
        return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
      }

      const active = this.activeRuns.get(fresh.taskId);
      const preparingExisting = this.preparingTasks.has(fresh.taskId);
      if (active || preparingExisting) {
        if (!input.now) {
          if (internalOpts?.consumeQueuedHead) {
            return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
          }
          const enqueued = this.appendQueuedTurnAtomic(
            fresh.taskId,
            capturedGen,
            queuedTurn,
            now,
            ackCursor,
          );
          if (!enqueued) {
            throw new BridgeError(
              409,
              `Bridge task "${fresh.taskId}" was stopped or superseded while enqueueing`,
              "bridge_task_generation_changed",
            );
          }
          return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
        }

        // Capture exact turn identity BEFORE awaiting `steerTurn` so late responses never cancel
        // a successor turn (e.g. queued B) or exceed `maxActivePerCaller`.
        const capturedActive = active;
        const capturedLoopToken = active?.loopToken;
        const capturedTurnNumber = active?.turnNumber;
        const capturedInstanceId = active?.runtimeInstanceId;
        const capturedSlotToken = this.scheduler.getSlot(fresh.taskId)?.token;

        // `now: true`: attempt honest boolean `steerTurn` ONLY for active text-only sends (never dropping attachments).
        // Keep the degrade-to-preempt catch strictly around the driver call so post-acceptance SQLite
        // failures NEVER re-dispatch an already-accepted urgent instruction!
        let steerAccepted = false;
        if (active && adapter.runtime.steerTurn && !hasInputAttachments && prompt.trim().length > 0) {
          try {
            const steerOutcome = await adapter.runtime.steerTurn(fresh.sessionId, prompt);
            steerAccepted = steerOutcome !== false;
          } catch (steerErr) {
            if (steerErr instanceof BridgeError) throw steerErr;
            steerAccepted = false;
          }
        }
        if (steerAccepted) {
          // Bind accepted steer strictly to the turn number captured BEFORE `await steerTurn` so a
          // late `true` receipt after A ended and B started never misattributes C to B.
          const latestRow = this.getTaskRow(fresh.taskId);
          const activeTurnIdx =
            capturedTurnNumber ??
            Math.max(Number(latestRow?.last_turn_seq ?? 0), fresh.turnsCompleted + 1);
          const steerEntry: PendingSteerPersistence = {
            steerId: randomUUID(),
            taskId: fresh.taskId,
            sessionId: fresh.sessionId,
            executionGen: capturedGen,
            turnIndex: activeTurnIdx,
            timestamp: now,
            prompt,
            rawPrompt: rawPromptInput || prompt,
            skills: requestedSkills,
            redactBusPayload,
            caller: fresh.caller,
            ...(fresh.name ? { taskName: fresh.name } : {}),
            ...(ackCursor ? { ackCursor } : {}),
          };
          try {
            this.persistSteeredTurnInTx(steerEntry);
          } catch {
            // Driver already accepted the steer — persist retry obligation, NEVER preempt or resend!
            this.recordPendingSteerPersistenceAndScheduleRetry(steerEntry);
          }
          return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "steered" };
        }

        // Re-verify live turn identity after `await steerTurn` before considering preemption.
        assertCapturedGenStillCurrent();
        const liveActive = this.activeRuns.get(fresh.taskId);
        const livePreparing = this.preparingTasks.has(fresh.taskId);
        let shouldPreempt = true;
        if (capturedActive) {
          const stillSameActiveTurn = Boolean(
            liveActive &&
              liveActive === capturedActive &&
              liveActive.loopToken === capturedLoopToken &&
              liveActive.turnNumber === capturedTurnNumber &&
              this.activeLoopTokens.get(fresh.taskId) === capturedLoopToken &&
              (capturedSlotToken === undefined ||
                this.scheduler.getSlot(fresh.taskId)?.token === capturedSlotToken) &&
              (capturedInstanceId === undefined ||
                this.daemon.getSessionRuntimeInstanceId(fresh.sessionId) === capturedInstanceId),
          );
          if (!stillSameActiveTurn) {
            if (liveActive || livePreparing) {
              // Original turn finished and a successor (e.g. queued B) is now running: enqueue C cleanly.
              if (internalOpts?.consumeQueuedHead) {
                return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
              }
              const enqueued = this.appendQueuedTurnAtomic(
                fresh.taskId,
                capturedGen,
                queuedTurn,
                now,
                ackCursor,
              );
              if (!enqueued) {
                throw new BridgeError(
                  409,
                  `Bridge task "${fresh.taskId}" was stopped or superseded while enqueueing`,
                  "bridge_task_generation_changed",
                );
              }
              return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
            }
            if (hasLocalPendingQueue()) {
              if (internalOpts?.consumeQueuedHead) {
                return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
              }
              const enqueued = this.appendQueuedTurnAtomic(
                fresh.taskId,
                capturedGen,
                queuedTurn,
                now,
                ackCursor,
              );
              if (!enqueued) {
                throw new BridgeError(
                  409,
                  `Bridge task "${fresh.taskId}" was stopped or superseded while enqueueing`,
                  "bridge_task_generation_changed",
                );
              }
              return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "queued" };
            }
            // Original turn finished and task is now idle: fall through to normal capacity-checked admission!
            shouldPreempt = false;
          }
        } else if (!liveActive && !livePreparing) {
          shouldPreempt = false;
        }

        // Only preempt while this task still holds a verified active slot token (ZERO unchecked `claimActiveSlot` fallback)!
        if (shouldPreempt && !this.scheduler.hasActiveSlot(fresh.taskId)) {
          shouldPreempt = false;
        }

        if (shouldPreempt) {
          // Clean preemption: bump gen, atomically ROTATE slot token (keeping caller count invariant
          // so stale G1 `spawnSession` cleanup using the old token is a strict NO-OP),
          // and rotate `activeLoopToken` synchronously BEFORE aborting the old loop.
          assertCapturedGenStillCurrent();
          const nextGen = capturedGen + 1;
          const preemptedTurnNumber = liveActive?.turnNumber;
          const preemptedFromLastTurnSeq = this.daemon.db.transaction(() => {
            const livePreBump = this.getTaskRow(fresh.taskId);
            if (
              !livePreBump ||
              isDetachedTaskRow(livePreBump) ||
              Math.max(1, Number(livePreBump.execution_gen ?? 1)) !== capturedGen
            ) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" generation changed concurrently`,
                "bridge_task_generation_changed",
              );
            }
            const bumpUpd = this.daemon.db.run(
              `UPDATE plexus_bridge_tasks
               SET execution_gen = ?,
                   status = CASE WHEN status = 'running' THEN 'running' ELSE 'queued' END,
                   stalled = 0,
                   updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status != 'cancelled'`,
              nextGen,
              now,
              fresh.taskId,
              capturedGen,
            );
            if (Number(bumpUpd.changes ?? 0) !== 1) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" generation changed concurrently`,
                "bridge_task_generation_changed",
              );
            }
            if (preemptedTurnNumber !== undefined) {
              // Emit explicit atomic `cancelled` boundary for the preempted active turn.
              this.appendExplicitTurnCancelledBoundaryInTx({
                taskId: fresh.taskId,
                sessionId: fresh.sessionId,
                turnNumber: preemptedTurnNumber,
                boundaryId: `tx_preempt_cancel_${fresh.taskId}_${nextGen}_${preemptedTurnNumber}`,
                timestamp: now,
                error: "Preempted by urgent instruction",
              });
            }
            return Number(livePreBump.last_turn_seq ?? 0);
          });
          const preemptSlotToken = this.scheduler.rotateSlotToken(fresh.taskId, fresh.caller);
          if (!preemptSlotToken) {
            throw new BridgeError(
              409,
              `Bridge task "${fresh.taskId}" lost its active slot during preemption`,
              "bridge_task_generation_changed",
            );
          }
          const preemptLoopToken = randomUUID();
          this.activeLoopTokens.set(fresh.taskId, preemptLoopToken);
          this.daemon.invalidateActiveTurnsForSession(fresh.sessionId);
          if (liveActive) {
            liveActive.abortController.abort("preempted");
            if (liveActive.turnTimer) clearTimeout(liveActive.turnTimer);
            if (liveActive.stallTimer) clearTimeout(liveActive.stallTimer);
            if (this.activeRuns.get(fresh.taskId) === liveActive) {
              this.activeRuns.delete(fresh.taskId);
            }
          }
          const endPreemptPreparing = this.beginPreparingTask(fresh.taskId);
          let preemptTransferred = false;
          try {
            await adapter.runtime.cancelSession(fresh.sessionId).catch(() => {});
            const preReadyRow = this.getTaskRow(fresh.taskId);
            if (!preReadyRow || isDetachedTaskRow(preReadyRow) || Math.max(1, Number(preReadyRow.execution_gen ?? 1)) !== nextGen) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" was stopped while preempting`,
                "bridge_task_generation_changed",
              );
            }
            const ready = await this.ensureLocalBridgeRuntimeReady(decodeTaskRow(preReadyRow), adapter, nextGen);
            const postReadyRow = this.getTaskRow(fresh.taskId);
            if (!postReadyRow || isDetachedTaskRow(postReadyRow) || Math.max(1, Number(postReadyRow.execution_gen ?? 1)) !== nextGen) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" was stopped while acquiring runtime`,
                "bridge_task_generation_changed",
              );
            }
            const committedTurnSeq = this.commitLocalTurnAdmittedInTx({
              taskId: fresh.taskId,
              expectedGen: nextGen,
              turn: queuedTurn,
              rawPrompt: rawPromptInput || prompt,
              now,
              ...(internalOpts?.consumeQueuedHead
                ? {
                    consumeQueuedHead: {
                      expectedGen: nextGen,
                      turnId: internalOpts.consumeQueuedHead.turnId,
                      enqueuedAt: internalOpts.consumeQueuedHead.enqueuedAt,
                      prompt: internalOpts.consumeQueuedHead.prompt,
                    },
                  }
                : {}),
              ...(ackCursor ? { ackCursor } : {}),
            });
            this.launchTurnLoop(fresh.taskId, queuedTurn, nextGen, fresh.caller, {
              resumedOrReusedLiveNative: ready.resumedOrReusedLiveNative,
              preCommittedTurnNumber: committedTurnSeq,
              slotToken: preemptSlotToken,
              loopToken: preemptLoopToken,
            });
            endPreemptPreparing({ reconcile: false });
            preemptTransferred = true;
            internalOpts?.onSlotTransferred?.();
            return { task: decodeTaskRow(this.getTaskRow(fresh.taskId)!), delivery: "resumed" };
          } catch (preemptErr) {
            // Settle orphaned post-abort task state (`interrupted` preserving queued B, or `failed`
            // when queue is empty) so tasks NEVER remain permanently stuck in `running`.
            const isSupersededErr =
              preemptErr instanceof BridgeError &&
              (preemptErr.code === "bridge_task_generation_changed" ||
                preemptErr.code === "bridge_task_detached");
            if (!preemptTransferred && !isSupersededErr) {
              const errText = preemptErr instanceof Error ? preemptErr.message : String(preemptErr);
              this.settleFailedLocalPreemption({
                taskId: fresh.taskId,
                sessionId: fresh.sessionId,
                executionGen: nextGen,
                caller: fresh.caller,
                errText,
                ...(preemptedTurnNumber !== undefined ? { preemptedTurnNumber } : {}),
                preemptedFromLastTurnSeq,
              });
            }
            throw preemptErr;
          } finally {
            if (!preemptTransferred) {
              if (this.activeLoopTokens.get(fresh.taskId) === preemptLoopToken) {
                this.activeLoopTokens.delete(fresh.taskId);
              }
              this.releaseActiveSlot(fresh.taskId, preemptSlotToken);
              this.drainPendingSlotQueue();
              endPreemptPreparing({ reconcile: true });
            } else {
              endPreemptPreparing({ reconcile: false });
            }
          }
        }
      }

      // Idle / failed / interrupted / cancelled / waiting -> await retirement, check unified caller-slot
      // admission gate BEFORE bumping `execution_gen` so post-stop resumes perform strictly ONE
      // generation increment (`G -> G+1`) on both immediate and queued paths!
      let updatedRow = assertCapturedGenStillCurrent();
      let updated = decodeTaskRow(updatedRow);
      await this.daemon.awaitSessionRetirement(updated.sessionId);
      updatedRow = assertCapturedGenStillCurrent();
      updated = decodeTaskRow(updatedRow);
      const isCancelledResume = updated.status === "cancelled";
      const targetResumeGen = isCancelledResume ? capturedGen + 1 : capturedGen;
      const localSlot = this.scheduler.reserveOrEnqueue({
        taskId: updated.taskId,
        caller: updated.caller,
        executionGen: targetResumeGen,
        maxActivePerCaller: this.getEffectiveLimits().maxActivePerCaller,
        reservedSlotToken: internalOpts?.reservedSlotToken,
        allowNonQueuedStatus: true,
      });
      if (!localSlot.reserved) {
        let queuedGen = capturedGen;
        if (!internalOpts?.consumeQueuedHead) {
          const bumpedGen = this.appendQueuedTurnAtomic(
            updated.taskId,
            capturedGen,
            queuedTurn,
            now,
            ackCursor,
            isCancelledResume ? { allowCancelledResumeBump: true } : undefined,
          );
          if (bumpedGen === undefined) {
            this.scheduler.deletePendingSlot(updated.taskId);
            throw new BridgeError(
              409,
              `Bridge task "${updated.taskId}" was stopped or superseded while queueing`,
              "bridge_task_generation_changed",
            );
          }
          queuedGen = bumpedGen;
        }
        if (!isCancelledResume) {
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'queued', updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status != 'cancelled'`,
            now,
            updated.taskId,
            queuedGen,
          );
        }
        this.scheduler.setPendingSlot({
          taskId: updated.taskId,
          caller: updated.caller,
          executionGen: queuedGen,
          allowNonQueuedStatus: true,
        });
        return { task: decodeTaskRow(this.getTaskRow(updated.taskId)!), delivery: "queued" };
      }
      let localSlotTransferred = false;
      let activePrepareGen = capturedGen;
      let endIdlePreparing: ((opts?: { reconcile?: boolean }) => void) | undefined;
      try {
        if (isCancelledResume) {
          const bumpRes = this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET execution_gen = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status = 'cancelled'`,
            targetResumeGen,
            Date.now(),
            updated.taskId,
            capturedGen,
          );
          if (Number(bumpRes.changes ?? 0) !== 1) {
            throw new BridgeError(
              409,
              `Bridge task "${updated.taskId}" changed state or generation while resuming`,
              "bridge_task_generation_changed",
            );
          }
          capturedGen = targetResumeGen;
          activePrepareGen = targetResumeGen;
          updatedRow = assertCapturedGenStillCurrent();
          updated = decodeTaskRow(updatedRow);
        }
        endIdlePreparing = this.beginPreparingTask(updated.taskId);
        const ready = await this.ensureLocalBridgeRuntimeReady(updated, adapter, activePrepareGen);
        assertCapturedGenStillCurrent();
        const committedTurnSeq = this.commitLocalTurnAdmittedInTx({
          taskId: updated.taskId,
          expectedGen: activePrepareGen,
          turn: queuedTurn,
          rawPrompt: rawPromptInput || prompt,
          now,
          ...(internalOpts?.consumeQueuedHead
            ? {
                consumeQueuedHead: {
                  expectedGen: activePrepareGen,
                  turnId: internalOpts.consumeQueuedHead.turnId,
                  enqueuedAt: internalOpts.consumeQueuedHead.enqueuedAt,
                  prompt: internalOpts.consumeQueuedHead.prompt,
                },
              }
            : {}),
          ...(ackCursor ? { ackCursor } : {}),
        });
        this.launchTurnLoop(updated.taskId, queuedTurn, activePrepareGen, updated.caller, {
          resumedOrReusedLiveNative: ready.resumedOrReusedLiveNative,
          preCommittedTurnNumber: committedTurnSeq,
          slotToken: localSlot.slotToken,
        });
        endIdlePreparing({ reconcile: false });
        localSlotTransferred = true;
        internalOpts?.onSlotTransferred?.();
        return { task: decodeTaskRow(this.getTaskRow(updated.taskId)!), delivery: "resumed" };
      } finally {
        if (!localSlotTransferred && !localSlot.reused) {
          this.releaseActiveSlot(updated.taskId, localSlot.slotToken);
          this.drainPendingSlotQueue();
        }
        endIdlePreparing?.({ reconcile: !localSlotTransferred });
      }
    });
  }

  /**
   * Acquires or resumes a live runtime for a local Bridge task (`spawned`, `attached_plexus`,
   * or CLI `attached_native`), enforcing generation & non-detached ownership checks INSIDE
   * acquisition strictly BEFORE persisting session records, waiting on in-flight
   * retirements, and refusing unverified live handles after policy changes.
   */
  private async ensureLocalBridgeRuntimeReady(
    updated: BridgeTaskRecord,
    adapter: NonNullable<ReturnType<PlexusDaemon["getAdapterForSession"]>>,
    expectedGen?: number,
  ): Promise<{
    resumedOrReusedLiveNative: boolean;
    ownedInstances: ReadonlySet<string>;
    acquireEpoch?: number;
  }> {
    const checkLiveForGen = (): RawBridgeTaskRow | undefined => {
      if (this.disposed || !this.daemon.db.isOpen) return undefined;
      const row = this.getTaskRow(updated.taskId);
      if (!row || isDetachedTaskRow(row)) return undefined;
      if (expectedGen !== undefined && Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) {
        return undefined;
      }
      return row;
    };

    const { liveStatus } = await this.daemon.probeLiveRuntimeAfterRetirement(
      updated.sessionId,
      adapter,
      (phase) => {
        const row = checkLiveForGen();
        if (!row) {
          throw new BridgeError(
            409,
            phase === "before_status"
              ? `Bridge task "${updated.taskId}" was stopped or detached before runtime acquisition`
              : `Bridge task "${updated.taskId}" was stopped or detached during runtime status check`,
            "bridge_task_generation_changed",
          );
        }
        return row;
      },
    );

    const preRow = checkLiveForGen()!;
    const origin: BridgeTaskOrigin = updated.origin ?? "spawned";
    const storedMeta = this.daemon.sessions.getWithMetadata(updated.sessionId);
    const storedSession = storedMeta?.session;
    const pendingHandoff =
      typeof storedMeta?.metadata.pendingHandoffContext === "string" &&
      storedMeta.metadata.pendingHandoffContext.trim()
        ? storedMeta.metadata.pendingHandoffContext.trim()
        : undefined;

    const authoritativePolicy = resolveAuthoritativeTaskPermissionPolicy(preRow);
    const { permission, permissionPolicy } = resolveBridgePermissions({
      effectiveTier: permissionPolicyToBridgeTier(authoritativePolicy),
      storedPolicy: authoritativePolicy,
    });

    if (liveStatus && liveStatus.status !== "cancelled" && liveStatus.status !== "failed") {
      const currentInst = this.daemon.getSessionRuntimeInstanceId(updated.sessionId);
      const recordedPolicy = currentInst
        ? this.daemon.getSessionRuntimePolicy(updated.sessionId, currentInst)
        : undefined;
      // Never reuse an unverified or policy-mismatched live handle (including `attached_plexus`).
      const canReuse =
        origin === "attached_native" ||
        (recordedPolicy === permissionPolicy && !this.policyChangedSessions.has(updated.sessionId));
      if (canReuse) {
        // Synchronously claim a new acquisition epoch before reusing so stale cancelled G1 cleanup cannot touch it.
        const acquireEpoch = this.daemon.advanceSessionAcquireEpoch(updated.sessionId);
        const cur = new Set<string>();
        if (currentInst) cur.add(currentInst);
        return { resumedOrReusedLiveNative: true, ownedInstances: cur, acquireEpoch };
      }
      await this.daemon.retireSessionRuntimeForPolicyChange(updated.sessionId, updated.harnessId);
      if (!checkLiveForGen()) {
        throw new BridgeError(
          409,
          `Bridge task "${updated.taskId}" was stopped or detached during runtime retirement`,
          "bridge_task_generation_changed",
        );
      }
    }

    const isBridgeSessionStillAuthoritative = (): boolean => {
      const liveRow = checkLiveForGen();
      if (!liveRow) return false;
      if (origin === "attached_plexus") {
        const curSess = this.daemon.sessions.getWithMetadata(updated.sessionId);
        if (!curSess || curSess.mode !== "bridge" || curSess.metadata.bridgeTaskId !== updated.taskId) {
          return false;
        }
      }
      return true;
    };

    const target =
      storedSession?.modelTarget ??
      this.buildModelTarget(updated.harnessId, updated.modelRef, updated.effort);
    const bridgeEnvOverrides = {
      PLEXUS_BRIDGE_TASK_ID: updated.taskId,
      PLEXUS_HOME: this.daemon.paths.homeDir,
    };

    // `attached_native` CLI harness: ONLY resume the authentic native session with `nativeUnrestricted: true`,
    // NEVER spawn a throwaway replacement and NEVER flip `plexusOwnedNativeSession` to true!
    if (origin === "attached_native") {
      const nativeId = updated.nativeSessionId ?? storedSession?.nativeSessionId;
      if (!nativeId || !adapter.runtime.resumeSession) {
        throw new BridgeError(
          422,
          `Attached native session "${updated.taskId}" requires native resume support on harness "${updated.harnessId}"`,
          "attached_native_resume_unsupported",
        );
      }
      let revived: SessionRecord;
      let nativeScope!: import("../../daemon/server.js").SessionAcquisitionScope;
      try {
        revived = await this.daemon.withSessionAcquisitionScope(
          updated.sessionId,
          isBridgeSessionStillAuthoritative,
          async (scope) => {
            nativeScope = scope;
            return adapter.runtime.resumeSession!({
              sessionId: updated.sessionId,
              nativeSessionId: nativeId,
              cwd: updated.cwd,
              modelTarget: target,
              permission,
              permissionPolicy,
              nativeUnrestricted: true,
              ...(storedSession?.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
              ...(storedSession?.role ? { role: storedSession.role } : {}),
              envOverrides: bridgeEnvOverrides,
            });
          },
        );
      } catch (resumeErr) {
        if ((resumeErr as { code?: string })?.code === "runtime_instance_rejected") {
          throw new BridgeError(
            409,
            resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
            "native_session_already_bound",
          );
        }
        const classified = classifyRuntimeError(resumeErr);
        if (classified.kind === "session_not_found") {
          throw new BridgeError(
            404,
            `Attached native session "${updated.harnessId}:${nativeId}" was not found or no longer exists`,
            "session_not_found",
          );
        }
        throw resumeErr;
      }
      // Transactionally re-verify generation & non-detached ownership BEFORE persisting mirror!
      const committed = this.daemon.db.transaction(() => {
        if (!isBridgeSessionStillAuthoritative()) return false;
        this.daemon.sessions.upsert(
          {
            ...revived,
            nativeSessionId: nativeId,
            bridgeTaskId: updated.taskId,
          },
          {
            mode: "bridge",
            scopeId: `bridge:${updated.taskId}`,
            metadata: buildBridgeSessionMetadata({
              taskId: updated.taskId,
              caller: updated.caller,
              tier: permissionPolicyToBridgeTier(permissionPolicy),
              permissionPolicy,
              origin: "attached_native",
              plexusOwnedNativeSession: false,
              prevMeta: storedMeta?.metadata,
            }),
          },
        );
        return true;
      });
      if (!committed) {
        await this.daemon.retireSessionRuntimeIfInstanceOwned(
          updated.sessionId,
          adapter,
          nativeScope.boundInstanceIds,
          nativeScope.acquireEpoch,
        );
        throw new BridgeError(
          409,
          `Bridge task "${updated.taskId}" was stopped or detached while resuming native session`,
          "bridge_task_generation_changed",
        );
      }
      return {
        resumedOrReusedLiveNative: true,
        ownedInstances: nativeScope.boundInstanceIds,
        acquireEpoch: nativeScope.acquireEpoch,
      };
    }

    let revived: SessionRecord | undefined;
    let resumedNative = false;
    const ownedInstances = new Set<string>();
    let lastAcquireEpoch: number | undefined;
    if (storedSession?.nativeSessionId && adapter.runtime.resumeSession) {
      try {
        revived = await this.daemon.withSessionAcquisitionScope(
          updated.sessionId,
          isBridgeSessionStillAuthoritative,
          async (scope) => {
            lastAcquireEpoch = scope.acquireEpoch;
            try {
              return await adapter.runtime.resumeSession!({
                sessionId: updated.sessionId,
                nativeSessionId: storedSession.nativeSessionId!,
                cwd: updated.cwd,
                modelTarget: target,
                permission,
                permissionPolicy,
                ...(storedSession.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
                ...(storedSession.role ? { role: storedSession.role } : {}),
                envOverrides: bridgeEnvOverrides,
              });
            } finally {
              for (const id of scope.boundInstanceIds) ownedInstances.add(id);
            }
          },
        );
        resumedNative = true;
      } catch (resumeErr) {
        const classified = classifyRuntimeError(resumeErr);
        if (!pendingHandoff && classified.kind !== "session_not_found") {
          throw resumeErr;
        }
        if (
          classified.kind === "session_not_found" &&
          origin === "spawned" &&
          isBridgeSessionStillAuthoritative()
        ) {
          this.daemon.sessions.clearNativeSession(updated.sessionId);
        }
        revived = undefined;
      }
    }
    if (!revived) {
      const taskRow = checkLiveForGen();
      if (!taskRow || !isBridgeSessionStillAuthoritative()) {
        throw new BridgeError(
          409,
          `Bridge task "${updated.taskId}" was stopped or detached before spawn`,
          "bridge_task_generation_changed",
        );
      }
      // Promote any `handoffFallbackOnly` pending handoff into mandatory delivery strictly BEFORE
      // spawning fresh replacement `N1` so a zero-output auth failure on `N1` cannot suppress `H`!
      if (pendingHandoff && storedMeta?.metadata.handoffFallbackOnly === true) {
        const preGen =
          typeof storedMeta.metadata.pendingHandoffGeneration === "number" &&
          Number.isFinite(storedMeta.metadata.pendingHandoffGeneration)
            ? Math.floor(storedMeta.metadata.pendingHandoffGeneration)
            : undefined;
        this.daemon.sessions.promotePendingHandoffRequiredAtomic(updated.sessionId, preGen);
      }
      revived = await this.daemon.withSessionAcquisitionScope(
        updated.sessionId,
        isBridgeSessionStillAuthoritative,
        async (scope) => {
          lastAcquireEpoch = scope.acquireEpoch;
          try {
            return await adapter.runtime.spawnSession({
              sessionId: updated.sessionId,
              cwd: updated.cwd,
              modelTarget: target,
              permission,
              permissionPolicy,
              ...(taskRow.system_prompt ? { systemPrompt: taskRow.system_prompt } : {}),
              ...(storedSession?.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
              ...(storedSession?.role ? { role: storedSession.role } : {}),
              envOverrides: bridgeEnvOverrides,
            });
          } finally {
            for (const id of scope.boundInstanceIds) ownedInstances.add(id);
          }
        },
      );
    }
    // Transactionally re-verify generation & non-detached ownership BEFORE persisting session!
    const committed = this.daemon.db.transaction(() => {
      if (!isBridgeSessionStillAuthoritative()) return false;
      this.daemon.sessions.upsert(
        {
          ...revived!,
          workspaceMode: updated.worktreePath ? "share" : revived!.workspaceMode,
          ...(updated.worktreePath ? { workspacePath: updated.worktreePath } : {}),
          ...(storedSession?.parentSessionId ? { parentSessionId: storedSession.parentSessionId } : {}),
          bridgeTaskId: updated.taskId,
        },
        {
          mode: "bridge",
          scopeId: `bridge:${updated.taskId}`,
          metadata: buildBridgeSessionMetadata({
            taskId: updated.taskId,
            caller: updated.caller,
            tier: permissionPolicyToBridgeTier(permissionPolicy),
            permissionPolicy,
            origin,
            prevMeta: storedMeta?.metadata,
            worktreePath: updated.worktreePath,
            repoRoot: updated.repoRoot,
            baseCommit: updated.baseCommit,
          }),
        },
      );
      return true;
    });
    if (!committed) {
      await this.daemon.retireSessionRuntimeIfInstanceOwned(
        updated.sessionId,
        adapter,
        ownedInstances,
        lastAcquireEpoch,
      );
      throw new BridgeError(
        409,
        `Bridge task "${updated.taskId}" was stopped or detached while acquiring runtime`,
        "bridge_task_generation_changed",
      );
    }
    this.recordRuntimePolicy(updated.sessionId, permissionPolicy);
    return { resumedOrReusedLiveNative: resumedNative, ownedInstances, acquireEpoch: lastAcquireEpoch };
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
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeForkResult> {
    const input = BridgeForkRequestSchema.parse(rawInput ?? {});
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    const source = this.resolveTask(taskRef, parsedCaller.raw, requestCtx);
    if (!source) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(source.taskId, requestCtx);
    this.assertTaskNotDetached(this.getTaskRow(source.taskId), source.taskId);
    if (input.permissionPolicy && input.tier && permissionPolicyToBridgeTier(input.permissionPolicy) !== input.tier) {
      throw new BridgeError(
        400,
        `Conflicting tier "${input.tier}" and permissionPolicy "${input.permissionPolicy}"`,
      );
    }

    const restrictedCaller = this.isRestrictedCaller(requestCtx);
    if (restrictedCaller) {
      if (input.ownerHost !== undefined || input.ownerSessionId?.trim()) {
        throw new BridgeError(
          403,
          "Scoped or nested bridge callers cannot override fork ownerHost or ownerSessionId",
        );
      }
      if (!parsedCaller.taskId) {
        throw new BridgeError(
          403,
          `Scoped caller "${requestCtx?.authenticatedSessionId ?? "scoped"}" is not authorized to fork bridge tasks`,
        );
      }
    }

    const sourceRow = this.getTaskRow(source.taskId)!;
    const sourcePolicy = resolveAuthoritativeTaskPermissionPolicy(sourceRow);
    const authTaskRow = parsedCaller.taskId ? this.getTaskRow(parsedCaller.taskId) : undefined;
    const authTaskPolicy = authTaskRow ? resolveAuthoritativeTaskPermissionPolicy(authTaskRow) : undefined;
    const authTaskGen = authTaskRow ? Math.max(1, Number(authTaskRow.execution_gen ?? 1)) : undefined;
    const sourceParentRow = source.parentTaskId ? this.getTaskRow(source.parentTaskId) : undefined;
    const sourceParentPolicy = sourceParentRow
      ? resolveAuthoritativeTaskPermissionPolicy(sourceParentRow)
      : undefined;
    const sourceParentGen = sourceParentRow
      ? Math.max(1, Number(sourceParentRow.execution_gen ?? 1))
      : undefined;

    if (parsedCaller.taskId && !authTaskRow) {
      throw new BridgeError(404, `Authenticated bridge task "${parsedCaller.taskId}" not found`);
    }

    // Derive authoritative fork lineage, principal, parent, and depth:
    // - Scoped/nested task caller ALWAYS owns the fork as its child (`parent_task_id = authTask.task_id`,
    //   `depth = authTask.depth + 1`, `caller = "task:<authTask.task_id>"`, ZERO external ownerHost/ownerSessionId!).
    // - Top-level caller preserves source's lineage; if source is nested, reject external owner overrides.
    const forkParentTaskId: string | undefined = authTaskRow
      ? authTaskRow.task_id
      : source.parentTaskId;
    const forkDepth: number = authTaskRow ? authTaskRow.depth + 1 : source.depth;
    if (forkDepth > this.maxDepth) {
      throw new BridgeError(
        403,
        `Bridge fork nesting depth ${forkDepth} exceeds maximum allowed depth (${this.maxDepth})`,
      );
    }
    if (!restrictedCaller && forkParentTaskId && (input.ownerHost !== undefined || input.ownerSessionId?.trim())) {
      throw new BridgeError(
        400,
        "Cannot assign external ownerHost or ownerSessionId to a nested bridge fork",
      );
    }
    const caller = authTaskRow ? `task:${authTaskRow.task_id}` : source.caller;

    const strictestParentPolicy: PermissionPolicy | undefined =
      authTaskPolicy && sourceParentPolicy
        ? clampPermissionPolicy(authTaskPolicy, sourceParentPolicy)
        : (authTaskPolicy ?? sourceParentPolicy);

    const requestedTier: BridgePermissionTier =
      (input.permissionPolicy ? permissionPolicyToBridgeTier(input.permissionPolicy) : undefined) ??
      input.tier ??
      source.tier;

    // INV-2: Enforce monotonic tier & exact PermissionPolicy ceiling against BOTH authenticated calling task AND source parent task.
    if (authTaskRow && authTaskPolicy) {
      if (!canDelegateBridgeTier(authTaskRow.tier, requestedTier)) {
        throw new BridgeError(
          403,
          `Permission escalation denied: "${authTaskRow.tier}" task "${authTaskRow.task_id}" cannot fork "${requestedTier}" task`,
        );
      }
      if (input.permissionPolicy && !canDelegatePermissionPolicy(authTaskPolicy, input.permissionPolicy)) {
        throw new BridgeError(
          403,
          `Permission escalation denied: "${authTaskPolicy}" task "${authTaskRow.task_id}" cannot fork "${input.permissionPolicy}" task`,
        );
      }
    }
    if (sourceParentRow && sourceParentPolicy) {
      if (!canDelegateBridgeTier(sourceParentRow.tier, requestedTier)) {
        throw new BridgeError(
          403,
          `Permission escalation denied: "${sourceParentRow.tier}" parent cannot fork "${requestedTier}" task`,
        );
      }
      if (input.permissionPolicy && !canDelegatePermissionPolicy(sourceParentPolicy, input.permissionPolicy)) {
        throw new BridgeError(
          403,
          `Permission escalation denied: "${sourceParentPolicy}" parent cannot fork "${input.permissionPolicy}" task`,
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
    const { permission, permissionPolicy, effectiveTier } = resolveBridgePermissions({
      effectiveTier: requestedTier,
      explicitTier: input.tier,
      explicitPolicy: input.permissionPolicy,
      parentPolicy: strictestParentPolicy,
      storedPolicy: sourcePolicy,
    });
    if (strictestParentPolicy && !canDelegatePermissionPolicy(strictestParentPolicy, permissionPolicy)) {
      throw new BridgeError(
        403,
        `Permission escalation denied: ceiling "${strictestParentPolicy}" cannot fork "${permissionPolicy}" task`,
      );
    }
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
    const copiedMaxTurn = copiedEntries.reduce(
      (max, e) => (typeof e.turnIndex === "number" ? Math.max(max, e.turnIndex) : max),
      0,
    );
    const initialTurnsCompleted =
      input.upToTurn !== undefined
        ? Math.min(source.turnsCompleted, input.upToTurn + 1)
        : source.turnsCompleted;
    const initialLastTurnSeq = Math.max(initialTurnsCompleted, copiedMaxTurn);
    const forkOwnerHost = forkParentTaskId
      ? undefined
      : (normalizeOwnerHostKind(input.ownerHost) ?? source.ownerHost);
    const forkOwnerSessionId = forkParentTaskId
      ? undefined
      : (input.ownerSessionId?.trim() || source.ownerSessionId);
    const forkReport = input.report ?? source.reportOnTurnEnd ?? true;
    const forkLinkedParentSessionId = forkParentTaskId
      ? (this.getActiveTaskSessionId(forkParentTaskId) ?? `sess_${forkParentTaskId}`)
      : forkOwnerHost === "plexus" && forkOwnerSessionId && this.daemon.sessions.get(forkOwnerSessionId)
        ? forkOwnerSessionId
        : undefined;
    const initialForkTurn: QueuedBridgeTurn | undefined = input.prompt?.trim()
      ? {
          turnId: `qt_${randomUUID()}`,
          prompt: input.prompt.trim(),
          report: forkReport,
          timeoutMs,
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          enqueuedAt: now,
          source: "spawn",
        }
      : undefined;

    const sessionRecord: SessionRecord = {
      ...(forkedRuntimeRecord ?? {
        sessionId: newSessionId,
        harnessId: targetHarnessId,
        runtimeTier: adapter.runtime.tier,
        modelTarget,
        cwd: effectiveCwd,
        workspaceMode: worktreePath ? "share" : "inherit",
        status: "idle" as const,
        ...(forkLinkedParentSessionId ? { parentSessionId: forkLinkedParentSessionId } : {}),
        role: displayRole,
        createdAt: now,
        updatedAt: now,
      }),
      workspaceMode: worktreePath ? "share" : "inherit",
      ...(worktreePath ? { workspacePath: worktreePath } : {}),
      ...(forkLinkedParentSessionId ? { parentSessionId: forkLinkedParentSessionId } : {}),
      bridgeTaskId: newTaskId,
    };

    try {
      this.daemon.db.transaction(() => {
        // Transactional parent re-validation for fork.
        if (authTaskRow) {
          const liveAuth = this.getTaskRow(authTaskRow.task_id);
          if (!liveAuth || liveAuth.status === "cancelled" || liveAuth.status === "failed") {
            throw new BridgeError(409, `Authenticated task "${authTaskRow.task_id}" is no longer active for fork`);
          }
          const liveAuthGen = Math.max(1, Number(liveAuth.execution_gen ?? 1));
          if (authTaskGen !== undefined && liveAuthGen !== authTaskGen) {
            throw new BridgeError(409, `Authenticated task "${authTaskRow.task_id}" changed execution generation concurrently`);
          }
          const liveAuthPolicy = resolveAuthoritativeTaskPermissionPolicy(liveAuth);
          if (!canDelegatePermissionPolicy(liveAuthPolicy, permissionPolicy)) {
            throw new BridgeError(403, `Permission escalation denied: caller policy "${liveAuthPolicy}" cannot delegate "${permissionPolicy}"`);
          }
        }
        if (sourceParentRow) {
          const liveParent = this.getTaskRow(sourceParentRow.task_id);
          if (!liveParent || liveParent.status === "cancelled" || liveParent.status === "failed") {
            throw new BridgeError(409, `Parent task "${sourceParentRow.task_id}" is no longer active for fork`);
          }
          const liveParentGen = Math.max(1, Number(liveParent.execution_gen ?? 1));
          if (sourceParentGen !== undefined && liveParentGen !== sourceParentGen) {
            throw new BridgeError(409, `Parent task "${sourceParentRow.task_id}" changed execution generation concurrently`);
          }
          const liveParentPolicy = resolveAuthoritativeTaskPermissionPolicy(liveParent);
          if (!canDelegatePermissionPolicy(liveParentPolicy, permissionPolicy)) {
            throw new BridgeError(403, `Permission escalation denied: parent policy "${liveParentPolicy}" cannot delegate "${permissionPolicy}"`);
          }
        }
        this.daemon.db.run(
          `INSERT INTO plexus_bridge_tasks (
            task_id, session_id, name, caller, owner_host, owner_session_id, parent_task_id, depth,
            origin, harness_id, model_ref, effort, tier, permission_policy, report_on_turn_end,
            execution_gen, last_turn_seq, cwd, workspace_mode, worktree_path, repo_root, base_commit,
            workspace_status, status, stalled, turns_completed, queued_json, timeout_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'spawned', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          newTaskId,
          newSessionId,
          input.name ?? null,
          caller,
          forkOwnerHost ?? null,
          forkOwnerSessionId ?? null,
          forkParentTaskId ?? null,
          forkDepth,
          targetHarnessId,
          targetModelRef ?? null,
          targetEffort ?? null,
          effectiveTier,
          permissionPolicy,
          forkReport ? 1 : 0,
          initialLastTurnSeq,
          effectiveCwd,
          workspaceMode,
          worktreePath ?? null,
          repoRoot ?? null,
          baseCommit ?? null,
          workspaceStatus ?? null,
          initialStatus,
          initialTurnsCompleted,
          JSON.stringify(initialForkTurn ? [initialForkTurn] : []),
          timeoutMs,
          now,
          now,
        );
        this.daemon.sessions.upsert(sessionRecord, {
          mode: "bridge",
          scopeId: `bridge:${newTaskId}`,
          metadata: buildBridgeSessionMetadata({
            taskId: newTaskId,
            caller,
            tier: effectiveTier,
            permissionPolicy,
            origin: "spawned",
            worktreePath,
            repoRoot,
            baseCommit,
            extra: {
              branchedFromSessionId: source.sessionId,
              forkedFromTaskId: source.taskId,
              forkMode,
            },
          }),
        });
        if (pendingHandoffContext) {
          this.daemon.sessions.setPendingHandoffAtomic(newSessionId, {
            context: pendingHandoffContext,
            fallbackOnly: forkMode === "native",
            updatedAt: now,
          });
        }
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

    if (initialForkTurn) {
      if (forkMode === "handoff" && !forkedRuntimeRecord) {
        // Route handoff-mode fork through the exact shared preparation, acquisition-scope,
        // slot-queue, and generation-fenced failure pipeline as initial `spawn`!
        await this.acquireAndLaunchInitialSpawnedTurn({
          taskId: newTaskId,
          sessionId: newSessionId,
          caller,
          adapter,
          cwd: effectiveCwd,
          modelTarget,
          permission,
          permissionPolicy,
          effectiveTier,
          ...(forkLinkedParentSessionId ? { parentSessionId: forkLinkedParentSessionId } : {}),
          role: displayRole,
          ...(worktreePath ? { worktreePath } : {}),
          ...(repoRoot ? { repoRoot } : {}),
          ...(baseCommit ? { baseCommit } : {}),
          extraSessionMetadata: {
            branchedFromSessionId: source.sessionId,
            forkedFromTaskId: source.taskId,
            forkMode,
          },
        });
      } else {
        this.recordRuntimePolicy(newSessionId, permissionPolicy);
        const forkReservation = this.scheduler.reserveOrEnqueue({
          taskId: newTaskId,
          caller,
          executionGen: 1,
          maxActivePerCaller: limits.maxActivePerCaller,
        });
        if (forkReservation.reserved) {
          const peekedForkHead = this.peekNextQueuedTurn(newTaskId, 1);
          const headForkTurn = peekedForkHead ?? initialForkTurn;
          let committedTurnSeq: number | undefined;
          let forkAdmissionErr: unknown;
          try {
            committedTurnSeq = this.commitLocalTurnAdmittedInTx({
              taskId: newTaskId,
              expectedGen: 1,
              turn: headForkTurn,
              rawPrompt: headForkTurn.prompt,
              now: Date.now(),
              ...(peekedForkHead
                ? {
                    consumeQueuedHead: {
                      expectedGen: 1,
                      turnId: headForkTurn.turnId,
                      enqueuedAt: headForkTurn.enqueuedAt,
                      prompt: headForkTurn.prompt,
                    },
                  }
                : {}),
            });
          } catch (err) {
            forkAdmissionErr = err;
            committedTurnSeq = undefined;
          }
          if (committedTurnSeq !== undefined) {
            this.clearDurableQueueRetry(newTaskId, 1);
            this.launchTurnLoop(newTaskId, headForkTurn, 1, caller, {
              resumedOrReusedLiveNative: forkMode === "native",
              preCommittedTurnNumber: committedTurnSeq,
              slotToken: forkReservation.slotToken,
            });
          } else {
            this.releaseActiveSlot(newTaskId, forkReservation.slotToken);
            const benignRace =
              forkAdmissionErr instanceof BridgeError &&
              (forkAdmissionErr.code === "queued_turn_already_claimed" ||
                forkAdmissionErr.code === "bridge_task_generation_changed" ||
                forkAdmissionErr.code === "bridge_task_detached");
            if (!benignRace) {
              // Preserve the durable queued fork head and schedule a bound retry obligation.
              this.scheduleDurableQueuedTurnRetry(newTaskId, 1, headForkTurn.turnId ?? "", 150);
            }
            this.drainPendingSlotQueue();
          }
        }
      }
    } else if (forkMode === "native" && forkedRuntimeRecord) {
      this.recordRuntimePolicy(newSessionId, permissionPolicy);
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
  async wake(
    taskRef: string,
    rawInput: unknown = {},
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeWakeResult> {
    const input = BridgeWakeRequestSchema.parse(rawInput ?? {});
    const caller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx).raw;
    const task = this.resolveTask(taskRef, caller, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(task.taskId, requestCtx);
    this.assertTaskNotDetached(this.getTaskRow(task.taskId), task.taskId);

    if (this.scheduler.hasPendingSlot(task.taskId)) {
      this.drainPendingSlotQueue();
      if (input.prompt?.trim()) {
        const res = await this.send(
          task.taskId,
          {
            prompt: input.prompt.trim(),
            caller,
            ...(input.report !== undefined ? { report: input.report } : {}),
            ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
            ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          },
          requestCtx,
        );
        return { task: res.task, woke: true, delivery: res.delivery };
      }
      return {
        task: decodeTaskRow(this.getTaskRow(task.taskId)!),
        woke: true,
        delivery: "already_queued",
      };
    }

    if (this.activeRuns.has(task.taskId) || this.externalDispatches.getActiveDispatchForTask(task.taskId)) {
      if (input.prompt?.trim()) {
        const res = await this.send(
          task.taskId,
          {
            prompt: input.prompt.trim(),
            caller,
            ...(input.report !== undefined ? { report: input.report } : {}),
            ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
            ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          },
          requestCtx,
        );
        return { task: res.task, woke: true, delivery: res.delivery };
      }
      return {
        task: decodeTaskRow(this.getTaskRow(task.taskId)!),
        woke: true,
        delivery: "already_running",
      };
    }

    const row = this.getTaskRow(task.taskId)!;
    const expectedGen = Math.max(1, Number(row.execution_gen ?? 1));
    const explicitPrompt = input.prompt?.trim();
    // Non-destructively peek queued head turn; only consume it inside `send()`'s atomic admission
    // transaction so transient admission failures NEVER discard acknowledged turns!
    let poppedTurn: QueuedBridgeTurn | undefined;
    if (!explicitPrompt) {
      poppedTurn = this.peekNextQueuedTurn(task.taskId, expectedGen);
      // Flush ANY persisted/in-memory preemption failure, initial spawn failure, or permanent
      // external rejection BEFORE manual wake can re-dispatch the head.
      if (this.tryFlushPendingSettlementsForTask(task.taskId, expectedGen, poppedTurn) !== "none") {
        return {
          task: decodeTaskRow(this.getTaskRow(task.taskId)!),
          woke: false,
          delivery: "already_claimed",
        };
      }
    }

    // Preserve the COMPLETE queued multimodal turn (`images`, `files`, `persistedImages`,
    // `persistedFiles`, `skills`, and attachment-only empty prompts)!
    const hasPoppedAttachments = Boolean(
      poppedTurn &&
        ((poppedTurn.images && poppedTurn.images.length > 0) ||
          (poppedTurn.files && poppedTurn.files.length > 0)),
    );
    const wakePrompt =
      explicitPrompt ||
      (poppedTurn?.prompt?.trim()
        ? poppedTurn.prompt
        : hasPoppedAttachments
          ? poppedTurn!.prompt
          : "Resume your assigned task and report your current progress or findings.");

    const mergedPreStagedTurn: QueuedBridgeTurn | undefined =
      !explicitPrompt && poppedTurn
        ? {
            ...poppedTurn,
            prompt: wakePrompt,
            report:
              input.report !== undefined
                ? input.report
                : poppedTurn.report ?? true,
            ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
            ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          }
        : undefined;

    let res: { task: BridgeTaskRecord; delivery: "steered" | "queued" | "resumed" | "tier_updated" };
    try {
      res = await this.send(
        task.taskId,
        {
          prompt: wakePrompt,
          caller,
          ...(input.report !== undefined
            ? { report: input.report }
            : poppedTurn?.report !== undefined
              ? { report: poppedTurn.report }
              : {}),
          ...(input.replyDelivery ?? poppedTurn?.replyDelivery
            ? { replyDelivery: input.replyDelivery ?? poppedTurn?.replyDelivery }
            : {}),
          ...(input.maxInlineChars ?? poppedTurn?.maxInlineChars
            ? { maxInlineChars: input.maxInlineChars ?? poppedTurn?.maxInlineChars }
            : {}),
          ...(input.timeoutMs ?? poppedTurn?.timeoutMs
            ? { timeoutMs: input.timeoutMs ?? poppedTurn?.timeoutMs }
            : {}),
        },
        requestCtx,
        mergedPreStagedTurn
          ? {
              preStagedTurn: mergedPreStagedTurn,
              consumeQueuedHead: {
                expectedGen,
                turnId: poppedTurn!.turnId,
                enqueuedAt: poppedTurn!.enqueuedAt,
                prompt: poppedTurn!.prompt,
              },
            }
          : undefined,
      );
    } catch (wakeErr) {
      if (wakeErr instanceof BridgeError && wakeErr.code === "queued_turn_already_claimed") {
        this.reconcileDurableQueueRetry(task.taskId, expectedGen);
        return {
          task: decodeTaskRow(this.getTaskRow(task.taskId)!),
          woke: false,
          delivery: "already_claimed",
        };
      }
      throw wakeErr;
    }
    void this.drainPendingInternalParentDeliveries(task.taskId);
    return { task: res.task, woke: true, delivery: res.delivery };
  }

  private launchTurnLoop(
    taskId: string,
    initialTurn: QueuedBridgeTurn,
    expectedGen: number,
    caller: string,
    opts: {
      resumedOrReusedLiveNative?: boolean;
      preCommittedTurnNumber?: number;
      slotToken: string;
      loopToken?: string;
    },
  ): void {
    const loopToken = opts.loopToken ?? randomUUID();
    const slotToken = opts.slotToken;
    this.activeLoopTokens.set(taskId, loopToken);
    const loop = this.executeTurnLoop(taskId, initialTurn, expectedGen, loopToken, opts).finally(() => {
      this.activeLoops.delete(loop);
      if (this.activeLoopTokens.get(taskId) === loopToken) {
        this.activeLoopTokens.delete(taskId);
        this.releaseActiveSlot(taskId, slotToken);
      }
      this.drainPendingSlotQueue();
    });
    this.activeLoops.add(loop);
  }

  private drainPendingSlotQueue(): void {
    if (this.disposed || !this.daemon.db.isOpen || this.scheduler.pendingSlotCount === 0) return;
    const { maxActivePerCaller } = this.getEffectiveLimits();
    for (const [taskId, slot] of this.scheduler.snapshotPendingSlots()) {
      if (maxActivePerCaller > 0 && this.countActiveSlotsForCaller(slot.caller) >= maxActivePerCaller) {
        continue;
      }
      this.scheduler.deletePendingSlot(taskId);
      const loopToken = randomUUID();
      const slotToken = this.claimActiveSlot(taskId, slot.caller);
      this.activeLoopTokens.set(taskId, loopToken);
      let keepSlotActive = false;
      const loop = this.startQueuedSlot(slot, loopToken, slotToken, () => {
        keepSlotActive = true;
      })
        .catch(() => {
          // Never leak unhandled rejections from delayed-slot execution.
        })
        .finally(() => {
          this.activeLoops.delete(loop);
          if (this.activeLoopTokens.get(taskId) === loopToken) {
            this.activeLoopTokens.delete(taskId);
            if (!keepSlotActive) {
              this.releaseActiveSlot(taskId, slotToken);
            }
          }
          this.drainPendingSlotQueue();
        });
      this.activeLoops.add(loop);
    }
  }

  private async startQueuedSlot(
    slot: PendingBridgeSlot,
    loopToken: string,
    slotToken?: string,
    markKeepSlotActive?: () => void,
  ): Promise<void> {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const row = this.getTaskRow(slot.taskId);
    if (!row || isDetachedTaskRow(row)) return;
    if (slot.allowNonQueuedStatus ? row.status === "cancelled" : row.status !== "queued") return;
    if (Math.max(1, Number(row.execution_gen ?? 1)) !== slot.executionGen) return;
    const task = decodeTaskRow(row);
    // Flush ANY pending failure/rejection settlement BEFORE external or local admission.
    const slotHeadTurn = this.peekNextQueuedTurn(slot.taskId, slot.executionGen);
    if (this.tryFlushPendingSettlementsForTask(slot.taskId, slot.executionGen, slotHeadTurn) !== "none") {
      return;
    }
    // Support external `attached_native` queued retries/fallbacks under `maxActivePerCaller`.
    const isExtTask =
      slot.allowExternal ||
      ((task.origin ?? "spawned") === "attached_native" &&
        isExternalHostBridgeHarness(task.nativeHarnessId ?? task.harnessId));
    if (isExtTask) {
      const firstTurn = slotHeadTurn;
      if (!firstTurn) return;
      try {
        await this.dispatchAttachedNativeTurn(slot.taskId, firstTurn, slot.executionGen, {
          ...(slotToken ? { slotToken } : {}),
          consumeQueuedHead: {
            turnId: firstTurn.turnId,
            enqueuedAt: firstTurn.enqueuedAt,
            prompt: firstTurn.prompt,
          },
        });
        markKeepSlotActive?.();
        this.reconcileDurableQueueRetry(slot.taskId, slot.executionGen);
      } catch (err) {
        this.handleExternalQueuedTurnDispatchError({
          taskId: slot.taskId,
          executionGen: slot.executionGen,
          queuedHead: firstTurn,
          err,
          retryDelayMs: 150,
        });
      }
      return;
    }
    const endSlotPreparing = this.beginPreparingTask(slot.taskId);
    try {
      const adapter = this.daemon.getAdapter(task.harnessId);
      let adapterAvailable = false;
      let availabilityErr: unknown;
      if (adapter) {
        try {
          adapterAvailable = await adapter.runtime.isAvailable();
        } catch (err) {
          availabilityErr = err;
          adapterAvailable = false;
        }
      }
      const postAvailRow = this.getTaskRow(slot.taskId);
      if (
        !postAvailRow ||
        isDetachedTaskRow(postAvailRow) ||
        (slot.allowNonQueuedStatus ? postAvailRow.status === "cancelled" : postAvailRow.status !== "queued") ||
        Math.max(1, Number(postAvailRow.execution_gen ?? 1)) !== slot.executionGen
      ) {
        return;
      }
      if (!adapter || !adapterAvailable) {
        const peekedTurn = this.peekNextQueuedTurn(slot.taskId, slot.executionGen);
        const isRecoverableDurableHead = Boolean(
          peekedTurn &&
            (peekedTurn.turnId?.startsWith("reply:") ||
              (slot.allowNonQueuedStatus && peekedTurn.source !== "spawn")),
        );
        if (isRecoverableDurableHead) {
          // Keep durable reply/retry obligation intact across slot-wait unavailability or rejected probes.
          this.scheduleDurableQueuedTurnRetry(
            slot.taskId,
            slot.executionGen,
            peekedTurn?.turnId,
            150,
          );
          return;
        }
        const errText = availabilityErr
          ? availabilityErr instanceof Error
            ? availabilityErr.message
            : String(availabilityErr)
          : `Harness "${task.harnessId}" is not registered or unavailable`;
        try {
          const markedFailed = this.commitInitialSpawnFailureInTx({
            taskId: slot.taskId,
            sessionId: task.sessionId,
            expectedGen: slot.executionGen,
            caller: task.caller,
            errText,
            summary: errText.slice(0, 180),
            expectedTurnsCompleted: task.turnsCompleted,
          });
          this.scheduler.clearPendingInitialFailure(slot.taskId, slot.executionGen);
          if (markedFailed) this.notifyWaiters(task.caller);
        } catch {
          // Persist pending initial-failure settlement across SQLite rollback AND restart.
          this.recordPendingInitialFailureBoth({
            taskId: slot.taskId,
            sessionId: task.sessionId,
            executionGen: slot.executionGen,
            caller: task.caller,
            errText,
            summary: errText.slice(0, 180),
            expectedTurnsCompleted: task.turnsCompleted,
          });
          this.scheduleDurableQueuedTurnRetry(slot.taskId, slot.executionGen, peekedTurn?.turnId, 150);
        }
        return;
      }

      let resumedOrReusedLiveNative = false;
      try {
        const ready = await this.ensureLocalBridgeRuntimeReady(task, adapter, slot.executionGen);
        resumedOrReusedLiveNative = ready.resumedOrReusedLiveNative;
        if (this.disposed || !this.daemon.db.isOpen) {
          await this.daemon.retireSessionRuntimeIfInstanceOwned(
            task.sessionId,
            adapter,
            ready.ownedInstances,
            ready.acquireEpoch,
          );
          return;
        }
        const postSpawnRow = this.getTaskRow(slot.taskId);
        if (
          !postSpawnRow ||
          isDetachedTaskRow(postSpawnRow) ||
          (slot.allowNonQueuedStatus ? postSpawnRow.status === "cancelled" : postSpawnRow.status !== "queued") ||
          Math.max(1, Number(postSpawnRow.execution_gen ?? 1)) !== slot.executionGen
        ) {
          await this.daemon.retireSessionRuntimeIfInstanceOwned(
            task.sessionId,
            adapter,
            ready.ownedInstances,
            ready.acquireEpoch,
          );
          return;
        }
      } catch (err) {
        if (this.disposed || !this.daemon.db.isOpen) return;
        if (
          err instanceof BridgeError &&
          (err.code === "bridge_task_generation_changed" || err.code === "bridge_task_detached")
        ) {
          return;
        }
        const peekedTurn = this.peekNextQueuedTurn(slot.taskId, slot.executionGen);
        const terminalRaceOrMissing =
          err instanceof BridgeError &&
          (err.code === "bridge_task_generation_changed" ||
            err.code === "bridge_task_detached" ||
            err.code === "session_not_found" ||
            err.code === "native_session_already_bound");
        const isRecoverableDurableHead = Boolean(
          !terminalRaceOrMissing &&
            peekedTurn &&
            (peekedTurn.turnId?.startsWith("reply:") ||
              (slot.allowNonQueuedStatus && peekedTurn.source !== "spawn")),
        );
        if (isRecoverableDurableHead) {
          this.scheduleDurableQueuedTurnRetry(
            slot.taskId,
            slot.executionGen,
            peekedTurn?.turnId,
            150,
          );
          return;
        }
        const errText = err instanceof Error ? err.message : String(err);
        try {
          const markedFailed = this.commitInitialSpawnFailureInTx({
            taskId: slot.taskId,
            sessionId: task.sessionId,
            expectedGen: slot.executionGen,
            caller: task.caller,
            errText,
            expectedTurnsCompleted: task.turnsCompleted,
          });
          this.scheduler.clearPendingInitialFailure(slot.taskId, slot.executionGen);
          if (markedFailed) this.notifyWaiters(task.caller);
        } catch {
          this.recordPendingInitialFailureBoth({
            taskId: slot.taskId,
            sessionId: task.sessionId,
            executionGen: slot.executionGen,
            caller: task.caller,
            errText,
            expectedTurnsCompleted: task.turnsCompleted,
          });
          this.scheduleDurableQueuedTurnRetry(slot.taskId, slot.executionGen, peekedTurn?.turnId, 150);
        }
        return;
      }

      const firstTurn = this.peekNextQueuedTurn(slot.taskId, slot.executionGen);
      if (!firstTurn) return;
      let preCommittedTurnNumber: number;
      try {
        preCommittedTurnNumber = this.commitLocalTurnAdmittedInTx({
          taskId: slot.taskId,
          expectedGen: slot.executionGen,
          turn: firstTurn,
          rawPrompt: firstTurn.prompt,
          now: Date.now(),
          consumeQueuedHead: {
            expectedGen: slot.executionGen,
            turnId: firstTurn.turnId,
            enqueuedAt: firstTurn.enqueuedAt,
            prompt: firstTurn.prompt,
          },
        });
      } catch (err) {
        const benignRace =
          err instanceof BridgeError &&
          (err.code === "queued_turn_already_claimed" ||
            err.code === "bridge_task_generation_changed" ||
            err.code === "bridge_task_detached");
        if (!benignRace) {
          this.scheduleDurableQueuedTurnRetry(slot.taskId, slot.executionGen, firstTurn.turnId ?? "", 150);
        }
        return;
      }
      this.clearDurableQueueRetry(slot.taskId, slot.executionGen);
      endSlotPreparing({ reconcile: false });
      await this.executeTurnLoop(slot.taskId, firstTurn, slot.executionGen, loopToken, {
        resumedOrReusedLiveNative,
        preCommittedTurnNumber,
      });
    } finally {
      endSlotPreparing({ reconcile: true });
    }
  }

  private async executeTurnLoop(
    taskId: string,
    initialTurn: QueuedBridgeTurn,
    expectedGen: number,
    loopToken: string,
    opts?: { resumedOrReusedLiveNative?: boolean; preCommittedTurnNumber?: number },
  ): Promise<void> {
    let nextTurn: QueuedBridgeTurn | undefined = initialTurn;
    let firstIterResumed = opts?.resumedOrReusedLiveNative === true;
    let pendingPreCommittedTurnNumber = opts?.preCommittedTurnNumber;

    while (nextTurn !== undefined) {
      if (this.disposed || !this.daemon.db.isOpen) return;
      if (this.activeLoopTokens.get(taskId) !== loopToken) return;
      const turn = nextTurn;
      nextTurn = undefined;
      const rawPrompt = turn.prompt;

      const row = this.getTaskRow(taskId);
      if (!row) return;
      if (Math.max(1, Number(row.execution_gen ?? 1)) !== expectedGen) return;
      const task = decodeTaskRow(row);
      const adapter = this.daemon.getAdapterForSession(task.sessionId, task.harnessId);
      if (!adapter) return;
      const timeoutMs = turn.timeoutMs ?? task.timeoutMs ?? this.defaultTimeoutMs;
      const reportOnTurnEnd = turn.report ?? task.reportOnTurnEnd ?? true;

      let turnNumber: number;
      if (pendingPreCommittedTurnNumber !== undefined) {
        turnNumber = pendingPreCommittedTurnNumber;
        pendingPreCommittedTurnNumber = undefined;
      } else {
        const allocated = this.allocateNextTurnSeq(taskId, expectedGen);
        if (allocated === undefined) return;
        turnNumber = allocated;
        const now = Date.now();
        const statusUpd = this.daemon.db.run(
          `UPDATE plexus_bridge_tasks SET status = 'running', stalled = 0, updated_at = ?
           WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
          now,
          taskId,
          expectedGen,
        );
        if (Number(statusUpd.changes ?? 0) !== 1) return;
        this.daemon.sessions.updateStatus(task.sessionId, "running", now);
        if (!turn.transcriptPreAppended) {
          this.daemon.transcripts.append(
            {
              sessionId: task.sessionId,
              turnIndex: turnNumber,
              timestamp: now,
              kind: "user_message",
              text: rawPrompt,
              ...(turn.skills && turn.skills.length > 0 ? { skills: turn.skills } : {}),
              ...(turn.persistedImages && turn.persistedImages.length > 0 ? { images: turn.persistedImages } : {}),
              ...(turn.persistedFiles && turn.persistedFiles.length > 0 ? { files: turn.persistedFiles } : {}),
            },
            {
              scopeId: `bridge:${taskId}`,
              ...(turn.redactBusPayload ? { redactBusPayload: true } : {}),
            },
          );
        }
        this.recordEvent({
          taskId,
          kind: "turn_started",
          recipient: task.caller,
          summary: `Turn ${turnNumber} started`,
          turn: turnNumber,
          wakesWait: false,
        });
      }

      // Persistent generation-guarded handoff resolution (consumed strictly AFTER completion!).
      const metaRow = this.daemon.sessions.getWithMetadata(task.sessionId);
      const pendingHandoffContext =
        typeof metaRow?.metadata.pendingHandoffContext === "string" &&
        metaRow.metadata.pendingHandoffContext.trim()
          ? metaRow.metadata.pendingHandoffContext.trim()
          : undefined;
      const handoffFallbackOnly = metaRow?.metadata.handoffFallbackOnly === true;
      const capturedDigest = pendingHandoffContext
        ? (typeof metaRow?.metadata.pendingHandoffDigest === "string" &&
          metaRow.metadata.pendingHandoffDigest.length > 0
            ? metaRow.metadata.pendingHandoffDigest
            : computeHandoffDigest(pendingHandoffContext))
        : undefined;
      const capturedHandoffGen =
        typeof metaRow?.metadata.pendingHandoffGeneration === "number" &&
        Number.isFinite(metaRow.metadata.pendingHandoffGeneration)
          ? Math.floor(metaRow.metadata.pendingHandoffGeneration)
          : 0;
      // Track the ACTIVE attempt's runtime instance across transient recovery rebuilds.
      let activeRuntimeInstanceId = this.daemon.getSessionRuntimeInstanceId(task.sessionId);
      let activeHandoffInstanceKey =
        activeRuntimeInstanceId !== undefined
          ? `${task.sessionId}:${activeRuntimeInstanceId}`
          : undefined;
      const handoffToken =
        capturedDigest !== undefined ? `${capturedDigest}:${capturedHandoffGen}` : undefined;
      const alreadyInjectedOnThisInstance = Boolean(
        activeHandoffInstanceKey &&
          handoffToken &&
          this.injectedHandoffByRuntimeInstance.get(activeHandoffInstanceKey) === handoffToken,
      );
      const shouldInjectHandoff = Boolean(
        pendingHandoffContext &&
          (!handoffFallbackOnly || !firstIterResumed) &&
          !alreadyInjectedOnThisInstance,
      );
      let handoffInjectedOnActiveAttempt = shouldInjectHandoff;
      firstIterResumed = true;
      const wirePrompt =
        shouldInjectHandoff && pendingHandoffContext
          ? `${pendingHandoffContext}\n\n---\n${rawPrompt}`
          : rawPrompt;

      const isCurrentGen = (): boolean => {
        if (this.disposed || !this.daemon.db.isOpen) return false;
        if (this.activeLoopTokens.get(taskId) !== loopToken) return false;
        const r = this.getTaskRow(taskId);
        return Boolean(r && Math.max(1, Number(r.execution_gen ?? 1)) === expectedGen);
      };

      const abortController = new AbortController();
      let timedOut = false;
      const runStartedAt = Date.now();
      const runEntry: ActiveBridgeRun = {
        abortController,
        loopToken,
        executionGen: expectedGen,
        turnNumber,
        ...(activeRuntimeInstanceId !== undefined ? { runtimeInstanceId: activeRuntimeInstanceId } : {}),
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
          if (this.activeRuns.get(taskId) !== runEntry || !isCurrentGen()) {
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
            `UPDATE plexus_bridge_tasks SET stalled = 1, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
            Date.now(),
            taskId,
            expectedGen,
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
          if (isCurrentGen()) {
            this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET stalled = 0, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
              runEntry.lastProgressAt,
              taskId,
              expectedGen,
            );
          }
        }
        armStallTimer();
      };

      await this.daemon.turnRollback.beginTurn({
        sessionId: task.sessionId,
        cwd: task.cwd,
        workspaceMode: task.worktreePath ? "share" : "inherit",
        turnIndex: turnNumber,
      });
      // Re-verify generation ownership vs abort/timeout AFTER async rollback snapshot.
      // Superseded generations exit immediately; timed-out current runs fall through to durable timeout settlement!
      const canDispatchNextTurn = (): boolean =>
        isCurrentGen() && !timedOut && !abortController.signal.aborted && this.activeRuns.get(taskId) === runEntry;
      if (!isCurrentGen() || this.activeRuns.get(taskId) !== runEntry) {
        if (this.activeRuns.get(taskId) === runEntry) this.activeRuns.delete(taskId);
        return;
      }

      runEntry.lastProgressAt = Date.now();
      armStallTimer();

      if (timeoutMs > 0) {
        runEntry.turnTimer = setTimeout(() => {
          timedOut = true;
          abortController.abort("timeout");
        }, timeoutMs);
        runEntry.turnTimer.unref?.();
      }

      const unsubscribeGatewayTelemetry = this.daemon.gateway.subscribeSessionTelemetry(
        task.sessionId,
        {
          onActivity: (evt) => {
            if (this.activeRuns.get(taskId) !== runEntry || !isCurrentGen()) {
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
        if (!task.worktreePath || !isCurrentGen()) return;
        try {
          const diff = await inspectBridgeWorktreeDiff({
            worktreePath: task.worktreePath,
            baseCommit: task.baseCommit,
          });
          if (!isCurrentGen()) return;
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET files_changed_json = ?, diff_stat = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
            JSON.stringify(diff.filesChanged),
            diff.diffStat,
            Date.now(),
            taskId,
            expectedGen,
          );
        } catch {
          // Non-fatal diff inspection error.
        }
      };

      const ensureSessionAliveForRecovery = async (): Promise<{ rebuiltFresh: boolean }> => {
        const liveStatus = await adapter.runtime.getSessionStatus(task.sessionId).catch(() => undefined);
        if (liveStatus && liveStatus.status !== "cancelled" && liveStatus.status !== "failed") {
          return { rebuiltFresh: false };
        }
        const res = await this.ensureLocalBridgeRuntimeReady(task, adapter, expectedGen);
        return { rebuiltFresh: !res.resumedOrReusedLiveNative };
      };

      const handleRuntimeEvent = (evt: Parameters<NonNullable<Parameters<typeof adapter.runtime.sendTurn>[1]>>[0]) => {
        if (!isCurrentGen()) return;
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
        let currentTurnPrompt = wirePrompt;
        // Resend full multimodal inputs on fresh-runtime recovery or zero-progress retry while
        // suppressing duplicate attachments on legitimate continuation of a populated runtime.
        let shouldSendAttachments = true;
        let cumulativeToolCalls = 0;

        for (let transientAttempt = 0; transientAttempt <= MAX_TRANSIENT_CRASH_RECOVERY_ATTEMPTS; transientAttempt += 1) {
          if (!isCurrentGen()) return;
          if (!canDispatchNextTurn()) {
            outcome = outcome ?? { status: "cancelled", text: "" };
            break;
          }
          let attemptOutcome: Awaited<ReturnType<typeof adapter.runtime.sendTurn>>;
          let thrownError: unknown;
          try {
            const trackedAttempt = await this.daemon.trackTurnRuntimeInstance(() =>
              adapter.runtime.sendTurn(
                {
                  sessionId: task.sessionId,
                  prompt: currentTurnPrompt,
                  ...(shouldSendAttachments && turn.images && turn.images.length > 0
                    ? { images: turn.images }
                    : {}),
                  ...(shouldSendAttachments && turn.files && turn.files.length > 0
                    ? { files: turn.files }
                    : {}),
                  ...(shouldSendAttachments && turn.skills && turn.skills.length > 0
                    ? { skills: turn.skills }
                    : {}),
                  signal: abortController.signal,
                },
                handleRuntimeEvent,
              ),
            );
            if (
              trackedAttempt.finalInstanceId &&
              trackedAttempt.finalInstanceId !== activeRuntimeInstanceId
            ) {
              activeRuntimeInstanceId = trackedAttempt.finalInstanceId;
              runEntry.runtimeInstanceId = activeRuntimeInstanceId;
              activeHandoffInstanceKey = `${task.sessionId}:${activeRuntimeInstanceId}`;
              handoffInjectedOnActiveAttempt = Boolean(
                handoffInjectedOnActiveAttempt || shouldInjectHandoff,
              );
            }
            attemptOutcome = normalizeTurnOutcome(trackedAttempt.value);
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

          if (!isCurrentGen()) return;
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
          if (!isCurrentGen() || timedOut || abortController.signal.aborted) {
            outcome = attemptOutcome;
            break;
          }
          let rebuiltFresh = false;
          try {
            const rec = await ensureSessionAliveForRecovery();
            rebuiltFresh = rec.rebuiltFresh;
            // Track the actual runtime instance that receives the retry attempt so completion CAS
            // and injection caching match the verified replacement instance G2!
            const recoveredInst = this.daemon.getSessionRuntimeInstanceId(task.sessionId);
            if (recoveredInst !== activeRuntimeInstanceId) {
              activeRuntimeInstanceId = recoveredInst;
              runEntry.runtimeInstanceId = recoveredInst;
              activeHandoffInstanceKey =
                recoveredInst !== undefined ? `${task.sessionId}:${recoveredInst}` : undefined;
            }
          } catch {
            // Let next sendTurn surface any fatal recovery error cleanly.
          }
          if (!isCurrentGen()) return;
          if (timedOut || abortController.signal.aborted || this.activeRuns.get(taskId) !== runEntry) {
            outcome = attemptOutcome;
            break;
          }
          const hadPriorProgress =
            cumulativeToolCalls > 0 ||
            capturedReasoning.trim().length > 0 ||
            streamedText;
          // On a freshly spawned replacement runtime (or zero prior progress), ALWAYS re-send full
          // prompt + pendingHandoff + multimodal attachments!
          shouldSendAttachments = rebuiltFresh || !hadPriorProgress;
          if (rebuiltFresh) {
            handoffInjectedOnActiveAttempt = Boolean(pendingHandoffContext);
            currentTurnPrompt = pendingHandoffContext
              ? `${pendingHandoffContext}\n\n---\n${rawPrompt}`
              : rawPrompt;
          } else {
            currentTurnPrompt = hadPriorProgress
              ? TRANSIENT_RECOVERY_CONTINUATION_PROMPT
              : wirePrompt;
          }
        }

        if (!outcome || !isCurrentGen()) return;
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
          if (!isCurrentGen()) return;
          if (!canDispatchNextTurn()) break;
          try {
            const trackedCont = await this.daemon.trackTurnRuntimeInstance(() =>
              adapter.runtime.sendTurn(
                {
                  sessionId: task.sessionId,
                  prompt: detected.continuationPrompt!,
                  signal: abortController.signal,
                },
                handleRuntimeEvent,
              ),
            );
            if (
              trackedCont.finalInstanceId &&
              trackedCont.finalInstanceId !== activeRuntimeInstanceId
            ) {
              activeRuntimeInstanceId = trackedCont.finalInstanceId;
              runEntry.runtimeInstanceId = activeRuntimeInstanceId;
              activeHandoffInstanceKey = `${task.sessionId}:${activeRuntimeInstanceId}`;
            }
            const continuation = normalizeTurnOutcome(trackedCont.value);
            if (!isCurrentGen()) return;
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
        if (!isCurrentGen()) return;

        // Track same-instance handoff injection unless zero-output auth/usage_limit failed before receipt.
        const zeroOutputCredFailure =
          outcome.status === "failed" &&
          !streamedText &&
          cumulativeToolCalls === 0 &&
          capturedReasoning.trim().length === 0 &&
          !outcome.text?.trim() &&
          requiresImmediateProcessTeardownAfterError(outcome.errorClass);
        if (
          handoffInjectedOnActiveAttempt &&
          activeHandoffInstanceKey &&
          handoffToken &&
          !zeroOutputCredFailure
        ) {
          this.injectedHandoffByRuntimeInstance.set(activeHandoffInstanceKey, handoffToken);
        }

        const doneAt = Date.now();
        if (timedOut) {
          await captureWorktreeDiff();
          if (!isCurrentGen()) return;
          const timeoutErr = `Timed out after ${timeoutMs}ms`;
          this.recordTaskModelHealth(task, false, { errorText: timeoutErr });
          this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_timed_out");
          this.daemon.db.transaction(() => {
            const upd = this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'interrupted', stalled = 0, last_error = ?, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
              timeoutErr,
              doneAt,
              taskId,
              expectedGen,
            );
            if (Number(upd.changes ?? 0) !== 1) return;
            this.daemon.sessions.updateStatus(task.sessionId, "idle", doneAt);
            this.daemon.transcripts.append(
              {
                sessionId: task.sessionId,
                turnIndex: turnNumber,
                timestamp: doneAt,
                kind: "turn_status",
                status: "cancelled",
                error: timeoutErr,
                durationMs: Math.max(0, doneAt - runStartedAt),
              },
              { scopeId: `bridge:${taskId}` },
            );
            this.recordEvent({
              taskId,
              kind: "interrupted",
              recipient: task.caller,
              summary: `Task ${task.name ?? taskId} timed out after ${Math.round(timeoutMs / 1000)}s (resumable via send)`,
              turn: turnNumber,
              wakesWait: true,
              reportOnTurnEnd,
              ...(turn.replyDelivery ? { replyDelivery: turn.replyDelivery } : {}),
              ...(turn.maxInlineChars !== undefined ? { maxInlineChars: turn.maxInlineChars } : {}),
            });
          });
          this.notifyWaiters(task.caller);
          return;
        }

        if (outcome.status === "cancelled" || abortController.signal.aborted) {
          if (abortController.signal.reason === "preempted" || abortController.signal.reason === "stopped") {
            return;
          }
          await captureWorktreeDiff();
          if (!isCurrentGen()) return;
          this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_cancelled");
          this.daemon.db.transaction(() => {
            const upd = this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'cancelled', stalled = 0, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
              doneAt,
              taskId,
              expectedGen,
            );
            if (Number(upd.changes ?? 0) !== 1) return;
            this.daemon.sessions.updateStatus(task.sessionId, "cancelled", doneAt);
            this.daemon.transcripts.append(
              {
                sessionId: task.sessionId,
                turnIndex: turnNumber,
                timestamp: doneAt,
                kind: "turn_status",
                status: "cancelled",
                durationMs: Math.max(0, doneAt - runStartedAt),
              },
              { scopeId: `bridge:${taskId}` },
            );
          });
          this.notifyWaiters(task.caller);
          return;
        }

        if (outcome.status === "failed") {
          await captureWorktreeDiff();
          if (!isCurrentGen()) return;
          const rawErrText = outcome.error ?? "Turn failed";
          const parsedErr = parseStructuredUpstreamError(rawErrText);
          const cleanErrText = parsedErr.errorType
            ? `[${parsedErr.errorType}] ${parsedErr.cleanMessage}`
            : parsedErr.cleanMessage;
          this.recordTaskModelHealth(task, false, { errorText: rawErrText });
          this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_failed");
          this.daemon.db.transaction(() => {
            const upd = this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
              cleanErrText,
              doneAt,
              taskId,
              expectedGen,
            );
            if (Number(upd.changes ?? 0) !== 1) return;
            this.daemon.sessions.updateStatus(task.sessionId, "failed", doneAt);
            this.daemon.transcripts.append(
              {
                sessionId: task.sessionId,
                turnIndex: turnNumber,
                timestamp: doneAt,
                kind: "turn_status",
                status: "failed",
                error: cleanErrText,
                durationMs: Math.max(0, doneAt - runStartedAt),
              },
              { scopeId: `bridge:${taskId}` },
            );
            this.recordEvent({
              taskId,
              kind: "failed",
              recipient: task.caller,
              summary: `Turn ${turnNumber} failed: ${cleanErrText.slice(0, 180)}`,
              body: cleanErrText,
              turn: turnNumber,
              wakesWait: true,
              reportOnTurnEnd,
              ...(turn.replyDelivery ? { replyDelivery: turn.replyDelivery } : {}),
              ...(turn.maxInlineChars !== undefined ? { maxInlineChars: turn.maxInlineChars } : {}),
            });
          });
          this.notifyWaiters(task.caller);
          return;
        }

        await captureWorktreeDiff();
        if (!isCurrentGen()) return;
        this.recordTaskModelHealth(task, true, { latencyMs: doneAt - runEntry.startedAt });
        this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_completed", {
          keepAsyncQuestions: true,
        });

        const finalToolCalls = Math.max(cumulativeToolCalls, turnToolCallCount, outcome.toolCallCount ?? 0);
        const finalReasoning = (outcome.lastReasoning ?? capturedReasoning).trim() || undefined;
        const outcomeText = typeof outcome.text === "string" ? outcome.text : "";
        const finalText =
          outcomeText.trim().length > 0
            ? outcomeText
            : buildEmptyResultFallback({
                turnNumber,
                toolCallCount: finalToolCalls,
                lastReasoning: finalReasoning,
              });

        const pendingQuestions = this.daemon.interactions.list({
          scope: `bridge:${taskId}`,
          statuses: ["pending", "escalated"],
        });
        const nextStatus: BridgeTaskStatus = pendingQuestions.length > 0 ? "waiting" : "idle";
        const nextTurnsCompleted = Math.max(task.turnsCompleted + 1, turnNumber);

        this.daemon.db.transaction(() => {
          const upd = this.daemon.db.run(
            `UPDATE plexus_bridge_tasks
             SET status = ?, stalled = 0, turns_completed = ?, last_result = ?, last_error = NULL, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
            nextStatus,
            nextTurnsCompleted,
            finalText,
            doneAt,
            taskId,
            expectedGen,
          );
          if (Number(upd.changes ?? 0) !== 1) return;

          if (pendingHandoffContext && capturedDigest) {
            const consumed = this.daemon.sessions.consumePendingHandoffIfMatching(task.sessionId, {
              expectedDigest: capturedDigest,
              expectedGeneration: capturedHandoffGen,
              verifyRuntimeInstance: () => {
                const curInstance = this.daemon.getSessionRuntimeInstanceId(task.sessionId);
                if (activeRuntimeInstanceId === undefined) return true;
                return curInstance === activeRuntimeInstanceId;
              },
              updatedAt: doneAt,
            });
            if (consumed && activeHandoffInstanceKey) {
              this.injectedHandoffByRuntimeInstance.delete(activeHandoffInstanceKey);
            }
          }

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
          this.daemon.transcripts.append(
            {
              sessionId: task.sessionId,
              turnIndex: turnNumber,
              timestamp: doneAt,
              kind: "turn_status",
              status: "completed",
              durationMs: Math.max(0, doneAt - runStartedAt),
            },
            { scopeId: `bridge:${taskId}` },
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
            wakesWait: reportOnTurnEnd,
            reportOnTurnEnd,
            ...(turn.replyDelivery ? { replyDelivery: turn.replyDelivery } : {}),
            ...(turn.maxInlineChars !== undefined ? { maxInlineChars: turn.maxInlineChars } : {}),
          });
        });
        // Even when `reportOnTurnEnd === false`, wake any explicit `waitAll` waiter observing active task completion.
        if (!reportOnTurnEnd) {
          this.notifyWaiters(task.caller);
        }
      } catch (err) {
        if (!isCurrentGen()) return;
        await captureWorktreeDiff();
        if (!isCurrentGen()) return;
        const rawErrText = err instanceof Error ? err.message : String(err);
        const parsedErr = parseStructuredUpstreamError(rawErrText);
        const cleanErrText = parsedErr.errorType
          ? `[${parsedErr.errorType}] ${parsedErr.cleanMessage}`
          : parsedErr.cleanMessage;
        this.recordTaskModelHealth(task, false, { errorText: rawErrText });
        this.cancelPendingApprovalsForTask(taskId, task.sessionId, "turn_exception");
        const failAt = Date.now();
        this.daemon.db.transaction(() => {
          const upd = this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET status = 'failed', stalled = 0, last_error = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
            cleanErrText,
            failAt,
            taskId,
            expectedGen,
          );
          if (Number(upd.changes ?? 0) !== 1) return;
          this.daemon.sessions.updateStatus(task.sessionId, "failed", failAt);
          this.daemon.transcripts.append(
            {
              sessionId: task.sessionId,
              turnIndex: turnNumber,
              timestamp: failAt,
              kind: "turn_status",
              status: "failed",
              error: cleanErrText,
              durationMs: Math.max(0, failAt - runStartedAt),
            },
            { scopeId: `bridge:${taskId}` },
          );
          this.recordEvent({
            taskId,
            kind: "failed",
            recipient: task.caller,
            summary: cleanErrText.slice(0, 180),
            body: cleanErrText,
            turn: turnNumber,
            wakesWait: true,
            reportOnTurnEnd,
            ...(turn.replyDelivery ? { replyDelivery: turn.replyDelivery } : {}),
            ...(turn.maxInlineChars !== undefined ? { maxInlineChars: turn.maxInlineChars } : {}),
          });
        });
      } finally {
        unsubscribeGatewayTelemetry();
        if (runEntry.turnTimer) clearTimeout(runEntry.turnTimer);
        if (runEntry.stallTimer) clearTimeout(runEntry.stallTimer);
        if (this.activeRuns.get(taskId) === runEntry) {
          this.activeRuns.delete(taskId);
        }
        if (this.hasAnyPendingSteerPersistence(taskId)) {
          this.flushPendingSteerPersistencesForTask(taskId);
        }
        this.notifyWaiters(task.caller);
      }

      // Drain next queued follow-up turn atomically ONLY after confirming adapter availability,
      // consuming `queued_json[0]` strictly inside the admission transaction!
      if (!isCurrentGen()) return;
      const postRow = this.getTaskRow(taskId);
      if (postRow && (postRow.status === "idle" || postRow.status === "waiting")) {
        const postAdapter = this.daemon.getAdapterForSession(postRow.session_id, postRow.harness_id);
        const queuedNext = this.peekNextQueuedTurn(taskId, expectedGen);
        if (!postAdapter) {
          if (queuedNext) {
            // Preserve durable recovery obligation when adapter disappears mid-drain!
            this.scheduleDurableQueuedTurnRetry(taskId, expectedGen, queuedNext.turnId ?? "", 150);
          }
          this.notifyWaiters(task.caller);
          return;
        }
        if (queuedNext) {
          try {
            pendingPreCommittedTurnNumber = this.commitLocalTurnAdmittedInTx({
              taskId,
              expectedGen,
              turn: queuedNext,
              rawPrompt: queuedNext.prompt,
              now: Date.now(),
              consumeQueuedHead: {
                expectedGen,
                turnId: queuedNext.turnId,
                enqueuedAt: queuedNext.enqueuedAt,
                prompt: queuedNext.prompt,
              },
            });
            nextTurn = queuedNext;
            this.clearDurableQueueRetry(taskId, expectedGen);
            continue;
          } catch (err) {
            const benignRace =
              err instanceof BridgeError &&
              (err.code === "queued_turn_already_claimed" ||
                err.code === "bridge_task_generation_changed" ||
                err.code === "bridge_task_detached");
            if (!benignRace) {
              // Preserve queued_json intact and schedule a bound retry obligation.
              this.scheduleDurableQueuedTurnRetry(taskId, expectedGen, queuedNext.turnId ?? "", 150);
            }
          }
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
    const caller = this.normalizeCallerForLookup(callerInput);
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
  async wait(rawInput: unknown, requestCtx?: BridgeRequestContext): Promise<BridgeWaitResult> {
    const input = BridgeWaitRequestSchema.parse(rawInput);
    const caller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx).raw;
    const resolvedTaskIds = input.taskIds?.map((ref) => {
      const resolved = this.resolveTask(ref, caller, requestCtx);
      if (this.isRestrictedCaller(requestCtx)) {
        if (!resolved) {
          throw new BridgeError(403, `Bridge task "${ref}" is not accessible to caller "${caller}"`);
        }
        this.authorizeBridgeTaskAccess(resolved.taskId, requestCtx);
      }
      return resolved?.taskId ?? ref;
    });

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
      const waiterEntry = {
        signal: () => {
          if (done) return;
          const result = checkNow();
          if (result) {
            done = true;
            cleanup();
            resolveWait(result);
          }
        },
        ...(resolvedTaskIds ? { taskIds: new Set(resolvedTaskIds) } : {}),
      };
      const cleanup = () => {
        clearTimeout(timer);
        const set = this.waiters.get(caller);
        if (set) {
          set.delete(waiterEntry);
          if (set.size === 0) this.waiters.delete(caller);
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
      set.add(waiterEntry);
    });

    return finalize(waited);
  }

  /**
   * One-shot convenience delegation: spawns a subagent task, waits until it settles, consumes its
   * unread inbox events, and returns the settled text, status, and optional worktree diff directly.
   */
  async run(
    rawInput: unknown,
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeRunResult> {
    const input = BridgeRunRequestSchema.parse(rawInput);
    const { waitTimeoutMs, ...spawnInput } = input;
    const spawned = await this.spawn(spawnInput, requestCtx);
    const waitRes = await this.wait(
      {
        caller: spawned.caller,
        taskIds: [spawned.taskId],
        timeoutMs: waitTimeoutMs ?? 300_000,
        waitAll: true,
        includeResults: true,
        consumeInbox: true,
      },
      requestCtx,
    );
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
    requestCtx?: BridgeRequestContext,
  ): Promise<{ task: BridgeTaskRecord; merge: BridgeWorktreeMergeResult }> {
    const input = BridgeMergeRequestSchema.parse(rawInput ?? {});
    const caller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx).raw;
    const task = this.resolveTask(taskRef, caller, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(task.taskId, requestCtx, { requireChildOnly: true });
    this.assertTaskNotDetached(this.getTaskRow(task.taskId), task.taskId);
    if ((task.origin ?? "spawned") === "attached_native") {
      throw new BridgeError(
        400,
        `Cannot merge worktree on attached native session "${task.taskId}"`,
      );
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
      this.scheduler.hasPendingSlot(task.taskId) ||
      this.externalDispatches.getActiveDispatchForTask(task.taskId)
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
  async inbox(rawInput: unknown, requestCtx?: BridgeRequestContext): Promise<BridgeInboxResult> {
    const input = BridgeInboxRequestSchema.parse(rawInput);
    const caller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx).raw;
    const resolvedTaskIds = input.taskIds?.map((ref) => {
      const resolved = this.resolveTask(ref, caller, requestCtx);
      if (this.isRestrictedCaller(requestCtx)) {
        if (!resolved) {
          throw new BridgeError(403, `Bridge task "${ref}" is not accessible to caller "${caller}"`);
        }
        this.authorizeBridgeTaskAccess(resolved.taskId, requestCtx);
      }
      return resolved?.taskId ?? ref;
    });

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
      let actuallyDelivered = packed.items;
      this.daemon.db.transaction(() => {
        // Exclusive delivery arbitration against concurrent proactive parent delivery:
        // claim strictly `WHERE delivered_batch_id IS NULL` and exclude any already-claimed event!
        const claimed: PackedInboxItem[] = [];
        for (const item of packed.items) {
          const upd = this.daemon.db.run(
            `UPDATE plexus_bridge_events SET delivered_batch_id = ?
             WHERE seq = ? AND delivered_batch_id IS NULL`,
            batchId,
            item.event.seq,
          );
          if (Number(upd.changes ?? 0) === 1) {
            claimed.push(item);
          }
        }
        actuallyDelivered = claimed;
        const claimedSet = new Set(claimed.map((x) => x.event.seq));
        const claimedSeqsByTask = new Map<string, number[]>();
        const claimedTurnsByTask = new Map<string, number[]>();
        for (const item of claimed) {
          const list = claimedSeqsByTask.get(item.event.taskId) ?? [];
          list.push(item.event.seq);
          claimedSeqsByTask.set(item.event.taskId, list);
          if (item.event.kind === "turn_ended" && item.event.turn !== undefined) {
            const turns = claimedTurnsByTask.get(item.event.taskId) ?? [];
            turns.push(item.event.turn);
            claimedTurnsByTask.set(item.event.taskId, turns);
          }
        }
        for (const [tid, taskEvents] of allByTask) {
          let newCursor = 0;
          for (const e of taskEvents) {
            const isDeliverable = ACTIONABLE_BRIDGE_EVENT_KINDS.has(e.kind) || e.kind === "note";
            if (!isDeliverable || claimedSet.has(e.seq)) {
              newCursor = Math.max(newCursor, e.seq);
            } else {
              const curEv = this.daemon.db
                .prepare(`SELECT delivered_batch_id FROM plexus_bridge_events WHERE seq = ? LIMIT 1`)
                .get(e.seq) as { delivered_batch_id: string | null } | undefined;
              if (curEv && curEv.delivered_batch_id !== null) {
                newCursor = Math.max(newCursor, e.seq);
              } else {
                break;
              }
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
        for (const [tid, seqs] of claimedSeqsByTask) {
          this.daemon.db.run(
            `INSERT INTO plexus_bridge_deliveries (
              batch_id, caller, task_id, via, event_seqs_json, result_turns_json, created_at
            ) VALUES (?, ?, ?, 'inbox', ?, ?, ?)`,
            batchId,
            caller,
            tid,
            JSON.stringify(seqs),
            JSON.stringify(claimedTurnsByTask.get(tid) ?? []),
            now,
          );
        }
      });

      const parts = actuallyDelivered.map((x) => x.formatted);
      if (packed.remainingCount > 0) {
        parts.push(`[${packed.remainingCount} more unread event(s) remaining — run \`plexus inbox\` again]`);
      }

      return {
        batchId,
        caller,
        items: actuallyDelivered,
        remainingCount: packed.remainingCount,
        estimatedTokens: packed.estimatedTokens,
        formatted: parts.join("\n\n"),
      };
    });
  }

  /** Zero-side-effect summary for lightweight host PostToolUse hooks (never advances cursors). */
  getPendingSummary(
    callerInput: string | undefined,
    maxLines = 10,
    requestCtx?: BridgeRequestContext,
  ): PendingReminderSummary {
    const caller = this.resolveAuthorizedCallerIdentity(callerInput, requestCtx).raw;
    const unread = this.listUnreadEvents(caller, { actionableOnly: true });
    return buildPendingReminderSummary(caller, unread, maxLines);
  }

  /** Subagent non-blocking question to parent (also visible in Plexus Needs You). */
  ask(
    rawInput: unknown,
    requestCtx?: BridgeRequestContext,
  ): { qid: string; taskId: string; recipient: string } {
    const input = BridgeAskRequestSchema.parse(rawInput);
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    if (!parsedCaller.taskId) {
      throw new BridgeError(400, "Only a running bridge subagent task can invoke `ask`");
    }
    const row = this.getTaskRow(parsedCaller.taskId);
    if (!row) {
      throw new BridgeError(404, `Bridge task "${parsedCaller.taskId}" not found`);
    }
    const task = decodeTaskRow(row);
    const qid = `bq_${randomBytes(4).toString("hex")}`;
    const activeParentSid = task.parentTaskId
      ? this.getActiveTaskSessionId(task.parentTaskId)
      : undefined;
    const hasDetachedParent = Boolean(task.parentTaskId && !activeParentSid);
    const recipient = hasDetachedParent ? "user" : task.caller;
    const resolvedParentSessionId = hasDetachedParent
      ? undefined
      : task.parentTaskId
        ? activeParentSid
        : task.ownerSessionId;
    const resolvedOwnerHost = task.parentTaskId ? undefined : task.ownerHost;

    this.daemon.interactions.raise({
      interactionId: qid,
      scope: `bridge:${task.taskId}`,
      sourceKind: "broker_escalation",
      sessionId: task.sessionId,
      responderId: recipient,
      ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      actorName: task.name ?? task.taskId,
      title: `Question from ${task.name ?? task.taskId}`,
      prompt: input.question,
      ...(input.context ? { context: input.context } : {}),
    });

    this.recordEvent({
      taskId: task.taskId,
      kind: "question",
      recipient,
      summary: input.question.slice(0, 180),
      body: input.context ? `${input.question}\n\n${input.context}` : input.question,
      refId: qid,
      wakesWait: true,
    });

    return { qid, taskId: task.taskId, recipient };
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
    const activeParentSid = task.parentTaskId
      ? this.getActiveTaskSessionId(task.parentTaskId)
      : undefined;
    const hasDetachedParent = Boolean(task.parentTaskId && !activeParentSid);
    const recipient = hasDetachedParent ? "user" : task.caller;
    const resolvedParentSessionId = hasDetachedParent
      ? undefined
      : task.parentTaskId
        ? activeParentSid
        : (task.ownerSessionId ?? parsedTaskCaller.hostSessionId);
    const resolvedOwnerHost = task.parentTaskId ? undefined : task.ownerHost;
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
      responderId: recipient,
      ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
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
      recipient,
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
    const activeParentSid = task.parentTaskId
      ? this.getActiveTaskSessionId(task.parentTaskId)
      : undefined;
    const hasDetachedParent = Boolean(task.parentTaskId && !activeParentSid);
    const recipient = hasDetachedParent ? "user" : task.caller;
    const resolvedParentSessionId =
      hasDetachedParent
        ? undefined
        : (req.parentSessionId ??
            (task.parentTaskId
              ? activeParentSid
              : (task.ownerSessionId ?? parsedTaskCaller.hostSessionId)));
    const resolvedOwnerHost = task.parentTaskId ? undefined : task.ownerHost;
    const prompt = formatUserInputQuestionsPrompt(req.questions, req.prompt);
    const options = this.buildSynthesizedSingleQuestionOptions(req.questions);

    const raised = this.daemon.interactions.raise({
      interactionId: qid,
      scope: `bridge:${task.taskId}`,
      sourceKind: "user_input",
      sessionId: req.sessionId,
      responderId: recipient,
      ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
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
    callerInput?: string,
    requestCtx?: BridgeRequestContext,
  ): Promise<{ ok: true; qid: string; taskId: string; delivery: string }> {
    const resolvedCaller = this.resolveAuthorizedCallerIdentity(callerInput, requestCtx).raw;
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
    this.authorizeBridgeTaskAccess(taskId, requestCtx, { requireChildOnly: true });
    this.assertTaskNotDetached(this.getTaskRow(taskId), taskId);

    // Enforce persisted-interaction authorization AND question-compatible sourceKind
    // so `reply()` can NEVER settle an `acp_permission` or bypass designated-approver checks!
    if (interaction) {
      if (this.isRestrictedCaller(requestCtx) && !this.authorizeBridgeInteraction(interaction, requestCtx!, "respond")) {
        throw new BridgeError(
          403,
          `Caller "${resolvedCaller}" is not authorized to respond to interaction "${qid}"`,
        );
      }
      if (interaction.sourceKind !== "user_input" && interaction.sourceKind !== "broker_escalation") {
        throw new BridgeError(
          400,
          `Interaction "${qid}" (sourceKind="${interaction.sourceKind}") is not a question; use the dedicated approval endpoint for permission requests`,
          "invalid_question_interaction",
        );
      }
    }

    const restrictedAuthOpts = this.isRestrictedCaller(requestCtx)
      ? {
          authorizeRespond: (existing: InteractionRequest) => {
            if (existing.sourceKind !== "user_input" && existing.sourceKind !== "broker_escalation") {
              throw new BridgeError(
                400,
                `Interaction "${qid}" is not a question`,
                "invalid_question_interaction",
              );
            }
            if (!this.authorizeBridgeInteraction(existing, requestCtx!, "respond")) {
              throw new BridgeError(
                403,
                `Caller "${resolvedCaller}" is not authorized to respond to interaction "${qid}"`,
              );
            }
          },
        }
      : undefined;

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

    // 1. Active blocking RPC path: require an atomic pending/escalated -> resolved transition first.
    if (pendingBlocking && !pendingBlocking.resolved) {
      if (interaction) {
        try {
          this.daemon.interactions.respond(
            qid,
            payload.cancel
              ? { outcome: "cancelled", ...(rawAnswerText ? { reason: rawAnswerText } : {}) }
              : {
                  outcome: "answered",
                  ...(summaryText ? { value: summaryText.slice(0, 256), text: summaryText } : {}),
                  ...(flatAnswersRecord ? { answers: flatAnswersRecord } : {}),
                },
            resolvedCaller,
            restrictedAuthOpts,
          );
        } catch (err) {
          if (err instanceof InteractionAlreadyResolvedError) {
            throw new BridgeError(409, err.message, err.code);
          }
          throw err;
        }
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

    // 2. Non-blocking async question path (`agentMessage.questions` or `bridge.ask`):
    // Atomically commit BOTH the interaction resolution AND a uniquely keyed durable reply delivery
    // intent (`reply:<qid>`) into `queued_json` in ONE SQLite transaction so a transient admission
    // failure or daemon restart can NEVER permanently strand a valid answer while independent
    // duplicate replies still deterministically return `409 already_resolved`!
    if (!interaction) {
      throw new BridgeError(409, `Question "${qid}" is no longer pending`, "already_resolved");
    }
    const answerText = summaryText || rawAnswerText;
    const replyTurnId = buildReplyTurnId(qid);
    let replyExpectedGen = 1;
    this.handledReplyInteractionIds.add(qid);
    try {
      this.daemon.db.transaction(() => {
        if (!payload.cancel) {
          const liveRow = this.getTaskRow(taskId);
          this.assertTaskNotDetached(liveRow, taskId);
          if (liveRow.status === "cancelled") {
            throw new BridgeError(
              409,
              `Bridge task "${taskId}" is cancelled and cannot accept question reply "${qid}"`,
              "already_resolved",
            );
          }
          replyExpectedGen = Math.max(1, Number(liveRow.execution_gen ?? 1));
          const candidateTurn = QueuedBridgeTurnSchema.parse({
            turnId: replyTurnId,
            prompt: `[Answer to ${qid}]\n${answerText}`,
            report: liveRow.report_on_turn_end !== 0,
            enqueuedAt: Date.now(),
            source: "send",
          });
          try {
            this.daemon.interactions.respond(
              qid,
              {
                outcome: "answered",
                ...(summaryText
                  ? {
                      value: summaryText.slice(0, 256),
                      text: summaryText,
                      reason: summaryText.slice(0, 4_096),
                    }
                  : {}),
                ...(flatAnswersRecord ? { answers: flatAnswersRecord } : {}),
              },
              resolvedCaller,
              restrictedAuthOpts,
            );
          } catch (err) {
            if (err instanceof InteractionAlreadyResolvedError) {
              throw new BridgeError(409, err.message, err.code);
            }
            throw err;
          }
          const q = parseQueuedTurns(liveRow.queued_json);
          if (!q.some((t) => t.turnId === replyTurnId)) {
            q.push(candidateTurn);
            this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET queued_json = ?, updated_at = ? WHERE task_id = ?`,
              JSON.stringify(q),
              Date.now(),
              taskId,
            );
          }
          return;
        }
        try {
          this.daemon.interactions.respond(
            qid,
            { outcome: "cancelled", ...(rawAnswerText ? { reason: rawAnswerText } : {}) },
            resolvedCaller,
            restrictedAuthOpts,
          );
        } catch (err) {
          if (err instanceof InteractionAlreadyResolvedError) {
            throw new BridgeError(409, err.message, err.code);
          }
          throw err;
        }
      });
    } finally {
      this.handledReplyInteractionIds.delete(qid);
    }
    if (payload.cancel) {
      return { ok: true, qid, taskId, delivery: "cancelled" };
    }
    const isTaskBusy =
      this.activeRuns.has(taskId) ||
      this.preparingTasks.has(taskId) ||
      this.scheduler.hasPendingSlot(taskId) ||
      Boolean(this.externalDispatches.getActiveDispatchForTask(taskId));
    if (isTaskBusy) {
      return { ok: true, qid, taskId, delivery: "queued" };
    }
    try {
      const woken = await this.wake(taskId, { caller: resolvedCaller }, requestCtx);
      const liveRow = this.getTaskRow(taskId);
      const liveGen = liveRow ? Math.max(1, Number(liveRow.execution_gen ?? 1)) : replyExpectedGen;
      // Always reconcile against live post-wake state rather than unconditionally clearing.
      this.reconcileDurableQueueRetry(taskId, liveGen, replyTurnId, 150);
      return { ok: true, qid, taskId, delivery: woken.delivery };
    } catch (wakeErr) {
      // Bind retry strictly to `{ taskId, liveGen, replyTurnId }` so stopping or
      // consuming the turn before the timer fires can never resurrect the task.
      if (!(wakeErr instanceof BridgeError && wakeErr.status === 409)) {
        const liveRow = this.getTaskRow(taskId);
        const liveGen = liveRow ? Math.max(1, Number(liveRow.execution_gen ?? 1)) : replyExpectedGen;
        this.reconcileDurableQueueRetry(taskId, liveGen, replyTurnId, 150);
      }
      throw wakeErr;
    }
  }

  /** Peer-to-peer note between sibling subagents with quiet (non-waking) CC to their parent. */
  async tell(
    rawInput: unknown,
    requestCtx?: BridgeRequestContext,
  ): Promise<{ ok: true; targetTaskId: string; ccRecipient: string; delivery: string }> {
    const input = BridgeTellRequestSchema.parse(rawInput);
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    if (this.isRestrictedCaller(requestCtx)) {
      if (!parsedCaller.taskId) {
        throw new BridgeError(
          403,
          `Scoped caller "${requestCtx?.authenticatedSessionId ?? "scoped"}" cannot invoke bridge tell`,
        );
      }
      if (input.fromTaskId && input.fromTaskId !== parsedCaller.taskId) {
        throw new BridgeError(
          403,
          `Bridge task "${parsedCaller.taskId}" cannot impersonate fromTaskId "${input.fromTaskId}"`,
        );
      }
    }
    const fromTaskId = parsedCaller.taskId ?? input.fromTaskId;
    const senderTask = fromTaskId ? this.resolveTask(fromTaskId) : undefined;
    const target = this.resolveTask(input.targetTask, senderTask?.caller ?? parsedCaller.raw, requestCtx, {
      allowSibling: true,
    });
    if (!target) {
      throw new BridgeError(404, `Target sibling task "${input.targetTask}" not found`);
    }
    this.authorizeBridgeTaskAccess(target.taskId, requestCtx, { allowSibling: true });

    const fromLabel = senderTask?.name ?? senderTask?.taskId ?? parsedCaller.raw;
    const sent = await this.send(
      target.taskId,
      {
        prompt: `[Note from ${fromLabel}]\n${input.message}`,
        caller: target.caller,
      },
      { internalBypassAuth: true },
    );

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
    // Single authoritative approver tuple preserving external ownerHost + parentSessionId across
    // nested `ask` chains with no `full-auto` ancestor.
    const approverTarget = this.resolveApproverTarget(task);
    const approver = approverTarget.principal;
    const reqId = `bap_${randomBytes(4).toString("hex")}`;
    const resolvedParentSessionId = approverTarget.parentSessionId;
    const resolvedOwnerHost = approverTarget.taskId ? undefined : approverTarget.ownerHost;

    const raised = this.daemon.interactions.raise({
      interactionId: reqId,
      scope: `bridge:${task.taskId}`,
      sourceKind: "acp_permission",
      sessionId: req.sessionId,
      responderId: approver,
      ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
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
    requestCtx?: BridgeRequestContext,
  ): { ok: true; reqId: string; decision: "approved" | "denied" } {
    const parsedCaller = this.resolveAuthorizedCallerIdentity(opts.caller, requestCtx);
    const entry = this.pendingApprovals.get(reqId);
    const interaction = this.daemon.interactions.get(reqId);
    if (!entry && !interaction) {
      throw new BridgeError(404, `Approval request "${reqId}" not found`);
    }
    if (interaction && !entry && interaction.sourceKind !== "acp_permission") {
      throw new BridgeError(
        400,
        `Interaction "${reqId}" (sourceKind="${interaction.sourceKind}") is not a permission approval request`,
        "invalid_approval_interaction",
      );
    }
    const taskId =
      entry?.taskId ??
      (interaction?.scope.startsWith("bridge:")
        ? interaction.scope.slice("bridge:".length).trim()
        : undefined);
    if (taskId) {
      this.authorizeBridgeTaskAccess(taskId, requestCtx, { requireChildOnly: true });
      this.assertTaskNotDetached(this.getTaskRow(taskId), taskId);
    } else if (this.isRestrictedCaller(requestCtx)) {
      throw new BridgeError(403, `Scoped caller is not authorized to decide "${reqId}"`);
    }
    const authoritativeApprover =
      entry?.approver ??
      interaction?.responderId?.trim() ??
      (taskId ? (() => { const r = this.getTaskRow(taskId); return r ? this.resolveApprover(decodeTaskRow(r)) : undefined; })() : undefined);
    if (
      authoritativeApprover &&
      !parsedCaller.isUser &&
      parsedCaller.raw !== authoritativeApprover &&
      parsedCaller.taskId
    ) {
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
        this.isRestrictedCaller(requestCtx)
          ? {
              authorizeRespond: (existing) => {
                if (!this.authorizeBridgeInteraction(existing, requestCtx!, "respond")) {
                  throw new BridgeError(
                    403,
                    `Caller "${parsedCaller.raw}" is not authorized to decide "${reqId}"`,
                  );
                }
              },
            }
          : undefined,
      );
    }
    if (entry && !entry.resolved) {
      entry.resolved = true;
      this.pendingApprovals.delete(reqId);
      entry.resolve({ outcome: "selected", optionId });
    }
    return { ok: true, reqId, decision: allow ? "approved" : "denied" };
  }

  /**
   * Non-destructive paginated task & reply reader (`GET /api/bridge/tasks/:ref?view=get`).
   * Pins pagination to immutable `eventSeq` raw replies in `plexus_bridge_events` (returning
   * `eventExpired: true` when purged) and omits unpaginated `lastResult`.
   */
  getTask(
    taskRef: string,
    opts: {
      caller?: string;
      eventSeq?: number;
      replyOffset?: number;
      replyLimit?: number;
    } = {},
    requestCtx?: BridgeRequestContext,
  ): BridgeTaskGetResponse {
    const resolvedCaller = opts.caller
      ? this.resolveAuthorizedCallerIdentity(opts.caller, requestCtx).raw
      : requestCtx?.authenticatedTaskId
        ? `task:${requestCtx.authenticatedTaskId}`
        : undefined;
    const task = this.resolveTask(taskRef, resolvedCaller, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(task.taskId, requestCtx);

    const replyOffset = Math.max(0, Math.floor(opts.replyOffset ?? 0));
    const replyLimit = Math.max(1, Math.min(200_000, Math.floor(opts.replyLimit ?? 16_000)));
    const { lastResult: _omittedLastResult, ...taskWithoutLastResult } = task;

    let rawText = "";
    let resolvedEventSeq: number | undefined = opts.eventSeq;
    let resolvedTurn: number | undefined;

    if (opts.eventSeq !== undefined) {
      const evRow = this.daemon.db
        .prepare(
          `SELECT seq, kind, summary, body, turn
           FROM plexus_bridge_events
           WHERE task_id = ? AND seq = ?
           LIMIT 1`,
        )
        .get(task.taskId, opts.eventSeq) as
        | { seq: number; kind: string; summary: string; body: string | null; turn: number | null }
        | undefined;
      if (!evRow) {
        return BridgeTaskGetResponseSchema.parse({
          ok: true,
          task: taskWithoutLastResult,
          eventSeq: opts.eventSeq,
          replyOffset,
          replyLimit,
          replyTotalChars: 0,
          replyHasMore: false,
          eventExpired: true,
        });
      }
      rawText = evRow.body ?? evRow.summary ?? "";
      resolvedEventSeq = Number(evRow.seq);
      if (evRow.turn !== null && evRow.turn !== undefined) {
        resolvedTurn = Number(evRow.turn);
      }
    } else {
      const latestEv = this.daemon.db
        .prepare(
          `SELECT seq, kind, summary, body, turn
           FROM plexus_bridge_events
           WHERE task_id = ? AND kind IN ('turn_ended', 'failed', 'interrupted')
           ORDER BY seq DESC
           LIMIT 1`,
        )
        .get(task.taskId) as
        | { seq: number; kind: string; summary: string; body: string | null; turn: number | null }
        | undefined;
      if (latestEv) {
        rawText = latestEv.body ?? latestEv.summary ?? "";
        resolvedEventSeq = Number(latestEv.seq);
        if (latestEv.turn !== null && latestEv.turn !== undefined) {
          resolvedTurn = Number(latestEv.turn);
        }
      } else {
        rawText = task.lastResult ?? "";
      }
    }

    const totalChars = rawText.length;
    const { slice, nextEnd } = sliceUtf16Safe(rawText, replyOffset, replyOffset + replyLimit);
    const hasMore = nextEnd < totalChars;

    return BridgeTaskGetResponseSchema.parse({
      ok: true,
      task: taskWithoutLastResult,
      reply: slice,
      ...(resolvedEventSeq !== undefined ? { eventSeq: resolvedEventSeq } : {}),
      ...(resolvedTurn !== undefined ? { turn: resolvedTurn } : {}),
      replyOffset,
      replyLimit,
      replyTotalChars: totalChars,
      replyHasMore: hasMore,
      ...(hasMore ? { nextOffset: nextEnd } : {}),
    });
  }

  /**
   * Returns paginated turn-by-turn history (`GET /api/bridge/tasks/:ref/history`) backed by
   * monotonic `last_turn_seq` / `turnIndex` and explicit `turn_status` boundaries.
   */
  getHistory(
    taskRef: string,
    opts: { caller?: string; beforeTurn?: number; limit?: number } = {},
    requestCtx?: BridgeRequestContext,
  ): BridgeHistoryResponse {
    const resolvedCaller = opts.caller
      ? this.resolveAuthorizedCallerIdentity(opts.caller, requestCtx).raw
      : requestCtx?.authenticatedTaskId
        ? `task:${requestCtx.authenticatedTaskId}`
        : undefined;
    const task = this.resolveTask(taskRef, resolvedCaller, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(task.taskId, requestCtx);

    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 20)));
    const entries = this.daemon.transcripts.list(task.sessionId);

    const turnMap = new Map<
      number,
      {
        turn: number;
        users: string[];
        assistants: string[];
        status?: string;
        startedAt?: number;
        endedAt?: number;
      }
    >();

    for (const entry of entries) {
      if (typeof entry.turnIndex !== "number" || !Number.isFinite(entry.turnIndex)) continue;
      const turnNum = Math.max(0, Math.floor(entry.turnIndex));
      let bucket = turnMap.get(turnNum);
      if (!bucket) {
        bucket = { turn: turnNum, users: [], assistants: [] };
        turnMap.set(turnNum, bucket);
      }
      if (entry.kind === "user_message" && "text" in entry && typeof entry.text === "string") {
        bucket.users.push(entry.text);
        if (bucket.startedAt === undefined || entry.timestamp < bucket.startedAt) {
          bucket.startedAt = entry.timestamp;
        }
      } else if (entry.kind === "text" && "text" in entry && typeof entry.text === "string") {
        bucket.assistants.push(entry.text);
      } else if (entry.kind === "turn_status" && "status" in entry && typeof entry.status === "string") {
        bucket.status = entry.status;
        if (entry.status !== "started") {
          bucket.endedAt = entry.timestamp;
        } else if (bucket.startedAt === undefined) {
          bucket.startedAt = entry.timestamp;
        }
      }
    }

    // Fallback for attached_native external sessions whose pre-attach history only lives in host storage.
    if (turnMap.size === 0 && (task.origin ?? "spawned") === "attached_native" && task.nativeSessionId) {
      const hostKind = normalizeOwnerHostKind(task.nativeHarnessId ?? task.harnessId);
      const ext =
        hostKind === "kettu"
          ? readKettuThreadTurns({ sessionId: task.nativeSessionId, env: this.env })
          : hostKind === "antigravity"
            ? readAntigravityTranscriptTurns({
                sessionId: task.nativeSessionId,
                appDataDir: this.daemon.getAntigravityRuntimeContext()?.appDataDir,
                env: this.env,
              })
            : undefined;
      if (ext?.available) {
        let curTurn = 0;
        for (const e of ext.entries) {
          if (e.kind === "user") {
            curTurn += 1;
            turnMap.set(curTurn, {
              turn: curTurn,
              users: [e.text],
              assistants: [],
              ...(e.createdAt !== undefined ? { startedAt: e.createdAt } : {}),
            });
          } else if (e.kind === "agent" && curTurn > 0) {
            const b = turnMap.get(curTurn)!;
            b.assistants.push(e.text);
            b.status = e.complete ? "completed" : "started";
            if (e.createdAt !== undefined) b.endedAt = e.createdAt;
          }
        }
      }
    }

    let allTurns: BridgeHistoryTurn[] = [...turnMap.values()]
      .sort((a, b) => a.turn - b.turn)
      .map((b) => ({
        turn: b.turn,
        user: b.users.join("\n"),
        assistant: b.assistants.join(""),
        ...(b.status ? { status: b.status } : {}),
        ...(b.startedAt !== undefined ? { startedAt: b.startedAt } : {}),
        ...(b.endedAt !== undefined ? { endedAt: b.endedAt } : {}),
      }));

    if (opts.beforeTurn !== undefined && Number.isFinite(opts.beforeTurn)) {
      const cutoff = Math.floor(opts.beforeTurn);
      allTurns = allTurns.filter((t) => t.turn < cutoff);
    }

    const hasMore = allTurns.length > limit;
    const page = hasMore ? allTurns.slice(allTurns.length - limit) : allTurns;
    const nextBeforeTurn = hasMore && page.length > 0 ? page[0]!.turn : undefined;

    return {
      ok: true,
      taskId: task.taskId,
      sessionId: task.sessionId,
      turns: page,
      hasMore,
      ...(nextBeforeTurn !== undefined ? { nextBeforeTurn } : {}),
    };
  }

  /**
   * Switches a Bridge subagent's model/harness in place via `ModelSwitchService.switchBridgeTaskSession`,
   * enforcing exact `PermissionPolicy` ceilings, generation fencing, persistent handoff, and optional
   * immediate follow-up prompt. Forbidden (`400`) on `attached_native` sessions (use `fork` instead).
   */
  async switchAgent(
    taskRef: string,
    rawInput: unknown = {},
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeSwitchAgentResult> {
    const input = BridgeSwitchAgentRequestSchema.parse(rawInput ?? {});
    const parsedCaller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx);
    const task = this.resolveTask(taskRef, parsedCaller.raw, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(task.taskId, requestCtx);
    this.assertTaskNotDetached(this.getTaskRow(task.taskId), task.taskId);

    if (input.permissionPolicy && input.tier && permissionPolicyToBridgeTier(input.permissionPolicy) !== input.tier) {
      throw new BridgeError(
        400,
        `Conflicting tier "${input.tier}" and permissionPolicy "${input.permissionPolicy}"`,
      );
    }

    return this.daemon.lanes.enqueue(`bridge-task:${task.taskId}`, async () => {
      let freshRow = this.getTaskRow(task.taskId);
      this.assertTaskNotDetached(freshRow, task.taskId);
      let fresh = decodeTaskRow(freshRow);
      const origin: BridgeTaskOrigin = fresh.origin ?? "spawned";
      const expectedGen = Math.max(1, Number(freshRow.execution_gen ?? 1));
      if (origin === "attached_native") {
        throw new BridgeError(
          400,
          `Cannot switch_agent on attached native session "${fresh.taskId}"; use fork to branch onto another agent`,
          "attached_native_switch_unsupported",
        );
      }
      if (
        fresh.status === "running" ||
        fresh.status === "queued" ||
        this.activeRuns.has(fresh.taskId) ||
        this.scheduler.hasPendingSlot(fresh.taskId) ||
        this.preparingTasks.has(fresh.taskId) ||
        parseQueuedTurns(freshRow.queued_json).length > 0 ||
        this.scheduler.hasRetryTimer(fresh.taskId) ||
        this.hasAnyPendingSettlement(fresh.taskId, expectedGen) ||
        this.hasAnyPendingSteerPersistence(fresh.taskId)
      ) {
        throw new BridgeError(
          409,
          `Cannot switch agent while task "${fresh.taskId}" is active or has pending durable work (${fresh.status})`,
          "bridge_task_busy",
        );
      }

      // Compute & validate optional permission policy change strictly against parent/caller/children.
      const currentPolicy = resolveAuthoritativeTaskPermissionPolicy(freshRow);
      const callerTaskRow = parsedCaller.taskId ? this.getTaskRow(parsedCaller.taskId) : undefined;
      const callerPolicy = callerTaskRow ? resolveAuthoritativeTaskPermissionPolicy(callerTaskRow) : undefined;
      const parentRow = fresh.parentTaskId ? this.getTaskRow(fresh.parentTaskId) : undefined;
      const parentPolicy = parentRow ? resolveAuthoritativeTaskPermissionPolicy(parentRow) : undefined;

      let nextPolicy: PermissionPolicy = currentPolicy;
      if (input.permissionPolicy) {
        nextPolicy = input.permissionPolicy;
      } else if (input.tier) {
        let tierDefault = bridgeTierToPermissions(input.tier).permissionPolicy;
        if (callerPolicy && permissionPolicyToBridgeTier(callerPolicy) === input.tier) {
          tierDefault = clampPermissionPolicy(tierDefault, callerPolicy);
        }
        if (parentPolicy && permissionPolicyToBridgeTier(parentPolicy) === input.tier) {
          tierDefault = clampPermissionPolicy(tierDefault, parentPolicy);
        }
        nextPolicy = tierDefault;
      }
      const nextTier = permissionPolicyToBridgeTier(nextPolicy);
      if (nextPolicy !== currentPolicy) {
        if (requestCtx?.isScopedToken && !parsedCaller.taskId) {
          throw new BridgeError(403, `Scoped child session cannot change bridge task permission policy`);
        }
        if (callerTaskRow && callerPolicy && !canDelegatePermissionPolicy(callerPolicy, nextPolicy)) {
          throw new BridgeError(
            403,
            `Caller task "${callerTaskRow.task_id}" (policy="${callerPolicy}") cannot raise policy to "${nextPolicy}"`,
          );
        }
        if (parentRow && parentPolicy && !canDelegatePermissionPolicy(parentPolicy, nextPolicy)) {
          throw new BridgeError(
            403,
            `Cannot raise policy to "${nextPolicy}" above parent policy "${parentPolicy}"`,
          );
        }
        const childRows = this.daemon.db
          .prepare(`SELECT task_id, tier, permission_policy FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
          .all(fresh.taskId) as Array<{
          task_id: string;
          tier: BridgePermissionTier;
          permission_policy?: PermissionPolicy | null;
        }>;
        for (const child of childRows) {
          const cp = resolveAuthoritativeTaskPermissionPolicy(child);
          if (PERMISSION_POLICY_RANK[cp] > PERMISSION_POLICY_RANK[nextPolicy]) {
            throw new BridgeError(
              409,
              `Cannot lower policy to "${nextPolicy}" below child "${child.task_id}" policy "${cp}"`,
            );
          }
        }
      }

      const targetHarness = input.harnessId?.trim() || fresh.harnessId;
      let targetRef: string;
      if (input.model?.trim()) {
        const rawM = input.model.trim();
        const withEffort =
          input.effort?.trim() && !rawM.includes("$") ? `${rawM}$${input.effort.trim()}` : rawM;
        targetRef =
          input.harnessId?.trim() && !withEffort.includes(":")
            ? `${targetHarness}:${withEffort.includes("/") ? withEffort : `${targetHarness}/${withEffort}`}`
            : withEffort;
      } else {
        const effortSuffix = input.effort?.trim() ? `$${input.effort.trim()}` : "";
        targetRef = `${targetHarness}:${targetHarness}/default${effortSuffix}`;
      }

      const oldAdapter = this.daemon.getAdapterForSession(fresh.sessionId, fresh.harnessId);
      const oldInstanceId = this.daemon.getSessionRuntimeInstanceId(fresh.sessionId);
      if (nextPolicy !== currentPolicy) {
        this.policyChangedSessions.add(fresh.sessionId);
      }
      // Fail-closed runtime retirement in `switch_agent`: NEVER suppress teardown failure
      // when retiring an existing runtime (especially on permission downgrade)!
      if (oldAdapter) {
        try {
          await this.daemon.retireSessionRuntimeForPolicyChange(fresh.sessionId, fresh.harnessId);
        } catch (retireErr) {
          const errObj = retireErr as { status?: number; code?: string };
          throw new BridgeError(
            typeof errObj?.status === "number" ? errObj.status : 409,
            retireErr instanceof Error ? retireErr.message : String(retireErr),
            typeof errObj?.code === "string"
              ? errObj.code
              : "stale_permission_runtime_teardown_failed",
          );
        }
      }

      let switchRes;
      try {
        switchRes = await this.daemon.modelSwitch.switchBridgeTaskSession({
          sessionId: fresh.sessionId,
          targetModel: targetRef,
          summarize: input.summarize !== false,
          expectedAdapter: oldAdapter,
          expectedRuntimeInstanceId: oldInstanceId,
          extraSessionMetadata: {
            bridgeTier: nextTier,
            bridgePermissionPolicy: nextPolicy,
          },
          // Verify captured generation, non-detached origin, current Bridge session ownership,
          // AND full transactional permission hierarchy (caller, parent, all children) strictly
          // BEFORE mutating `plexus_sessions` or `plexus_bridge_tasks`.
          verifyBeforeCommit: () => {
            const liveRow = this.getTaskRow(fresh.taskId);
            this.assertTaskNotDetached(liveRow, fresh.taskId);
            if (Math.max(1, Number(liveRow.execution_gen ?? 1)) !== expectedGen) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" was stopped or superseded during switch_agent`,
                "bridge_task_generation_changed",
              );
            }
            if (
              liveRow.status === "running" ||
              liveRow.status === "queued" ||
              liveRow.status === "cancelled" ||
              parseQueuedTurns(liveRow.queued_json).length > 0 ||
              this.scheduler.hasRetryTimer(fresh.taskId) ||
              this.hasAnyPendingSettlement(fresh.taskId, expectedGen) ||
              this.hasAnyPendingSteerPersistence(fresh.taskId)
            ) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" transitioned to "${liveRow.status}" or acquired pending durable work during switch_agent`,
                "bridge_task_busy",
              );
            }
            const liveSess = this.daemon.sessions.getWithMetadata(fresh.sessionId);
            if (
              !liveSess ||
              liveSess.mode !== "bridge" ||
              liveSess.metadata.bridgeTaskId !== fresh.taskId
            ) {
              throw new BridgeError(
                409,
                `Session "${fresh.sessionId}" is no longer owned by bridge task "${fresh.taskId}"`,
                "bridge_task_detached",
              );
            }
            if (nextPolicy !== resolveAuthoritativeTaskPermissionPolicy(liveRow)) {
              this.validatePermissionChangeInTx(fresh.taskId, nextPolicy, {
                ...(parsedCaller.taskId ? { parsedCallerTaskId: parsedCaller.taskId } : {}),
                ...(requestCtx?.isScopedToken ? { isScopedToken: true } : {}),
              });
            }
          },
          commitTaskUpdate: ({ resolved }) => {
            const nowTs = Date.now();
            const upd = this.daemon.db.run(
              `UPDATE plexus_bridge_tasks
               SET harness_id = ?,
                   model_ref = ?,
                   effort = ?,
                   tier = ?,
                   permission_policy = ?,
                   execution_gen = ?,
                   status = 'idle',
                   stalled = 0,
                   last_error = NULL,
                   updated_at = ?
               WHERE task_id = ?
                 AND COALESCE(execution_gen, 1) = ?
                 AND status NOT IN ('running', 'queued', 'cancelled')`,
              resolved.adapter.runtime.harnessId,
              resolved.target.modelId === "default" ? null : `${resolved.target.providerId}/${resolved.target.modelId}`,
              resolved.target.thinking?.mode === "effort" ? (resolved.target.thinking.effort ?? null) : null,
              nextTier,
              nextPolicy,
              expectedGen + 1,
              nowTs,
              fresh.taskId,
              expectedGen,
            );
            if (Number(upd.changes ?? 0) !== 1) {
              throw new BridgeError(
                409,
                `Bridge task "${fresh.taskId}" changed state or generation during switch_agent`,
                "bridge_task_generation_changed",
              );
            }
          },
        });
      } catch (err) {
        if (err instanceof ModelSwitchValidationError) {
          throw new BridgeError(err.status, err.message);
        }
        throw err;
      }

      let delivery: "resumed" | "queued" | "idle" = "idle";
      if (input.prompt?.trim()) {
        const updatedRow = this.getTaskRow(fresh.taskId)!;
        const updatedTask = decodeTaskRow(updatedRow);
        const currentGen = Math.max(1, Number(updatedRow.execution_gen ?? 1));
        const nextAdapter = this.daemon.getAdapterForSession(
          updatedTask.sessionId,
          updatedTask.harnessId,
        );
        if (!nextAdapter || !(await nextAdapter.runtime.isAvailable())) {
          throw new BridgeError(400, `Target harness "${updatedTask.harnessId}" is unavailable`);
        }
        const turn: QueuedBridgeTurn = {
          turnId: `qt_${randomUUID()}`,
          prompt: input.prompt.trim(),
          report: input.report ?? updatedTask.reportOnTurnEnd ?? true,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          enqueuedAt: Date.now(),
          source: "switch_agent",
        };
        const switchSlot = this.scheduler.reserveOrEnqueue({
          taskId: updatedTask.taskId,
          caller: updatedTask.caller,
          executionGen: currentGen,
          maxActivePerCaller: this.getEffectiveLimits().maxActivePerCaller,
          allowNonQueuedStatus: true,
        });
        if (!switchSlot.reserved) {
          const bumpedGen = this.appendQueuedTurnAtomic(
            updatedTask.taskId,
            currentGen,
            turn,
            Date.now(),
            undefined,
            updatedTask.status === "cancelled" ? { allowCancelledResumeBump: true } : undefined,
          );
          if (bumpedGen === undefined) {
            this.scheduler.deletePendingSlot(updatedTask.taskId);
            throw new BridgeError(
              409,
              `Bridge task "${updatedTask.taskId}" changed state or generation concurrently`,
              "bridge_task_generation_changed",
            );
          }
          if (updatedTask.status !== "cancelled") {
            this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET status = 'queued', updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status != 'cancelled'`,
              Date.now(),
              updatedTask.taskId,
              bumpedGen,
            );
          }
          this.scheduler.setPendingSlot({
            taskId: updatedTask.taskId,
            caller: updatedTask.caller,
            executionGen: bumpedGen,
            allowNonQueuedStatus: true,
          });
          delivery = "queued";
        } else {
          const endSwitchPreparing = this.beginPreparingTask(updatedTask.taskId);
          let switchTransferred = false;
          try {
            await this.ensureLocalBridgeRuntimeReady(updatedTask, nextAdapter, currentGen);
            const committedTurnSeq = this.commitLocalTurnAdmittedInTx({
              taskId: updatedTask.taskId,
              expectedGen: currentGen,
              turn,
              rawPrompt: turn.prompt,
              now: Date.now(),
            });
            this.launchTurnLoop(updatedTask.taskId, turn, currentGen, updatedTask.caller, {
              resumedOrReusedLiveNative: false,
              preCommittedTurnNumber: committedTurnSeq,
              slotToken: switchSlot.slotToken,
            });
            endSwitchPreparing({ reconcile: false });
            switchTransferred = true;
            delivery = "resumed";
          } finally {
            if (!switchTransferred) {
              this.releaseActiveSlot(updatedTask.taskId, switchSlot.slotToken);
              this.drainPendingSlotQueue();
              endSwitchPreparing({ reconcile: true });
            } else {
              endSwitchPreparing({ reconcile: false });
            }
          }
        }
      }

      return {
        task: decodeTaskRow(this.getTaskRow(fresh.taskId)!),
        previousModel: switchRes.previousModel,
        canonicalModel: switchRes.canonicalModel,
        handoffPrepared: switchRes.handoffPrepared,
        delivery,
      };
    });
  }

  /**
   * Stops a task (and by default recursively stops all descendants when `cascade: true`).
   * Bumps `execution_gen`, supersedes active external dispatches, aborts live runs, and cancels
   * pending approvals/questions without leaking concurrency slots.
   */
  async stop(
    taskRef: string,
    rawInput: unknown = {},
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeStopResult> {
    const input = BridgeStopRequestSchema.parse(rawInput ?? {});
    const caller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx).raw;
    const root = this.resolveTask(taskRef, caller, requestCtx);
    if (!root) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    this.authorizeBridgeTaskAccess(root.taskId, requestCtx);
    this.assertTaskNotDetached(this.getTaskRow(root.taskId), root.taskId);

    const now = Date.now();
    // Phase 1 (Synchronous Atomic Subtree Fencing): collect the ENTIRE live subtree,
    // advance every node's `execution_gen`, mark `status = 'cancelled'`, clear queues, and
    // supersede active external dispatches in ONE SQLite transaction BEFORE ANY `await cancelSession()`!
    // This prevents BOTH descendant spawns during cancel AND resurrection by paused `send()` calls.
    const fencedSubtree: BridgeTaskRecord[] = [];
    this.daemon.db.transaction(() => {
      const seen = new Set<string>();
      const queue = [root.taskId];
      while (queue.length > 0) {
        const curId = queue.shift()!;
        if (seen.has(curId)) continue;
        seen.add(curId);
        const row = this.getTaskRow(curId);
        if (!row || isDetachedTaskRow(row)) continue;
        fencedSubtree.push(decodeTaskRow(row));
        if (input.cascade !== false) {
          const children = this.daemon.db
            .prepare(`SELECT task_id FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
            .all(curId) as Array<{ task_id: string }>;
          for (const c of children) {
            if (!seen.has(c.task_id)) queue.push(c.task_id);
          }
        }
      }

      for (const node of [...fencedSubtree].reverse()) {
        // Resolve active turn number BEFORE superseding external dispatches or mutating status.
        const activeTurnNumber = this.resolveActiveTurnNumberForInterruptInTx(node);
        const nextGen = Math.max(1, Number(node.executionGen ?? 1)) + 1;
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks
           SET status = 'cancelled',
               stalled = 0,
               queued_json = '[]',
               execution_gen = COALESCE(execution_gen, 1) + 1,
               updated_at = ?
           WHERE task_id = ?`,
          now,
          node.taskId,
        );
        this.daemon.sessions.updateStatus(node.sessionId, "cancelled", now);
        this.externalDispatches.markActiveDispatchesSuperseded(node.taskId, now);
        this.deleteExecutablePendingSettlementMetaInTx(node.taskId);
        this.appendExplicitTurnCancelledBoundaryInTx({
          taskId: node.taskId,
          sessionId: node.sessionId,
          turnNumber: activeTurnNumber,
          boundaryId: `tx_stop_cancel_${node.taskId}_${nextGen}_${activeTurnNumber ?? 0}`,
          timestamp: now,
          error: `Stopped by ${caller}`,
        });
        const wakes = node.caller !== caller;
        this.recordEvent({
          taskId: node.taskId,
          kind: "cancelled",
          recipient: node.caller,
          summary: `Task ${node.name ?? node.taskId} stopped by ${caller}`,
          wakesWait: wakes,
        });
      }
    });

    // Clear in-memory active structures synchronously, increment `taskStopEpoch` (invalidating
    // any pre-stop `send` waiting on the task lane), AND capture exact Phase-1
    // `stoppedGen` + runtime `instanceId` BEFORE awaiting Phase-2 cancellation so delayed cancel
    // NEVER kills a newer execution on EITHER a replacement runtime OR the reused same instance!
    const phase2CancelTargets: Array<{
      node: BridgeTaskRecord;
      stoppedGen: number;
      adapter?: NonNullable<ReturnType<PlexusDaemon["getAdapterForSession"]>>;
      instanceId?: string;
    }> = [];
    for (const node of [...fencedSubtree].reverse()) {
      this.taskStopEpoch.set(node.taskId, (this.taskStopEpoch.get(node.taskId) ?? 0) + 1);
      this.scheduler.clearExecutionStateForTask(node.taskId);
      this.daemon.invalidateSessionAcquisitions(node.sessionId);
      this.daemon.invalidateActiveTurnsForSession(node.sessionId);
      this.preparingTasks.delete(node.taskId);
      this.activeLoopTokens.delete(node.taskId);
      const active = this.activeRuns.get(node.taskId);
      if (active) {
        if (active.turnTimer) clearTimeout(active.turnTimer);
        if (active.stallTimer) clearTimeout(active.stallTimer);
        active.abortController.abort("stopped");
        this.activeRuns.delete(node.taskId);
      }
      this.cancelPendingApprovalsForTask(node.taskId, node.sessionId, "task_cancelled");

      const isExternalBridgeNative =
        (node.origin ?? "spawned") === "attached_native" &&
        isExternalHostBridgeHarness(node.nativeHarnessId ?? node.harnessId);
      const adapter = !isExternalBridgeNative
        ? this.daemon.getAdapterForSession(node.sessionId, node.harnessId)
        : undefined;
      const instanceId = adapter
        ? this.daemon.getSessionRuntimeInstanceId(node.sessionId)
        : undefined;
      const stoppedGen = Math.max(1, Number(node.executionGen ?? 1)) + 1;
      phase2CancelTargets.push({ node, stoppedGen, adapter, instanceId });
    }

    // Phase 2: Cancel local runtimes explicitly ONLY when BOTH the task's live `execution_gen`
    // STILL equals `stoppedGen` (`status === 'cancelled'`) AND the captured runtime instance still
    // matches Phase 1 (protecting same-instance reuse AND replacement instances without blocking
    // explicit post-stop resumes behind slow child cancellations).
    const stopped: string[] = [];
    const failed: Array<{ taskId: string; error: string }> = [];
    for (const target of phase2CancelTargets) {
      if (target.adapter) {
        try {
          await this.daemon.cancelSessionIfInstanceMatches(
            target.node.sessionId,
            target.adapter,
            target.instanceId,
            () => {
              const live = this.getTaskRow(target.node.taskId);
              return Boolean(
                live &&
                  !isDetachedTaskRow(live) &&
                  live.status === "cancelled" &&
                  Math.max(1, Number(live.execution_gen ?? 1)) === target.stoppedGen,
              );
            },
          );
        } catch (cancelErr) {
          failed.push({
            taskId: target.node.taskId,
            error: cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
          });
          continue;
        }
      }
      stopped.push(target.node.taskId);
    }

    this.drainPendingSlotQueue();
    return { stopped, failed };
  }

  /** Backward-compatible alias for `stop(cascade: true)` returning `{ cancelled, stopped, failed }`. */
  async cancel(
    taskRef: string,
    callerInput?: string,
    requestCtx?: BridgeRequestContext,
  ): Promise<{ cancelled: string[]; stopped: string[]; failed: Array<{ taskId: string; error: string }> }> {
    const res = await this.stop(taskRef, { caller: callerInput, cascade: true }, requestCtx);
    return { cancelled: res.stopped, stopped: res.stopped, failed: res.failed };
  }

  /**
   * Top-level-only non-destructive `attach` binding an existing Plexus session (`attached_plexus`)
   * OR an existing native host session (`attached_native`) as a Bridge subagent with strict
   * writer-lock conflict detection across Group mirrors, Bridge tasks, and standalone sessions.
   */
  async attach(
    rawInput: unknown,
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeAttachResult> {
    if (this.isRestrictedCaller(requestCtx)) {
      throw new BridgeError(
        403,
        "Only top-level non-scoped callers may attach existing sessions to Plexus Bridge",
      );
    }
    const input = BridgeAttachRequestSchema.parse(rawInput);
    const resolvedCaller = this.resolveThreeAxisCaller({
      rawCaller: input.caller,
      explicitOwnerHost: input.ownerHost,
      explicitOwnerSessionId: input.ownerSessionId,
      requestCtx,
    });
    if (resolvedCaller.taskId) {
      throw new BridgeError(
        403,
        `Bridge subagent "${resolvedCaller.taskId}" is not allowed to attach existing sessions`,
      );
    }

    const caller = resolvedCaller.principalKey;
    const ownerHost = resolvedCaller.ownerHost;
    const ownerSessionId = resolvedCaller.ownerSessionId;
    const reportOnTurnEnd = input.report !== false;
    const now = Date.now();
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;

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

    // ---- Case 1: Attach an existing Plexus session (`attached_plexus`) ----
    // Serialize ownership transfer strictly on `session:${sid}` so an in-flight Standalone /turn
    // acquisition can NEVER overwrite a committed Bridge attachment!
    if (input.sessionId?.trim()) {
      const sid = input.sessionId.trim();
      return this.daemon.lanes.enqueue(`session:${sid}`, async () => {
        const metaRow = this.daemon.sessions.getWithMetadata(sid);
        if (!metaRow) {
          throw new BridgeError(404, `Plexus session "${sid}" not found`);
        }
        if (metaRow.mode === "group") {
          throw new BridgeError(
            409,
            `Session "${sid}" is a Group member mirror and cannot be attached to Bridge`,
            "native_session_already_bound",
          );
        }
        if (metaRow.mode === "workflow") {
          throw new BridgeError(
            409,
            `Session "${sid}" is managed by a Workflow run and cannot be attached to Bridge`,
            "session_already_managed",
          );
        }
        const existingTask = this.daemon.db
          .prepare(
            `SELECT task_id FROM plexus_bridge_tasks
             WHERE session_id = ?
               AND COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1
             LIMIT 1`,
          )
          .get(sid) as { task_id: string } | undefined;
        if (existingTask) {
          throw new BridgeError(
            409,
            `Plexus session "${sid}" is already attached to Bridge task "${existingTask.task_id}"`,
            "session_already_attached",
          );
        }

        const sess = metaRow.session;
        const canonicalHarness = normalizeOwnerHostKind(sess.harnessId) ?? sess.harnessId;
        if (sess.nativeSessionId) {
          this.assertNativeSessionWriterLockFree(canonicalHarness, sess.nativeSessionId, {
            excludeSessionId: sid,
          });
        }

        const taskId = makeTaskId(sess.harnessId);
        // Adopt the authoritative persisted/runtime Standalone effective policy (never blindly
        // defaulting to `"auto-edit"`, preserving legitimate `full-auto` and `ask`).
        const storedPolicy: PermissionPolicy = isValidPermissionPolicy(
          metaRow.metadata.bridgePermissionPolicy,
        )
          ? metaRow.metadata.bridgePermissionPolicy
          : isValidPermissionPolicy(metaRow.metadata.effectivePermissionPolicy)
            ? metaRow.metadata.effectivePermissionPolicy
            : (this.daemon.getSessionRuntimePolicy(sid) ??
                this.daemon.getInheritedHostPermissionPolicy() ??
                this.daemon.harnesses.get(sess.harnessId)?.permissionPolicy ??
                "auto-edit");
        const tier = permissionPolicyToBridgeTier(storedPolicy);
        const priorOwner = {
          mode: metaRow.mode,
          scopeId: metaRow.scopeId,
          ...(sess.parentSessionId ? { parentSessionId: sess.parentSessionId } : {}),
          metadata: metaRow.metadata,
        };
        const entries = this.daemon.transcripts.list(sid);
        const maxTurn = entries.reduce(
          (m, e) => (typeof e.turnIndex === "number" ? Math.max(m, e.turnIndex) : m),
          0,
        );
        const linkedParentSessionId =
          ownerHost === "plexus" && ownerSessionId && ownerSessionId !== sid && this.daemon.sessions.get(ownerSessionId)
            ? ownerSessionId
            : sess.parentSessionId;

        this.daemon.db.transaction(() => {
          this.daemon.db.run(
            `INSERT INTO plexus_bridge_tasks (
              task_id, session_id, name, caller, owner_host, owner_session_id, parent_task_id, depth,
              origin, harness_id, native_harness_id, native_session_id, model_ref, effort, tier,
              permission_policy, report_on_turn_end, execution_gen, last_turn_seq, prior_owner_json,
              cwd, workspace_mode, status, stalled, turns_completed, queued_json, timeout_ms,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 'attached_plexus', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'inherit', 'idle', 0, ?, '[]', ?, ?, ?)`,
            taskId,
            sid,
            input.name ?? null,
            caller,
            ownerHost ?? null,
            ownerSessionId ?? null,
            sess.harnessId,
            canonicalHarness,
            sess.nativeSessionId ?? null,
            sess.modelTarget ? `${sess.modelTarget.providerId}/${sess.modelTarget.modelId}` : null,
            sess.modelTarget?.thinking?.mode === "effort" ? (sess.modelTarget.thinking.effort ?? null) : null,
            tier,
            storedPolicy,
            reportOnTurnEnd ? 1 : 0,
            maxTurn,
            JSON.stringify(priorOwner),
            resolve(input.cwd?.trim() || sess.cwd),
            maxTurn,
            timeoutMs,
            now,
            now,
          );
          this.daemon.sessions.upsert(
            {
              ...sess,
              ...(linkedParentSessionId ? { parentSessionId: linkedParentSessionId } : {}),
              bridgeTaskId: taskId,
              ...(input.role?.trim() ? { role: input.role.trim() } : {}),
              updatedAt: now,
            },
            {
              mode: "bridge",
              scopeId: `bridge:${taskId}`,
              metadata: buildBridgeSessionMetadata({
                taskId,
                caller,
                tier,
                permissionPolicy: storedPolicy,
                origin: "attached_plexus",
                plexusOwnedNativeSession: metaRow.metadata.plexusOwnedNativeSession === true,
                prevMeta: metaRow.metadata,
              }),
            },
          );
        });

        this.recordEvent({
          taskId,
          kind: "spawned",
          recipient: caller,
          summary: `Attached existing Plexus session ${sid} as ${input.name ?? taskId}`,
          wakesWait: false,
        });

        return {
          task: decodeTaskRow(this.getTaskRow(taskId)!),
          origin: "attached_plexus" as const,
        };
      });
    }

    // ---- Case 2: Attach an existing native host session (`attached_native`) ----
    const rawHarnessId = input.harnessId!.trim();
    const canonicalHarness = normalizeOwnerHostKind(rawHarnessId) ?? rawHarnessId;
    const nativeSessionId = input.nativeSessionId!.trim();

    this.assertNativeSessionWriterLockFree(canonicalHarness, nativeSessionId);

    // Resolve authoritative metadata from online bridge or read-only native discovery.
    const bridgeDesc = this.daemon.bridges.findSessionDescriptor(nativeSessionId, canonicalHarness);
    let discoveredTitle = bridgeDesc?.title;
    let discoveredCwd = bridgeDesc?.cwd;
    if (!discoveredCwd || !discoveredTitle) {
      const discovered = discoverNativeHarnessSessionsDetailed({
        harnessId: canonicalHarness,
        unbounded: true,
        includeKettu: canonicalHarness === "kettu",
        env: this.env,
      }).sessions.find((s) => s.nativeSessionId === nativeSessionId);
      if (discovered) {
        if (!discoveredTitle) discoveredTitle = discovered.title;
        if (!discoveredCwd) discoveredCwd = discovered.cwd;
      }
    }

    const resolvedCwd = resolve(
      input.cwd?.trim() ||
        discoveredCwd?.trim() ||
        this.daemon.resolveHostWorkspaceCwd({
          ...(resolvedCaller.callerHost ? { host: resolvedCaller.callerHost } : {}),
          ...(resolvedCaller.callerSessionId ? { sessionId: resolvedCaller.callerSessionId } : {}),
        }) ||
        input.fallbackCwd?.trim() ||
        process.cwd(),
    );

    const taskId = makeTaskId(canonicalHarness);
    const sessionId = `sess_${taskId}`;
    const displayRole =
      input.role?.trim() || input.name || discoveredTitle || `${canonicalHarness} (${nativeSessionId.slice(0, 8)})`;
    const linkedParentSessionId =
      ownerHost === "plexus" && ownerSessionId && this.daemon.sessions.get(ownerSessionId)
        ? ownerSessionId
        : undefined;

    const adapter = isExternalHostBridgeHarness(canonicalHarness)
      ? undefined
      : this.daemon.getAdapter(canonicalHarness);
    const runtimeTier: SessionRecord["runtimeTier"] = adapter?.runtime.tier ?? "L2";
    const modelTarget: ModelTarget = {
      harnessId: canonicalHarness,
      providerId: canonicalHarness,
      modelId: "native",
    };

    const sessionRecord: SessionRecord = {
      sessionId,
      harnessId: canonicalHarness,
      runtimeTier,
      modelTarget,
      nativeSessionId,
      cwd: resolvedCwd,
      workspaceMode: "inherit",
      status: "idle",
      ...(linkedParentSessionId ? { parentSessionId: linkedParentSessionId } : {}),
      bridgeTaskId: taskId,
      role: displayRole,
      createdAt: now,
      updatedAt: now,
    };

    this.daemon.db.transaction(() => {
      this.daemon.db.run(
        `INSERT INTO plexus_bridge_tasks (
          task_id, session_id, name, caller, owner_host, owner_session_id, parent_task_id, depth,
          origin, harness_id, native_harness_id, native_session_id, tier, permission_policy,
          report_on_turn_end, execution_gen, last_turn_seq, cwd, workspace_mode, status,
          stalled, turns_completed, queued_json, timeout_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 'attached_native', ?, ?, ?, 'full', 'full-auto', ?, 1, 0, ?, 'inherit', 'idle', 0, 0, '[]', ?, ?, ?)`,
        taskId,
        sessionId,
        input.name ?? null,
        caller,
        ownerHost ?? null,
        ownerSessionId ?? null,
        canonicalHarness,
        canonicalHarness,
        nativeSessionId,
        reportOnTurnEnd ? 1 : 0,
        resolvedCwd,
        timeoutMs,
        now,
        now,
      );
      this.daemon.sessions.upsert(sessionRecord, {
        mode: "bridge",
        scopeId: `bridge:${taskId}`,
        metadata: buildBridgeSessionMetadata({
          taskId,
          caller,
          tier: "full",
          permissionPolicy: "full-auto",
          origin: "attached_native",
          plexusOwnedNativeSession: false,
        }),
      });
    });

    this.recordEvent({
      taskId,
      kind: "spawned",
      recipient: caller,
      summary: `Attached native ${canonicalHarness} session ${nativeSessionId} as ${input.name ?? taskId}`,
      wakesWait: false,
    });

    return {
      task: decodeTaskRow(this.getTaskRow(taskId)!),
      origin: "attached_native",
    };
  }

  /** Returns true if another Group member, active Bridge task, or active session owns `(harnessId, nativeSessionId)`. */
  hasConflictingNativeWriter(
    canonicalHarness: string,
    nativeSessionId: string,
    excludeSessionId?: string,
  ): boolean {
    try {
      this.assertNativeSessionWriterLockFree(canonicalHarness, nativeSessionId, {
        excludeSessionId,
      });
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Normalized `(harnessId, nativeSessionId)` writer-lock conflict guard across Group members,
   * live (non-detached) attached Bridge tasks, and active standalone Plexus sessions.
   */
  assertNativeSessionWriterLockFree(
    canonicalHarness: string,
    nativeSessionId: string,
    opts?: { excludeSessionId?: string },
  ): void {
    assertNormalizedNativeWriterLockFree(this.daemon, canonicalHarness, nativeSessionId, {
      ...(opts?.excludeSessionId ? { excludeSessionId: opts.excludeSessionId } : {}),
      hasInFlightNativeWriter: (h, nid, exc) => this.daemon.hasInFlightNativeWriter(h, nid, exc),
      createConflictError: (msg) => new BridgeError(409, msg, "native_session_already_bound"),
    });
  }

  /**
   * Top-level-only non-destructive `detach`: stops active turns, retains any `superseded` external
   * dispatch rows (preventing cross-generation misattribution on re-attach), restores `prior_owner_json`
   * for `attached_plexus`, and NEVER calls `clearNativeSession()` or deletes user native files!
   */
  async detach(
    taskRef: string,
    rawInput: unknown = {},
    requestCtx?: BridgeRequestContext,
  ): Promise<BridgeDetachResult> {
    if (this.isRestrictedCaller(requestCtx)) {
      throw new BridgeError(
        403,
        "Only top-level non-scoped callers may detach sessions from Plexus Bridge",
      );
    }
    const input = BridgeDetachRequestSchema.parse(rawInput ?? {});
    const caller = this.resolveAuthorizedCallerIdentity(input.caller, requestCtx).raw;
    const task = this.resolveTask(taskRef, caller, requestCtx);
    if (!task) {
      throw new BridgeError(404, `Bridge task "${taskRef}" not found`);
    }
    const row = this.getTaskRow(task.taskId);
    this.assertTaskNotDetached(row, task.taskId);
    const origin: BridgeTaskOrigin = (row.origin as BridgeTaskOrigin | null) ?? "spawned";
    if (origin === "spawned") {
      throw new BridgeError(
        400,
        `Bridge task "${task.taskId}" was spawned by Bridge and cannot be detached; use stop instead`,
      );
    }

    const runDetach = async (): Promise<BridgeDetachResult> => {
      const now = Date.now();
      const fencedDescendants: Array<{ task: BridgeTaskRecord; prevGen: number }> = [];
      let restored = false;
      let restoredEffectivePolicy: PermissionPolicy | undefined;
      let restoredNativeUnrestricted = false;
      const isCliAttachedNative =
        origin === "attached_native" &&
        !isExternalHostBridgeHarness(task.nativeHarnessId ?? task.harnessId);
      const detachNativeHarness = row.native_harness_id ?? row.harness_id;
      const detachNativeId = row.native_session_id?.trim();
      const detachNativeTargets =
        isCliAttachedNative && detachNativeHarness && detachNativeId
          ? [{ harnessId: detachNativeHarness, nativeSessionId: detachNativeId }]
          : [];
      const teardownLeases = this.daemon.beginNativeWriterTeardownLeases(
        "detach",
        task.sessionId,
        detachNativeTargets,
      );
      let detachTxCommitted = false;
      let detachConfirmedExited = !isCliAttachedNative;

      try {
        this.daemon.db.transaction(() => {
        // Re-verify non-detached ownership inside the transaction so repeat detach can NEVER overwrite
        // newer bindings on the restored session.
        const liveRow = this.getTaskRow(task.taskId);
        this.assertTaskNotDetached(liveRow, task.taskId);

        // Atomically collect & fence ALL non-detached descendants so no child remains attached to
        // a detached/historical ancestor or leaks approval requests to the former owner!
        const seen = new Set<string>([task.taskId]);
        const queue: string[] = [];
        const rootChildren = this.daemon.db
          .prepare(`SELECT task_id FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
          .all(task.taskId) as Array<{ task_id: string }>;
        for (const c of rootChildren) {
          if (!seen.has(c.task_id)) {
            seen.add(c.task_id);
            queue.push(c.task_id);
          }
        }
        while (queue.length > 0) {
          const cid = queue.shift()!;
          const crow = this.getTaskRow(cid);
          if (!crow || isDetachedTaskRow(crow)) continue;
          fencedDescendants.push({
            task: decodeTaskRow(crow),
            prevGen: Math.max(1, Number(crow.execution_gen ?? 1)),
          });
          const grandchildren = this.daemon.db
            .prepare(`SELECT task_id FROM plexus_bridge_tasks WHERE parent_task_id = ?`)
            .all(cid) as Array<{ task_id: string }>;
          for (const gc of grandchildren) {
            if (!seen.has(gc.task_id)) {
              seen.add(gc.task_id);
              queue.push(gc.task_id);
            }
          }
        }

        for (const entry of [...fencedDescendants].reverse()) {
          const desc = entry.task;
          // Resolve active turn number BEFORE superseding external dispatches or mutating status.
          const descActiveTurn = this.resolveActiveTurnNumberForInterruptInTx(desc);
          const descNextGen = entry.prevGen + 1;
          this.daemon.db.run(
            `UPDATE plexus_bridge_tasks
             SET status = 'cancelled',
                 stalled = 0,
                 queued_json = '[]',
                 execution_gen = COALESCE(execution_gen, 1) + 1,
                 updated_at = ?
             WHERE task_id = ?`,
            now,
            desc.taskId,
          );
          this.daemon.sessions.updateStatus(desc.sessionId, "cancelled", now);
          this.externalDispatches.markActiveDispatchesSuperseded(desc.taskId, now);
          this.deleteExecutablePendingSettlementMetaInTx(desc.taskId);
          this.appendExplicitTurnCancelledBoundaryInTx({
            taskId: desc.taskId,
            sessionId: desc.sessionId,
            turnNumber: descActiveTurn,
            boundaryId: `tx_detach_cancel_${desc.taskId}_${descNextGen}_${descActiveTurn ?? 0}`,
            timestamp: now,
            error: `Stopped because parent ${task.taskId} was detached`,
          });
          this.recordEvent({
            taskId: desc.taskId,
            kind: "cancelled",
            recipient: desc.caller,
            summary: `Descendant ${desc.name ?? desc.taskId} stopped because parent ${task.taskId} was detached`,
            wakesWait: false,
          });
        }

        // Resolve root active turn BEFORE superseding dispatches; skip `attached_native` whose mirror session is deleted below.
        const rootActiveTurn =
          origin !== "attached_native"
            ? this.resolveActiveTurnNumberForInterruptInTx(decodeTaskRow(liveRow))
            : undefined;
        const rootNextGen = Math.max(1, Number(liveRow.execution_gen ?? 1)) + 1;

        // Retain superseded dispatch rows (NEVER deleting immediately!) to prevent late G1 settling G2.
        this.externalDispatches.markActiveDispatchesSuperseded(task.taskId, now);
        this.deleteExecutablePendingSettlementMetaInTx(task.taskId);
        if (origin !== "attached_native") {
          this.appendExplicitTurnCancelledBoundaryInTx({
            taskId: task.taskId,
            sessionId: task.sessionId,
            turnNumber: rootActiveTurn,
            boundaryId: `tx_detach_cancel_${task.taskId}_${rootNextGen}_${rootActiveTurn ?? 0}`,
            timestamp: now,
            error: `Detached by ${caller}`,
          });
        }

        if (origin === "attached_plexus") {
          let prior: {
            mode?: string;
            scopeId?: string;
            parentSessionId?: string;
            metadata?: Record<string, unknown>;
          } = {};
          if (liveRow.prior_owner_json) {
            try {
              prior = JSON.parse(liveRow.prior_owner_json) as typeof prior;
            } catch {
              prior = {};
            }
          }
          const curMeta = this.daemon.sessions.getWithMetadata(task.sessionId);
          if (curMeta && curMeta.mode === "bridge" && curMeta.metadata.bridgeTaskId === task.taskId) {
            const restoredMeta = { ...(prior.metadata ?? curMeta.metadata) };
            delete restoredMeta.bridgeTaskId;
            delete restoredMeta.bridgeCaller;
            delete restoredMeta.bridgeTier;
            delete restoredMeta.bridgeOrigin;
            delete restoredMeta.bridgePermissionPolicy;
            restoredNativeUnrestricted = restoredMeta.nativeUnrestricted === true;
            restoredEffectivePolicy = restoredNativeUnrestricted
              ? "full-auto"
              : isValidPermissionPolicy(restoredMeta.effectivePermissionPolicy)
                ? restoredMeta.effectivePermissionPolicy
                : (this.daemon.getInheritedHostPermissionPolicy() ??
                    this.daemon.harnesses.get(task.harnessId)?.permissionPolicy ??
                    "auto-edit");
            const restoredSession: SessionRecord = {
              ...curMeta.session,
              status: "idle",
              updatedAt: now,
            };
            delete restoredSession.bridgeTaskId;
            if (prior.parentSessionId) {
              restoredSession.parentSessionId = prior.parentSessionId;
            } else {
              delete restoredSession.parentSessionId;
            }
            this.daemon.sessions.upsert(restoredSession, {
              mode: prior.mode ?? "session",
              scopeId: prior.scopeId ?? `session:${task.sessionId}`,
              metadata: restoredMeta,
            });
            restored = true;
          }
        } else if (origin === "attached_native") {
          // Delete ONLY the synthetic Plexus mirror session row if still owned by this task — NEVER touch user native session files!
          const curMeta = this.daemon.sessions.getWithMetadata(task.sessionId);
          if (curMeta && curMeta.mode === "bridge" && curMeta.metadata.bridgeTaskId === task.taskId) {
            this.daemon.sessions.delete(task.sessionId);
          }
        }

        // Mark task detached & release alias while preserving row + `superseded` external dispatch audit history.
        this.daemon.db.run(
          `UPDATE plexus_bridge_tasks
           SET status = 'cancelled',
               name = NULL,
               stalled = 0,
               queued_json = '[]',
               execution_gen = COALESCE(execution_gen, 1) + 1,
               prior_owner_json = ?,
               updated_at = ?
           WHERE task_id = ?`,
          JSON.stringify({ detached: true, detachedAt: now }),
          now,
          task.taskId,
        );
      });
      detachTxCommitted = true;

      // Synchronously clear mutable execution state while preserving accepted steer audit obligations.
      for (const node of [...fencedDescendants.map((d) => d.task).reverse(), task]) {
        this.taskStopEpoch.set(node.taskId, (this.taskStopEpoch.get(node.taskId) ?? 0) + 1);
        this.scheduler.clearExecutionStateForTask(node.taskId);
        this.daemon.invalidateSessionAcquisitions(node.sessionId);
        this.daemon.invalidateActiveTurnsForSession(node.sessionId);
        this.preparingTasks.delete(node.taskId);
        this.activeLoopTokens.delete(node.taskId);
        const active = this.activeRuns.get(node.taskId);
        if (active) {
          if (active.turnTimer) clearTimeout(active.turnTimer);
          if (active.stallTimer) clearTimeout(active.stallTimer);
          active.abortController.abort("stopped");
          this.activeRuns.delete(node.taskId);
        }
        this.cancelPendingApprovalsForTask(node.taskId, node.sessionId, "task_detached");
      }

      // Cancel fenced descendant local runtimes best-effort (checking live stoppedGen & instance).
      for (const entry of [...fencedDescendants].reverse()) {
        const desc = entry.task;
        const isExtDesc =
          (desc.origin ?? "spawned") === "attached_native" &&
          isExternalHostBridgeHarness(desc.nativeHarnessId ?? desc.harnessId);
        if (!isExtDesc) {
          const adp = this.daemon.getAdapterForSession(desc.sessionId, desc.harnessId);
          if (adp) {
            const inst = this.daemon.getSessionRuntimeInstanceId(desc.sessionId);
            const descStoppedGen = entry.prevGen + 1;
            await this.daemon
              .cancelSessionIfInstanceMatches(desc.sessionId, adp, inst, () => {
                const live = this.getTaskRow(desc.taskId);
                return Boolean(
                  live &&
                    !isDetachedTaskRow(live) &&
                    live.status === "cancelled" &&
                    Math.max(1, Number(live.execution_gen ?? 1)) === descStoppedGen,
                );
              })
              .catch(() => {});
          }
        }
      }

      // Reconcile restored Standalone runtime policy: if the live runtime handle diverges from the
      // restored Standalone effective policy (or is unverified), retire it fail-closed while
      // preserving the native session ID & files!
      if (origin === "attached_plexus" && restored && restoredEffectivePolicy && !restoredNativeUnrestricted) {
        const currentInst = this.daemon.getSessionRuntimeInstanceId(task.sessionId);
        const livePolicy = currentInst
          ? this.daemon.getSessionRuntimePolicy(task.sessionId, currentInst)
          : undefined;
        if (currentInst && livePolicy !== restoredEffectivePolicy) {
          try {
            await this.daemon.retireSessionRuntimeForPolicyChange(task.sessionId, task.harnessId);
          } catch {
            // Runtime is marked tainted fail-closed by retireSessionRuntimeForPolicyChange;
            // Standalone /turn also enforces the policy-aware reuse guard.
          }
        }
      }

      // Retire detached synthetic mirror runtime for CLI attached_native tasks while holding
      // independent teardown leases; keep leases quarantined fail-closed on unconfirmed exit.
      if (isCliAttachedNative) {
        const retired = await this.daemon
          .retireSessionRuntimeForDeletion(task.sessionId, task.harnessId)
          .catch(() => ({ confirmedExited: false }));
        detachConfirmedExited = retired.confirmedExited;
      }

      this.notifyWaiters(task.caller);
      this.drainPendingSlotQueue();

      return {
        ok: true,
        taskId: task.taskId,
        sessionId: task.sessionId,
        origin,
        restored,
      };
      } finally {
        teardownLeases.releaseIfSafe({
          ownershipRemoved: detachTxCommitted,
          confirmedExited: detachConfirmedExited,
        });
      }
    };

    if (origin === "attached_plexus") {
      return this.daemon.lanes.enqueue(`session:${task.sessionId}`, runDetach);
    }
    return runDetach();
  }

  /**
   * Returns the normalized `(harnessId, nativeSessionId)` lock target for the active
   * (non-detached) Bridge task owning `sessionId`, if any, so `DELETE /api/sessions/:id`
   * holds the native writer lease across runtime teardown.
   */
  getNativeWriterTargetForSession(
    sessionId: string,
  ): { harnessId: string; nativeSessionId: string } | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    const row = this.daemon.db
      .prepare(
        `SELECT COALESCE(native_harness_id, harness_id) AS h, native_session_id
         FROM plexus_bridge_tasks
         WHERE session_id = ?
           AND (prior_owner_json IS NULL OR COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1)
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId) as { h: string | null; native_session_id: string | null } | undefined;
    const nativeId = row?.native_session_id?.trim();
    const harnessId = row?.h?.trim();
    if (!nativeId || !harnessId) return undefined;
    return { harnessId, nativeSessionId: nativeId };
  }

  /**
   * Deletes persisted Bridge state for `sessionId` inside the caller's active SQLite transaction
   *. In-memory cancellation and filesystem cleanup MUST run post-commit via
   * `disarmDeletedTaskInMemory()` and `cleanupDeletedTaskPostCommit()`.
   */
  deleteTaskBySessionInTx(sessionId: string): {
    taskId: string;
    sessionId: string;
    caller: string;
    origin: BridgeTaskOrigin;
    worktreePath?: string;
    repoRoot?: string;
  } | undefined {
    const row = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_tasks
         WHERE session_id = ?
           AND (prior_owner_json IS NULL OR COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1)
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId) as RawBridgeTaskRow | undefined;
    if (!row) return undefined;

    const taskId = row.task_id;
    const now = Date.now();
    this.externalDispatches.markActiveDispatchesSuperseded(taskId, now);
    this.daemon.outbox.cancelByBridgeTask(taskId);
    this.daemon.db.run(`DELETE FROM plexus_bridge_events WHERE task_id = ?`, taskId);
    this.daemon.db.run(`DELETE FROM plexus_bridge_cursors WHERE task_id = ?`, taskId);
    this.daemon.db.run(`DELETE FROM plexus_bridge_tasks WHERE task_id = ?`, taskId);
    this.deleteAllPendingSettlementMetaInTx(taskId);
    return {
      taskId,
      sessionId,
      caller: row.caller,
      origin: (row.origin as BridgeTaskOrigin | null) ?? "spawned",
      ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
      ...(row.repo_root ? { repoRoot: row.repo_root } : {}),
    };
  }

  /** Synchronously cancels in-memory runs, timers, and pending approvals strictly post-commit. */
  disarmDeletedTaskInMemory(deleted: { taskId: string; sessionId: string }): void {
    this.taskStopEpoch.set(deleted.taskId, (this.taskStopEpoch.get(deleted.taskId) ?? 0) + 1);
    this.scheduler.clearTask(deleted.taskId);
    this.daemon.invalidateActiveTurnsForSession(deleted.sessionId);
    this.preparingTasks.delete(deleted.taskId);
    this.activeLoopTokens.delete(deleted.taskId);
    const active = this.activeRuns.get(deleted.taskId);
    if (active) {
      if (active.turnTimer) clearTimeout(active.turnTimer);
      if (active.stallTimer) clearTimeout(active.stallTimer);
      active.abortController.abort("stopped");
      this.activeRuns.delete(deleted.taskId);
    }
    for (const [reqId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.taskId === deleted.taskId && !pending.resolved) {
        pending.resolved = true;
        this.pendingApprovals.delete(reqId);
        pending.resolve({ outcome: "cancelled" });
      }
    }
    for (const [qid, pending] of [...this.pendingUserInputs.entries()]) {
      if (pending.taskId === deleted.taskId && !pending.resolved) {
        pending.resolved = true;
        this.pendingUserInputs.delete(qid);
        pending.resolve({ outcome: "cancelled" });
      }
    }
  }

  /** Removes isolated worktree (post runtime termination) and wakes waiting callers/slots. */
  async cleanupDeletedTaskPostCommit(deleted: {
    caller: string;
    origin: BridgeTaskOrigin;
    worktreePath?: string;
    repoRoot?: string;
  }): Promise<void> {
    if (deleted.worktreePath && deleted.origin === "spawned") {
      await removeBridgeWorktree({
        repoRoot: deleted.repoRoot,
        worktreePath: deleted.worktreePath,
      }).catch(() => {});
    }
    this.notifyWaiters(deleted.caller);
    this.drainPendingSlotQueue();
  }

  /** Cancels any active bridge run and removes bridge SQLite state associated with a deleted session. */
  async deleteTaskBySession(sessionId: string): Promise<boolean> {
    const deleted = this.daemon.db.transaction(() => this.deleteTaskBySessionInTx(sessionId));
    if (!deleted) return false;
    this.disarmDeletedTaskInMemory(deleted);
    await this.cleanupDeletedTaskPostCommit(deleted);
    return true;
  }

  /**
   * Garbage-collects settled tasks with no active descendants, no pending approvals,
   * and NO active Outbox / pre-enqueue wakeup delivery references (via `plexus_outbox`
   * indexed columns and `db.getMeta(WAKEUP_CURSOR_META_KEY)`), cleans strictly isolated
   * Plexus-owned artifacts ONLY for `origin === "spawned"`, and reclaims WAL pages.
   */
  gc(
    opts: { caller?: string; olderThanMs?: number; vacuum?: boolean } = {},
    requestCtx?: BridgeRequestContext,
  ): BridgeGcResult {
    const parsedCaller = this.resolveAuthorizedCallerIdentity(opts.caller, requestCtx);
    if (this.isRestrictedCaller(requestCtx) || parsedCaller.taskId) {
      throw new BridgeError(
        403,
        `Bridge subagent "${parsedCaller.taskId ?? requestCtx?.authenticatedSessionId ?? "scoped"}" is not allowed to run gc`,
      );
    }
    const now = Date.now();
    const cutoff = opts.olderThanMs !== undefined ? now - opts.olderThanMs : Number.MAX_SAFE_INTEGER;
    const rawCursor = this.daemon.db.getMeta(WAKEUP_CURSOR_META_KEY);
    const durableHostWakeupCursor =
      rawCursor !== undefined && /^\d+$/.test(rawCursor.trim())
        ? Number.parseInt(rawCursor.trim(), 10)
        : undefined;

    const candidates = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_tasks
         WHERE status IN ('idle', 'failed', 'interrupted', 'cancelled')
           AND updated_at <= ?`,
      )
      .all(cutoff) as unknown as RawBridgeTaskRow[];

    const removed: string[] = [];
    for (const row of candidates) {
      const origin: BridgeTaskOrigin = (row.origin as BridgeTaskOrigin | null) ?? "spawned";
      // Live (non-detached) attachments MUST NEVER be silently orphaned by GC.
      if (origin !== "spawned" && !isDetachedTaskRow(row)) {
        continue;
      }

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

      // End-to-end delivery protection (1): active external dispatches.
      const activeExt = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_bridge_external_dispatches
           WHERE task_id = ? AND state IN ('pending_send', 'dispatched') LIMIT 1`,
        )
        .get(row.task_id);
      if (activeExt) continue;

      // End-to-end delivery protection (2): any active Outbox row referencing this task!
      const activeOutboxRef = this.daemon.db
        .prepare(
          `SELECT 1 FROM plexus_outbox
           WHERE status IN ('pending', 'running', 'parked_offline')
             AND bridge_task_id = ?
           LIMIT 1`,
        )
        .get(row.task_id);
      if (activeOutboxRef) continue;

      // End-to-end delivery protection (3): any wakeup-eligible event committed above durableHostWakeupCursor!
      if (durableHostWakeupCursor !== undefined) {
        const unconsumedBusEvent = this.daemon.db
          .prepare(
            `SELECT 1 FROM plexus_bridge_events
             WHERE task_id = ?
               AND kind IN ('turn_ended', 'failed', 'interrupted')
               AND bus_event_seq IS NOT NULL
               AND bus_event_seq > ?
             LIMIT 1`,
          )
          .get(row.task_id, durableHostWakeupCursor);
        if (unconsumedBusEvent) continue;
      }

      // Never GC tasks with durable queued work, active scheduler obligations, or pending settlements!
      if (
        parseQueuedTurns(row.queued_json).length > 0 ||
        this.scheduler.hasActiveSlot(row.task_id) ||
        this.scheduler.hasPendingSlot(row.task_id) ||
        this.scheduler.hasRetryTimer(row.task_id) ||
        this.hasAnyPendingSettlement(row.task_id, Math.max(1, Number(row.execution_gen ?? 1))) ||
        this.hasAnyPendingSteerPersistence(row.task_id) ||
        this.activeRuns.has(row.task_id) ||
        this.preparingTasks.has(row.task_id)
      ) {
        continue;
      }

      const deletedInTx = this.daemon.db.transaction(() => {
        const freshRow = this.getTaskRow(row.task_id);
        if (!freshRow) return false;
        if (
          freshRow.status !== "idle" &&
          freshRow.status !== "failed" &&
          freshRow.status !== "interrupted" &&
          freshRow.status !== "cancelled"
        ) {
          return false;
        }
        if (parseQueuedTurns(freshRow.queued_json).length > 0) return false;
        if (
          this.hasAnyPendingSettlement(
            row.task_id,
            Math.max(1, Number(freshRow.execution_gen ?? 1)),
          ) ||
          this.hasAnyPendingSteerPersistence(row.task_id)
        ) {
          return false;
        }
        this.daemon.db.run(`DELETE FROM plexus_bridge_tasks WHERE task_id = ?`, row.task_id);
        this.daemon.db.run(`DELETE FROM plexus_bridge_cursors WHERE task_id = ?`, row.task_id);
        this.deleteAllPendingSettlementMetaInTx(row.task_id);
        return true;
      });
      if (!deletedInTx) continue;
      this.scheduler.clearTask(row.task_id);
      if (origin === "spawned") {
        const sessionMeta = this.daemon.sessions.getWithMetadata(row.session_id);
        if (sessionMeta) {
          cleanupPlexusOwnedNativeSessionArtifacts({
            harnessId: sessionMeta.session.harnessId,
            nativeSessionId: sessionMeta.session.nativeSessionId,
            sessionId: row.session_id,
            plexusOwnedNativeSession: sessionMeta.metadata.plexusOwnedNativeSession === true,
            harnessStateDir: this.daemon.paths.harnessStateDir,
            strictIsolatedOnly: true,
          });
          this.daemon.sessions.clearNativeSession(row.session_id);
        }
        if (row.worktree_path) {
          void removeBridgeWorktree({
            repoRoot: row.repo_root ?? undefined,
            worktreePath: row.worktree_path,
          }).catch(() => {});
        }
      }
      removed.push(row.task_id);
    }

    const retention = this.daemon.settings.get().retention;
    const bridgeEventCutoff =
      opts.olderThanMs !== undefined
        ? now - opts.olderThanMs
        : now - (retention?.busEventMaxAgeDays ?? 7) * 86_400_000;
    const prunedBridgeEvents =
      durableHostWakeupCursor !== undefined
        ? Number(
            this.daemon.db.run(
              `DELETE FROM plexus_bridge_events
               WHERE created_at < ?
                 AND (delivered_batch_id IS NOT NULL OR wakes_wait = 0)
                 AND NOT EXISTS (
                   SELECT 1 FROM plexus_outbox o
                   WHERE o.status IN ('pending', 'running', 'parked_offline')
                     AND o.bridge_task_id = plexus_bridge_events.task_id
                     AND o.bridge_event_seq = plexus_bridge_events.seq
                 )
                 AND (
                   bus_event_seq IS NULL
                   OR bus_event_seq <= ?
                 )`,
              bridgeEventCutoff,
              durableHostWakeupCursor,
            ).changes ?? 0,
          )
        : Number(
            this.daemon.db.run(
              `DELETE FROM plexus_bridge_events
               WHERE created_at < ?
                 AND (delivered_batch_id IS NOT NULL OR wakes_wait = 0)
                 AND NOT EXISTS (
                   SELECT 1 FROM plexus_outbox o
                   WHERE o.status IN ('pending', 'running', 'parked_offline')
                     AND o.bridge_task_id = plexus_bridge_events.task_id
                     AND o.bridge_event_seq = plexus_bridge_events.seq
                 )`,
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
    this.externalDispatches.dispose();
    this.unsubscribeInteractionResolved();
    for (const t of this.parentDeliveryRetryTimers.values()) clearTimeout(t);
    this.parentDeliveryRetryTimers.clear();
    if (this.startupReplyDrainTimer) {
      clearTimeout(this.startupReplyDrainTimer);
      this.startupReplyDrainTimer = undefined;
    }
    this.scheduler.clearAll();
    this.activeLoopTokens.clear();
    this.injectedHandoffByRuntimeInstance.clear();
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
    this.preparingTasks.clear();
    this.inFlightParentDeliveries.clear();
    for (const timer of this.parentDeliveryRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.parentDeliveryRetryTimers.clear();
    for (const set of this.waiters.values()) {
      for (const entry of [...set]) entry.signal();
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
