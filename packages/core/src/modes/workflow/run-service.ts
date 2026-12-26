import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  WORKFLOW_RUNS_LIMITS,
  classifyRuntimeError,
  detectProviderErrorBannerInText,
  formatModelRef,
  isPausableProviderErrorKind,
  type HarnessAdapter,
  type PermissionPolicy,
} from "@plexus/protocol";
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
import type { PlexusDaemon } from "../../daemon/server.js";
import { holeInteractionId } from "../../bus/interactions.js";
import { cleanupPlexusOwnedNativeSessionArtifacts } from "../../runtime/model-switch-service.js";
import type { SqliteJournalStore } from "../../storage/sqlite-journal-store.js";
import { compileHolePatch, compileWorkflowOnce, sha256Hex, type CompiledWorkflowArtifact } from "./compile.js";
import {
  PlexusWorkflowDriver,
  resolveOwningAdapterAndTarget,
  validateModelReasoningSupport,
} from "./driver.js";
import { AmendPredecessorError, buildImportedCacheFromJournal } from "./imported-cache.js";
import {
  overlayActorResolvedModels,
  projectColdRunState as projectColdWorkflowRunState,
  seedLiveProjectionFromJournal,
  toProgressEnvelope,
} from "./run-projection.js";
import { registerWorkflowRoutes } from "./run-routes.js";
import { resolveSavedWorkflowArgs, SavedWorkflowHub } from "./saved-hub.js";

export type ResumeRejectedCode =
  | "not_found"
  | "still_running"
  | "already_completed"
  | "superseded"
  | "script_changed"
  | "args_changed"
  | "model_unavailable"
  | "predecessor_invalid";

export const DEFAULT_WORKFLOW_CONCURRENCY = 4;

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
  if (nodeMessage && isPausableProviderErrorKind(classifyRuntimeError(nodeMessage).kind)) {
    return true;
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
  parentSessionId?: string;
  subagentModel?: string;
  defaultModel?: string;
  maxConcurrency?: number;
  args?: Record<string, unknown>;
  fallbackModels?: string[];
  permissionPolicy?: PermissionPolicy;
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
  parentSessionId?: string;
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
  engine?: Pick<WorkflowEngine, "setMaxConcurrency" | "fillHole" | "openHoles" | "filledHoles">;
  driver?: PlexusWorkflowDriver;
  settled: Promise<RunSettlement>;
  currentScriptText: string;
  subagentModel?: string;
  stopOverrideReason?: RunStopReason;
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
  private readonly runGraphs = new Map<string, CreateWorkflowCausalityGraph>();
  private liveProjectionState: WorkflowRunsState = { revision: 0, runs: [] };

  constructor(private readonly daemon: PlexusDaemon) {
    this.hub = new SavedWorkflowHub(daemon.paths);
  }

  listPendingApprovals(): PendingWorkflowApproval[] {
    const rows = this.daemon.db
      .prepare(`SELECT payload_json FROM plexus_pending_approvals ORDER BY created_at DESC`)
      .all() as unknown as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as PendingWorkflowApproval);
  }

  getPendingApproval(approvalId: string): PendingWorkflowApproval | undefined {
    const row = this.daemon.db
      .prepare(`SELECT payload_json FROM plexus_pending_approvals WHERE approval_id = ?`)
      .get(approvalId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as PendingWorkflowApproval) : undefined;
  }

  savePendingApproval(approval: PendingWorkflowApproval): void {
    this.daemon.db.run(
      `INSERT INTO plexus_pending_approvals (approval_id, script_hash, payload_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(approval_id) DO UPDATE SET
         script_hash = excluded.script_hash,
         payload_json = excluded.payload_json,
         created_at = excluded.created_at`,
      approval.approvalId,
      approval.scriptHash,
      JSON.stringify(approval),
      approval.createdAt,
    );
  }

  deletePendingApproval(approvalId: string): boolean {
    const { changes } = this.daemon.db.run(
      `DELETE FROM plexus_pending_approvals WHERE approval_id = ?`,
      approvalId,
    );
    return Number(changes) > 0;
  }

  listPendingApprovalsByScriptHash(scriptHash: string): PendingWorkflowApproval[] {
    const rows = this.daemon.db
      .prepare(`SELECT payload_json FROM plexus_pending_approvals WHERE script_hash = ?`)
      .all(scriptHash) as unknown as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as PendingWorkflowApproval);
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
    const adapterCaps = await Promise.all(
      adapters.map(async (adapter) => ({ adapter, caps: await adapter.capabilities() })),
    );
    const knownHarnessIds = new Set<string>(adapterCaps.map((a) => a.caps.harnessId));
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
      const resolved = await resolveOwningAdapterAndTarget({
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

    const resolvedParentSessionId =
      input.parentSessionId?.trim() || this.daemon.getLatestHostConversationId(input.cwd);
    const resolvedPermissionPolicy =
      input.permissionPolicy ?? this.daemon.getInheritedHostPermissionPolicy();

    // Clear matching pending approvals once the workflow is confirmed and launched —
    // including approvals from the same workspace+name or same workspace+parentSessionId
    // when the lead agent slightly tweaked the draft script before calling launch().
    const normLaunchCwd = resolve(input.cwd).toLowerCase();
    const normLaunchName = input.name?.trim().toLowerCase() || undefined;
    const matchedApprovals = new Map<string, PendingWorkflowApproval>();
    for (const appr of this.listPendingApprovals()) {
      const sameHash = appr.scriptHash === prepared.scriptHash;
      const sameCwd = resolve(appr.cwd).toLowerCase() === normLaunchCwd;
      const sameName = Boolean(
        sameCwd && normLaunchName && appr.name?.trim().toLowerCase() === normLaunchName,
      );
      const sameParent = Boolean(
        sameCwd &&
          resolvedParentSessionId &&
          appr.parentSessionId?.trim() === resolvedParentSessionId,
      );
      if (sameHash || sameName || sameParent) {
        matchedApprovals.set(appr.approvalId, appr);
      }
    }
    for (const appr of matchedApprovals.values()) {
      this.deletePendingApproval(appr.approvalId);
      this.daemon.bus.publish({
        scope: "global",
        type: "workflow.approval_resolved",
        payload: {
          approvalId: appr.approvalId,
          scriptHash: appr.scriptHash,
          approved: true,
          ...(appr.parentSessionId ? { parentSessionId: appr.parentSessionId } : {}),
          ...(appr.name ? { runName: appr.name } : {}),
        },
      });
    }

    const runId = input.runId ?? `dwfrun_${randomUUID()}`;
    return this.executeRun({
      runId,
      scriptText: prepared.scriptText,
      compiled: prepared.compiled,
      cwd: input.cwd,
      name: input.name,
      args: prepared.resolvedArgs,
      toolCallId: input.toolCallId,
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

    // Fail-loud pinned model check across recorded actors before starting sandbox.
    const adapters = this.listRegisteredAdapters();
    const actors = this.daemon.journal.listActors(runId, { withPersona: true });
    for (const actor of actors) {
      if (!actor.resolvedModel) continue;
      try {
        await resolveOwningAdapterAndTarget({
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
        const resolved = await resolveOwningAdapterAndTarget({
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

    if (reopenNodeCoords !== undefined) {
      const reopened = this.daemon.journal.reopenRecoverableFailedNodes(runId, reopenNodeCoords);
      if (!reopened) {
        return {
          ok: false,
          code: "still_running",
          message: `Workflow run "${runId}" state changed concurrently while reopening for resume`,
        };
      }
    }

    const subagentModel = this.getEffectiveSubagentModel(runId);
    const canonicalSubagentModel = await this.resolveCanonicalSubagentModel(subagentModel);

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

    const handle = this.executeRun({
      runId,
      scriptText: run.scriptText,
      compiled,
      cwd: run.cwd ?? process.cwd(),
      name: run.name,
      args: run.args,
      toolCallId: run.toolCallId,
      parentSessionId: run.parentSessionId ?? this.daemon.getLatestHostConversationId(run.cwd),
      parentModel: opts.parentModel,
      subagentModel,
      modelBindings,
      defaultModel: opts.defaultModel,
      permissionPolicy: this.daemon.getInheritedHostPermissionPolicy(),
      maxConcurrency: opts.maxConcurrency ?? run.caps.maxConcurrency,
      ...(imported ? { resumedFrom: run.resumedFrom } : {}),
      importedCache: imported?.importedCache,
      inheritedTokens: run.spentTokens,
      timeoutMs: opts.timeoutMs,
    });

    return { ok: true, handle };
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
    const newRunId = `dwfrun_${randomUUID()}`;
    const activePred = this.activeRuns.get(predecessorRunId);
    if (activePred) {
      activePred.stopOverrideReason = "superseded";
      activePred.abortController.abort({ superseded: newRunId, source: "amend" });
      await activePred.settled.catch(() => {});
    }

    const pred = this.daemon.journal.getRun(predecessorRunId);
    if (!pred) {
      throw new AmendPredecessorError(
        "PredecessorNotFound",
        `Predecessor run "${predecessorRunId}" not found for amend`,
      );
    }
    const resolvedScriptText = newScriptText !== undefined ? newScriptText : pred.scriptText;
    if (!resolvedScriptText?.trim()) {
      throw new Error(`Predecessor run "${predecessorRunId}" lacks stored scriptText`);
    }
    const resolvedSubagentModel =
      opts.subagentModel ?? this.getEffectiveSubagentModel(predecessorRunId);

    if (pred.status === "stopped" && pred.stopReason !== "superseded") {
      this.daemon.journal.updateRunStatus(predecessorRunId, "stopped", {
        stopReason: "superseded",
        stopSource: "amend",
        supersededBy: newRunId,
        ...(pred.failure ? { failure: pred.failure } : {}),
      });
    }
    if (this.daemon.db.isOpen) {
      this.daemon.interactions.cancelOpenForRun(predecessorRunId, "Workflow superseded by amend");
    }

    const canonicalSubagentModel = await this.resolveCanonicalSubagentModel(resolvedSubagentModel);

    const { importedCache, inheritedTokens } = buildImportedCacheFromJournal(
      this.daemon.journal,
      predecessorRunId,
      {
        lookupSession: (sid) => this.lookupImportedSession(sid),
        ...(canonicalSubagentModel ? { nextSubagentModel: canonicalSubagentModel } : {}),
      },
    );

    const prepared = await this.prepare({
      scriptText: resolvedScriptText,
      cwd: opts.cwd ?? pred.cwd ?? process.cwd(),
      args: opts.args ?? pred.args,
      parentModel: opts.parentModel,
      subagentModel: resolvedSubagentModel,
      defaultModel: opts.defaultModel,
    });
    if (!prepared.ok || !prepared.compiled.loweredJs) {
      const msg = prepared.diagnostics.map((d) => `L${d.line}: ${d.message}`).join("; ");
      throw new Error(`Amended workflow compilation failed: ${msg}`);
    }

    return this.executeRun({
      runId: newRunId,
      scriptText: prepared.scriptText,
      compiled: prepared.compiled,
      cwd: opts.cwd ?? pred.cwd ?? process.cwd(),
      name: opts.name ?? pred.name,
      args: prepared.resolvedArgs,
      toolCallId: pred.toolCallId,
      parentSessionId: pred.parentSessionId ?? this.daemon.getLatestHostConversationId(opts.cwd ?? pred.cwd),
      parentModel: opts.parentModel,
      subagentModel: resolvedSubagentModel,
      modelBindings: prepared.modelBindings,
      defaultModel: opts.defaultModel,
      permissionPolicy: this.daemon.getInheritedHostPermissionPolicy(),
      maxConcurrency: opts.maxConcurrency ?? pred.caps.maxConcurrency,
      resumedFrom: predecessorRunId,
      importedCache,
      inheritedTokens,
      timeoutMs: opts.timeoutMs,
    });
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
    if (this.daemon.db.isOpen) {
      this.daemon.interactions.cancelOpenForRun(runId, "Workflow run deleted");
      transferred = this.daemon.journal.findTransferredSessionsForRunDeletion(runId);
      const sessionIds = new Set<string>();
      for (const rec of this.daemon.sessions.list({ scopeId: `run:${runId}` })) {
        sessionIds.add(rec.sessionId);
      }
      for (const driverRow of this.daemon.journal.listDriverSessions(runId)) {
        sessionIds.add(driverRow.sessionId);
      }
      for (const sessionId of sessionIds) {
        // Keep sessions that are being seamlessly transferred to surviving successor runs intact.
        if (transferred.has(sessionId)) continue;
        const meta = this.daemon.sessions.getWithMetadata(sessionId);
        if (!meta) continue;
        const adapter = this.daemon.getAdapter(meta.session.harnessId);
        if (adapter?.runtime.terminateSession) {
          await Promise.resolve(adapter.runtime.terminateSession(sessionId)).catch(() => {});
        }
        cleanupPlexusOwnedNativeSessionArtifacts({
          harnessId: meta.session.harnessId,
          nativeSessionId: meta.session.nativeSessionId,
          sessionId,
          plexusOwnedNativeSession: meta.metadata.plexusOwnedNativeSession === true,
          harnessStateDir: this.daemon.paths.harnessStateDir,
        });
        this.daemon.sessions.clearNativeSession(sessionId);
      }
    }
    const deleted = this.daemon.journal.deleteRun(runId);
    if (!deleted) return false;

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
    return overlayActorResolvedModels(
      live,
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
    if (!includeDetails) {
      return { runs, summaries };
    }
    const detailsByRunId: Record<
      string,
      {
        run: RunRecord;
        projection?: WorkflowRunState;
        graph?: CreateWorkflowCausalityGraph;
        meta?: ReturnType<SqliteJournalStore["getRunMetadata"]>;
      }
    > = {};
    for (const run of runs) {
      detailsByRunId[run.runId] = {
        run,
        projection: this.getLiveRunState(run.runId) ?? this.projectColdRunState(run.runId),
        graph: this.getRunGraph(run.runId),
        meta: this.daemon.journal.getRunMetadata(run.runId),
      };
    }
    return { runs, summaries, detailsByRunId };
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
      parentSessionId,
      cwd: run.cwd,
    });
    this.daemon.bus.publish({
      scope: `run:${runId}`,
      type: "workflow.hole-reached",
      payload: {
        runId,
        ...(run.name ? { runName: run.name } : {}),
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

  private ensureHoleInteraction(opts: {
    runId: string;
    siteId: string;
    holeName: string;
    runName?: string;
    parentSessionId?: string;
    cwd?: string;
  }): void {
    if (!this.daemon.db.isOpen) return;
    const resolvedParent =
      opts.parentSessionId?.trim() || this.daemon.getLatestHostConversationId(opts.cwd);
    this.daemon.interactions.upsert({
      interactionId: holeInteractionId(opts.runId, opts.siteId),
      scope: `run:${opts.runId}`,
      sourceKind: "workflow_hole",
      sessionId: opts.runId,
      ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
      actorName: "主代理",
      title: opts.holeName,
      prompt: "主代理正在整理当前节点的说明与选项，完成后将更新在此。",
      runId: opts.runId,
      holeSiteId: opts.siteId,
      briefState: "awaiting_agent",
      ...(opts.runName ? { summaryLabel: opts.runName } : {}),
      preserveReadyBrief: true,
    });
  }

  private reconcileOpenHoleInteractions(): void {
    if (!this.daemon.db.isOpen) return;
    const runs = this.listRuns(200);
    const waitingRunHoles = new Set<string>();
    for (const run of runs) {
      if (run.status === "completed" || (run.status === "stopped" && run.stopReason === "superseded")) {
        continue;
      }
      const state = this.getLiveRunState(run.runId) ?? this.projectColdRunState(run.runId);
      const waitingHoles = state?.holes?.filter((h) => h.state === "waiting") ?? [];
      for (const hole of waitingHoles) {
        const id = holeInteractionId(run.runId, hole.siteId);
        waitingRunHoles.add(id);
        this.ensureHoleInteraction({
          runId: run.runId,
          siteId: hole.siteId,
          holeName: hole.name,
          runName: run.name,
          parentSessionId: run.parentSessionId,
          cwd: run.cwd,
        });
      }
    }
    const openHoleInteractions = this.daemon.interactions.list({
      sourceKind: "workflow_hole",
      statuses: ["pending", "escalated"],
    });
    for (const item of openHoleInteractions) {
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

  private async resolveCanonicalSubagentModel(rawModel?: string): Promise<string | undefined> {
    const trimmed = rawModel?.trim();
    if (!trimmed) return undefined;
    try {
      const resolved = await resolveOwningAdapterAndTarget({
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
    daemon.registerActiveWorkCounter(() => this.activeRuns.size);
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
        const parentSessionId =
          interaction.parentSessionId ??
          run?.parentSessionId ??
          daemon.getLatestHostConversationId(run?.cwd);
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

  private executeRun(params: {
    runId: string;
    scriptText: string;
    compiled: CompiledWorkflowArtifact;
    cwd: string;
    name?: string;
    args?: Record<string, unknown>;
    toolCallId?: string;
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
  }): LaunchedWorkflowHandle {
    const abortController = new AbortController();
    const { journal: wrappedJournal, lookupStored } = createSequenceCapturingJournal(
      this.daemon.journal,
    );

    if (params.compiled.boundedGraph) {
      this.runGraphs.set(params.runId, params.compiled.boundedGraph);
      this.daemon.bus.publish({
        scope: `run:${params.runId}`,
        type: "workflow.graph",
        payload: { runId: params.runId, graph: params.compiled.boundedGraph },
      });
    }

    this.liveProjectionState = seedLiveProjectionFromJournal(
      this.liveProjectionState,
      params.runId,
      this.daemon.journal,
      DEFAULT_WORKFLOW_CONCURRENCY,
      {
        hasSession: (sid) => !this.daemon.db.isOpen || Boolean(this.daemon.sessions.get(sid)),
      },
    );

    const controlRecord: ActiveRunControl = {
      runId: params.runId,
      abortController,
      settled: Promise.resolve({ status: "completed", artifact: undefined }),
      currentScriptText: params.scriptText,
      subagentModel: params.subagentModel,
    };

    const settled = runWorkflowScript({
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
      control: {
        bind(engine) {
          controlRecord.engine = engine;
        },
      },
      makeDriver: (sink) => {
        const innerDriver = new PlexusWorkflowDriver({
          runId: params.runId,
          cwd: params.cwd,
          ...(params.name ? { runName: params.name } : {}),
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
          onEmitEvent: (event) => {
            const captured = lookupStored(event);
            if (!captured && event.type === "node-settled" && event.cached === true) {
              // Non-persisted replay echo for an already-settled node in this run: skip redundant
              // live bus fan-out when liveProjectionState already carries the settled node.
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
                parentSessionId: params.parentSessionId,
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
    }).then((settlement) => {
      this.activeRuns.delete(params.runId);
      if (this.daemon.db.isOpen) {
        const finalState = this.getLiveRunState(params.runId);
        const stillWaitingHole = finalState?.holes?.some((h) => h.state === "waiting") ?? false;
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
          // Even when a workflow settles while waiting on a hole, cancel ephemeral worker
          // escalations/permissions whose live waiters can no longer resume after settlement.
          this.cancelEphemeralRunInteractions(params.runId, `Workflow ${settlement.status}`);
        }
        this.daemon.bus.publish({
          scope: `run:${params.runId}`,
          type: "workflow.notification",
          payload: {
            kind: "settled",
            runId: params.runId,
            ...(params.name ? { runName: params.name } : {}),
            ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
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
      return settlement;
    });

    controlRecord.settled = settled;
    this.activeRuns.set(params.runId, controlRecord);
    const startedMeta = this.daemon.journal.getRunMetadata(params.runId);
    const resolvedStartedName = params.name ?? startedMeta?.title;
    this.daemon.bus.publish({
      scope: `run:${params.runId}`,
      type: "workflow.notification",
      payload: {
        kind: "started",
        runId: params.runId,
        name: resolvedStartedName,
        ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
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

    return { runId: params.runId, settled };
  }
}
