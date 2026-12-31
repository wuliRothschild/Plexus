import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  RebindWorkflowOwnerRequestSchema,
  WORKFLOW_RUNS_LIMITS,
  classifyRuntimeError,
  detectProviderErrorBannerInText,
  formatModelRef,
  isPausableProviderErrorKind,
  normalizeOwnerHostKind,
  type HarnessAdapter,
  type OwnerHostKind,
  type PermissionPolicy,
  type RebindWorkflowOwnerRequest,
  type ResumeRejectedCode,
  type SessionRecord,
  type WakeupStatusSummary,
  type WorkflowOwnerView,
} from "@plexus/protocol";
export type { ResumeRejectedCode };
import {
  MODEL_UNRESOLVED_CODE,
  canonicalJson,
  didLastReplayViolateSettleOrder,
  refToString,
  type ImportedRunCache,
  type JournalStorePort,
  type JsonSchema,
  type PersonaSpec,
  type RunEvent,
  type RunRecord,
  type RunSettlement,
  type RunStopMeta,
  type RunStopReason,
  type StoredEvent,
  validate,
  type WorkflowEngine,
} from "@plexus/workflow-engine";
import {
  reduceWorkflowRunsState,
  type CreateWorkflowCausalityGraph,
  type WorkflowRunsState,
  type WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import { runWorkflowScript } from "@plexus/workflow-sandbox";
import { normalizeWorkspacePathKey } from "../../config/paths.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import { resolveEffectiveOwnerHost } from "../../daemon/owner-target.js";
import { holeInteractionId } from "../../bus/interactions.js";
import { cleanupPlexusOwnedNativeSessionArtifacts } from "../../runtime/model-switch-service.js";
import type { SqliteJournalStore } from "../../storage/sqlite-journal-store.js";
import {
  buildActorCheckpointSeed,
  mergePreservedLogicalSessionMetadata,
} from "./checkpoint-seed.js";
import { compileHolePatch, compileWorkflowOnce, sha256Hex, type CompiledWorkflowArtifact } from "./compile.js";
import {
  PlexusWorkflowDriver,
  resolveOwningAdapterAndTarget,
  resolveOwningAdapterStatic,
  validateModelReasoningSupport,
} from "./driver.js";
import {
  AmendPredecessorError,
  buildImportedCacheFromJournal,
  validatePredecessorMessageBoundaries,
} from "./imported-cache.js";
import {
  overlayActorResolvedModels,
  projectColdRunState as projectColdWorkflowRunState,
  seedLiveProjectionFromJournal,
  toProgressEnvelope,
} from "./run-projection.js";
import { registerWorkflowRoutes } from "./run-routes.js";
import { resolveSavedWorkflowArgs, SavedWorkflowHub } from "./saved-hub.js";

export const DEFAULT_WORKFLOW_CONCURRENCY = 4;

export interface RebindWorkflowOwnerResult {
  ok: true;
  runId: string;
  owner: WorkflowOwnerView;
  handoffSent: boolean;
  retargetedOutboxCount: number;
  retargetedInteractionCount: number;
}

export type RebindWorkflowOwnerOutcome =
  | RebindWorkflowOwnerResult
  | {
      ok: false;
      status: 400 | 404 | 409;
      code: string;
      error: string;
      currentVersion?: number;
    };

export interface WorkflowSettingsPatchInput {
  maxConcurrency?: number;
  max_concurrency?: number;
  subagentModel?: string | null;
  subagent_model?: string | null;
}

export type UpdateWorkflowSettingsResult =
  | {
      ok: true;
      updated: boolean;
      runId: string;
      maxConcurrency: number;
      subagentModel: string | null;
      projection?: WorkflowRunState;
    }
  | { ok: false; status: 400 | 404 | 409; error: string };

export type ResetActorNativeSessionOutcome =
  | {
      ok: true;
      runId: string;
      siteId: string;
      ordinal: number;
      sessionId: string;
      previousNativeSessionId?: string;
      checkpointDigest: string;
      totalSettledAsks: number;
      verbatimPromptCount: number;
      resultDigestCount: number;
      partialTranscript: boolean;
      resumed: boolean;
      resumeError?: string;
      projection?: WorkflowRunState;
    }
  | {
      ok: false;
      status: 400 | 404 | 409;
      code: string;
      error: string;
    };

function isRecoverableWorkflowFailureCode(code?: string): boolean {
  return code === "DriverError" || code === "Interrupted" || code === "ProviderStop";
}

function isRecoverableWorkflowNodeKind(kind: string): boolean {
  return kind === "ask" || kind === "world-read" || kind === "world-run";
}

/**
 * Recognizes legacy/stranded `ResultNotSubmitted` ask failures whose `finalText` was
 * actually a plain-text provider error banner (e.g., Antigravity's `"⚠ Individual quota reached..."`).
 */
function isProviderBannerResultNotSubmitted(node: {
  kind: string;
  error?: { code?: string; message?: string; finalText?: string };
}): boolean {
  if (node.kind !== "ask" || node.error?.code !== "ResultNotSubmitted") {
    return false;
  }
  if (
    typeof node.error.finalText === "string" &&
    detectProviderErrorBannerInText(node.error.finalText) !== undefined
  ) {
    return true;
  }
  return (
    typeof node.error.message === "string" &&
    detectProviderErrorBannerInText(node.error.message) !== undefined
  );
}

function isRecoverableWorkflowNodeFailure(node: {
  kind: string;
  error?: { code?: string; message?: string; finalText?: string };
}): boolean {
  return (
    isProviderBannerResultNotSubmitted(node) ||
    (isRecoverableWorkflowNodeKind(node.kind) && isRecoverableWorkflowFailureCode(node.error?.code))
  );
}

/**
 * Determines whether a failed node persisted on a `stopped` run represents a poisoned
 * transient/provider/uncaught-crash failure that must be reopened on resume, while preserving
 * deterministic replay for failures the script intentionally caught via `try/catch`.
 */
function isPoisonedStoppedNodeFailure(
  node: { kind: string; error?: { code?: string; message?: string; finalText?: string } },
  run: Pick<RunRecord, "stopReason" | "failure">,
): boolean {
  if (isProviderBannerResultNotSubmitted(node)) {
    return true;
  }
  if (!isRecoverableWorkflowNodeKind(node.kind) || !isRecoverableWorkflowFailureCode(node.error?.code)) {
    return false;
  }
  if (node.error?.code === "Interrupted" || node.error?.code === "ProviderStop") {
    return true;
  }
  const nodeMessage = node.error?.message?.trim() ?? "";
  if (nodeMessage) {
    const classifiedKind = classifyRuntimeError(nodeMessage).kind;
    if (isPausableProviderErrorKind(classifiedKind) || classifiedKind === "session_not_found") {
      return true;
    }
  }
  const runFailureMessage = run.failure?.message;
  if (
    run.stopReason === "interrupted" &&
    nodeMessage.length > 0 &&
    typeof runFailureMessage === "string" &&
    runFailureMessage.includes(nodeMessage)
  ) {
    return true;
  }
  return false;
}

export interface PreparedWorkflow {
  scriptText: string;
  scriptHash: string;
  ok: boolean;
  diagnostics: CompiledWorkflowArtifact["diagnostics"];
  declaredArtifacts: CompiledWorkflowArtifact["declaredArtifacts"];
  worldRunCommands: string[];
  phaseNames: string[];
  openHolePhaseIndices: number[];
  modelBindings: Record<string, string>;
  resolvedArgs: Record<string, unknown>;
  boundedGraph?: CompiledWorkflowArtifact["boundedGraph"];
  mermaid?: CompiledWorkflowArtifact["mermaid"];
  compiled: CompiledWorkflowArtifact;
}

export interface PendingWorkflowApproval {
  approvalId: string;
  scriptText: string;
  scriptHash: string;
  name?: string;
  cwd: string;
  ownerHost?: OwnerHostKind;
  ownerLabel?: string;
  parentSessionId?: string;
  status?: "pending" | "launching";
  /** Durable runId pre-assigned when transitioning `pending` -> `launching` for exact crash reconciliation. */
  launchedRunId?: string;
  subagentModel?: string;
  defaultModel?: string;
  maxConcurrency?: number;
  args?: Record<string, unknown>;
  fallbackModels?: string[];
  permissionPolicy?: PermissionPolicy;
  /** True ONLY when the caller explicitly provided `permissionPolicy` at prepare time (INV-1). */
  permissionPolicyExplicit?: boolean;
  graph?: CompiledWorkflowArtifact["boundedGraph"];
  phaseNames: string[];
  modelBindings: Record<string, string>;
  declaredArtifacts: CompiledWorkflowArtifact["declaredArtifacts"];
  worldRunCommands: string[];
  createdAt: number;
}

export interface LaunchWorkflowInput {
  prepared?: PreparedWorkflow;
  scriptText?: string;
  savedWorkflowId?: string;
  cwd: string;
  name?: string;
  runId?: string;
  toolCallId?: string;
  ownerHost?: OwnerHostKind;
  ownerLabel?: string;
  parentSessionId?: string;
  /** Internal approval ID already claimed for launch (prevents double-deletion race). */
  launchingApprovalId?: string;
  parentModel?: string;
  subagentModel?: string;
  defaultModel?: string;
  maxConcurrency?: number;
  args?: Record<string, unknown>;
  fallbackModels?: string[];
  enableCheckpoints?: boolean;
  permissionPolicy?: PermissionPolicy;
  confirmed: boolean;
  timeoutMs?: number;
}

export interface LaunchedWorkflowHandle {
  runId: string;
  settled: Promise<RunSettlement>;
}

export type ResumeWorkflowResult =
  | { ok: true; handle: LaunchedWorkflowHandle }
  | { ok: false; code: ResumeRejectedCode; message: string };

interface ActiveRunControl {
  runId: string;
  abortController: AbortController;
  engine?: Pick<
    WorkflowEngine,
    "setMaxConcurrency" | "fillHole" | "openHoles" | "filledHoles" | "cancelActorActiveAsk"
  >;
  driver?: PlexusWorkflowDriver;
  settled: Promise<RunSettlement>;
  currentScriptText: string;
  subagentModel?: string;
  ownerHost?: OwnerHostKind;
  parentSessionId?: string;
  ownerLabel?: string;
  stopOverrideReason?: RunStopReason;
  amendPrepare?: boolean;
}

interface RawPendingApprovalRow {
  approval_id: string;
  script_hash: string;
  owner_host: string | null;
  owner_label: string | null;
  parent_session_id: string | null;
  status: string | null;
  payload_json: string;
  created_at: number;
}

function decodePendingApprovalRow(row: RawPendingApprovalRow): PendingWorkflowApproval {
  const parsed = JSON.parse(row.payload_json) as PendingWorkflowApproval;
  const colHost = normalizeOwnerHostKind(row.owner_host);
  const effectiveHost = colHost ?? normalizeOwnerHostKind(parsed.ownerHost);
  const effectiveParent = row.parent_session_id?.trim() || parsed.parentSessionId?.trim() || undefined;
  const effectiveLabel = row.owner_label?.trim() || parsed.ownerLabel?.trim() || undefined;
  const effectiveStatus: "pending" | "launching" =
    row.status === "launching" ? "launching" : "pending";
  return {
    ...parsed,
    approvalId: row.approval_id,
    scriptHash: row.script_hash,
    ...(effectiveHost ? { ownerHost: effectiveHost } : {}),
    ...(effectiveLabel ? { ownerLabel: effectiveLabel } : {}),
    ...(effectiveParent ? { parentSessionId: effectiveParent } : {}),
    status: effectiveStatus,
    createdAt: Number(row.created_at),
  };
}

function createSequenceCapturingJournal(
  inner: JournalStorePort,
): { journal: JournalStorePort; lookupStored: (event: RunEvent) => StoredEvent | undefined } {
  const captured = new WeakMap<RunEvent, StoredEvent>();
  const proxy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "appendEvent") {
        return (runId: string, event: RunEvent) => {
          const stored = target.appendEvent(runId, event);
          captured.set(event, stored);
          return stored;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return {
    journal: proxy,
    lookupStored: (event) => captured.get(event),
  };
}

/**
 * Orchestrates ZCode v4.0.0 Dynamic Workflows over SQLite journal persistence,
 * isolated V8 vm child execution, multi-harness L1/L2 runtime dispatch, live EventBus push,
 * amend-resume imported caching, live hole splicing, and Saved Workflow Hub loading.
 */
export class WorkflowRunService {
  readonly hub: SavedWorkflowHub;
  private readonly activeRuns = new Map<string, ActiveRunControl>();
  private readonly startingRunIds = new Set<string>();
  private readonly amendingPredecessors = new Set<string>();
  private readonly runGraphs = new Map<string, CreateWorkflowCausalityGraph>();
  private liveProjectionState: WorkflowRunsState = { revision: 0, runs: [] };
  /** Tracks synchronous in-flight launch/resume/amend/approve work before `activeRuns.set`. */
  private pendingWorkCount = 0;

  constructor(private readonly daemon: PlexusDaemon) {
    this.hub = new SavedWorkflowHub(daemon.paths);
  }

  /** Marks an in-flight workflow admission/startup operation so `shutdown?ifIdle=1` returns 409. */
  beginPendingWork(): () => void {
    this.pendingWorkCount += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.pendingWorkCount = Math.max(0, this.pendingWorkCount - 1);
      }
    };
  }

  listPendingApprovals(): PendingWorkflowApproval[] {
    const rows = this.daemon.db
      .prepare(
        `SELECT approval_id, script_hash, owner_host, owner_label, parent_session_id, status, payload_json, created_at
         FROM plexus_pending_approvals
         ORDER BY created_at DESC`,
      )
      .all() as unknown as RawPendingApprovalRow[];
    return rows.map(decodePendingApprovalRow);
  }

  getPendingApproval(approvalId: string): PendingWorkflowApproval | undefined {
    const row = this.daemon.db
      .prepare(
        `SELECT approval_id, script_hash, owner_host, owner_label, parent_session_id, status, payload_json, created_at
         FROM plexus_pending_approvals WHERE approval_id = ?`,
      )
      .get(approvalId) as RawPendingApprovalRow | undefined;
    return row ? decodePendingApprovalRow(row) : undefined;
  }

  savePendingApproval(approval: PendingWorkflowApproval): void {
    const now = Date.now();
    const normalized: PendingWorkflowApproval = {
      ...approval,
      status: approval.status ?? "pending",
    };
    this.daemon.db.run(
      `INSERT INTO plexus_pending_approvals (
         approval_id, script_hash, owner_host, owner_label, parent_session_id, status, payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(approval_id) DO UPDATE SET
         script_hash = excluded.script_hash,
         owner_host = excluded.owner_host,
         owner_label = excluded.owner_label,
         parent_session_id = excluded.parent_session_id,
         status = excluded.status,
         payload_json = excluded.payload_json,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
      normalized.approvalId,
      normalized.scriptHash,
      normalized.ownerHost ?? null,
      normalized.ownerLabel ?? null,
      normalized.parentSessionId ?? null,
      normalized.status ?? "pending",
      JSON.stringify(normalized),
      normalized.createdAt,
      now,
    );
  }

  /** Atomically transitions a `pending` approval to `launching` and binds a durable `launchedRunId` (Item 1). */
  claimPendingApprovalForLaunch(approvalId: string): PendingWorkflowApproval | undefined {
    const now = Date.now();
    return this.daemon.db.transaction(() => {
      const existing = this.getPendingApproval(approvalId);
      if (!existing || existing.status !== "pending") return undefined;
      const launchedRunId = `dwfrun_${randomUUID()}`;
      const updatedPayload: PendingWorkflowApproval = {
        ...existing,
        status: "launching",
        launchedRunId,
      };
      const { changes } = this.daemon.db.run(
        `UPDATE plexus_pending_approvals
         SET status = 'launching', payload_json = ?, updated_at = ?
         WHERE approval_id = ? AND status = 'pending'`,
        JSON.stringify(updatedPayload),
        now,
        approvalId,
      );
      return Number(changes) === 1 ? updatedPayload : undefined;
    });
  }

  /** Restores a `launching` approval back to `pending` when launch fails before run creation. */
  releasePendingApprovalLaunch(approvalId: string): boolean {
    const now = Date.now();
    return this.daemon.db.transaction(() => {
      const existing = this.getPendingApproval(approvalId);
      if (!existing || existing.status !== "launching") return false;
      const restoredPayload: PendingWorkflowApproval = { ...existing, status: "pending" };
      delete restoredPayload.launchedRunId;
      const { changes } = this.daemon.db.run(
        `UPDATE plexus_pending_approvals
         SET status = 'pending', payload_json = ?, updated_at = ?
         WHERE approval_id = ? AND status = 'launching'`,
        JSON.stringify(restoredPayload),
        now,
        approvalId,
      );
      return Number(changes) === 1;
    });
  }

  /** Atomically rebinds ownership of a pending approval draft before it is launched (INV-1 re-derives default permission). */
  rebindPendingApprovalOwner(
    approvalId: string,
    opts: { ownerHost: OwnerHostKind; ownerSessionId: string; ownerLabel?: string },
  ): PendingWorkflowApproval | undefined {
    const now = Date.now();
    return this.daemon.db.transaction(() => {
      const existing = this.getPendingApproval(approvalId);
      if (!existing || existing.status !== "pending") return undefined;
      const nextLabel = opts.ownerLabel?.trim() || undefined;
      const nextInheritedPolicy = existing.permissionPolicyExplicit
        ? existing.permissionPolicy
        : this.daemon.getInheritedHostPermissionPolicy({
            host: opts.ownerHost,
            sessionId: opts.ownerSessionId,
          });
      const updated: PendingWorkflowApproval = {
        ...existing,
        ownerHost: opts.ownerHost,
        parentSessionId: opts.ownerSessionId,
        ...(nextLabel ? { ownerLabel: nextLabel } : {}),
        ...(nextInheritedPolicy ? { permissionPolicy: nextInheritedPolicy } : {}),
      };
      if (!nextLabel) delete updated.ownerLabel;
      if (!nextInheritedPolicy) delete updated.permissionPolicy;
      this.daemon.db.run(
        `UPDATE plexus_pending_approvals
         SET owner_host = ?, owner_label = ?, parent_session_id = ?, payload_json = ?, updated_at = ?
         WHERE approval_id = ? AND status = 'pending'`,
        opts.ownerHost,
        nextLabel ?? null,
        opts.ownerSessionId,
        JSON.stringify(updated),
        now,
        approvalId,
      );
      this.daemon.bus.publish({
        scope: "global",
        type: "workflow.approval_owner_changed",
        payload: {
          approvalId,
          ownerHost: opts.ownerHost,
          ownerSessionId: opts.ownerSessionId,
          ownerLabel: nextLabel ?? null,
          approval: updated,
        },
      });
      return updated;
    });
  }

  deletePendingApproval(approvalId: string, opts?: { onlyStatus?: "pending" | "launching" }): boolean {
    const { changes } = opts?.onlyStatus
      ? this.daemon.db.run(
          `DELETE FROM plexus_pending_approvals WHERE approval_id = ? AND status = ?`,
          approvalId,
          opts.onlyStatus,
        )
      : this.daemon.db.run(
          `DELETE FROM plexus_pending_approvals WHERE approval_id = ?`,
          approvalId,
        );
    return Number(changes) > 0;
  }

  /**
   * Atomically replaces matching `pending` drafts with `nextApproval` in ONE SQLite transaction.
   * If inserting `nextApproval` throws (e.g. SQLITE_BUSY), the transaction rolls back so existing
   * pending approvals are NEVER lost.
   */
  replacePendingApprovalsAtomically(
    replaceable: readonly PendingWorkflowApproval[],
    nextApproval: PendingWorkflowApproval,
  ): PendingWorkflowApproval[] {
    return this.daemon.db.transaction(() => {
      const deleted: PendingWorkflowApproval[] = [];
      for (const existing of replaceable) {
        if (this.deletePendingApproval(existing.approvalId, { onlyStatus: "pending" })) {
          deleted.push(existing);
        }
      }
      this.savePendingApproval(nextApproval);
      return deleted;
    });
  }

  /**
   * Recovers any stale `launching` approval rows left behind by a prior daemon crash or prolonged
   * post-launch delete BUSY using the exact durable `launchedRunId` bound at claim time:
   * - If `journal.getRun(launchedRunId)` exists -> delete the stale `launching` approval (immune to
   *   subsequent owner rebind, cwd override, or older runs with the same scriptHash).
   * - Otherwise -> restore to `pending` cleanly so the user can retry without losing the draft (Item 1).
   */
  reconcileStaleLaunchingApprovalsOnBoot(): number {
    if (!this.daemon.db.isOpen) return 0;
    const launching = this.listPendingApprovals().filter((a) => a.status === "launching");
    if (launching.length === 0) return 0;
    let reconciled = 0;
    for (const appr of launching) {
      const boundRunId = appr.launchedRunId?.trim();
      const alreadyCreated = boundRunId ? Boolean(this.daemon.journal.getRun(boundRunId)) : false;
      if (alreadyCreated) {
        if (this.deletePendingApproval(appr.approvalId, { onlyStatus: "launching" })) {
          reconciled += 1;
        }
      } else if (this.releasePendingApprovalLaunch(appr.approvalId)) {
        reconciled += 1;
      }
    }
    return reconciled;
  }

  /**
   * Returns `pending` (never `launching`) approval drafts that belong to the same owner scope
   * and match by scriptHash, workspace+name, or workspace+parentSessionId.
   * Distinct hosts or distinct explicit sessions NEVER delete each other's pending drafts.
   */
  findReplaceablePendingApprovals(match: {
    scriptHash: string;
    cwd: string;
    name?: string;
    ownerHost?: OwnerHostKind;
    parentSessionId?: string;
    excludeApprovalId?: string;
  }): PendingWorkflowApproval[] {
    const normCwd = normalizeWorkspacePathKey(match.cwd);
    const normName = match.name?.trim().toLowerCase() || undefined;
    const normHost = match.ownerHost ?? "";
    const normParent = match.parentSessionId?.trim() ?? "";

    const out: PendingWorkflowApproval[] = [];
    for (const appr of this.listPendingApprovals()) {
      if (appr.status !== "pending") continue;
      if (match.excludeApprovalId && appr.approvalId === match.excludeApprovalId) continue;

      // Strict `(ownerHost, parentSessionId)` tuple matching: unscoped requests NEVER delete
      // Kettu/Antigravity owned pending approvals, and distinct hosts/sessions stay isolated.
      const apprHost = appr.ownerHost ?? "";
      const apprParent = appr.parentSessionId?.trim() ?? "";
      if (normHost !== apprHost || normParent !== apprParent) continue;

      const sameCwd = normalizeWorkspacePathKey(appr.cwd) === normCwd;
      const sameHash = appr.scriptHash === match.scriptHash && sameCwd;
      const sameName = Boolean(
        sameCwd && normName && appr.name?.trim().toLowerCase() === normName,
      );
      const sameParent = Boolean(
        sameCwd && normParent.length > 0 && apprParent === normParent,
      );
      if (sameHash || sameName || sameParent) {
        out.push(appr);
      }
    }
    return out;
  }

  listPendingApprovalsByScriptHash(scriptHash: string): PendingWorkflowApproval[] {
    const rows = this.daemon.db
      .prepare(
        `SELECT approval_id, script_hash, owner_host, owner_label, parent_session_id, status, payload_json, created_at
         FROM plexus_pending_approvals WHERE script_hash = ?`,
      )
      .all(scriptHash) as unknown as RawPendingApprovalRow[];
    return rows.map(decodePendingApprovalRow);
  }

  /** Builds the canonical owner view + bridge connectivity state for a workflow run. */
  buildWorkflowOwnerView(run: RunRecord): WorkflowOwnerView {
    const host: OwnerHostKind =
      resolveEffectiveOwnerHost({
        explicitHost: run.ownerHost,
        parentSessionId: run.parentSessionId,
        isPlexusSession: (sid) => this.daemon.db.isOpen && Boolean(this.daemon.sessions.get(sid)),
        lookupBridgeHost: (sid) => this.daemon.bridges.lookupHostForSession(sid),
        fallbackLegacy: true,
      }) ?? "unknown";

    let bridgeStatus: WorkflowOwnerView["bridgeStatus"] = "unassigned";
    if (!run.parentSessionId) {
      bridgeStatus = "unassigned";
    } else if (host === "plexus") {
      bridgeStatus = "local";
    } else if (host !== "unknown") {
      bridgeStatus = this.daemon.bridges.hasOnlineBridge(host) ? "online" : "offline";
    }

    return {
      host,
      ...(run.parentSessionId ? { sessionId: run.parentSessionId } : {}),
      ...(run.ownerLabel ? { label: run.ownerLabel } : {}),
      ownerVersion: run.ownerVersion ?? 1,
      bridgeStatus,
    };
  }

  /**
   * Ticket 2/4: Hot-rebinds a workflow run's owning host/session atomically across 5 state stores
   * without stopping the run, with conditional `<workflow-owner-handoff>` delivery and `afterCommit` memory sync.
   */
  rebindOwner(runId: string, rawInput: unknown): RebindWorkflowOwnerOutcome {
    const parsed = RebindWorkflowOwnerRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "invalid_rebind_request",
        error: parsed.error.issues.map((i) => i.message).join("; "),
      };
    }
    const input: RebindWorkflowOwnerRequest = parsed.data;

    return this.daemon.db.transaction<RebindWorkflowOwnerOutcome>(() => {
      const existing = this.daemon.journal.getRun(runId);
      if (!existing) {
        return {
          ok: false,
          status: 404,
          code: "not_found",
          error: `Workflow run "${runId}" not found`,
        };
      }

      // 1. Atomic dwf_run update with terminal guard + owner_version CAS + control_epoch bump.
      const updateRes = this.daemon.journal.updateRunOwner(runId, {
        ownerHost: input.ownerHost,
        ownerSessionId: input.ownerSessionId,
        ...(input.ownerLabel ? { ownerLabel: input.ownerLabel } : {}),
        ...(input.expectedOwnerVersion !== undefined
          ? { expectedOwnerVersion: input.expectedOwnerVersion }
          : {}),
      });
      if (!updateRes.ok) {
        return {
          ok: false,
          status: updateRes.code === "not_found" ? 404 : 409,
          code: updateRes.code,
          error:
            updateRes.code === "run_terminal_owner_immutable"
              ? `Workflow run "${runId}" is terminal and its owner cannot be changed`
              : updateRes.code === "owner_version_conflict"
                ? `Owner version mismatch for "${runId}" (current=${updateRes.currentVersion})`
                : `Workflow run "${runId}" not found`,
          ...(updateRes.currentVersion !== undefined
            ? { currentVersion: updateRes.currentVersion }
            : {}),
        };
      }

      const changed = updateRes.result;
      const now = Date.now();

      // 2. Retarget all open pending/escalated interactions (holes, escalations, permissions, user_inputs).
      const retargetedInteractions = this.daemon.interactions.retargetOpenForRun(runId, {
        ownerHost: input.ownerHost,
        ownerSessionId: input.ownerSessionId,
      });

      // 3. Retarget unacked outbox entries in-place, bumping delivery_epoch & clearing claim_token.
      const retargetedOutboxCount = this.daemon.outbox.retargetPendingByRun(runId, {
        ownerHost: input.ownerHost,
        ownerSessionId: input.ownerSessionId,
        ...(changed.ownerLabel ? { ownerLabel: changed.ownerLabel } : {}),
      });

      // 4. Record audit event in dwf_event & EventBus.
      this.daemon.journal.appendEvent(runId, {
        type: "run-owner-changed",
        runId,
        ownerHost: changed.ownerHost,
        ownerSessionId: changed.ownerSessionId,
        ...(changed.ownerLabel ? { ownerLabel: changed.ownerLabel } : {}),
        ownerVersion: changed.ownerVersion,
        ...(changed.previousOwnerHost ? { previousOwnerHost: changed.previousOwnerHost } : {}),
        ...(changed.previousOwnerSessionId
          ? { previousOwnerSessionId: changed.previousOwnerSessionId }
          : {}),
        changedAt: now,
      });

      const refreshedRun = this.daemon.journal.getRun(runId)!;
      const ownerView = this.buildWorkflowOwnerView(refreshedRun);

      this.daemon.bus.publish({
        scope: `run:${runId}`,
        type: "workflow.owner_changed",
        payload: {
          runId,
          owner: ownerView,
          ownerHost: changed.ownerHost,
          ownerSessionId: changed.ownerSessionId,
          ...(changed.ownerLabel ? { ownerLabel: changed.ownerLabel } : {}),
          ownerVersion: changed.ownerVersion,
          ...(changed.previousOwnerHost ? { previousOwnerHost: changed.previousOwnerHost } : {}),
          ...(changed.previousOwnerSessionId
            ? { previousOwnerSessionId: changed.previousOwnerSessionId }
            : {}),
        },
      });

      // 5. Conditional `<workflow-owner-handoff>`: silent when notifyNewOwner=false and zero actual pending items.
      const pendingHoles = retargetedInteractions
        .filter((i) => i.sourceKind === "workflow_hole")
        .map((i) => i.holeSiteId ?? i.title);
      const pendingEscalations = retargetedInteractions
        .filter((i) => i.sourceKind === "broker_escalation")
        .map((i) => i.interactionId);
      const pendingOther = retargetedInteractions
        .filter((i) => i.sourceKind !== "workflow_hole" && i.sourceKind !== "broker_escalation")
        .map((i) => i.title);
      const isPausedNeedingResume =
        refreshedRun.status === "stopped" &&
        (refreshedRun.stopReason === "provider" || refreshedRun.stopReason === "interrupted");
      const hasActualPending =
        pendingHoles.length > 0 ||
        pendingEscalations.length > 0 ||
        pendingOther.length > 0 ||
        isPausedNeedingResume;

      const shouldSendHandoff =
        input.notifyNewOwner === true || (input.replayPending !== false && hasActualPending);

      if (shouldSendHandoff) {
        const previousOwner =
          changed.previousOwnerHost && changed.previousOwnerSessionId
            ? `${changed.previousOwnerHost}:${changed.previousOwnerSessionId}`
            : changed.previousOwnerSessionId;
        this.daemon.bus.publish({
          scope: `run:${runId}`,
          type: "workflow.owner_handoff",
          payload: {
            runId,
            ...(refreshedRun.name ? { runName: refreshedRun.name } : {}),
            ownerHost: changed.ownerHost,
            ownerSessionId: changed.ownerSessionId,
            parentSessionId: changed.ownerSessionId,
            ownerVersion: changed.ownerVersion,
            status: refreshedRun.status,
            ...(refreshedRun.stopReason ? { stopReason: refreshedRun.stopReason } : {}),
            ...(previousOwner ? { previousOwner } : {}),
            pendingHoles,
            pendingEscalations,
            pendingInteractions: pendingOther,
          },
        });
      }

      // 6. Sync live in-memory driver & drain outbox ONLY after SQLite transaction commits.
      this.daemon.db.afterCommit(() => {
        const active = this.activeRuns.get(runId);
        if (active) {
          active.ownerHost = input.ownerHost;
          active.parentSessionId = input.ownerSessionId;
          active.ownerLabel = changed.ownerLabel;
          active.driver?.setOwner({
            host: input.ownerHost,
            sessionId: input.ownerSessionId,
            ...(changed.ownerLabel ? { label: changed.ownerLabel } : {}),
          });
        }
        void this.daemon.drainOutbox().catch(() => {});
      });

      return {
        ok: true,
        runId,
        owner: ownerView,
        handoffSent: shouldSendHandoff,
        retargetedOutboxCount,
        retargetedInteractionCount: retargetedInteractions.length,
      };
    });
  }

  /** Settles leftover `pending`/`running` SQLite runs after ungraceful daemon restarts. */
  recoverOrphansOnBoot(): string[] {
    const activeIds = this.daemon.journal.listActiveRunIds();
    const recovered: string[] = [];
    const orphanError = {
      code: "Interrupted",
      message: "Owner daemon exited before workflow run settled",
    } as const;
    for (const runId of activeIds) {
      if (this.activeRuns.has(runId)) continue;
      const run = this.daemon.journal.getRun(runId);
      this.daemon.journal.updateRunStatus(runId, "stopped", {
        stopReason: "interrupted",
        stopSource: "daemon:orphan-recovery",
        failure: orphanError,
      });
      this.daemon.journal.appendEvent(runId, {
        type: "run-settled",
        status: "stopped",
        stopReason: "interrupted",
        stopSource: "daemon:orphan-recovery",
        error: orphanError,
      });
      this.daemon.bus.publish({
        scope: `run:${runId}`,
        type: "workflow.notification",
        payload: {
          kind: "settled",
          runId,
          ...(run?.name ? { runName: run.name } : {}),
          ...(run?.ownerHost ? { ownerHost: run.ownerHost } : {}),
          ...(run?.parentSessionId ? { parentSessionId: run.parentSessionId } : {}),
          status: "stopped",
          reason: "interrupted",
          stopSource: "daemon:orphan-recovery",
          error: orphanError,
        },
      });
      this.cancelEphemeralRunInteractions(runId, "Owner daemon exited before workflow run settled");
      recovered.push(runId);
    }
    this.reconcileStaleLaunchingApprovalsOnBoot();
    return recovered;
  }

  async prepare(input: {
    scriptText?: string;
    savedWorkflowId?: string;
    cwd: string;
    args?: Record<string, unknown>;
    parentModel?: string;
    subagentModel?: string;
    defaultModel?: string;
    /** When true (used by `amend`), perform zero-probe static validation without calling `capabilities()` or `isAvailable()`. */
    staticOnly?: boolean;
  }): Promise<PreparedWorkflow> {
    let scriptText = input.scriptText ?? "";
    let resolvedArgs: Record<string, unknown> = input.args ?? {};
    if (input.savedWorkflowId) {
      const def = this.hub.get(input.savedWorkflowId, input.cwd);
      if (!def) {
        throw new Error(`Saved workflow "${input.savedWorkflowId}" not found`);
      }
      scriptText = def.scriptText;
      resolvedArgs = resolveSavedWorkflowArgs(def, input.args);
    }
    if (!scriptText.trim()) {
      throw new Error("Workflow prepare requires non-empty scriptText or savedWorkflowId");
    }

    const compiled = compileWorkflowOnce(scriptText);
    const adapters = this.listRegisteredAdapters();
    const knownHarnessIds = input.staticOnly
      ? new Set<string>(
          adapters.map((a) => a.staticDescriptor?.().harnessId ?? a.runtime.harnessId),
        )
      : new Set<string>(
          (await Promise.all(adapters.map(async (adapter) => (await adapter.capabilities()).harnessId))),
        );
    const modelBindings: Record<string, string> = {};
    const diagnostics = [...compiled.diagnostics];
    let ok = compiled.ok;

    for (const extraModel of [input.subagentModel, input.defaultModel]) {
      if (!extraModel?.trim()) continue;
      const check = validateModelReasoningSupport({
        rawModel: extraModel,
        providers: this.daemon.providers,
        knownHarnessIds,
      });
      if (!check.valid) {
        diagnostics.push({
          code: MODEL_UNRESOLVED_CODE,
          column: 1,
          line: 1,
          message: check.message,
        });
        ok = false;
      }
    }

    for (const ref of compiled.modelReferences) {
      const check = validateModelReasoningSupport({
        rawModel: ref.name,
        providers: this.daemon.providers,
        knownHarnessIds,
      });
      if (!check.valid) {
        diagnostics.push({
          code: MODEL_UNRESOLVED_CODE,
          column: ref.column,
          line: ref.line,
          message: check.message,
        });
        ok = false;
        continue;
      }
      const resolved = input.staticOnly
        ? resolveOwningAdapterStatic({
            candidateModel: ref.name,
            adapters,
            providers: this.daemon.providers,
          })
        : await resolveOwningAdapterAndTarget({
            candidateModel: ref.name,
            adapters,
            providers: this.daemon.providers,
          });
      modelBindings[ref.name] = resolved.canonicalModel;
    }

    return {
      scriptText,
      scriptHash: compiled.scriptHash,
      ok,
      diagnostics,
      declaredArtifacts: compiled.declaredArtifacts,
      worldRunCommands: compiled.worldRunCommands.commands,
      phaseNames: compiled.phaseNames,
      openHolePhaseIndices: compiled.openHolePhaseIndices,
      modelBindings,
      resolvedArgs,
      boundedGraph: compiled.boundedGraph,
      mermaid: compiled.mermaid,
      compiled,
    };
  }

  async launch(input: LaunchWorkflowInput): Promise<LaunchedWorkflowHandle> {
    if (!input.confirmed) {
      throw new Error("Workflow launch requires explicit confirmation (confirmed: true)");
    }

    const releasePendingWork = this.beginPendingWork();
    try {
      await this.daemon.maybeHotReloadHarnesses();

      const prepared = input.prepared?.compiled?.loweredJs
        ? input.prepared
        : await this.prepare({
            scriptText: input.scriptText ?? input.prepared?.scriptText,
            savedWorkflowId: input.savedWorkflowId,
            cwd: input.cwd,
            args: input.args ?? input.prepared?.resolvedArgs,
            parentModel: input.parentModel,
            subagentModel: input.subagentModel,
            defaultModel: input.defaultModel,
          });

      if (!prepared.ok || !prepared.compiled.loweredJs) {
        const msg = prepared.diagnostics.map((d) => `L${d.line}: ${d.message}`).join("; ");
        throw new Error(`Workflow compilation failed: ${msg || "unknown compile error"}`);
      }

      const explicitHost = normalizeOwnerHostKind(input.ownerHost);
      const resolvedParentSessionId =
        input.parentSessionId?.trim() ||
        (explicitHost === "kettu" ? undefined : this.daemon.getLatestHostConversationId(input.cwd));
      const resolvedOwnerHost = resolveEffectiveOwnerHost({
        explicitHost,
        parentSessionId: resolvedParentSessionId,
        isPlexusSession: (sid) => this.daemon.db.isOpen && Boolean(this.daemon.sessions.get(sid)),
        lookupBridgeHost: (sid) => this.daemon.bridges.lookupHostForSession(sid),
        fallbackLegacy: true,
      });
      const resolvedPermissionPolicy =
        input.permissionPolicy ??
        this.daemon.getInheritedHostPermissionPolicy({
          ...(resolvedOwnerHost ? { host: resolvedOwnerHost } : {}),
          ...(resolvedParentSessionId ? { sessionId: resolvedParentSessionId } : {}),
        });

      const runId = input.runId ?? `dwfrun_${randomUUID()}`;
      const handle = await this.executeRun({
        runId,
        scriptText: prepared.scriptText,
        compiled: prepared.compiled,
        cwd: input.cwd,
        name: input.name,
        args: prepared.resolvedArgs,
        toolCallId: input.toolCallId,
        ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
        ...(input.ownerLabel?.trim() ? { ownerLabel: input.ownerLabel.trim() } : {}),
        parentSessionId: resolvedParentSessionId,
        parentModel: input.parentModel,
        subagentModel: input.subagentModel,
        modelBindings: prepared.modelBindings,
        defaultModel: input.defaultModel,
        fallbackModels: input.fallbackModels,
        enableCheckpoints: input.enableCheckpoints,
        permissionPolicy: resolvedPermissionPolicy,
        maxConcurrency: input.maxConcurrency ?? DEFAULT_WORKFLOW_CONCURRENCY,
        timeoutMs: input.timeoutMs,
      });

      // Clear matching `pending` approvals ONLY AFTER `executeRun` passed the confirmed creation boundary,
      // strictly scoped to the same owner host/session and never touching `launching` single-flight drafts.
      // Best-effort post-commit cleanup: transient SQLITE_BUSY here must NEVER fail an already-committed launch.
      try {
        const replaceable = this.findReplaceablePendingApprovals({
          scriptHash: prepared.scriptHash,
          cwd: input.cwd,
          name: input.name,
          ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
          ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
          ...(input.launchingApprovalId ? { excludeApprovalId: input.launchingApprovalId } : {}),
        });
        for (const appr of replaceable) {
          if (this.deletePendingApproval(appr.approvalId, { onlyStatus: "pending" })) {
            this.daemon.bus.publish({
              scope: "global",
              type: "workflow.approval_resolved",
              payload: {
                approvalId: appr.approvalId,
                scriptHash: appr.scriptHash,
                approved: true,
                runId: handle.runId,
                ...(appr.ownerHost ? { ownerHost: appr.ownerHost } : {}),
                ...(appr.parentSessionId ? { parentSessionId: appr.parentSessionId } : {}),
                ...(appr.name ? { runName: appr.name } : {}),
              },
            });
          }
        }
      } catch {
        // Launch already committed; never throw back to caller or reopen the claimed launching approval.
      }

      return handle;
    } finally {
      releasePendingWork();
    }
  }

  async resume(
    runId: string,
    opts: {
      scriptText?: string;
      args?: Record<string, unknown>;
      maxConcurrency?: number;
      parentModel?: string;
      defaultModel?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<ResumeWorkflowResult> {
    const releasePendingWork = this.beginPendingWork();
    try {
    const run = this.daemon.journal.getRun(runId);
    if (!run) {
      return { ok: false, code: "not_found", message: `Workflow run "${runId}" not found` };
    }
    if (this.activeRuns.has(runId) || run.status === "pending" || run.status === "running") {
      return {
        ok: false,
        code: "still_running",
        message: `Workflow run "${runId}" is still active (${run.status})`,
      };
    }
    if (run.status === "completed") {
      return {
        ok: false,
        code: "already_completed",
        message: `Workflow run "${runId}" already completed`,
      };
    }
    if (run.status === "stopped" && run.stopReason === "superseded") {
      return {
        ok: false,
        code: "superseded",
        message: `Workflow run "${runId}" was superseded by ${run.supersededBy ?? "a successor"}`,
      };
    }

    let reopenNodeCoords: Array<{ siteId: string; ordinal: number }> | undefined;
    if (run.status === "errored") {
      const failedNodes = this.daemon.journal
        .listNodes(runId, { kinds: "all", withResult: false })
        .filter((n) => n.status === "failed");
      const nodesRecoverable = failedNodes.every((n) => isRecoverableWorkflowNodeFailure(n));
      const runCode = run.failure?.code;
      const replayOrderCorrupted =
        runCode === "InputHashMismatch" &&
        nodesRecoverable &&
        didLastReplayViolateSettleOrder(this.daemon.journal, runId);
      const runRecoverable =
        runCode === "Interrupted" || runCode === "ProviderStop"
          ? nodesRecoverable
          : replayOrderCorrupted ||
            ((runCode === undefined ||
              runCode === "DriverError" ||
              runCode === "ResultNotSubmitted") &&
              failedNodes.length > 0 &&
              nodesRecoverable);
      if (!runRecoverable) {
        return {
          ok: false,
          code: "script_changed",
          message: `Workflow run "${runId}" errored with non-recoverable ${run.failure?.code ?? "unknown"}; use amend instead`,
        };
      }
      reopenNodeCoords = failedNodes.map((n) => ({ siteId: n.siteId, ordinal: n.ordinal }));
    } else if (run.status === "stopped") {
      const poisonedNodes = this.daemon.journal
        .listNodes(runId, { kinds: "all", withResult: false })
        .filter((n) => n.status === "failed" && isPoisonedStoppedNodeFailure(n, run));
      if (poisonedNodes.length > 0) {
        reopenNodeCoords = poisonedNodes.map((n) => ({ siteId: n.siteId, ordinal: n.ordinal }));
      }
    }

    if (!run.scriptText) {
      return {
        ok: false,
        code: "script_changed",
        message: `Workflow run "${runId}" lacks stored scriptText`,
      };
    }
    if (opts.scriptText !== undefined && sha256Hex(opts.scriptText) !== run.scriptHash) {
      return {
        ok: false,
        code: "script_changed",
        message: `Script changed for "${runId}"; resume requires byte-identical script (use amend instead)`,
      };
    }
    if (opts.args !== undefined && canonicalJson(opts.args) !== canonicalJson(run.args ?? {})) {
      return {
        ok: false,
        code: "args_changed",
        message: `Arguments changed for "${runId}"; resume replays recorded arguments verbatim`,
      };
    }

    const compiled = compileWorkflowOnce(run.scriptText);
    if (!compiled.ok || !compiled.loweredJs) {
      return {
        ok: false,
        code: "script_changed",
        message: `Stored script for "${runId}" failed compilation`,
      };
    }

    await this.daemon.maybeHotReloadHarnesses();

    // Ticket 4/4 (Zero-Probe Static Preflight):
    // 1. Only inspect actors that still have non-completed ask nodes (or zero ask nodes yet);
    //    100% cached historical actors NEVER block resume even if their harness is offline.
    // 2. Validate active actors, modelReferences, and subagentModel statically via `staticDescriptor()`
    //    (ZERO calls to `capabilities()` or `isAvailable()`); live ask dispatch in `driver.ts` still fails loud if offline.
    const adapters = this.listRegisteredAdapters();
    const askNodes = this.daemon.journal.listNodes(runId, { kinds: ["ask"], withResult: false });
    const askNodesByActor = new Map<string, Array<{ status: string }>>();
    for (const node of askNodes) {
      if (!node.actorSiteId || node.actorOrdinal === undefined) continue;
      const key = `${node.actorSiteId}@${node.actorOrdinal}`;
      const list = askNodesByActor.get(key) ?? [];
      list.push({ status: node.status });
      askNodesByActor.set(key, list);
    }

    const actors = this.daemon.journal.listActors(runId, { withPersona: true });
    for (const actor of actors) {
      if (!actor.resolvedModel) continue;
      const key = `${actor.siteId}@${actor.ordinal}`;
      const actorAsks = askNodesByActor.get(key);
      const isFullyCachedCompleted =
        actorAsks !== undefined &&
        actorAsks.length > 0 &&
        actorAsks.every((n) => n.status === "completed");
      if (isFullyCachedCompleted) continue;

      try {
        resolveOwningAdapterStatic({
          candidateModel: actor.resolvedModel,
          adapters,
          providers: this.daemon.providers,
          pinnedModel: actor.resolvedModel,
        });
      } catch (err) {
        return {
          ok: false,
          code: "model_unavailable",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const modelBindings: Record<string, string> = {};
    for (const ref of compiled.modelReferences) {
      try {
        const resolved = resolveOwningAdapterStatic({
          candidateModel: ref.name,
          adapters,
          providers: this.daemon.providers,
        });
        modelBindings[ref.name] = resolved.canonicalModel;
      } catch (err) {
        return {
          ok: false,
          code: "model_unavailable",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const subagentModel = this.getEffectiveSubagentModel(runId);
    const canonicalSubagentModel = await this.resolveCanonicalSubagentModel(subagentModel, {
      staticOnly: true,
    });

    // If this run was amended from an earlier predecessor that still exists, rebuild its imported
    // cache so unreached downstream stages can still hit predecessor results. If that predecessor
    // was already deleted, resume MUST still proceed cleanly from this run's own self-contained journal.
    let imported: { importedCache: ImportedRunCache; inheritedTokens: number } | undefined;
    if (run.resumedFrom && this.daemon.journal.getRun(run.resumedFrom)) {
      try {
        imported = buildImportedCacheFromJournal(this.daemon.journal, run.resumedFrom, {
          lookupSession: (sid) => this.lookupImportedSession(sid),
          ...(canonicalSubagentModel ? { nextSubagentModel: canonicalSubagentModel } : {}),
        });
      } catch (err) {
        if (err instanceof AmendPredecessorError) {
          if (err.code !== "PredecessorNotFound") {
            return {
              ok: false,
              code: "predecessor_invalid",
              message: err.message,
            };
          }
          imported = undefined;
        } else {
          throw err;
        }
      }
    }

    // Single-transaction NULL-safe CAS claiming the run into `running` and reopening failed nodes.
    const claimSnap = this.daemon.journal.claimRunForResumeCas(runId, reopenNodeCoords ?? []);
    if (!claimSnap) {
      return {
        ok: false,
        code: "still_running",
        message: `Workflow run "${runId}" state changed concurrently while claiming for resume`,
      };
    }

    // Re-read the committed run row INSIDE the rollback guard so ANY failure after CAS claim
    // (including SQLITE_BUSY on `getRun`) cleanly restores both `dwf_run` and reopened `dwf_node` rows.
    // Once `startupConfirmed` flips after control binding + activeRuns registration, never roll back.
    let startupConfirmed = false;
    try {
      const committedRun = this.daemon.journal.getRun(runId) ?? run;
      const resolvedOwnerHost = resolveEffectiveOwnerHost({
        explicitHost: committedRun.ownerHost,
        parentSessionId: committedRun.parentSessionId,
        isPlexusSession: (sid) => this.daemon.db.isOpen && Boolean(this.daemon.sessions.get(sid)),
        lookupBridgeHost: (sid) => this.daemon.bridges.lookupHostForSession(sid),
        fallbackLegacy: true,
      });
      const resolvedParent =
        committedRun.parentSessionId ??
        (resolvedOwnerHost === "kettu"
          ? undefined
          : this.daemon.getLatestHostConversationId(committedRun.cwd));

      const handle = await this.executeRun({
        runId,
        scriptText: run.scriptText,
        compiled,
        cwd: committedRun.cwd ?? process.cwd(),
        name: committedRun.name,
        args: committedRun.args,
        toolCallId: committedRun.toolCallId,
        ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
        ...(committedRun.ownerLabel ? { ownerLabel: committedRun.ownerLabel } : {}),
        parentSessionId: resolvedParent,
        parentModel: opts.parentModel,
        subagentModel,
        modelBindings,
        defaultModel: opts.defaultModel,
        permissionPolicy: this.daemon.getInheritedHostPermissionPolicy({
          ...(resolvedOwnerHost ? { host: resolvedOwnerHost } : {}),
          ...(resolvedParent ? { sessionId: resolvedParent } : {}),
        }),
        maxConcurrency: opts.maxConcurrency ?? committedRun.caps.maxConcurrency,
        ...(imported ? { resumedFrom: committedRun.resumedFrom } : {}),
        importedCache: imported?.importedCache,
        inheritedTokens: committedRun.spentTokens,
        timeoutMs: opts.timeoutMs,
        onStartupConfirmed: () => {
          startupConfirmed = true;
        },
      });

      return { ok: true, handle };
    } catch (err) {
      if (!startupConfirmed) {
        this.daemon.journal.restoreRunSnapshot(runId, claimSnap);
      }
      throw err;
    }
    } finally {
      releasePendingWork();
    }
  }

  async amend(
    predecessorRunId: string,
    newScriptText?: string,
    opts: {
      cwd?: string;
      name?: string;
      args?: Record<string, unknown>;
      parentModel?: string;
      subagentModel?: string;
      defaultModel?: string;
      maxConcurrency?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<LaunchedWorkflowHandle> {
    const releasePendingWork = this.beginPendingWork();
    try {
    await this.daemon.maybeHotReloadHarnesses();

    if (this.amendingPredecessors.has(predecessorRunId)) {
      throw new AmendPredecessorError(
        "AlreadySuperseded",
        `Predecessor run "${predecessorRunId}" already has an amend in progress`,
      );
    }

    const predBefore = this.daemon.journal.getRun(predecessorRunId);
    if (!predBefore) {
      throw new AmendPredecessorError(
        "PredecessorNotFound",
        `Predecessor run "${predecessorRunId}" not found for amend`,
      );
    }
    if (predBefore.supersededBy) {
      throw new AmendPredecessorError(
        "AlreadySuperseded",
        `Predecessor run "${predecessorRunId}" was already superseded by "${predBefore.supersededBy}"`,
      );
    }
    const resolvedScriptText = newScriptText !== undefined ? newScriptText : predBefore.scriptText;
    if (!resolvedScriptText?.trim()) {
      throw new Error(`Predecessor run "${predecessorRunId}" lacks stored scriptText`);
    }
    const resolvedSubagentModel =
      opts.subagentModel ?? this.getEffectiveSubagentModel(predecessorRunId);

    // Phase 1 (Validate & Compile BEFORE touching predecessor): zero side effects on compile or boundary error!
    const prepared = await this.prepare({
      scriptText: resolvedScriptText,
      cwd: opts.cwd ?? predBefore.cwd ?? process.cwd(),
      args: opts.args ?? predBefore.args,
      parentModel: opts.parentModel,
      subagentModel: resolvedSubagentModel,
      defaultModel: opts.defaultModel,
      staticOnly: true,
    });
    if (!prepared.ok || !prepared.compiled.loweredJs) {
      const msg = prepared.diagnostics.map((d) => `L${d.line}: ${d.message}`).join("; ");
      throw new Error(`Amended workflow compilation failed: ${msg}`);
    }

    // Verify completed ask messageBoundaries BEFORE aborting any running predecessor.
    validatePredecessorMessageBoundaries(this.daemon.journal, predecessorRunId);

    const canonicalSubagentModel = await this.resolveCanonicalSubagentModel(resolvedSubagentModel, {
      staticOnly: true,
    });

    if (this.amendingPredecessors.has(predecessorRunId)) {
      throw new AmendPredecessorError(
        "AlreadySuperseded",
        `Predecessor run "${predecessorRunId}" already has an amend in progress`,
      );
    }
    this.amendingPredecessors.add(predecessorRunId);

    try {
      const newRunId = `dwfrun_${randomUUID()}`;
      const activePred = this.activeRuns.get(predecessorRunId);
      if (activePred) {
        // `amend_prepare`: pause active predecessor cleanly while preserving its open interactions until new run commits.
        activePred.amendPrepare = true;
        activePred.stopOverrideReason = "interrupted";
        activePred.abortController.abort({ reason: "interrupted", source: "amend_prepare" });
        await activePred.settled.catch(() => {});
      }

      const pred = this.daemon.journal.getRun(predecessorRunId);
      if (!pred) {
        throw new AmendPredecessorError(
          "PredecessorNotFound",
          `Predecessor run "${predecessorRunId}" not found for amend`,
        );
      }
      if (pred.supersededBy) {
        throw new AmendPredecessorError(
          "AlreadySuperseded",
          `Predecessor run "${predecessorRunId}" was already superseded by "${pred.supersededBy}"`,
        );
      }

      const { importedCache, inheritedTokens } = buildImportedCacheFromJournal(
        this.daemon.journal,
        predecessorRunId,
        {
          lookupSession: (sid) => this.lookupImportedSession(sid),
          ...(canonicalSubagentModel ? { nextSubagentModel: canonicalSubagentModel } : {}),
        },
      );

      const inheritedOwnerHost = resolveEffectiveOwnerHost({
        explicitHost: pred.ownerHost,
        parentSessionId: pred.parentSessionId,
        isPlexusSession: (sid) => this.daemon.db.isOpen && Boolean(this.daemon.sessions.get(sid)),
        lookupBridgeHost: (sid) => this.daemon.bridges.lookupHostForSession(sid),
        fallbackLegacy: true,
      });
      const inheritedParent =
        pred.parentSessionId ??
        (inheritedOwnerHost === "kettu"
          ? undefined
          : this.daemon.getLatestHostConversationId(opts.cwd ?? pred.cwd));

      // Phase 2+3 (Single atomic SQLite transaction inside `createRun`):
      // Creates the new `dwf_run`, claims single-successor `superseded_by` CAS (preserving terminal
      // `completed`/`errored` predecessor status), and cancels predecessor interactions/outbox BEFORE
      // registering `activeRuns` or publishing `workflow.notification(started)`.
      const handle = await this.executeRun({
        runId: newRunId,
        scriptText: prepared.scriptText,
        compiled: prepared.compiled,
        cwd: opts.cwd ?? pred.cwd ?? process.cwd(),
        name: opts.name ?? pred.name,
        args: prepared.resolvedArgs,
        toolCallId: pred.toolCallId,
        ...(inheritedOwnerHost ? { ownerHost: inheritedOwnerHost } : {}),
        ...(pred.ownerLabel ? { ownerLabel: pred.ownerLabel } : {}),
        parentSessionId: inheritedParent,
        parentModel: opts.parentModel,
        subagentModel: resolvedSubagentModel,
        modelBindings: prepared.modelBindings,
        defaultModel: opts.defaultModel,
        permissionPolicy: this.daemon.getInheritedHostPermissionPolicy({
          ...(inheritedOwnerHost ? { host: inheritedOwnerHost } : {}),
          ...(inheritedParent ? { sessionId: inheritedParent } : {}),
        }),
        maxConcurrency: opts.maxConcurrency ?? pred.caps.maxConcurrency,
        resumedFrom: predecessorRunId,
        importedCache,
        inheritedTokens,
        timeoutMs: opts.timeoutMs,
        onCommitSuccession: (createdRunId) => {
          const marked = this.daemon.journal.markRunSupersededPreservingTerminal(
            predecessorRunId,
            createdRunId,
          );
          if (!marked) {
            throw new AmendPredecessorError(
              "AlreadySuperseded",
              `Predecessor run "${predecessorRunId}" was already superseded concurrently`,
            );
          }
          if (this.daemon.db.isOpen) {
            this.daemon.interactions.cancelOpenForRun(
              predecessorRunId,
              "Workflow superseded by amend",
            );
            this.daemon.outbox.cancelByRun(predecessorRunId);
          }
        },
      });

      return handle;
    } finally {
      this.amendingPredecessors.delete(predecessorRunId);
    }
    } finally {
      releasePendingWork();
    }
  }

  fillHole(
    runId: string,
    holeSiteId: string,
    body: string,
    filledBy?: string,
  ): { ok: boolean; error?: string; effectiveScript?: string } {
    const active = this.activeRuns.get(runId);
    const baseScript = active?.currentScriptText ?? this.daemon.journal.getRun(runId)?.scriptText;
    if (!baseScript) {
      return { ok: false, error: `Workflow run "${runId}" not found or lacks scriptText` };
    }

    const patched = compileHolePatch(baseScript, holeSiteId, body);
    if (!patched.ok || !patched.compiled || !patched.effectiveScript) {
      return {
        ok: false,
        error:
          patched.error ??
          patched.diagnostics?.map((d) => `L${d.line}: ${d.message}`).join("; ") ??
          "Hole compilation failed",
      };
    }

    const holeCode = patched.compiled.holeBodies?.[holeSiteId];
    if (!holeCode) {
      return { ok: false, error: `Lowered hole body not found for ${holeSiteId}` };
    }

    if (active?.engine) {
      const res = active.engine.fillHole({
        siteId: holeSiteId,
        code: holeCode,
        script: {
          text: patched.effectiveScript,
          hash: patched.compiled.scriptHash,
        },
        askSpecs: patched.compiled.askSpecs,
        sitePhases: patched.compiled.sitePhases,
        phaseNames: patched.compiled.phaseNames,
        ...(patched.compiled.openHolePhaseIndices.length > 0
          ? { holes: patched.compiled.openHolePhaseIndices }
          : {}),
        ...(filledBy ? { filledBy } : {}),
      });
      if (!res.ok) {
        return { ok: false, error: `Cannot fill hole ${holeSiteId}: ${res.reason}` };
      }
      if (patched.compiled.boundedGraph) {
        this.runGraphs.set(runId, patched.compiled.boundedGraph);
        this.daemon.bus.publish({
          scope: `run:${runId}`,
          type: "workflow.graph",
          payload: { runId, graph: patched.compiled.boundedGraph },
        });
      }
      active.currentScriptText = patched.effectiveScript;
      if (this.daemon.db.isOpen) {
        this.daemon.interactions.resolveByAgent(
          holeInteractionId(runId, holeSiteId),
          filledBy ? `Filled by ${filledBy}` : "Filled by main agent",
        );
      }
      return { ok: true, effectiveScript: patched.effectiveScript };
    }

    // Stopped run offline fill updates script atomically for subsequent resume.
    this.daemon.journal.updateRunScript(
      runId,
      patched.effectiveScript,
      patched.compiled.scriptHash,
    );
    this.daemon.journal.appendEvent(runId, {
      type: "hole-filled",
      siteId: holeSiteId,
      phaseNames: patched.compiled.phaseNames,
      ...(patched.compiled.openHolePhaseIndices.length > 0
        ? { holes: patched.compiled.openHolePhaseIndices }
        : {}),
      filledAt: Date.now(),
      ...(filledBy ? { filledBy } : {}),
    });
    if (this.daemon.db.isOpen) {
      this.daemon.interactions.resolveByAgent(
        holeInteractionId(runId, holeSiteId),
        filledBy ? `Filled by ${filledBy}` : "Filled by main agent",
      );
    }
    return { ok: true, effectiveScript: patched.effectiveScript };
  }

  async stop(
    runId: string,
    reason: "user" | "model" | "interrupted" = "user",
    opts?: { source?: string; meta?: RunStopMeta },
  ): Promise<boolean> {
    const active = this.activeRuns.get(runId);
    if (!active) return false;
    active.stopOverrideReason = reason;
    active.abortController.abort({
      reason,
      ...(opts?.source ? { source: opts.source } : {}),
      ...(opts?.meta ? { meta: opts.meta } : {}),
    });
    await active.settled.catch(() => {});
    return true;
  }

  async deleteRun(runId: string): Promise<boolean> {
    if (this.activeRuns.has(runId)) {
      await this.stop(runId, "user", { source: "daemon:delete" });
    }
    let transferred = new Map<
      string,
      { targetRunId: string; refs: Array<{ runId: string; siteId: string; ordinal: number }> }
    >();
    const cleanupSessions: Array<{
      sessionId: string;
      harnessId: string;
      nativeSessionId?: string;
      plexusOwnedNativeSession: boolean;
    }> = [];

    if (this.daemon.db.isOpen) {
      // Read-only discovery before atomic deletion so a failed DB delete never cancels interactions/outbox.
      transferred = this.daemon.journal.findTransferredSessionsForRunDeletion(runId);
      const sessionIds = new Set<string>();
      for (const rec of this.daemon.sessions.list({ scopeId: `run:${runId}` })) {
        sessionIds.add(rec.sessionId);
      }
      for (const driverRow of this.daemon.journal.listDriverSessions(runId)) {
        sessionIds.add(driverRow.sessionId);
      }
      for (const sessionId of sessionIds) {
        if (transferred.has(sessionId)) continue;
        const meta = this.daemon.sessions.getWithMetadata(sessionId);
        if (!meta) continue;
        cleanupSessions.push({
          sessionId,
          harnessId: meta.session.harnessId,
          ...(meta.session.nativeSessionId ? { nativeSessionId: meta.session.nativeSessionId } : {}),
          plexusOwnedNativeSession: meta.metadata.plexusOwnedNativeSession === true,
        });
      }
    }

    // Atomically cancel open interactions & pending Outbox rows BEFORE physically deleting
    // `plexus_interactions` inside ONE SQLite transaction so in-memory waiters settle on commit
    // and roll back cleanly if `journal.deleteRun` fails.
    const deleted = this.daemon.db.isOpen
      ? this.daemon.db.transaction(() => {
          if (!this.daemon.journal.getRun(runId)) return false;
          this.daemon.interactions.cancelOpenForRun(runId, "Workflow run deleted");
          this.daemon.outbox.cancelByRun(runId);
          return this.daemon.journal.deleteRun(runId);
        })
      : this.daemon.journal.deleteRun(runId);
    if (!deleted) return false;

    for (const item of cleanupSessions) {
      const adapter = this.daemon.getAdapterForSession(item.sessionId, item.harnessId);
      if (adapter?.runtime.terminateSession) {
        await Promise.resolve(adapter.runtime.terminateSession(item.sessionId)).catch(() => {});
      }
      this.daemon.unpinSessionAdapter(item.sessionId);
      cleanupPlexusOwnedNativeSessionArtifacts({
        harnessId: item.harnessId,
        nativeSessionId: item.nativeSessionId,
        sessionId: item.sessionId,
        plexusOwnedNativeSession: item.plexusOwnedNativeSession,
        harnessStateDir: this.daemon.paths.harnessStateDir,
      });
      if (this.daemon.db.isOpen) {
        this.daemon.sessions.clearNativeSession(item.sessionId);
      }
    }

    const affectedSuccessorRunIds = new Set<string>();
    if (this.daemon.db.isOpen && transferred.size > 0) {
      for (const [sessionId, info] of transferred) {
        for (const ref of info.refs) {
          affectedSuccessorRunIds.add(ref.runId);
        }
        const updatedSession = this.daemon.sessions.get(sessionId);
        if (updatedSession) {
          this.daemon.bus.publish({
            scope: `run:${info.targetRunId}`,
            type: "session.updated",
            senderId: sessionId,
            payload: { session: updatedSession },
          });
        }
      }
    }

    this.runGraphs.delete(runId);
    const projectionChanged = this.liveProjectionState.runs.some(
      (r) =>
        r.runId === runId ||
        r.resumedFrom === runId ||
        affectedSuccessorRunIds.has(r.runId),
    );
    if (projectionChanged) {
      const hasSession = (sid: string) =>
        !this.daemon.db.isOpen || Boolean(this.daemon.sessions.get(sid));
      this.liveProjectionState = {
        revision: this.liveProjectionState.revision + 1,
        runs: this.liveProjectionState.runs
          .filter((r) => r.runId !== runId)
          .map((r) => {
            let nextRun = r;
            if (nextRun.resumedFrom === runId) {
              const { resumedFrom: _detached, ...rest } = nextRun;
              nextRun = rest;
            }
            if (affectedSuccessorRunIds.has(nextRun.runId) && this.daemon.db.isOpen) {
              nextRun = overlayActorResolvedModels(
                nextRun,
                this.daemon.journal.listActors(nextRun.runId, { withPersona: false }),
                this.daemon.journal.listNodes(nextRun.runId, { kinds: ["ask"], withResult: false }),
                { hasSession },
              );
            }
            return nextRun;
          }),
      };
    }
    this.daemon.bus.publish({
      scope: "global",
      type: "workflow.deleted",
      payload: { runId },
    });
    return true;
  }

  private lookupImportedSession(
    sessionId: string,
  ): { exists: boolean; resolvedModel?: string } {
    if (!this.daemon.db.isOpen) return { exists: false };
    const rec = this.daemon.sessions.get(sessionId);
    if (!rec) return { exists: false };
    const mt = rec.modelTarget;
    const resolvedModel = mt?.modelId
      ? formatModelRef({
          ...(mt.harnessId
            ? { harnessId: mt.harnessId }
            : rec.harnessId
              ? { harnessId: rec.harnessId }
              : {}),
          ...(mt.providerId ? { providerId: mt.providerId } : {}),
          modelId: mt.modelId,
          ...(mt.thinking?.mode === "effort" && mt.thinking.effort
            ? { effort: mt.thinking.effort }
            : {}),
        })
      : undefined;
    return {
      exists: true,
      ...(resolvedModel ? { resolvedModel } : {}),
    };
  }

  async updateSettings(
    runId: string,
    raw: WorkflowSettingsPatchInput,
  ): Promise<UpdateWorkflowSettingsResult> {
    const existing = this.daemon.journal.getRun(runId);
    if (!existing) {
      return { ok: false, status: 404, error: `Workflow run "${runId}" not found` };
    }
    if (
      existing.status === "completed" ||
      (existing.status === "stopped" && existing.stopReason === "superseded")
    ) {
      return {
        ok: false,
        status: 409,
        error: `Workflow run "${runId}" is terminal (${existing.status}) and its settings cannot be modified`,
      };
    }

    const rawMax = raw.maxConcurrency ?? raw.max_concurrency;
    let parsedMax: number | undefined;
    if (rawMax !== undefined) {
      if (
        typeof rawMax !== "number" ||
        !Number.isInteger(rawMax) ||
        rawMax < 1 ||
        rawMax > WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling
      ) {
        return {
          ok: false,
          status: 400,
          error: `maxConcurrency must be an integer between 1 and ${WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling}`,
        };
      }
      parsedMax = rawMax;
    }

    const hasModelField = "subagentModel" in raw || "subagent_model" in raw;
    const rawModelVal = "subagentModel" in raw ? raw.subagentModel : raw.subagent_model;
    let nextModelOverride: string | null | undefined;
    if (hasModelField) {
      if (rawModelVal === null || (typeof rawModelVal === "string" && rawModelVal.trim() === "")) {
        nextModelOverride = null;
      } else if (typeof rawModelVal === "string") {
        const trimmed = rawModelVal.trim();
        if (trimmed.length > WORKFLOW_RUNS_LIMITS.maxSubagentModelLength) {
          return {
            ok: false,
            status: 400,
            error: `subagentModel exceeds maximum length (${WORKFLOW_RUNS_LIMITS.maxSubagentModelLength})`,
          };
        }
        try {
          const resolved = await resolveOwningAdapterAndTarget({
            candidateModel: trimmed,
            adapters: this.listRegisteredAdapters(),
            providers: this.daemon.providers,
          });
          nextModelOverride = resolved.canonicalModel;
        } catch (err) {
          return {
            ok: false,
            status: 400,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      } else {
        return {
          ok: false,
          status: 400,
          error: "subagentModel must be a non-empty string or null",
        };
      }
    }

    let changed = false;
    const active = this.activeRuns.get(runId);

    if (parsedMax !== undefined) {
      if (active?.engine) {
        changed = active.engine.setMaxConcurrency(parsedMax) || changed;
      } else if (existing.caps.maxConcurrency !== parsedMax) {
        const previous = existing.caps;
        const caps = { maxConcurrency: parsedMax };
        this.daemon.journal.updateRunCaps(runId, caps);
        const stored = this.daemon.journal.appendEvent(runId, {
          type: "run-caps-changed",
          runId,
          caps,
          previous,
        });
        const env = toProgressEnvelope(runId, existing.toolCallId, stored, this.daemon.journal, {
          concurrencyCeiling: DEFAULT_WORKFLOW_CONCURRENCY,
          resumedFrom: existing.resumedFrom,
          subagentModel: this.getEffectiveSubagentModel(runId),
        });
        // Only reduce into liveProjectionState when this run is already live-tracked in memory;
        // otherwise avoid inserting an unseeded skeleton run and let projectColdRunState build it cleanly.
        if (this.liveProjectionState.runs.some((r) => r.runId === runId)) {
          const nextState = reduceWorkflowRunsState(this.liveProjectionState, env);
          if (nextState) {
            this.liveProjectionState = nextState;
          }
        }
        if (this.daemon.db.isOpen) {
          this.daemon.bus.publish({
            scope: `run:${runId}`,
            type: "workflow.progress",
            payload: { runId, envelope: env },
          });
        }
        changed = true;
      }
    }

    if (hasModelField && nextModelOverride !== undefined) {
      const currentEffective = this.getEffectiveSubagentModel(runId) ?? null;
      this.daemon.journal.setRunSubagentModelOverride(runId, nextModelOverride);
      if (active) {
        active.subagentModel = nextModelOverride ?? undefined;
      }
      if (currentEffective !== nextModelOverride) {
        changed = true;
      }
    }

    const updatedRun = this.daemon.journal.getRun(runId) ?? existing;
    const effectiveMax = updatedRun.caps.maxConcurrency;
    const effectiveModel = this.getEffectiveSubagentModel(runId) ?? null;

    if (hasModelField && this.liveProjectionState.runs.some((r) => r.runId === runId)) {
      this.liveProjectionState = {
        ...this.liveProjectionState,
        revision: this.liveProjectionState.revision + 1,
        runs: this.liveProjectionState.runs.map((r) => {
          if (r.runId !== runId) return r;
          if (effectiveModel) {
            return { ...r, subagentModel: effectiveModel };
          }
          const { subagentModel: _cleared, ...withoutModel } = r;
          return withoutModel;
        }),
      };
    }

    const projection = this.getLiveRunState(runId) ?? this.projectColdRunState(runId);

    if (this.daemon.db.isOpen) {
      this.daemon.bus.publish({
        scope: `run:${runId}`,
        type: "workflow.settings_updated",
        payload: {
          runId,
          maxConcurrency: effectiveMax,
          subagentModel: effectiveModel,
          ...(projection ? { projection } : {}),
        },
      });
    }

    return {
      ok: true,
      updated: changed,
      runId,
      maxConcurrency: effectiveMax,
      subagentModel: effectiveModel,
      ...(projection ? { projection } : {}),
    };
  }

  getLiveRunState(runId: string): WorkflowRunState | undefined {
    const live = this.liveProjectionState.runs.find((r) => r.runId === runId);
    if (!live) return undefined;
    if (!this.daemon.db.isOpen) return live;
    const run = this.daemon.journal.getRun(runId);
    const authoritativeProviderStop =
      live.status === "stopped" && live.stopReason === "provider" && run?.failure?.providerStop
        ? run.failure.providerStop
        : undefined;
    const hydrated = authoritativeProviderStop
      ? { ...live, providerStop: authoritativeProviderStop }
      : live;
    return overlayActorResolvedModels(
      hydrated,
      this.daemon.journal.listActors(runId, { withPersona: false }),
      this.daemon.journal.listNodes(runId, { kinds: ["ask"], withResult: false }),
      { hasSession: (sid) => Boolean(this.daemon.sessions.get(sid)) },
    );
  }

  getRunGraph(runId: string): CreateWorkflowCausalityGraph | undefined {
    const cached = this.runGraphs.get(runId);
    if (cached) return cached;
    const run = this.daemon.journal.getRun(runId);
    if (!run?.scriptText) return undefined;
    const compiled = compileWorkflowOnce(run.scriptText);
    if (compiled.boundedGraph) {
      this.runGraphs.set(runId, compiled.boundedGraph);
      return compiled.boundedGraph;
    }
    return undefined;
  }

  /** Rebuilds pure UI projection strictly from stored SQLite events. */
  projectColdRunState(runId: string): WorkflowRunState | undefined {
    return projectColdWorkflowRunState(
      runId,
      this.daemon.journal,
      DEFAULT_WORKFLOW_CONCURRENCY,
      {
        hasSession: (sid) => !this.daemon.db.isOpen || Boolean(this.daemon.sessions.get(sid)),
      },
    );
  }

  listRuns(limit = 50): RunRecord[] {
    return this.daemon.journal.listRuns(limit);
  }

  getBatchedWorkflowPayload(includeDetails = false, limit = 50) {
    const runs = this.listRuns(limit);
    const summaries = this.daemon.journal.listRunSummaries(limit);
    const ownersByRunId: Record<string, WorkflowOwnerView> = {};
    const wakeupStatusByRunId: Record<string, WakeupStatusSummary> = {};
    for (const run of runs) {
      ownersByRunId[run.runId] = this.buildWorkflowOwnerView(run);
      wakeupStatusByRunId[run.runId] = this.daemon.outbox.getLatestWakeupStatusForRun(run.runId);
    }
    if (!includeDetails) {
      return { runs, summaries, ownersByRunId, wakeupStatusByRunId };
    }
    const detailsByRunId: Record<
      string,
      {
        run: RunRecord;
        owner: WorkflowOwnerView;
        lastWakeupStatus: WakeupStatusSummary;
        projection?: WorkflowRunState;
        graph?: CreateWorkflowCausalityGraph;
        meta?: ReturnType<SqliteJournalStore["getRunMetadata"]>;
      }
    > = {};
    // Cap cold graph compilations per batched list response so listing 50 runs stays responsive (P2-5d).
    let coldCompilesRemaining = 8;
    for (const run of runs) {
      let graph = this.runGraphs.get(run.runId);
      if (!graph && coldCompilesRemaining > 0 && run.scriptText) {
        coldCompilesRemaining -= 1;
        graph = this.getRunGraph(run.runId);
      }
      detailsByRunId[run.runId] = {
        run,
        owner: ownersByRunId[run.runId]!,
        lastWakeupStatus: wakeupStatusByRunId[run.runId]!,
        projection: this.getLiveRunState(run.runId) ?? this.projectColdRunState(run.runId),
        ...(graph ? { graph } : {}),
        meta: this.daemon.journal.getRunMetadata(run.runId),
      };
    }
    return { runs, summaries, ownersByRunId, wakeupStatusByRunId, detailsByRunId };
  }

  async switchActorModel(
    runId: string,
    siteId: string,
    ordinal: number,
    targetModel: string,
  ) {
    const active = this.activeRuns.get(runId);
    const res = await this.daemon.modelSwitch.switchWorkflowActorModel({
      runId,
      siteId,
      ordinal,
      targetModel,
      activeDriver: active?.driver,
    });
    if (!active && this.daemon.db.isOpen) {
      const actorId = refToString({ siteId, ordinal });
      for (const esc of this.daemon.broker.listEscalations({
        scope: `run:${runId}`,
        status: "pending",
      })) {
        if (esc.actorId === actorId) {
          this.daemon.broker.cancelEscalation(esc.qid, "Model/runtime switched");
        }
      }
    }
    if (this.liveProjectionState.runs.some((r) => r.runId === runId)) {
      this.liveProjectionState = {
        revision: this.liveProjectionState.revision + 1,
        runs: this.liveProjectionState.runs.map((r) =>
          r.runId === runId
            ? overlayActorResolvedModels(r, [{ siteId, ordinal, resolvedModel: res.canonicalModel }])
            : r,
        ),
      };
    }
    const projection = this.getLiveRunState(runId) ?? this.projectColdRunState(runId);
    this.daemon.bus.publish({
      scope: `run:${runId}`,
      type: "workflow.actor_model_switched",
      payload: {
        runId,
        siteId,
        ordinal,
        canonicalModel: res.canonicalModel,
        restartedActiveAsk: res.restartedActiveAsk,
        ...(projection ? { projection } : {}),
      },
    });
    return { ...res, ...(projection ? { projection } : {}) };
  }

  async cancelActorAsk(
    runId: string,
    siteId: string,
    ordinal: number,
  ): Promise<Record<string, unknown>> {
    const active = this.activeRuns.get(runId);
    if (!active?.driver) {
      return { ok: false, handled: false, runId, siteId, ordinal };
    }
    // Scheduler-authoritative cancellation FIRST so liveNodes, activeAsks, journal & deferred ask
    // settle cleanly before syncing runtime adapter + logical/physical sessions.
    const schedulerRes = active.engine?.cancelActorActiveAsk({ siteId, ordinal }) ?? {
      cancelled: false,
    };
    const res = await active.driver.cancelActorActiveAsk({
      siteId,
      ordinal,
      alreadyCancelledInEngine: schedulerRes.cancelled,
    });
    return {
      ...res,
      schedulerCancelled: schedulerRes.cancelled,
      cancelledActiveAsk: Boolean(res.cancelledActiveAsk || schedulerRes.cancelled),
      handled: Boolean(res.handled || schedulerRes.cancelled),
      runId,
      siteId,
      ordinal,
    };
  }

  /**
   * Explicitly authorizes resetting a workflow actor's permanently missing native session
   * and rebuilding a fresh native session from its settled checkpoint.
   * Guarded by mandatory `expectedStopToken`, run-side `providerStop.consumedAt` replay protection,
   * strict ownership & nativeSessionId CAS, and durable `session-reset-authorized` event logging.
   */
  async resetActorNativeSession(
    runId: string,
    siteId: string,
    ordinal: number,
    opts: {
      expectedStopToken: string;
      expectedNativeSessionId?: string;
      autoResume?: boolean;
    },
  ): Promise<ResetActorNativeSessionOutcome> {
    const expectedStopToken = opts.expectedStopToken?.trim() ?? "";
    if (!expectedStopToken) {
      return {
        ok: false,
        status: 400,
        code: "stop_token_required",
        error: "expectedStopToken is required to authorize actor native session reset",
      };
    }
    const expectedNative = opts.expectedNativeSessionId?.trim() || undefined;

    const releasePendingWork = this.beginPendingWork();
    try {
      if (this.activeRuns.has(runId) || this.startingRunIds.has(runId)) {
        return {
          ok: false,
          status: 409,
          code: "run_still_running",
          error: `Workflow run "${runId}" is still active; stop it before resetting an actor session`,
        };
      }

      const txResult = this.daemon.db.transaction<
        | {
            ok: true;
            sessionId: string;
            previousNativeSessionId?: string;
            checkpointDigest: string;
            totalSettledAsks: number;
            verbatimPromptCount: number;
            resultDigestCount: number;
            partialTranscript: boolean;
            updatedProviderStop: NonNullable<NonNullable<RunRecord["failure"]>["providerStop"]>;
          }
        | { ok: false; status: 400 | 404 | 409; code: string; error: string }
      >(() => {
        const run = this.daemon.journal.getRun(runId);
        if (!run) {
          return { ok: false, status: 404, code: "not_found", error: `Workflow run "${runId}" not found` };
        }
        if (run.status === "pending" || run.status === "running") {
          return {
            ok: false,
            status: 409,
            code: "run_still_running",
            error: `Workflow run "${runId}" is currently ${run.status}`,
          };
        }
        const stop = run.failure?.providerStop;
        if (run.status !== "stopped" || run.stopReason !== "provider" || stop?.kind !== "session_not_found") {
          return {
            ok: false,
            status: 409,
            code: "not_session_not_found_stop",
            error: `Workflow run "${runId}" is not paused on a session_not_found error`,
          };
        }
        const expectedActorRef = refToString({ siteId, ordinal });
        if (stop.subagent && stop.subagent !== expectedActorRef) {
          return {
            ok: false,
            status: 409,
            code: "actor_mismatch",
            error: `Paused stop belongs to actor "${stop.subagent}", not "${expectedActorRef}"`,
          };
        }
        if (!stop.stopToken || stop.stopToken !== expectedStopToken) {
          return {
            ok: false,
            status: 409,
            code: "stop_token_mismatch",
            error: `expectedStopToken does not match the active pause generation for "${runId}"`,
          };
        }
        if (stop.consumedAt !== undefined) {
          return {
            ok: false,
            status: 409,
            code: "stop_token_already_consumed",
            error: `Checkpoint reset for stopToken "${expectedStopToken}" was already authorized at ${stop.consumedAt}`,
          };
        }

        const actorRecord = this.daemon.journal.getActor(runId, siteId, ordinal);
        if (!actorRecord) {
          return {
            ok: false,
            status: 404,
            code: "actor_not_found",
            error: `Actor "${expectedActorRef}" not found on workflow run "${runId}"`,
          };
        }

        const existingDriverSession = this.daemon.journal.getDriverSession(runId, siteId, ordinal);
        const pendingAuth = this.daemon.journal.getPendingActorResetAuthorization(runId, siteId, ordinal);
        const fallbackSessionId = `wf_${runId}_${siteId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${ordinal}`;
        const targetSessionId =
          stop.sessionId?.trim() ||
          existingDriverSession?.sessionId ||
          actorRecord.sessionId ||
          pendingAuth?.sessionId ||
          fallbackSessionId;
        const recordedDeadId = stop.nativeSessionId?.trim() || undefined;
        const persistedWithMeta = this.daemon.sessions.getWithMetadata(targetSessionId);

        if (persistedWithMeta) {
          if (persistedWithMeta.scopeId !== `run:${runId}`) {
            return {
              ok: false,
              status: 409,
              code: "session_scope_mismatch",
              error: `Session "${targetSessionId}" belongs to scope "${persistedWithMeta.scopeId}", not "run:${runId}"`,
            };
          }
          const meta = persistedWithMeta.metadata;
          const ownsDirectly = meta.actorSiteId === siteId && meta.actorOrdinal === ordinal;
          const ownsViaInheritance =
            actorRecord.sessionId === targetSessionId ||
            existingDriverSession?.sessionId === targetSessionId ||
            pendingAuth?.sessionId === targetSessionId;
          if (!ownsDirectly && !ownsViaInheritance) {
            return {
              ok: false,
              status: 409,
              code: "session_actor_mismatch",
              error: `Session "${targetSessionId}" is not owned by actor "${expectedActorRef}"`,
            };
          }
          if (meta.lastConsumedStopToken === expectedStopToken) {
            return {
              ok: false,
              status: 409,
              code: "stop_token_already_consumed",
              error: `Stop token "${expectedStopToken}" was already consumed on session "${targetSessionId}"`,
            };
          }
          const currentNative = persistedWithMeta.session.nativeSessionId?.trim() || undefined;
          if (recordedDeadId) {
            if (
              (expectedNative && expectedNative !== recordedDeadId) ||
              currentNative !== recordedDeadId
            ) {
              return {
                ok: false,
                status: 409,
                code: "native_session_mismatch",
                error: `Native session CAS mismatch for "${targetSessionId}"`,
              };
            }
          } else if (expectedNative || currentNative) {
            return {
              ok: false,
              status: 409,
              code: "native_session_mismatch",
              error: `Unexpected nativeSessionId for "${targetSessionId}" where none was recorded on pause`,
            };
          }
        } else {
          if (recordedDeadId || expectedNative) {
            return {
              ok: false,
              status: 409,
              code: "native_session_mismatch",
              error: `Logical session "${targetSessionId}" is missing, cannot match expected nativeSessionId`,
            };
          }
          const matchesRecordedTarget =
            (stop.sessionId !== undefined &&
              (existingDriverSession?.sessionId === stop.sessionId ||
                actorRecord.sessionId === stop.sessionId ||
                pendingAuth?.sessionId === stop.sessionId)) ||
            (stop.sessionId === undefined &&
              (existingDriverSession?.sessionId === targetSessionId ||
                actorRecord.sessionId === targetSessionId ||
                pendingAuth?.sessionId === targetSessionId));
          if (!matchesRecordedTarget) {
            return {
              ok: false,
              status: 409,
              code: "session_actor_mismatch",
              error: `Missing session "${targetSessionId}" is not verified for actor "${expectedActorRef}"`,
            };
          }
        }

        // Compute consumed boundary from settled asks for zero-based prefix verification.
        const settledAsks = this.daemon.journal
          .listNodes(runId, { kinds: ["ask"], withResult: false })
          .filter(
            (n) =>
              n.actorSiteId === siteId && n.actorOrdinal === ordinal && n.status === "completed",
          );
        let consumedBoundary: number | undefined;
        for (const node of settledAsks) {
          if (
            typeof node.messageBoundary === "number" &&
            Number.isSafeInteger(node.messageBoundary) &&
            node.messageBoundary > 0
          ) {
            consumedBoundary =
              consumedBoundary === undefined
                ? node.messageBoundary
                : Math.max(consumedBoundary, node.messageBoundary);
          }
        }

        const integrity = persistedWithMeta
          ? this.daemon.transcripts.verifyTranscriptPrefixIntegrity(
              targetSessionId,
              consumedBoundary,
            )
          : undefined;
        const built = buildActorCheckpointSeed({
          journal: this.daemon.journal,
          ...(persistedWithMeta ? { transcripts: this.daemon.transcripts } : {}),
          runId,
          actor: { siteId, ordinal },
          actorName: actorRecord.name,
          ...(persistedWithMeta ? { sourceSessionId: targetSessionId } : {}),
          allowTranscriptSlice: Boolean(integrity?.prefixAnchorIntact),
          maxTurnIndexExclusive: integrity?.expectedTurns,
          stopToken: expectedStopToken,
        });
        if (!built.ok) {
          return {
            ok: false,
            status: 409,
            code: "empty_checkpoint_evidence",
            error: `Actor "${actorRecord.name ?? expectedActorRef}" has ${built.totalSettledAsks} settled ask(s), but zero result digests and zero verified transcript turns are available to rebuild a checkpoint.`,
          };
        }

        const now = Date.now();
        if (persistedWithMeta) {
          const prevMeta = persistedWithMeta.metadata;
          const prevSite = typeof prevMeta.actorSiteId === "string" ? prevMeta.actorSiteId : undefined;
          const prevOrd = typeof prevMeta.actorOrdinal === "number" ? prevMeta.actorOrdinal : undefined;
          const inheritedFromActorSiteId =
            typeof prevMeta.inheritedFromActorSiteId === "string"
              ? prevMeta.inheritedFromActorSiteId
              : prevSite && prevSite !== siteId
                ? prevSite
                : undefined;
          const inheritedFromActorOrdinal =
            typeof prevMeta.inheritedFromActorOrdinal === "number"
              ? prevMeta.inheritedFromActorOrdinal
              : prevOrd !== undefined && prevOrd !== ordinal
                ? prevOrd
                : undefined;

          const updatedSession: SessionRecord = {
            ...persistedWithMeta.session,
            nativeSessionId: undefined,
            status: "idle",
            updatedAt: now,
          };
          // Explicitly clear `native_session_id` to SQL NULL before upsert because
          // `SessionRegistryStore.upsert` uses `COALESCE(excluded.native_session_id, existing)`.
          this.daemon.sessions.clearNativeSession(targetSessionId);
          this.daemon.sessions.upsert(updatedSession, {
            mode: "workflow",
            scopeId: `run:${runId}`,
            metadata: mergePreservedLogicalSessionMetadata(prevMeta, {
              actorSiteId: siteId,
              actorOrdinal: ordinal,
              plexusOwnedNativeSession: true,
              pendingCheckpointSeed: built.seed,
              lastConsumedStopToken: expectedStopToken,
              ...(inheritedFromActorSiteId ? { inheritedFromActorSiteId } : {}),
              ...(inheritedFromActorOrdinal !== undefined ? { inheritedFromActorOrdinal } : {}),
            }),
          });
        } else {
          // Atomically recreate missing logical session row with cleared nativeSessionId.
          let harnessId = existingDriverSession?.harnessId ?? "antigravity";
          let modelTarget = {
            harnessId,
            providerId: harnessId,
            modelId: stop.modelId ?? "default",
          };
          const candidateModel =
            actorRecord.resolvedModel ?? existingDriverSession?.resolvedModel ?? stop.providerId;
          if (candidateModel) {
            try {
              const resolved = resolveOwningAdapterStatic({
                candidateModel,
                adapters: this.listRegisteredAdapters(),
                providers: this.daemon.providers,
              });
              harnessId = resolved.adapter.runtime.harnessId;
              modelTarget = resolved.target;
            } catch {
              // Keep safe fallback target derived from persisted metadata.
            }
          }
          const recreated: SessionRecord = {
            sessionId: targetSessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget,
            cwd: run.cwd ?? process.cwd(),
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: runId,
            ...(actorRecord.name ? { role: actorRecord.name } : {}),
            createdAt: now,
            updatedAt: now,
          };
          this.daemon.sessions.upsert(recreated, {
            mode: "workflow",
            scopeId: `run:${runId}`,
            metadata: {
              actorSiteId: siteId,
              actorOrdinal: ordinal,
              plexusOwnedNativeSession: true,
              pendingCheckpointSeed: built.seed,
              lastConsumedStopToken: expectedStopToken,
            },
          });
        }

        if (actorRecord.sessionId !== targetSessionId) {
          this.daemon.journal.putActor({
            ...actorRecord,
            sessionId: targetSessionId,
          });
        }

        this.daemon.journal.appendEvent(runId, {
          type: "session-reset-authorized",
          actor: { siteId, ordinal },
          sessionId: targetSessionId,
          stopToken: expectedStopToken,
          checkpointDigest: built.seed.checkpointDigest,
          ...(recordedDeadId ? { previousNativeSessionId: recordedDeadId } : {}),
          partialTranscript: built.seed.partialTranscript,
        });

        const updatedProviderStop = {
          ...stop,
          consumedAt: now,
        };
        this.daemon.journal.updateRunFailure(
          runId,
          {
            ...run.failure!,
            providerStop: updatedProviderStop,
          },
          now,
        );

        return {
          ok: true,
          sessionId: targetSessionId,
          ...(recordedDeadId ? { previousNativeSessionId: recordedDeadId } : {}),
          checkpointDigest: built.seed.checkpointDigest,
          totalSettledAsks: built.seed.totalSettledAsks,
          verbatimPromptCount: built.seed.verbatimPromptCount,
          resultDigestCount: built.seed.resultDigestCount,
          partialTranscript: built.seed.partialTranscript,
          updatedProviderStop,
        };
      });

      if (!txResult.ok) {
        return txResult;
      }

      // Sync live projection symmetrically with updated `providerStop.consumedAt` before optional resume.
      if (this.liveProjectionState.runs.some((r) => r.runId === runId)) {
        this.liveProjectionState = {
          ...this.liveProjectionState,
          revision: this.liveProjectionState.revision + 1,
          runs: this.liveProjectionState.runs.map((r) =>
            r.runId === runId
              ? { ...r, providerStop: txResult.updatedProviderStop }
              : r,
          ),
        };
      }

      if (this.daemon.db.isOpen) {
        const updatedSession = this.daemon.sessions.get(txResult.sessionId);
        if (updatedSession) {
          this.daemon.bus.publish({
            scope: `run:${runId}`,
            type: "session.updated",
            senderId: txResult.sessionId,
            payload: { session: updatedSession },
          });
        }
        this.daemon.bus.publish({
          scope: `run:${runId}`,
          type: "workflow.actor_session_reset",
          payload: {
            runId,
            siteId,
            ordinal,
            sessionId: txResult.sessionId,
            ...(txResult.previousNativeSessionId
              ? { previousNativeSessionId: txResult.previousNativeSessionId }
              : {}),
            checkpointDigest: txResult.checkpointDigest,
            partialTranscript: txResult.partialTranscript,
            providerStop: txResult.updatedProviderStop,
          },
        });
      }

      let resumed = false;
      let resumeError: string | undefined;
      if (opts.autoResume !== false) {
        const resumeRes = await this.resume(runId);
        resumed = resumeRes.ok;
        if (!resumeRes.ok) {
          resumeError = resumeRes.message;
        }
      }

      const projection = this.getLiveRunState(runId) ?? this.projectColdRunState(runId);
      return {
        ok: true,
        runId,
        siteId,
        ordinal,
        sessionId: txResult.sessionId,
        ...(txResult.previousNativeSessionId
          ? { previousNativeSessionId: txResult.previousNativeSessionId }
          : {}),
        checkpointDigest: txResult.checkpointDigest,
        totalSettledAsks: txResult.totalSettledAsks,
        verbatimPromptCount: txResult.verbatimPromptCount,
        resultDigestCount: txResult.resultDigestCount,
        partialTranscript: txResult.partialTranscript,
        resumed,
        ...(resumeError ? { resumeError } : {}),
        ...(projection ? { projection } : {}),
      };
    } finally {
      releasePendingWork();
    }
  }

  private resolveProjectionEscalation(qid: string, answer: string, scope?: string): void {
    const scopedRunId = scope?.startsWith("run:") ? scope.slice("run:".length) : undefined;
    const targetRuns = this.liveProjectionState.runs.filter(
      (run) =>
        (scopedRunId === undefined || run.runId === scopedRunId) &&
        Boolean(run.pendingQuestions?.some((q) => q.qid === qid)),
    );
    for (const run of targetRuns) {
      const env = {
        runId: run.runId,
        ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
        sequence: run.lastEventSequence,
        eventType: "escalation-resolved",
        payload: { type: "escalation-resolved", qid, answer },
      };
      const nextState = reduceWorkflowRunsState(this.liveProjectionState, env);
      if (nextState) {
        this.liveProjectionState = nextState;
        if (this.daemon.db.isOpen) {
          this.daemon.bus.publish({
            scope: `run:${run.runId}`,
            type: "workflow.progress",
            payload: { runId: run.runId, envelope: env },
          });
        }
      }
    }
  }

  nudgeHole(
    runId: string,
    holeSiteId: string,
  ): { ok: boolean; error?: string; holeName?: string } {
    const run = this.daemon.journal.getRun(runId);
    if (!run) {
      return { ok: false, error: `Workflow run "${runId}" not found` };
    }
    const state = this.getLiveRunState(runId) ?? this.projectColdRunState(runId);
    const hole = state?.holes?.find((h) => h.siteId === holeSiteId && h.state === "waiting");
    if (!hole) {
      return { ok: false, error: `Waiting hole "${holeSiteId}" not found on run "${runId}"` };
    }
    const parentSessionId =
      run.parentSessionId ?? this.daemon.getLatestHostConversationId(run.cwd);
    if (!parentSessionId) {
      return { ok: false, error: `No parentSessionId associated with workflow run "${runId}"` };
    }
    this.ensureHoleInteraction({
      runId,
      siteId: holeSiteId,
      holeName: hole.name,
      runName: run.name,
      ownerHost: normalizeOwnerHostKind(run.ownerHost),
      parentSessionId,
      cwd: run.cwd,
    });
    this.daemon.bus.publish({
      scope: `run:${runId}`,
      type: "workflow.hole-reached",
      payload: {
        runId,
        ...(run.name ? { runName: run.name } : {}),
        ...(run.ownerHost ? { ownerHost: run.ownerHost } : {}),
        parentSessionId,
        siteId: holeSiteId,
        event: {
          type: "hole-reached",
          instance: { siteId: holeSiteId, ordinal: hole.ordinal },
          name: hole.name,
          ...(hole.prompt ? { prompt: hole.prompt } : {}),
        },
      },
    });
    return { ok: true, holeName: hole.name };
  }

  ensureHoleInteraction(opts: {
    runId: string;
    siteId: string;
    holeName: string;
    runName?: string;
    ownerHost?: OwnerHostKind;
    parentSessionId?: string;
    cwd?: string;
  }): void {
    if (!this.daemon.db.isOpen) return;
    const resolvedParent =
      opts.parentSessionId?.trim() ||
      (opts.ownerHost === "kettu" ? undefined : this.daemon.getLatestHostConversationId(opts.cwd));
    const resolvedHost = resolveEffectiveOwnerHost({
      explicitHost: opts.ownerHost,
      parentSessionId: resolvedParent,
      isPlexusSession: (sid) => this.daemon.db.isOpen && Boolean(this.daemon.sessions.get(sid)),
      lookupBridgeHost: (sid) => this.daemon.bridges.lookupHostForSession(sid),
      fallbackLegacy: true,
    });
    this.daemon.interactions.upsert({
      interactionId: holeInteractionId(opts.runId, opts.siteId),
      scope: `run:${opts.runId}`,
      sourceKind: "workflow_hole",
      sessionId: opts.runId,
      ...(resolvedHost ? { ownerHost: resolvedHost } : {}),
      ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
      actorName: "主代理",
      title: opts.holeName,
      prompt: "主代理正在整理当前节点的说明与选项，完成后将更新在此。",
      runId: opts.runId,
      holeSiteId: opts.siteId,
      briefState: "awaiting_agent",
      ...(opts.runName ? { summaryLabel: opts.runName } : {}),
      preserveReadyBrief: true,
      reopenIfCancelled: true,
    });
  }

  private reconcileOpenHoleInteractions(): void {
    if (!this.daemon.db.isOpen) return;
    // Scan ALL non-terminal runs (no 200-run truncation) AND inspect every open hole interaction's
    // own runId directly so valid waiting holes beyond run #200 are NEVER spuriously cancelled.
    const nonTerminalRows = this.daemon.db
      .prepare(
        `SELECT run_id FROM dwf_run
         WHERE status != 'completed' AND (stop_reason IS NULL OR stop_reason != 'superseded')`,
      )
      .all() as Array<{ run_id: string }>;

    const waitingRunHoles = new Set<string>();
    const inspectedRunIds = new Set<string>();
    const inspectRun = (runId: string): void => {
      if (inspectedRunIds.has(runId)) return;
      inspectedRunIds.add(runId);
      const run = this.daemon.journal.getRun(runId);
      if (!run) return;
      if (
        run.status === "completed" ||
        (run.status === "stopped" && run.stopReason === "superseded")
      ) {
        return;
      }
      const state = this.getLiveRunState(run.runId) ?? this.projectColdRunState(run.runId);
      const waitingHoles = state?.holes?.filter((h) => h.state === "waiting") ?? [];
      const explicitOwnerHost = normalizeOwnerHostKind(run.ownerHost);
      for (const hole of waitingHoles) {
        const id = holeInteractionId(run.runId, hole.siteId);
        waitingRunHoles.add(id);
        this.ensureHoleInteraction({
          runId: run.runId,
          siteId: hole.siteId,
          holeName: hole.name,
          runName: run.name,
          ...(explicitOwnerHost ? { ownerHost: explicitOwnerHost } : {}),
          parentSessionId: run.parentSessionId,
          cwd: run.cwd,
        });
      }
    };

    for (const row of nonTerminalRows) {
      inspectRun(row.run_id);
    }

    const openHoleInteractions = this.daemon.interactions.list({
      sourceKind: "workflow_hole",
      statuses: ["pending", "escalated"],
    });
    for (const item of openHoleInteractions) {
      const targetRunId =
        item.runId ??
        (item.scope.startsWith("run:") ? item.scope.slice("run:".length) : undefined);
      if (targetRunId) {
        inspectRun(targetRunId);
      }
      if (!waitingRunHoles.has(item.interactionId)) {
        this.daemon.interactions.cancel(item.interactionId, "Workflow hole no longer waiting");
      }
    }

    // Cancel stale ephemeral escalations/permissions belonging to non-active workflow runs
    // whose in-memory waiter promises cannot survive a daemon restart.
    const openEphemeral = this.daemon.interactions.list({
      statuses: ["pending", "escalated"],
    });
    for (const item of openEphemeral) {
      if (item.sourceKind !== "broker_escalation" && item.sourceKind !== "acp_permission") {
        continue;
      }
      const runId =
        item.runId ??
        (item.scope.startsWith("run:") ? item.scope.slice("run:".length) : undefined);
      if (!runId || this.activeRuns.has(runId)) continue;
      if (item.sourceKind === "broker_escalation") {
        this.daemon.broker.cancelEscalation(item.interactionId, "Workflow run no longer active");
      }
      this.daemon.interactions.cancel(item.interactionId, "Workflow run no longer active");
    }
  }

  private cancelEphemeralRunInteractions(runId: string, reason: string): void {
    if (!this.daemon.db.isOpen) return;
    for (const esc of this.daemon.broker.listEscalations({
      scope: `run:${runId}`,
      status: "pending",
    })) {
      this.daemon.broker.cancelEscalation(esc.qid, reason);
    }
    const open = this.daemon.interactions.list({
      scope: `run:${runId}`,
      statuses: ["pending", "escalated"],
    });
    for (const item of open) {
      if (item.sourceKind === "workflow_hole") continue;
      this.daemon.interactions.cancel(item.interactionId, reason);
    }
  }

  private async resolveCanonicalSubagentModel(
    rawModel?: string,
    opts?: { staticOnly?: boolean },
  ): Promise<string | undefined> {
    const trimmed = rawModel?.trim();
    if (!trimmed) return undefined;
    try {
      const resolved = opts?.staticOnly
        ? resolveOwningAdapterStatic({
            candidateModel: trimmed,
            adapters: this.listRegisteredAdapters(),
            providers: this.daemon.providers,
          })
        : await resolveOwningAdapterAndTarget({
            candidateModel: trimmed,
            adapters: this.listRegisteredAdapters(),
            providers: this.daemon.providers,
          });
      return resolved.canonicalModel;
    } catch {
      return trimmed;
    }
  }

  registerRoutes(daemon: PlexusDaemon): void {
    daemon.registerActiveWorkCounter(() => this.activeRuns.size + this.pendingWorkCount);
    daemon.registerBeforeListen(() => {
      this.recoverOrphansOnBoot();
      this.reconcileOpenHoleInteractions();
    });
    const unsubBus = daemon.bus.subscribe((env) => {
      if (env.type !== "escalation.resolved") return;
      const payload = env.payload as { qid?: unknown; answer?: unknown };
      if (typeof payload.qid !== "string" || !payload.qid) return;
      const answer = typeof payload.answer === "string" ? payload.answer : "Resolved";
      this.resolveProjectionEscalation(payload.qid, answer, env.scope);
    });
    const unsubInteractionResolved = daemon.interactions.onResolved(
      (interaction, decision, responderId) => {
        if (
          interaction.sourceKind !== "workflow_hole" ||
          responderId === "agent" ||
          decision.outcome === "cancelled"
        ) {
          return;
        }
        const runId =
          interaction.runId ??
          (interaction.scope.startsWith("run:") ? interaction.scope.slice("run:".length) : undefined);
        const siteId = interaction.holeSiteId;
        if (!runId || !siteId) return;
        const run = daemon.journal.getRun(runId);
        const ownerHost =
          interaction.ownerHost ?? normalizeOwnerHostKind(run?.ownerHost);
        const parentSessionId =
          interaction.parentSessionId ??
          run?.parentSessionId ??
          (ownerHost === "kettu" ? undefined : daemon.getLatestHostConversationId(run?.cwd));
        const choicePart = decision.label
          ? decision.value && decision.value !== decision.label
            ? `${decision.label} (${decision.value})`
            : decision.label
          : (decision.value ?? "");
        const notePart = decision.text?.trim() || decision.reason?.trim() || "";
        const decisionText =
          choicePart && notePart && notePart !== choicePart
            ? `${choicePart}\n补充说明：${notePart}`
            : choicePart || notePart || decision.outcome;
        const runName = run?.name ?? interaction.summaryLabel;
        daemon.bus.publish({
          scope: `run:${runId}`,
          type: "workflow.hole_decision",
          payload: {
            runId,
            siteId,
            ...(runName ? { runName } : {}),
            decision: decisionText,
            ...(decision.value ? { value: decision.value } : {}),
            ...(decision.reason ? { reason: decision.reason } : {}),
            ...(ownerHost ? { ownerHost } : {}),
            ...(parentSessionId ? { parentSessionId } : {}),
          },
        });
      },
    );
    daemon.registerBeforeStop(async () => {
      unsubBus();
      unsubInteractionResolved();
      await Promise.allSettled(
        [...this.activeRuns.keys()].map((id) =>
          this.stop(id, "interrupted", { source: "daemon:shutdown" }),
        ),
      );
    });
    daemon.registerWorkflowActorModelSwitcher((runId, siteId, ordinal, targetModel) =>
      this.switchActorModel(runId, siteId, ordinal, targetModel),
    );
    daemon.registerWorkflowActorCanceller((runId, siteId, ordinal) =>
      this.cancelActorAsk(runId, siteId, ordinal),
    );
    this.reconcileOpenHoleInteractions();
    registerWorkflowRoutes(daemon, this);
  }

  private getLaunchedSubagentModel(runId: string): string | undefined {
    const launchedEvent = this.daemon.journal
      .listEvents(runId, { types: ["run-launched"], reportItems: "all", limit: 1 })[0]?.event;
    return launchedEvent && launchedEvent.type === "run-launched"
      ? launchedEvent.subagentModel
      : undefined;
  }

  private getEffectiveSubagentModel(runId: string): string | undefined {
    const ov = this.daemon.journal.getRunSubagentModelOverride(runId);
    if (ov.present) {
      return ov.subagentModel;
    }
    return this.getLaunchedSubagentModel(runId);
  }

  private listRegisteredAdapters(): HarnessAdapter[] {
    return this.daemon.listAdapters().map((entry) => entry.adapter);
  }

  private async executeRun(params: {
    runId: string;
    scriptText: string;
    compiled: CompiledWorkflowArtifact;
    cwd: string;
    name?: string;
    args?: Record<string, unknown>;
    toolCallId?: string;
    ownerHost?: OwnerHostKind;
    ownerLabel?: string;
    parentSessionId?: string;
    parentModel?: string;
    subagentModel?: string;
    modelBindings?: Record<string, string>;
    defaultModel?: string;
    maxConcurrency: number;
    resumedFrom?: string;
    importedCache?: Parameters<typeof runWorkflowScript>[0]["importedCache"];
    inheritedTokens?: number;
    fallbackModels?: string[];
    enableCheckpoints?: boolean;
    permissionPolicy?: PermissionPolicy;
    timeoutMs?: number;
    onCommitSuccession?: (runId: string) => void;
    onStartupConfirmed?: () => void;
  }): Promise<LaunchedWorkflowHandle> {
    if (this.activeRuns.has(params.runId) || this.startingRunIds.has(params.runId)) {
      const err = new Error(`Workflow run "${params.runId}" is already running`) as Error & {
        statusCode?: number;
      };
      err.statusCode = 409;
      throw err;
    }
    this.startingRunIds.add(params.runId);
    let releasedStarting = false;
    const releaseStarting = () => {
      if (releasedStarting) return;
      releasedStarting = true;
      this.startingRunIds.delete(params.runId);
    };

    const abortController = new AbortController();
    const { journal: wrappedJournal, lookupStored } = createSequenceCapturingJournal(
      this.daemon.journal,
    );
    let insideStartupTx = false;
    const bufferedStartupCallbacks: Array<() => void> = [];

    let settled!: Promise<RunSettlement>;
    let runSettled = false;
    let controlRecord!: ActiveRunControl;
    try {
      this.liveProjectionState = seedLiveProjectionFromJournal(
        this.liveProjectionState,
        params.runId,
        this.daemon.journal,
        DEFAULT_WORKFLOW_CONCURRENCY,
        {
          hasSession: (sid) => !this.daemon.db.isOpen || Boolean(this.daemon.sessions.get(sid)),
        },
      );

      controlRecord = {
        runId: params.runId,
        abortController,
        settled: Promise.resolve({ status: "completed", artifact: undefined }),
        currentScriptText: params.scriptText,
        subagentModel: params.subagentModel,
        ownerHost: params.ownerHost,
        parentSessionId: params.parentSessionId,
        ownerLabel: params.ownerLabel,
      };

      // Reliable launch confirmation barrier (Codex):
      // Resolves strictly AFTER `new WorkflowEngine(...)` commits `dwf_run` and binds control.
      // Rejects BEFORE registering `activeRuns` or publishing `started` if driver/engine init fails.
      let resolveRunReady!: () => void;
      let rejectRunReady!: (err: unknown) => void;
      let runReadySettled = false;
      const runReadyPromise = new Promise<void>((res, rej) => {
        resolveRunReady = () => {
          if (runReadySettled) return;
          runReadySettled = true;
          res();
        };
        rejectRunReady = (err) => {
          if (runReadySettled) return;
          runReadySettled = true;
          rej(err);
        };
      });

      settled = runWorkflowScript({
      runId: params.runId,
      scriptText: params.scriptText,
      lowered: params.compiled.loweredJs,
      scriptHash: params.compiled.scriptHash,
      askSpecs: params.compiled.askSpecs,
      sitePhases: params.compiled.sitePhases,
      validate: (schema, value) => validate(schema as JsonSchema, value),
      caps: { maxConcurrency: Math.max(1, Math.floor(params.maxConcurrency)) },
      cwd: params.cwd,
      entryDir: join(this.daemon.paths.workflowRunsDir, "entries"),
      signal: abortController.signal,
      timeoutMs: params.timeoutMs,
      ...(params.name ? { name: params.name } : {}),
      ...(params.args ? { args: params.args } : {}),
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      ...(params.ownerHost ? { ownerHost: params.ownerHost } : {}),
      ...(params.ownerLabel ? { ownerLabel: params.ownerLabel } : {}),
      ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
      ...(params.resumedFrom ? { resumedFrom: params.resumedFrom } : {}),
      ...(params.importedCache ? { importedCache: params.importedCache } : {}),
      ...(params.inheritedTokens !== undefined ? { inheritedTokens: params.inheritedTokens } : {}),
      acquirePool: async (pool, limit, signal) => {
        const permit = await this.daemon.pools.acquire(pool, limit, signal);
        return () => permit.release();
      },
      launch: {
        inputId: `launch_${params.runId}`,
        ...(params.compiled.phaseNames.length > 0 ? { phaseNames: params.compiled.phaseNames } : {}),
        ...(params.subagentModel ? { subagentModel: params.subagentModel } : {}),
        ...(params.modelBindings && Object.keys(params.modelBindings).length > 0
          ? { modelBindings: params.modelBindings }
          : {}),
        ...(params.compiled.openHolePhaseIndices.length > 0
          ? { holes: params.compiled.openHolePhaseIndices }
          : {}),
      },
      runStartupTransaction: this.daemon.db.isOpen
        ? (fn) => {
            insideStartupTx = true;
            bufferedStartupCallbacks.length = 0;
            try {
              this.daemon.db.transaction(() => {
                fn();
                this.daemon.db.afterCommit(() => {
                  // Confirm startup FIRST (SQLite startup transaction is already durably committed),
                  // then drain post-commit progress callbacks in isolated try/catch so a transient
                  // SQLITE_BUSY on `workflow.progress` NEVER swallows startup confirmation.
                  resolveRunReady();
                  for (const cb of bufferedStartupCallbacks.splice(0)) {
                    try {
                      cb();
                    } catch {
                      // Best-effort live projection / bus telemetry after commit.
                    }
                  }
                });
              });
            } catch (err) {
              bufferedStartupCallbacks.length = 0;
              throw err;
            } finally {
              insideStartupTx = false;
            }
          }
        : undefined,
      control: {
        bind(engine) {
          controlRecord.engine = engine;
          // Execute predecessor supersession & cleanup atomically INSIDE the startup transaction
          // AFTER `createRun`, `run-started`, `run-launched`, and `usage-updated` have all succeeded.
          params.onCommitSuccession?.(params.runId);
          if (!insideStartupTx) {
            resolveRunReady();
          }
        },
      },
      makeDriver: (sink) => {
        const innerDriver = new PlexusWorkflowDriver({
          runId: params.runId,
          cwd: params.cwd,
          ...(params.name ? { runName: params.name } : {}),
          ...(params.ownerHost ? { ownerHost: params.ownerHost } : {}),
          ...(params.ownerLabel ? { ownerLabel: params.ownerLabel } : {}),
          ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
          journal: this.daemon.journal,
          sink,
          bus: this.daemon.bus,
          broker: this.daemon.broker,
          sessions: this.daemon.sessions,
          transcripts: this.daemon.transcripts,
          turnRollback: this.daemon.turnRollback,
          providers: this.daemon.providers,
          gateway: this.daemon.gateway,
          adapters: this.listRegisteredAdapters(),
          pools: this.daemon.pools,
          lanes: this.daemon.lanes,
          outbox: this.daemon.outbox,
          parentModel: params.parentModel,
          subagentModel: params.subagentModel,
          getSubagentModel: () => controlRecord.subagentModel,
          modelBindings: params.modelBindings,
          defaultModel: params.defaultModel,
          fallbackModels: params.fallbackModels,
          enableCheckpoints: params.enableCheckpoints,
          permissionPolicy: params.permissionPolicy,
          getHandoffPolicy: () => this.daemon.settings.get().handoff,
          harnessStateDir: this.daemon.paths.harnessStateDir,
          runInTransaction: (fn) => this.daemon.db.transaction(fn),
          onEmitEvent: (event) => {
            const captured = lookupStored(event);
            const emitLive = () => {
              if (!captured && event.type === "node-settled" && event.cached === true) {
                const existingRun = this.liveProjectionState.runs.find((r) => r.runId === params.runId);
                const alreadySettled = existingRun?.nodes.some(
                  (n) =>
                    n.siteId === event.instance.siteId &&
                    n.ordinal === event.instance.ordinal &&
                    n.phase === "settled",
                );
                if (alreadySettled) return;
              }
              const stored = captured ?? { sequence: 0, event, timeCreated: Date.now() };
              const env = toProgressEnvelope(params.runId, params.toolCallId, stored, this.daemon.journal, {
                concurrencyCeiling: DEFAULT_WORKFLOW_CONCURRENCY,
                resumedFrom: params.resumedFrom,
                subagentModel: this.getEffectiveSubagentModel(params.runId) ?? params.subagentModel,
              });
              const nextState = reduceWorkflowRunsState(this.liveProjectionState, env);
              if (nextState) {
                this.liveProjectionState = nextState;
              }
              if (event.type === "hole-reached") {
                this.ensureHoleInteraction({
                  runId: params.runId,
                  siteId: event.instance.siteId,
                  holeName: event.name,
                  runName: params.name,
                  ownerHost: controlRecord.ownerHost,
                  parentSessionId: controlRecord.parentSessionId,
                  cwd: params.cwd,
                });
              }
              if (this.daemon.db.isOpen) {
                this.daemon.bus.publish({
                  scope: `run:${params.runId}`,
                  type: "workflow.progress",
                  payload: { runId: params.runId, envelope: env },
                });
              }
            };
            if (insideStartupTx) {
              bufferedStartupCallbacks.push(emitLive);
            } else {
              emitLive();
            }
          },
        });
        controlRecord.driver = innerDriver;
        return new Proxy(innerDriver, {
          get(target, prop, receiver) {
            if (prop === "journal") return wrappedJournal;
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      },
    }).then(
      (settlement) => {
        runSettled = true;
        resolveRunReady();
        if (this.activeRuns.get(params.runId) === controlRecord) {
          this.activeRuns.delete(params.runId);
        }
        if (this.daemon.db.isOpen) {
          const finalState = this.getLiveRunState(params.runId);
          const stillWaitingHole = finalState?.holes?.some((h) => h.state === "waiting") ?? false;
          // During `amend_prepare`, preserve open interactions until the new amended run confirms creation.
          if (!controlRecord.amendPrepare) {
            if (
              settlement.status === "completed" ||
              (settlement.status === "stopped" && settlement.reason === "superseded") ||
              !stillWaitingHole
            ) {
              this.daemon.interactions.cancelOpenForRun(
                params.runId,
                `Workflow ${settlement.status}`,
              );
            } else {
              this.cancelEphemeralRunInteractions(params.runId, `Workflow ${settlement.status}`);
            }
          }
          if (!controlRecord.amendPrepare) {
            this.daemon.bus.publish({
              scope: `run:${params.runId}`,
              type: "workflow.notification",
              payload: {
                kind: "settled",
                runId: params.runId,
                ...(params.name ? { runName: params.name } : {}),
                ...(controlRecord.ownerHost ? { ownerHost: controlRecord.ownerHost } : {}),
                ...(controlRecord.parentSessionId
                  ? { parentSessionId: controlRecord.parentSessionId }
                  : {}),
                status: settlement.status,
                ...(settlement.status === "completed" ? { artifact: settlement.artifact } : {}),
                ...(settlement.status === "stopped" ? { reason: settlement.reason } : {}),
                ...(settlement.status === "stopped" && settlement.stopSource
                  ? { stopSource: settlement.stopSource }
                  : {}),
                ...(settlement.status === "stopped" && settlement.stopMeta
                  ? { stopMeta: settlement.stopMeta }
                  : {}),
                ...(settlement.status === "stopped" && settlement.error
                  ? { error: settlement.error.toJSON() }
                  : {}),
                ...(settlement.status === "errored" ? { error: settlement.error.toJSON() } : {}),
              },
            });
          }
        }
        return settlement;
      },
      (err) => {
        runSettled = true;
        if (this.activeRuns.get(params.runId) === controlRecord) {
          this.activeRuns.delete(params.runId);
        }
        rejectRunReady(err);
        throw err;
      },
    );

      // Prevent unhandled rejection while awaiting runReadyPromise.
      settled.catch(() => {});

      // Wait for atomic startup transaction & control binding BEFORE registering activeRuns or emitting `started`.
      await runReadyPromise;
      controlRecord.settled = settled;
      if (!runSettled) {
        this.activeRuns.set(params.runId, controlRecord);
      }
    } finally {
      releaseStarting();
    }
    params.onStartupConfirmed?.();

    // Point of no return: the run is durably committed and registered. All post-commit graph/started
    // telemetry MUST be best-effort so transient SQLITE_BUSY NEVER reports failure or reopens approvals.
    try {
      if (params.compiled.boundedGraph) {
        this.runGraphs.set(params.runId, params.compiled.boundedGraph);
        this.daemon.bus.publish({
          scope: `run:${params.runId}`,
          type: "workflow.graph",
          payload: { runId: params.runId, graph: params.compiled.boundedGraph },
        });
      }
      const startedMeta = this.daemon.journal.getRunMetadata(params.runId);
      const resolvedStartedName = params.name ?? startedMeta?.title;
      this.daemon.bus.publish({
        scope: `run:${params.runId}`,
        type: "workflow.notification",
        payload: {
          kind: "started",
          runId: params.runId,
          name: resolvedStartedName,
          ...(controlRecord.ownerHost ? { ownerHost: controlRecord.ownerHost } : {}),
          ...(controlRecord.parentSessionId
            ? { parentSessionId: controlRecord.parentSessionId }
            : {}),
          cwd: params.cwd,
          maxConcurrency: startedMeta?.maxConcurrency ?? params.maxConcurrency,
          ...(startedMeta?.subagentModel || params.subagentModel
            ? { subagentModel: startedMeta?.subagentModel ?? params.subagentModel }
            : {}),
          scriptText: params.scriptText,
          createdAt: startedMeta?.createdAt ?? Date.now(),
          updatedAt: startedMeta?.updatedAt ?? Date.now(),
          ...(startedMeta ? { meta: startedMeta } : {}),
        },
      });
    } catch {
      // Best-effort post-commit telemetry; run is already committed and active.
    }

    return { runId: params.runId, settled };
  }
}
