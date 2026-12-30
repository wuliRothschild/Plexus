import type { SQLInputValue } from "node:sqlite";
import {
  WORKFLOW_WORKSPACE_LIMITS,
  type WorkflowArtifactDataItem,
  type WorkflowArtifactDetail,
  type WorkflowArtifactReportItem,
  type WorkflowRunArtifactSummary,
  type WorkflowRunNodeResult,
  type WorkflowRunSummaryMeta,
  type WorkflowRunWorkspaceNode,
  type WorkflowRunWorkspaceNodeStatus,
  type WorkflowRunWorkspaceResult,
} from "@plexus/protocol";
import type {
  ActorRecord,
  Caps,
  GetNodeOptions,
  JournalStorePort,
  ListActorsOptions,
  ListEventsOptions,
  ListNodesOptions,
  NodeKind,
  NodeRecord,
  PersonaSpec,
  RunEvent,
  RunRecord,
  RunSettlementRecord,
  RunStatus,
  RunStopReason,
  StoredEvent,
  WorkflowErrorJson,
  WorldReadInput,
  AskStats,
} from "@plexus/workflow-engine";
import type { PlexusDatabase } from "./database.js";
import {
  boundWorkspaceNodeResult,
  parseWorkspaceError,
  parseWorkspaceInput,
  summarizeWorkspaceResult,
} from "./workspace-journal.js";

export interface DriverSessionRow {
  runId: string;
  siteId: string;
  ordinal: number;
  sessionId: string;
  harnessId: string;
  resolvedModel?: string;
  status: string;
  updatedAt: number;
}

export interface ReopenedNodeSnapshot {
  siteId: string;
  ordinal: number;
  prevStatus: string;
  prevErrorJson: string | null;
  prevCreatedAt: number | null;
  prevUpdatedAt: number | null;
}

export interface ResumeClaimSnapshot {
  prevStatus: RunStatus;
  prevStopReason?: RunStopReason;
  prevStopSource?: string;
  prevFailure?: WorkflowErrorJson;
  reopenedNodes: ReopenedNodeSnapshot[];
}

export interface RunOwnerUpdateResult {
  runId: string;
  ownerHost: string;
  ownerSessionId: string;
  ownerLabel?: string;
  ownerVersion: number;
  controlEpoch: number;
  previousOwnerHost?: string;
  previousOwnerSessionId?: string;
}

interface RawRunRow {
  run_id: string;
  owner_host?: string | null;
  owner_label?: string | null;
  owner_version?: number | null;
  parent_session_id: string | null;
  cwd: string | null;
  name: string | null;
  tool_call_id: string | null;
  script_text: string | null;
  script_hash: string | null;
  args_json: string | null;
  resumed_from: string | null;
  caps_max_concurrency: number;
  spent_tokens: number;
  status: string;
  stop_reason: string | null;
  stop_source: string | null;
  superseded_by: string | null;
  failure_json: string | null;
  result_json: string | null;
}

interface RawActorRow {
  run_id: string;
  site_id: string;
  ordinal: number;
  name: string | null;
  persona_json: string | null;
  session_id: string | null;
  resolved_model: string | null;
}

interface RawNodeRow {
  run_id: string;
  site_id: string;
  ordinal: number;
  kind: string;
  actor_site_id: string | null;
  actor_ordinal: number | null;
  actor_seq: number | null;
  input_hash: string;
  status: string;
  result_json?: string | null;
  error_json: string | null;
  stats_json: string | null;
  artifact_id: string | null;
  input_json: string | null;
  message_boundary: number | null;
}

interface RawEventRow {
  sequence: number;
  payload_json: string;
  time_created: number;
}

function serializeOptionalJson(value: unknown): string | null {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  return text === undefined ? null : text;
}

function decodeRunRow(row: RawRunRow): RunRecord {
  const out: RunRecord = {
    runId: row.run_id,
    caps: { maxConcurrency: row.caps_max_concurrency },
    spentTokens: row.spent_tokens,
    status: row.status as RunStatus,
  };
  if (row.owner_host !== undefined && row.owner_host !== null) out.ownerHost = row.owner_host;
  if (row.owner_label !== undefined && row.owner_label !== null) out.ownerLabel = row.owner_label;
  if (row.owner_version !== undefined && row.owner_version !== null) {
    out.ownerVersion = Number(row.owner_version);
  }
  if (row.parent_session_id !== null) out.parentSessionId = row.parent_session_id;
  if (row.cwd !== null) out.cwd = row.cwd;
  if (row.name !== null) out.name = row.name;
  if (row.tool_call_id !== null) out.toolCallId = row.tool_call_id;
  if (row.script_text !== null) out.scriptText = row.script_text;
  if (row.script_hash !== null) out.scriptHash = row.script_hash;
  if (row.args_json !== null) out.args = JSON.parse(row.args_json) as Record<string, unknown>;
  if (row.resumed_from !== null) out.resumedFrom = row.resumed_from;
  if (row.stop_reason !== null) out.stopReason = row.stop_reason as RunStopReason;
  if (row.stop_source !== null) out.stopSource = row.stop_source;
  if (row.superseded_by !== null) out.supersededBy = row.superseded_by;
  if (row.failure_json !== null) out.failure = JSON.parse(row.failure_json) as WorkflowErrorJson;
  if (row.result_json !== null) out.result = JSON.parse(row.result_json) as unknown;
  return out;
}

function decodeActorRow(row: RawActorRow, withPersona: boolean): ActorRecord {
  const out: ActorRecord = {
    runId: row.run_id,
    siteId: row.site_id,
    ordinal: row.ordinal,
  };
  if (row.name !== null) out.name = row.name;
  if (withPersona && row.persona_json !== null) {
    out.persona = JSON.parse(row.persona_json) as PersonaSpec;
  }
  if (row.session_id !== null) out.sessionId = row.session_id;
  if (row.resolved_model !== null) out.resolvedModel = row.resolved_model;
  return out;
}

function decodeNodeRow(row: RawNodeRow, withResult: boolean): NodeRecord {
  const out: NodeRecord = {
    runId: row.run_id,
    siteId: row.site_id,
    ordinal: row.ordinal,
    kind: row.kind as NodeKind,
    inputHash: row.input_hash,
    status: row.status as NodeRecord["status"],
  };
  if (row.actor_site_id !== null) out.actorSiteId = row.actor_site_id;
  if (row.actor_ordinal !== null) out.actorOrdinal = row.actor_ordinal;
  if (row.actor_seq !== null) out.actorSeq = row.actor_seq;
  if (withResult && row.result_json !== undefined && row.result_json !== null) {
    out.result = JSON.parse(row.result_json) as unknown;
  }
  if (row.error_json !== null) out.error = JSON.parse(row.error_json) as WorkflowErrorJson;
  if (row.stats_json !== null) out.stats = JSON.parse(row.stats_json) as AskStats;
  if (row.artifact_id !== null) out.artifactId = row.artifact_id;
  if (row.input_json !== null) out.input = JSON.parse(row.input_json) as WorldReadInput;
  if (row.message_boundary !== null) out.messageBoundary = row.message_boundary;
  return out;
}

/**
 * SQLite WAL implementation of `@plexus/workflow-engine` {@link JournalStorePort},
 * paired with host session mapping and orphan-recovery queries.
 */
export class SqliteJournalStore implements JournalStorePort {
  constructor(private readonly db: PlexusDatabase) {}

  createRun(record: RunRecord): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO dwf_run (
        run_id, owner_host, owner_label, owner_version, parent_session_id, cwd, name, tool_call_id, script_text, script_hash,
        args_json, resumed_from, caps_max_concurrency, spent_tokens, status,
        stop_reason, stop_source, superseded_by, failure_json, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.runId,
      record.ownerHost ?? null,
      record.ownerLabel ?? null,
      record.ownerVersion ?? 1,
      record.parentSessionId ?? null,
      record.cwd ?? null,
      record.name ?? null,
      record.toolCallId ?? null,
      record.scriptText ?? null,
      record.scriptHash ?? null,
      record.args === undefined ? null : JSON.stringify(record.args),
      record.resumedFrom ?? null,
      record.caps.maxConcurrency,
      record.spentTokens,
      record.status,
      record.stopReason ?? null,
      record.stopSource ?? null,
      record.supersededBy ?? null,
      serializeOptionalJson(record.failure),
      serializeOptionalJson(record.result),
      now,
      now,
    );
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT run_id, owner_host, owner_label, owner_version, parent_session_id, cwd, name, tool_call_id, script_text, script_hash,
                args_json, resumed_from, caps_max_concurrency, spent_tokens, status,
                stop_reason, stop_source, superseded_by, failure_json, result_json
         FROM dwf_run WHERE run_id = ?`,
      )
      .get(runId) as RawRunRow | undefined;
    return row ? decodeRunRow(row) : undefined;
  }

  updateRunStatus(runId: string, status: RunStatus, settlement?: RunSettlementRecord): void {
    const now = Date.now();
    let changes: number | bigint;
    if (status === "pending" || status === "running") {
      changes = this.db.run(
        `UPDATE dwf_run
         SET status = ?, stop_reason = NULL, stop_source = NULL, superseded_by = NULL, failure_json = NULL, result_json = NULL, updated_at = ?
         WHERE run_id = ?`,
        status,
        now,
        runId,
      ).changes;
    } else if (settlement && "result" in settlement && settlement.result !== undefined) {
      changes = this.db.run(
        `UPDATE dwf_run
         SET status = ?, stop_reason = ?, stop_source = ?, superseded_by = ?, failure_json = ?, result_json = ?, updated_at = ?
         WHERE run_id = ?`,
        status,
        settlement.stopReason ?? null,
        settlement.stopSource ?? null,
        settlement.supersededBy ?? null,
        serializeOptionalJson(settlement.failure),
        JSON.stringify(settlement.result),
        now,
        runId,
      ).changes;
    } else {
      changes = this.db.run(
        `UPDATE dwf_run
         SET status = ?, stop_reason = ?, stop_source = ?, superseded_by = ?, failure_json = ?, updated_at = ?
         WHERE run_id = ?`,
        status,
        settlement?.stopReason ?? null,
        settlement?.stopSource ?? null,
        settlement?.supersededBy ?? null,
        serializeOptionalJson(settlement?.failure),
        now,
        runId,
      ).changes;
    }
    if (Number(changes) === 0) {
      throw new Error(`journal: unknown run ${runId}`);
    }
  }

  /**
   * Pure node-level reopen helper (updates `dwf_node` only without mutating `dwf_run.status`).
   * Must be called inside an enclosing DB transaction.
   */
  reopenFailedNodesInTx(
    runId: string,
    nodeCoords: ReadonlyArray<{ siteId: string; ordinal: number }>,
    now = Date.now(),
  ): number {
    let reopened = 0;
    for (const coord of nodeCoords) {
      const { changes } = this.db.run(
        `UPDATE dwf_node
         SET status = 'running', error_json = NULL, created_at = ?, updated_at = ?
         WHERE run_id = ? AND site_id = ? AND ordinal = ? AND status = 'failed'`,
        now,
        now,
        runId,
        coord.siteId,
        coord.ordinal,
      );
      reopened += Number(changes ?? 0);
    }
    return reopened;
  }

  /**
   * Atomically reopens recoverable failed nodes (`status = 'running'`, clearing `error_json`)
   * on an `errored` or non-`superseded` `stopped` run and clears `failure_json` (transitioning
   * `errored` to `stopped(interrupted)`) so it can resume in-place under the exact same `runId`.
   * Append-only `dwf_event` rows remain intact.
   */
  reopenRecoverableFailedNodes(
    runId: string,
    nodeCoords: ReadonlyArray<{ siteId: string; ordinal: number }>,
  ): boolean {
    const now = Date.now();
    return this.db.transaction(() => {
      const current = this.db
        .prepare(`SELECT status, stop_reason FROM dwf_run WHERE run_id = ?`)
        .get(runId) as { status?: string; stop_reason?: string | null } | undefined;
      const isErrored = current?.status === "errored";
      const isReopenableStopped =
        current?.status === "stopped" && current.stop_reason !== "superseded";
      if (!isErrored && !isReopenableStopped) {
        return false;
      }

      this.reopenFailedNodesInTx(runId, nodeCoords, now);

      const expectedStatus = isErrored ? "errored" : "stopped";
      const nextStopReason = isErrored ? "interrupted" : (current.stop_reason ?? "interrupted");
      const { changes } = this.db.run(
        `UPDATE dwf_run
         SET status = 'stopped', stop_reason = ?, failure_json = NULL, updated_at = ?
         WHERE run_id = ? AND status = ?`,
        nextStopReason,
        now,
        runId,
        expectedStatus,
      );
      return Number(changes) === 1;
    });
  }

  /**
   * Single-transaction NULL-safe CAS that atomically claims a resumable `stopped` or `errored`
   * run into `running` and reopens any specified recoverable failed nodes.
   */
  claimRunForResumeCas(
    runId: string,
    nodeCoords: ReadonlyArray<{ siteId: string; ordinal: number }> = [],
  ): ResumeClaimSnapshot | undefined {
    const now = Date.now();
    return this.db.transaction(() => {
      const current = this.db
        .prepare(
          `SELECT status, stop_reason, stop_source, superseded_by, failure_json
           FROM dwf_run WHERE run_id = ?`,
        )
        .get(runId) as
        | {
            status: RunStatus;
            stop_reason: string | null;
            stop_source: string | null;
            superseded_by: string | null;
            failure_json: string | null;
          }
        | undefined;
      if (!current) return undefined;
      if (current.status !== "stopped" && current.status !== "errored") return undefined;
      if (current.superseded_by !== null || current.stop_reason === "superseded") return undefined;

      const { changes } = this.db.run(
        `UPDATE dwf_run
         SET status = 'running', stop_reason = NULL, stop_source = NULL, failure_json = NULL, updated_at = ?
         WHERE run_id = ?
           AND status IN ('stopped', 'errored')
           AND superseded_by IS NULL
           AND (stop_reason IS NULL OR stop_reason != 'superseded')`,
        now,
        runId,
      );
      if (Number(changes) !== 1) return undefined;

      const reopenedNodes: ReopenedNodeSnapshot[] = [];
      if (nodeCoords.length > 0) {
        for (const coord of nodeCoords) {
          const prevNode = this.db
            .prepare(
              `SELECT status, error_json, created_at, updated_at
               FROM dwf_node
               WHERE run_id = ? AND site_id = ? AND ordinal = ? AND status = 'failed'`,
            )
            .get(runId, coord.siteId, coord.ordinal) as
            | {
                status: string;
                error_json: string | null;
                created_at: number | null;
                updated_at: number | null;
              }
            | undefined;
          if (prevNode) {
            reopenedNodes.push({
              siteId: coord.siteId,
              ordinal: coord.ordinal,
              prevStatus: prevNode.status,
              prevErrorJson: prevNode.error_json,
              prevCreatedAt: prevNode.created_at,
              prevUpdatedAt: prevNode.updated_at,
            });
          }
        }
        this.reopenFailedNodesInTx(runId, nodeCoords, now);
      }
      return {
        prevStatus: current.status,
        ...(current.stop_reason !== null
          ? { prevStopReason: current.stop_reason as RunStopReason }
          : {}),
        ...(current.stop_source !== null ? { prevStopSource: current.stop_source } : {}),
        ...(current.failure_json !== null
          ? { prevFailure: JSON.parse(current.failure_json) as WorkflowErrorJson }
          : {}),
        reopenedNodes,
      };
    });
  }

  /** Restores both `dwf_run` and any reopened `dwf_node` rows atomically if resume startup fails. */
  restoreRunSnapshot(runId: string, snapshot: ResumeClaimSnapshot): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.db.run(
        `UPDATE dwf_run
         SET status = ?, stop_reason = ?, stop_source = ?, failure_json = ?, updated_at = ?
         WHERE run_id = ? AND status = 'running'`,
        snapshot.prevStatus,
        snapshot.prevStopReason ?? null,
        snapshot.prevStopSource ?? null,
        serializeOptionalJson(snapshot.prevFailure),
        now,
        runId,
      );
      for (const node of snapshot.reopenedNodes) {
        this.db.run(
          `UPDATE dwf_node
           SET status = ?, error_json = ?, created_at = ?, updated_at = ?
           WHERE run_id = ? AND site_id = ? AND ordinal = ? AND status = 'running'`,
          node.prevStatus,
          node.prevErrorJson,
          node.prevCreatedAt,
          node.prevUpdatedAt ?? now,
          runId,
          node.siteId,
          node.ordinal,
        );
      }
    });
  }

  /**
   * Atomically links a predecessor run to a single amending successor (`WHERE superseded_by IS NULL`)
   * while preserving terminal `completed` and `errored` states/artifacts/failures untouched (P0-4, P0-8).
   */
  markRunSupersededPreservingTerminal(predRunId: string, newRunId: string): boolean {
    const now = Date.now();
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT status, superseded_by FROM dwf_run WHERE run_id = ?`)
        .get(predRunId) as { status?: RunStatus; superseded_by?: string | null } | undefined;
      if (!row?.status || row.superseded_by !== null) return false;
      if (row.status === "completed" || row.status === "errored") {
        const { changes } = this.db.run(
          `UPDATE dwf_run
           SET superseded_by = ?, updated_at = ?
           WHERE run_id = ? AND superseded_by IS NULL`,
          newRunId,
          now,
          predRunId,
        );
        return Number(changes) === 1;
      }
      const { changes } = this.db.run(
        `UPDATE dwf_run
         SET status = 'stopped', stop_reason = 'superseded', superseded_by = ?, updated_at = ?
         WHERE run_id = ? AND superseded_by IS NULL`,
        newRunId,
        now,
        predRunId,
      );
      return Number(changes) === 1;
    });
  }

  /**
   * Atomically updates a run's owning host/session/label with optimistic `owner_version` CAS
   * and increments `control_epoch` to invalidate stale in-flight wakeups.
   */
  updateRunOwner(
    runId: string,
    opts: {
      ownerHost: string;
      ownerSessionId: string;
      ownerLabel?: string;
      expectedOwnerVersion?: number;
    },
  ): { ok: true; result: RunOwnerUpdateResult } | { ok: false; code: "not_found" | "owner_version_conflict" | "run_terminal_owner_immutable"; status?: RunStatus; currentVersion?: number } {
    const now = Date.now();
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT status, stop_reason, superseded_by, owner_host, parent_session_id, owner_version, control_epoch
           FROM dwf_run WHERE run_id = ?`,
        )
        .get(runId) as
        | {
            status: RunStatus;
            stop_reason: string | null;
            superseded_by: string | null;
            owner_host: string | null;
            parent_session_id: string | null;
            owner_version: number | null;
            control_epoch: number | null;
          }
        | undefined;
      if (!row) return { ok: false, code: "not_found" };
      const isTerminal =
        row.status === "completed" ||
        row.superseded_by !== null ||
        (row.status === "stopped" && row.stop_reason === "superseded");
      if (isTerminal) {
        return { ok: false, code: "run_terminal_owner_immutable", status: row.status };
      }
      const currentVersion = Number(row.owner_version ?? 1);
      if (
        opts.expectedOwnerVersion !== undefined &&
        opts.expectedOwnerVersion !== currentVersion
      ) {
        return { ok: false, code: "owner_version_conflict", currentVersion };
      }
      const nextVersion = currentVersion + 1;
      const nextEpoch = Number(row.control_epoch ?? 0) + 1;
      const nextLabel = opts.ownerLabel?.trim() || null;
      this.db.run(
        `UPDATE dwf_run
         SET owner_host = ?, parent_session_id = ?, owner_label = ?,
             owner_version = ?, control_epoch = ?, updated_at = ?
         WHERE run_id = ?`,
        opts.ownerHost,
        opts.ownerSessionId,
        nextLabel,
        nextVersion,
        nextEpoch,
        now,
        runId,
      );
      return {
        ok: true,
        result: {
          runId,
          ownerHost: opts.ownerHost,
          ownerSessionId: opts.ownerSessionId,
          ...(nextLabel ? { ownerLabel: nextLabel } : {}),
          ownerVersion: nextVersion,
          controlEpoch: nextEpoch,
          ...(row.owner_host ? { previousOwnerHost: row.owner_host } : {}),
          ...(row.parent_session_id ? { previousOwnerSessionId: row.parent_session_id } : {}),
        },
      };
    });
  }

  updateRunUsage(runId: string, spentTokens: number): void {
    const { changes } = this.db.run(
      `UPDATE dwf_run SET spent_tokens = ?, updated_at = ? WHERE run_id = ?`,
      spentTokens,
      Date.now(),
      runId,
    );
    if (Number(changes) === 0) {
      throw new Error(`journal: unknown run ${runId}`);
    }
  }

  updateRunCaps(runId: string, caps: Caps): void {
    const { changes } = this.db.run(
      `UPDATE dwf_run SET caps_max_concurrency = ?, updated_at = ? WHERE run_id = ?`,
      caps.maxConcurrency,
      Date.now(),
      runId,
    );
    if (Number(changes) === 0) {
      throw new Error(`journal: unknown run ${runId}`);
    }
  }

  updateRunScript(runId: string, scriptText: string, scriptHash: string): void {
    const { changes } = this.db.run(
      `UPDATE dwf_run SET script_text = ?, script_hash = ?, updated_at = ? WHERE run_id = ?`,
      scriptText,
      scriptHash,
      Date.now(),
      runId,
    );
    if (Number(changes) === 0) {
      throw new Error(`journal: unknown run ${runId}`);
    }
  }

  getRunSubagentModelOverride(runId: string): { present: boolean; subagentModel?: string } {
    const row = this.db
      .prepare(`SELECT subagent_model FROM plexus_workflow_run_settings WHERE run_id = ?`)
      .get(runId) as { subagent_model: string | null } | undefined;
    if (!row) return { present: false };
    return row.subagent_model
      ? { present: true, subagentModel: row.subagent_model }
      : { present: true };
  }

  setRunSubagentModelOverride(runId: string, subagentModel: string | null): void {
    const exists = this.db
      .prepare(`SELECT 1 AS ok FROM dwf_run WHERE run_id = ?`)
      .get(runId) as { ok?: number } | undefined;
    if (!exists) {
      throw new Error(`journal: unknown run ${runId}`);
    }
    this.db.run(
      `INSERT INTO plexus_workflow_run_settings (run_id, subagent_model, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         subagent_model = excluded.subagent_model,
         updated_at = excluded.updated_at`,
      runId,
      subagentModel,
      Date.now(),
    );
  }

  putActor(record: ActorRecord): void {
    this.db.run(
      `INSERT INTO dwf_actor (
        run_id, site_id, ordinal, name, persona_json, session_id, resolved_model
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, site_id, ordinal) DO UPDATE SET
        name = excluded.name,
        persona_json = excluded.persona_json,
        session_id = excluded.session_id,
        resolved_model = excluded.resolved_model`,
      record.runId,
      record.siteId,
      record.ordinal,
      record.name ?? null,
      serializeOptionalJson(record.persona),
      record.sessionId ?? null,
      record.resolvedModel ?? null,
    );
  }

  getActor(runId: string, siteId: string, ordinal: number): ActorRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT run_id, site_id, ordinal, name, persona_json, session_id, resolved_model
         FROM dwf_actor WHERE run_id = ? AND site_id = ? AND ordinal = ?`,
      )
      .get(runId, siteId, ordinal) as RawActorRow | undefined;
    return row ? decodeActorRow(row, true) : undefined;
  }

  listActors(runId: string, opts: ListActorsOptions): ActorRecord[] {
    const cols = opts.withPersona
      ? "run_id, site_id, ordinal, name, persona_json, session_id, resolved_model"
      : "run_id, site_id, ordinal, name, NULL AS persona_json, session_id, resolved_model";
    const rows =
      opts.name !== undefined
        ? (this.db
            .prepare(`SELECT ${cols} FROM dwf_actor WHERE run_id = ? AND name = ? ORDER BY id ASC`)
            .all(runId, opts.name) as unknown as RawActorRow[])
        : (this.db
            .prepare(`SELECT ${cols} FROM dwf_actor WHERE run_id = ? ORDER BY id ASC`)
            .all(runId) as unknown as RawActorRow[]);
    return rows.map((row) => decodeActorRow(row, opts.withPersona));
  }

  putNode(record: NodeRecord): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO dwf_node (
        run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq,
        input_hash, status, result_json, error_json, stats_json, artifact_id, input_json, message_boundary,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, site_id, ordinal) DO UPDATE SET
        kind = excluded.kind,
        actor_site_id = excluded.actor_site_id,
        actor_ordinal = excluded.actor_ordinal,
        actor_seq = excluded.actor_seq,
        input_hash = excluded.input_hash,
        status = excluded.status,
        result_json = excluded.result_json,
        error_json = excluded.error_json,
        stats_json = excluded.stats_json,
        artifact_id = excluded.artifact_id,
        input_json = excluded.input_json,
        message_boundary = excluded.message_boundary,
        created_at = COALESCE(dwf_node.created_at, excluded.created_at),
        updated_at = excluded.updated_at`,
      record.runId,
      record.siteId,
      record.ordinal,
      record.kind,
      record.actorSiteId ?? null,
      record.actorOrdinal ?? null,
      record.actorSeq ?? null,
      record.inputHash,
      record.status,
      serializeOptionalJson(record.result),
      serializeOptionalJson(record.error),
      serializeOptionalJson(record.stats),
      record.artifactId ?? null,
      serializeOptionalJson(record.input),
      record.messageBoundary ?? null,
      now,
      now,
    );
  }

  getNode(
    runId: string,
    siteId: string,
    ordinal: number,
    opts?: GetNodeOptions,
  ): NodeRecord | undefined {
    const withResult = opts?.withResult ?? true;
    const cols = withResult
      ? `run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq,
         input_hash, status, result_json, error_json, stats_json, artifact_id, input_json, message_boundary`
      : `run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq,
         input_hash, status, error_json, stats_json, artifact_id, input_json, message_boundary`;
    const row = this.db
      .prepare(`SELECT ${cols} FROM dwf_node WHERE run_id = ? AND site_id = ? AND ordinal = ?`)
      .get(runId, siteId, ordinal) as RawNodeRow | undefined;
    return row ? decodeNodeRow(row, withResult) : undefined;
  }

  listNodes(runId: string, opts: ListNodesOptions): NodeRecord[] {
    if (opts.kinds !== "all" && opts.kinds.length === 0) return [];
    if (opts.limit !== undefined && opts.limit <= 0) return [];

    const params: SQLInputValue[] = [runId];
    let kindFilter = "";
    if (opts.kinds !== "all") {
      const placeholders = opts.kinds.map(() => "?").join(", ");
      kindFilter = ` AND kind IN (${placeholders})`;
      params.push(...opts.kinds);
    }

    const baseCols = opts.withResult
      ? `run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq,
         input_hash, status, result_json, error_json, stats_json, artifact_id, input_json, message_boundary`
      : `run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq,
         input_hash, status, error_json, stats_json, artifact_id, input_json, message_boundary`;

    const limitSql = opts.limit !== undefined ? " LIMIT ?" : "";
    if (opts.limit !== undefined) params.push(opts.limit);

    if (opts.withResult && opts.maxResultBytes !== undefined) {
      const budget = opts.maxResultBytes;
      const sql = `
        WITH filtered AS (
          SELECT ${baseCols},
                 ROW_NUMBER() OVER (ORDER BY id ASC) AS rn,
                 SUM(COALESCE(octet_length(result_json), 0)) OVER (ORDER BY id ASC) AS running_bytes
          FROM dwf_node
          WHERE run_id = ?${kindFilter}
          ORDER BY id ASC${limitSql}
        )
        SELECT ${baseCols}
        FROM filtered
        WHERE rn = 1 OR running_bytes <= ?
        ORDER BY rn ASC
      `;
      params.push(budget);
      const rows = this.db.prepare(sql).all(...params) as unknown as RawNodeRow[];
      return rows.map((row) => decodeNodeRow(row, true));
    }

    const sql = `SELECT ${baseCols} FROM dwf_node WHERE run_id = ?${kindFilter} ORDER BY id ASC${limitSql}`;
    const rows = this.db.prepare(sql).all(...params) as unknown as RawNodeRow[];
    return rows.map((row) => decodeNodeRow(row, opts.withResult));
  }

  countNodes(runId: string, kind: NodeKind): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dwf_node WHERE run_id = ? AND kind = ?`)
      .get(runId, kind) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  sumResultBytes(runId: string, kind: NodeKind): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(octet_length(result_json), 0)), 0) AS total
         FROM dwf_node WHERE run_id = ? AND kind = ?`,
      )
      .get(runId, kind) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  appendEvent(runId: string, event: RunEvent): StoredEvent {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT COALESCE(MAX(sequence), -1) + 1 AS next_seq FROM dwf_event WHERE run_id = ?`)
        .get(runId) as { next_seq: number };
      const sequence = Number(row.next_seq);
      const timeCreated = Date.now();
      const payloadJson = JSON.stringify(event);
      this.db.run(
        `INSERT INTO dwf_event (run_id, sequence, type, payload_json, time_created)
         VALUES (?, ?, ?, ?, ?)`,
        runId,
        sequence,
        event.type,
        payloadJson,
        timeCreated,
      );
      return {
        sequence,
        event: structuredClone(event),
        timeCreated,
      };
    });
  }

  listEvents(runId: string, opts: ListEventsOptions): StoredEvent[] {
    if (opts.types !== "all" && opts.types.length === 0) return [];
    if (opts.limit !== undefined && opts.limit <= 0) return [];

    const params: SQLInputValue[] = [runId];
    const whereClauses: string[] = [];

    if (opts.types !== "all") {
      const placeholders = opts.types.map(() => "?").join(", ");
      whereClauses.push(`type IN (${placeholders})`);
      params.push(...opts.types);
    }
    if (opts.afterSequence !== undefined) {
      whereClauses.push(`sequence > ?`);
      params.push(opts.afterSequence);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const limitSql = opts.limit !== undefined ? " LIMIT ?" : "";
    if (opts.limit !== undefined) params.push(opts.limit);

    let rows: RawEventRow[];
    if (opts.reportItems === "all") {
      const sql = `
        WITH run_events AS (
          SELECT sequence, type, payload_json, time_created
          FROM dwf_event
          WHERE run_id = ?
        )
        SELECT sequence, payload_json, time_created
        FROM run_events
        ${whereSql}
        ORDER BY sequence ASC${limitSql}
      `;
      rows = this.db.prepare(sql).all(...params) as unknown as RawEventRow[];
    } else {
      const reportLimit = opts.reportItems.limit;
      const sql = `
        WITH ranked_events AS (
          SELECT sequence,
                 type,
                 payload_json,
                 time_created,
                 SUM(CASE WHEN type = 'report' THEN 1 ELSE 0 END) OVER (ORDER BY sequence ASC) AS report_rank
          FROM dwf_event
          WHERE run_id = ?
        )
        SELECT sequence,
               CASE
                 WHEN type = 'report' AND report_rank > ? THEN json_remove(payload_json, '$.item')
                 ELSE payload_json
               END AS payload_json,
               time_created
        FROM ranked_events
        ${whereSql}
        ORDER BY sequence ASC${limitSql}
      `;
      const orderedParams: SQLInputValue[] = [
        runId,
        reportLimit,
        ...(opts.types !== "all" ? opts.types : []),
        ...(opts.afterSequence !== undefined ? [opts.afterSequence] : []),
        ...(opts.limit !== undefined ? [opts.limit] : []),
      ];
      rows = this.db.prepare(sql).all(...orderedParams) as unknown as RawEventRow[];
    }

    return rows.map((row) => ({
      sequence: row.sequence,
      event: JSON.parse(row.payload_json) as RunEvent,
      timeCreated: row.time_created,
    }));
  }

  /** Lists all runs ordered newest-first for hub/inspector views. */
  listRuns(limit = 50): RunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT run_id, owner_host, owner_label, owner_version, parent_session_id, cwd, name, tool_call_id, script_text, script_hash,
                args_json, resumed_from, caps_max_concurrency, spent_tokens, status,
                stop_reason, stop_source, superseded_by, failure_json, result_json
         FROM dwf_run
         ORDER BY updated_at DESC, created_at DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as RawRunRow[];
    return rows.map(decodeRunRow);
  }

  /** Lists runs currently marked `pending` or `running` (used by startup orphan recovery). */
  listActiveRunIds(): string[] {
    const rows = this.db
      .prepare(`SELECT run_id FROM dwf_run WHERE status IN ('pending', 'running')`)
      .all() as unknown as Array<{ run_id: string }>;
    return rows.map((row) => row.run_id);
  }

  /**
   * Computes ownership transfers for sessions currently scoped to `runId` that are still
   * referenced by any surviving workflow run (via direct `dwf_actor.session_id`, cached
   * `node-settled` `sourceSessionId` events, or direct `resumed_from` unique actor names).
   * Each referenced session is reassigned to the newest surviving referencing run while
   * backfilling `dwf_actor.session_id` on every referencing run so deleting a superseded
   * predecessor never destroys inherited actor transcripts.
   */
  findTransferredSessionsForRunDeletion(
    runId: string,
  ): Map<
    string,
    { targetRunId: string; refs: Array<{ runId: string; siteId: string; ordinal: number }> }
  > {
    const runScope = `run:${runId}`;
    const ownedRows = this.db
      .prepare(`SELECT session_id FROM plexus_sessions WHERE scope_id = ? OR scope_id = ?`)
      .all(runId, runScope) as Array<{ session_id: string }>;
    const result = new Map<
      string,
      { targetRunId: string; refs: Array<{ runId: string; siteId: string; ordinal: number }> }
    >();
    if (ownedRows.length === 0) return result;

    const ownedSessions = new Set(ownedRows.map((r) => r.session_id));
    const survivingRuns = this.db
      .prepare(`SELECT run_id FROM dwf_run WHERE run_id != ? ORDER BY created_at DESC`)
      .all(runId) as Array<{ run_id: string }>;
    if (survivingRuns.length === 0) return result;

    const runRank = new Map<string, number>();
    survivingRuns.forEach((r, idx) => runRank.set(r.run_id, idx));

    const refsBySession = new Map<
      string,
      Map<string, { runId: string; siteId: string; ordinal: number }>
    >();
    const addRef = (sessionId: string, ref: { runId: string; siteId: string; ordinal: number }) => {
      if (!ownedSessions.has(sessionId) || !runRank.has(ref.runId)) return;
      let bucket = refsBySession.get(sessionId);
      if (!bucket) {
        bucket = new Map();
        refsBySession.set(sessionId, bucket);
      }
      bucket.set(`${ref.runId}:${ref.siteId}@${ref.ordinal}`, ref);
    };

    // 1. Direct `dwf_actor.session_id` references on surviving runs.
    const directRows = this.db
      .prepare(
        `SELECT run_id, site_id, ordinal, session_id
         FROM dwf_actor
         WHERE run_id != ? AND session_id IS NOT NULL`,
      )
      .all(runId) as Array<{
      run_id: string;
      site_id: string;
      ordinal: number;
      session_id: string;
    }>;
    for (const row of directRows) {
      addRef(row.session_id, { runId: row.run_id, siteId: row.site_id, ordinal: row.ordinal });
    }

    // 2. Cached `node-settled` events carrying `sourceSessionId` on surviving runs.
    const cachedEventRows = this.db
      .prepare(
        `SELECT run_id, payload_json
         FROM dwf_event
         WHERE run_id != ? AND type = 'node-settled' AND payload_json LIKE '%sourceSessionId%'`,
      )
      .all(runId) as Array<{ run_id: string; payload_json: string }>;
    for (const row of cachedEventRows) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (payload.cached !== true || typeof payload.sourceSessionId !== "string") continue;
      if (!ownedSessions.has(payload.sourceSessionId)) continue;
      const actor = payload.actor as { siteId?: unknown; ordinal?: unknown } | undefined;
      if (typeof actor?.siteId === "string" && typeof actor.ordinal === "number") {
        addRef(payload.sourceSessionId, {
          runId: row.run_id,
          siteId: actor.siteId,
          ordinal: actor.ordinal,
        });
      }
    }

    // 3. Direct child runs (`resumed_from = runId`) matching unique-named actors on `runId`.
    const childRuns = this.db
      .prepare(`SELECT run_id FROM dwf_run WHERE resumed_from = ?`)
      .all(runId) as Array<{ run_id: string }>;
    if (childRuns.length > 0) {
      const parentActors = this.db
        .prepare(
          `SELECT name, session_id
           FROM dwf_actor
           WHERE run_id = ? AND name IS NOT NULL AND name != ''`,
        )
        .all(runId) as Array<{ name: string; session_id: string | null }>;
      const nameCounts = new Map<string, number>();
      for (const a of parentActors) {
        nameCounts.set(a.name, (nameCounts.get(a.name) ?? 0) + 1);
      }
      const uniqueSessionByName = new Map<string, string>();
      for (const a of parentActors) {
        if (nameCounts.get(a.name) === 1 && a.session_id && ownedSessions.has(a.session_id)) {
          uniqueSessionByName.set(a.name, a.session_id);
        }
      }
      if (uniqueSessionByName.size > 0) {
        const childActorStmt = this.db.prepare(
          `SELECT site_id, ordinal, name
           FROM dwf_actor
           WHERE run_id = ? AND name IS NOT NULL AND name != '' AND session_id IS NULL`,
        );
        for (const child of childRuns) {
          const childActors = childActorStmt.all(child.run_id) as Array<{
            site_id: string;
            ordinal: number;
            name: string;
          }>;
          for (const ca of childActors) {
            const sid = uniqueSessionByName.get(ca.name);
            if (sid) {
              addRef(sid, { runId: child.run_id, siteId: ca.site_id, ordinal: ca.ordinal });
            }
          }
        }
      }
    }

    for (const [sessionId, refMap] of refsBySession) {
      const refs = [...refMap.values()];
      if (refs.length === 0) continue;
      refs.sort((a, b) => (runRank.get(a.runId) ?? 999_999) - (runRank.get(b.runId) ?? 999_999));
      result.set(sessionId, { targetRunId: refs[0]!.runId, refs });
    }
    return result;
  }

  /**
   * Atomically deletes a settled/stopped workflow run and all cascaded `dwf_*` and scoped records,
   * while keeping any surviving successor/ancestor runs self-contained:
   * - Transfers ownership of inherited `plexus_sessions` (and their `plexus_session_events`) still
   *   referenced by surviving runs and backfills `dwf_actor.session_id` before removing `runId`.
   * - Backfills missing `dwf_actor.resolved_model` onto surviving child runs before removing `runId`.
   * - Detaches dangling `resumed_from` and `superseded_by` references pointing to `runId`.
   */
  deleteRun(runId: string): boolean {
    return this.db.transaction(() => {
      const target = this.db
        .prepare(`SELECT run_id FROM dwf_run WHERE run_id = ?`)
        .get(runId) as { run_id: string } | undefined;
      if (!target) return false;

      const transfers = this.findTransferredSessionsForRunDeletion(runId);
      if (transfers.size > 0) {
        const now = Date.now();
        const reparentSessionStmt = this.db.prepare(
          `UPDATE plexus_sessions SET scope_id = ?, updated_at = ? WHERE session_id = ?`,
        );
        const backfillActorSessionStmt = this.db.prepare(
          `UPDATE dwf_actor
           SET session_id = ?
           WHERE run_id = ? AND site_id = ? AND ordinal = ? AND session_id IS NULL`,
        );
        for (const [sessionId, { targetRunId, refs }] of transfers) {
          reparentSessionStmt.run(`run:${targetRunId}`, now, sessionId);
          for (const ref of refs) {
            backfillActorSessionStmt.run(sessionId, ref.runId, ref.siteId, ref.ordinal);
          }
        }
      }

      const childRuns = this.db
        .prepare(`SELECT run_id FROM dwf_run WHERE resumed_from = ?`)
        .all(runId) as Array<{ run_id: string }>;

      if (childRuns.length > 0) {
        // Materialize unique named actors' resolvedModel along the surviving lineage onto child runs
        // before deleting `runId`. Inherited sessions were already transferred above.
        const resolvedModelByName = new Map<string, string>();
        let cursor: string | undefined = runId;
        const visited = new Set<string>();
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const ancestorActors = this.db
            .prepare(
              `SELECT name, resolved_model
               FROM dwf_actor
               WHERE run_id = ? AND name IS NOT NULL AND name != ''`,
            )
            .all(cursor) as Array<{ name: string; resolved_model: string | null }>;
          const nameCounts = new Map<string, number>();
          for (const a of ancestorActors) {
            nameCounts.set(a.name, (nameCounts.get(a.name) ?? 0) + 1);
          }
          for (const a of ancestorActors) {
            if (nameCounts.get(a.name) !== 1) continue;
            if (a.resolved_model && !resolvedModelByName.has(a.name)) {
              resolvedModelByName.set(a.name, a.resolved_model);
            }
          }
          const row = this.db
            .prepare(`SELECT resumed_from FROM dwf_run WHERE run_id = ?`)
            .get(cursor) as { resumed_from: string | null } | undefined;
          cursor = row?.resumed_from ?? undefined;
        }

        if (resolvedModelByName.size > 0) {
          const backfillStmt = this.db.prepare(
            `UPDATE dwf_actor
             SET resolved_model = ?
             WHERE run_id = ? AND name = ? AND resolved_model IS NULL`,
          );
          for (const child of childRuns) {
            for (const [actorName, model] of resolvedModelByName) {
              backfillStmt.run(model, child.run_id, actorName);
            }
          }
        }

        // Detach child runs cleanly so they rely on their own self-contained journal.
        this.db.run(`UPDATE dwf_run SET resumed_from = NULL WHERE resumed_from = ?`, runId);
      }

      // Clear any surviving predecessor's superseded_by pointer referencing this deleted run.
      this.db.run(`UPDATE dwf_run SET superseded_by = NULL WHERE superseded_by = ?`, runId);

      const runScope = `run:${runId}`;
      this.db.run(
        `DELETE FROM plexus_session_events
         WHERE session_id IN (
           SELECT session_id FROM plexus_sessions WHERE scope_id = ? OR scope_id = ?
         )`,
        runId,
        runScope,
      );
      this.db.run(
        `DELETE FROM plexus_session_transcript_meta
         WHERE session_id IN (
           SELECT session_id FROM plexus_sessions WHERE scope_id = ? OR scope_id = ?
         )`,
        runId,
        runScope,
      );

      const { changes } = this.db.run(`DELETE FROM dwf_run WHERE run_id = ?`, runId);
      if (Number(changes) === 0) return false;

      // Cancel any pending/running host wakeups belonging to the deleted run atomically (P1-16).
      this.db.run(
        `UPDATE plexus_outbox
         SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
         WHERE run_id = ? AND status IN ('pending', 'running')`,
        Date.now(),
        runId,
      );

      const scopedTables = [
        "plexus_sessions",
        "plexus_messages",
        "plexus_escalations",
        "plexus_artifacts",
        "plexus_interactions",
        "plexus_bus_events",
      ] as const;
      for (const table of scopedTables) {
        this.db.run(`DELETE FROM ${table} WHERE scope_id = ? OR scope_id = ?`, runId, runScope);
      }
      return true;
    });
  }

  /**
   * Returns the latest pending (not yet applied) `session-reset-authorized` journal event
   * for `(runId, siteId, ordinal)`. Reduces `session-reset-authorized` and `session-reset-applied`
   * strictly in ascending `sequence` order so a newer authorization supersedes an older one,
   * and a matching `session-reset-applied` terminates the pending authorization permanently.
   */
  getPendingActorResetAuthorization(
    runId: string,
    siteId: string,
    ordinal: number,
  ):
    | {
        sequence: number;
        sessionId: string;
        stopToken: string;
        checkpointDigest: string;
        previousNativeSessionId?: string;
        partialTranscript?: boolean;
      }
    | undefined {
    const events = this.listEvents(runId, {
      types: ["session-reset-authorized", "session-reset-applied"],
      reportItems: "all",
    });
    let pending:
      | {
          sequence: number;
          sessionId: string;
          stopToken: string;
          checkpointDigest: string;
          previousNativeSessionId?: string;
          partialTranscript?: boolean;
        }
      | undefined;

    for (const stored of events) {
      const ev = stored.event;
      if (ev.type === "session-reset-authorized") {
        if (ev.actor.siteId === siteId && ev.actor.ordinal === ordinal) {
          pending = {
            sequence: stored.sequence,
            sessionId: ev.sessionId,
            stopToken: ev.stopToken,
            checkpointDigest: ev.checkpointDigest,
            ...(ev.previousNativeSessionId
              ? { previousNativeSessionId: ev.previousNativeSessionId }
              : {}),
            ...(ev.partialTranscript !== undefined
              ? { partialTranscript: ev.partialTranscript }
              : {}),
          };
        }
      } else if (ev.type === "session-reset-applied") {
        if (
          pending &&
          ev.actor.siteId === siteId &&
          ev.actor.ordinal === ordinal &&
          ev.sessionId === pending.sessionId &&
          ev.stopToken === pending.stopToken &&
          ev.checkpointDigest === pending.checkpointDigest
        ) {
          pending = undefined;
        }
      }
    }
    return pending;
  }

  /** Updates `dwf_run.failure_json` (e.g. marking `providerStop.consumedAt`) inside a transaction. */
  updateRunFailure(runId: string, failure: WorkflowErrorJson | undefined, updatedAt = Date.now()): void {
    this.db.run(
      `UPDATE dwf_run SET failure_json = ?, updated_at = ? WHERE run_id = ?`,
      serializeOptionalJson(failure),
      updatedAt,
      runId,
    );
  }

  upsertDriverSession(row: DriverSessionRow): void {
    this.db.run(
      `INSERT INTO dwf_driver_session (
        run_id, site_id, ordinal, session_id, harness_id, resolved_model, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, site_id, ordinal) DO UPDATE SET
        session_id = excluded.session_id,
        harness_id = excluded.harness_id,
        resolved_model = excluded.resolved_model,
        status = excluded.status,
        updated_at = excluded.updated_at`,
      row.runId,
      row.siteId,
      row.ordinal,
      row.sessionId,
      row.harnessId,
      row.resolvedModel ?? null,
      row.status,
      row.updatedAt,
    );
  }

  getDriverSession(runId: string, siteId: string, ordinal: number): DriverSessionRow | undefined {
    const row = this.db
      .prepare(
        `SELECT run_id, site_id, ordinal, session_id, harness_id, resolved_model, status, updated_at
         FROM dwf_driver_session WHERE run_id = ? AND site_id = ? AND ordinal = ?`,
      )
      .get(runId, siteId, ordinal) as
      | {
          run_id: string;
          site_id: string;
          ordinal: number;
          session_id: string;
          harness_id: string;
          resolved_model: string | null;
          status: string;
          updated_at: number;
        }
      | undefined;
    if (!row) return undefined;
    const out: DriverSessionRow = {
      runId: row.run_id,
      siteId: row.site_id,
      ordinal: row.ordinal,
      sessionId: row.session_id,
      harnessId: row.harness_id,
      status: row.status,
      updatedAt: row.updated_at,
    };
    if (row.resolved_model !== null) out.resolvedModel = row.resolved_model;
    return out;
  }

  listDriverSessions(runId: string): DriverSessionRow[] {
    const rows = this.db
      .prepare(
        `SELECT run_id, site_id, ordinal, session_id, harness_id, resolved_model, status, updated_at
         FROM dwf_driver_session WHERE run_id = ?`,
      )
      .all(runId) as unknown as Array<{
      run_id: string;
      site_id: string;
      ordinal: number;
      session_id: string;
      harness_id: string;
      resolved_model: string | null;
      status: string;
      updated_at: number;
    }>;
    return rows.map((row) => {
      const out: DriverSessionRow = {
        runId: row.run_id,
        siteId: row.site_id,
        ordinal: row.ordinal,
        sessionId: row.session_id,
        harnessId: row.harness_id,
        status: row.status,
        updatedAt: row.updated_at,
      };
      if (row.resolved_model !== null) out.resolvedModel = row.resolved_model;
      return out;
    });
  }

  /**
   * Lists ordered workspace (`world-read` / `world-run`) nodes without serialized bodies
   * for the WorkflowWorkspaceSidePane logbook.
   */
  listWorkspaceNodes(
    runId: string,
    maxNodes: number = WORKFLOW_WORKSPACE_LIMITS.maxNodes,
  ): WorkflowRunWorkspaceResult {
    const limit = Math.max(1, Math.min(WORKFLOW_WORKSPACE_LIMITS.maxNodes, Math.floor(maxNodes)));
    const rows = this.db
      .prepare(
        `SELECT site_id, ordinal, kind, status, error_json, input_json, result_json, created_at, updated_at
         FROM dwf_node
         WHERE run_id = ? AND kind IN ('world-read', 'world-run')
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(runId, limit + 1) as unknown as Array<{
      site_id: string;
      ordinal: number;
      kind: string;
      status: string;
      error_json: string | null;
      input_json: string | null;
      result_json: string | null;
      created_at: number | null;
      updated_at: number | null;
    }>;

    const truncated = rows.length > limit;
    const boundedRows = truncated ? rows.slice(0, limit) : rows;
    if (boundedRows.length === 0) {
      return { nodes: [], ...(truncated ? { truncated: true } : {}) };
    }

    const needsEventTimestamps = boundedRows.some(
      (r) => r.created_at === null || r.updated_at === null,
    );
    const eventTiming = new Map<string, { startedAt?: number; settledAt?: number }>();
    let runTimes: { created_at: number; updated_at: number } | undefined;

    if (needsEventTimestamps) {
      runTimes = this.db
        .prepare(`SELECT created_at, updated_at FROM dwf_run WHERE run_id = ?`)
        .get(runId) as { created_at: number; updated_at: number } | undefined;
      const evRows = this.db
        .prepare(
          `SELECT type, payload_json, time_created
           FROM dwf_event
           WHERE run_id = ? AND type IN ('node-queued', 'node-dispatched', 'node-settled')
           ORDER BY sequence ASC`,
        )
        .all(runId) as unknown as Array<{
        type: string;
        payload_json: string;
        time_created: number;
      }>;
      for (const ev of evRows) {
        try {
          const payload = JSON.parse(ev.payload_json) as {
            instance?: { siteId?: string; ordinal?: number };
            cached?: boolean;
          };
          const siteId = payload?.instance?.siteId;
          const ordinal = payload?.instance?.ordinal;
          if (typeof siteId !== "string" || typeof ordinal !== "number") continue;
          const key = `${siteId}@${ordinal}`;
          const cur = eventTiming.get(key) ?? {};
          if (ev.type === "node-queued") {
            eventTiming.set(key, { startedAt: ev.time_created });
          } else if (ev.type === "node-dispatched") {
            if (cur.startedAt === undefined) cur.startedAt = ev.time_created;
            eventTiming.set(key, cur);
          } else if (ev.type === "node-settled") {
            if (payload.cached !== true || cur.startedAt === undefined) {
              cur.settledAt = ev.time_created;
              if (cur.startedAt === undefined) cur.startedAt = ev.time_created;
              eventTiming.set(key, cur);
            }
          }
        } catch {
          // Ignore malformed event payloads cleanly.
        }
      }
    }

    const fallbackBase = runTimes?.created_at ?? Date.now();
    const nodes: WorkflowRunWorkspaceNode[] = boundedRows.map((row) => {
      const evMeta = eventTiming.get(`${row.site_id}@${row.ordinal}`);
      const createdAt = Math.max(
        0,
        Math.trunc(row.created_at ?? evMeta?.startedAt ?? fallbackBase),
      );
      const updatedRaw =
        row.updated_at ??
        evMeta?.settledAt ??
        (row.status === "running" ? Math.max(createdAt, Date.now()) : createdAt);
      const updatedAt = Math.max(createdAt, Math.trunc(updatedRaw));
      const status = (
        row.status === "completed" || row.status === "failed" ? row.status : "running"
      ) as WorkflowRunWorkspaceNodeStatus;
      const input = parseWorkspaceInput(row.input_json);
      const error = status === "failed" ? parseWorkspaceError(row.error_json) : undefined;
      const summary = summarizeWorkspaceResult(status, row.result_json);

      return {
        siteId: row.site_id,
        ordinal: row.ordinal,
        kind: row.kind === "world-run" ? "world-run" : "world-read",
        ...(input.op ? { op: input.op } : {}),
        ...(input.args ? { args: input.args } : {}),
        ...(input.inputTruncated ? { inputTruncated: true as const } : {}),
        status,
        ...(error ? { error } : {}),
        ...(summary ? { summary } : {}),
        createdAt,
        updatedAt,
      };
    });

    return {
      nodes,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /**
   * Returns a single workspace node's shape-preserving byte-bounded result for
   * lazy card expansion and terminal output peeks.
   */
  getWorkspaceNodeResult(
    runId: string,
    siteId: string,
    ordinal: number,
    maxBytes: number = WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes,
  ): WorkflowRunNodeResult | undefined {
    const row = this.db
      .prepare(
        `SELECT status, result_json, error_json
         FROM dwf_node
         WHERE run_id = ? AND site_id = ? AND ordinal = ? AND kind IN ('world-read', 'world-run')`,
      )
      .get(runId, siteId, ordinal) as
      | { status: string; result_json: string | null; error_json: string | null }
      | undefined;
    if (!row) return undefined;
    const status = (
      row.status === "completed" || row.status === "failed" ? row.status : "running"
    ) as WorkflowRunWorkspaceNodeStatus;
    return boundWorkspaceNodeResult(status, row.result_json, row.error_json, maxBytes);
  }

  getRunMetadata(runId: string): {
    runId: string;
    title?: string;
    groupName: string | null;
    sortOrder: number;
    subagentModel: string | null;
    maxConcurrency: number;
    cwd?: string;
    createdAt: number;
    updatedAt: number;
  } | undefined {
    const row = this.db
      .prepare(
        `SELECT r.run_id, r.name, r.cwd, r.caps_max_concurrency, r.created_at, r.updated_at,
                s.subagent_model, s.group_name, COALESCE(s.sort_order, 0) AS sort_order
         FROM dwf_run r
         LEFT JOIN plexus_workflow_run_settings s ON s.run_id = r.run_id
         WHERE r.run_id = ?`,
      )
      .get(runId) as
      | {
          run_id: string;
          name: string | null;
          cwd: string | null;
          caps_max_concurrency: number;
          created_at: number;
          updated_at: number;
          subagent_model: string | null;
          group_name: string | null;
          sort_order: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      runId: row.run_id,
      ...(row.name ? { title: row.name } : {}),
      groupName: row.group_name ?? null,
      sortOrder: Number(row.sort_order ?? 0),
      subagentModel: row.subagent_model ?? null,
      maxConcurrency: Number(row.caps_max_concurrency),
      ...(row.cwd ? { cwd: row.cwd } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  updateRunMetadata(
    runId: string,
    patch: { groupName?: string | null; sortOrder?: number; title?: string },
  ): boolean {
    const exists = this.db
      .prepare(`SELECT 1 AS ok FROM dwf_run WHERE run_id = ?`)
      .get(runId) as { ok?: number } | undefined;
    if (!exists) return false;

    const now = Date.now();
    this.db.transaction(() => {
      if (patch.title !== undefined) {
        const trimmedTitle = patch.title.trim();
        this.db.run(
          `UPDATE dwf_run SET name = ?, updated_at = ? WHERE run_id = ?`,
          trimmedTitle.length > 0 ? trimmedTitle : null,
          now,
          runId,
        );
      }

      const prev = this.db
        .prepare(
          `SELECT subagent_model, group_name, sort_order
           FROM plexus_workflow_run_settings WHERE run_id = ?`,
        )
        .get(runId) as
        | { subagent_model: string | null; group_name: string | null; sort_order: number | null }
        | undefined;
      const nextGroup =
        patch.groupName !== undefined
          ? patch.groupName && patch.groupName.trim().length > 0
            ? patch.groupName.trim().slice(0, 128)
            : null
          : prev?.group_name ?? null;
      const nextOrder =
        patch.sortOrder !== undefined && Number.isFinite(patch.sortOrder)
          ? Math.trunc(patch.sortOrder)
          : Number(prev?.sort_order ?? 0);

      this.db.run(
        `INSERT INTO plexus_workflow_run_settings (run_id, subagent_model, group_name, sort_order, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           group_name = excluded.group_name,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`,
        runId,
        prev?.subagent_model ?? null,
        nextGroup,
        nextOrder,
        now,
      );
    });
    return true;
  }

  reorderRuns(orderedRunIds: readonly string[]): void {
    const now = Date.now();
    this.db.transaction(() => {
      orderedRunIds.forEach((runId, index) => {
        const exists = this.db
          .prepare(`SELECT 1 AS ok FROM dwf_run WHERE run_id = ?`)
          .get(runId) as { ok?: number } | undefined;
        if (!exists) return;
        this.db.run(
          `INSERT INTO plexus_workflow_run_settings (run_id, subagent_model, group_name, sort_order, updated_at)
           VALUES (?, NULL, NULL, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             sort_order = excluded.sort_order,
             updated_at = excluded.updated_at`,
          runId,
          index + 1,
          now,
        );
      });
    });
  }

  listRunSummaries(limit = 50): WorkflowRunSummaryMeta[] {
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT r.run_id, r.name, r.cwd, r.caps_max_concurrency, r.spent_tokens, r.status,
                r.stop_reason, r.created_at, r.updated_at, r.args_json,
                s.subagent_model, s.group_name, COALESCE(s.sort_order, 0) AS sort_order,
                (SELECT COUNT(*) FROM dwf_node n WHERE n.run_id = r.run_id AND n.kind IN ('ask', 'world-read', 'world-run')) AS nodes_total,
                (SELECT COUNT(*) FROM dwf_node n WHERE n.run_id = r.run_id AND n.kind IN ('ask', 'world-read', 'world-run') AND n.status IN ('completed', 'failed', 'cancelled')) AS nodes_settled,
                (SELECT COUNT(*) FROM dwf_actor a WHERE a.run_id = r.run_id) AS actors_total
         FROM dwf_run r
         LEFT JOIN plexus_workflow_run_settings s ON s.run_id = r.run_id
         ORDER BY (CASE WHEN COALESCE(s.sort_order, 0) > 0 THEN 0 ELSE 1 END) ASC,
                  COALESCE(s.sort_order, 0) ASC,
                  r.updated_at DESC,
                  r.created_at DESC
         LIMIT ?`,
      )
      .all(clampedLimit) as unknown as Array<{
      run_id: string;
      name: string | null;
      cwd: string | null;
      caps_max_concurrency: number;
      spent_tokens: number;
      status: string;
      stop_reason: string | null;
      created_at: number;
      updated_at: number;
      args_json: string | null;
      subagent_model: string | null;
      group_name: string | null;
      sort_order: number;
      nodes_total: number;
      nodes_settled: number;
      actors_total: number;
    }>;

    return rows.map((row) => {
      const normalizedStatus =
        row.status === "pending" ? "queued" : (row.status as WorkflowRunSummaryMeta["status"]);
      return {
        runId: row.run_id,
        ...(row.name ? { title: row.name } : {}),
        status: normalizedStatus,
        ...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        groupName: row.group_name ?? null,
        sortOrder: Number(row.sort_order ?? 0),
        subagentModel: row.subagent_model ?? null,
        maxConcurrency: Number(row.caps_max_concurrency),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        spentTokens: Math.max(0, Number(row.spent_tokens ?? 0)),
        nodesSettled: Math.max(0, Number(row.nodes_settled ?? 0)),
        nodesTotal: Math.max(0, Number(row.nodes_total ?? 0)),
        actorsTotal: Math.max(0, Number(row.actors_total ?? 0)),
      };
    });
  }

  getWorkflowArtifactDetail(runId: string, artifactId: string): WorkflowArtifactDetail | undefined {
    const run = this.db
      .prepare(`SELECT run_id, updated_at FROM dwf_run WHERE run_id = ?`)
      .get(runId) as { run_id: string; updated_at: number } | undefined;
    if (!run) return undefined;

    const eventRows = this.db
      .prepare(
        `SELECT sequence, type, payload_json, time_created
         FROM dwf_event
         WHERE run_id = ? AND type IN ('artifact-published', 'report')
         ORDER BY sequence ASC`,
      )
      .all(runId) as unknown as Array<{
      sequence: number;
      type: string;
      payload_json: string;
      time_created: number;
    }>;

    let artifactRecord: Record<string, unknown> | undefined;
    let publishedAt = Number(run.updated_at);
    const items: WorkflowArtifactDataItem[] = [];
    const reports: WorkflowArtifactReportItem[] = [];

    for (const ev of eventRows) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (ev.type === "artifact-published") {
        const art = parsed.artifact as Record<string, unknown> | undefined;
        if (art && art.id === artifactId) {
          artifactRecord = art;
          publishedAt =
            typeof art.publishedAt === "number" ? art.publishedAt : Number(ev.time_created);
        }
      } else if (ev.type === "report") {
        const targetId = typeof parsed.artifactId === "string" ? parsed.artifactId : undefined;
        const matches =
          artifactId === "__reports__"
            ? targetId === undefined
            : targetId === artifactId;
        if (!matches) continue;
        const rawItem = parsed.item;
        items.push({
          seq: Number(ev.sequence),
          item: rawItem,
          createdAt: Number(ev.time_created),
        });
        const text =
          typeof rawItem === "string"
            ? rawItem
            : JSON.stringify(rawItem, null, 2);
        reports.push({
          seq: Number(ev.sequence),
          text,
          createdAt: Number(ev.time_created),
        });
      }
    }

    if (!artifactRecord && artifactId !== "__reports__") {
      const nodeRow = this.db
        .prepare(
          `SELECT result_json, updated_at
           FROM dwf_node
           WHERE run_id = ? AND kind = 'artifact' AND artifact_id = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(runId, artifactId) as { result_json: string | null; updated_at: number | null } | undefined;
      if (nodeRow?.result_json) {
        try {
          artifactRecord = JSON.parse(nodeRow.result_json) as Record<string, unknown>;
          if (nodeRow.updated_at) publishedAt = Number(nodeRow.updated_at);
        } catch {
          // Ignore invalid JSON.
        }
      }
    }

    const brokerRow = this.db
      .prepare(
        `SELECT version, kind, title, description, content_type, bytes, uri, source_path, spec_json, primary_flag, published_at
         FROM plexus_artifacts
         WHERE (scope_id = ? OR scope_id = ?) AND artifact_id = ?
         ORDER BY version DESC LIMIT 1`,
      )
      .get(runId, `run:${runId}`, artifactId) as
      | {
          version: number;
          kind: string;
          title: string | null;
          description: string | null;
          content_type: string | null;
          bytes: number | null;
          uri: string | null;
          source_path: string | null;
          spec_json: string | null;
          primary_flag: number;
          published_at: number;
        }
      | undefined;

    let brokerSpec: Record<string, unknown> | undefined;
    if (brokerRow?.spec_json) {
      try {
        const parsedSpec = JSON.parse(brokerRow.spec_json) as unknown;
        if (parsedSpec && typeof parsedSpec === "object" && !Array.isArray(parsedSpec)) {
          brokerSpec = parsedSpec as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed spec_json.
      }
    }

    if (artifactId === "__reports__") {
      if (reports.length === 0) return undefined;
      return {
        artifact: {
          id: "__reports__",
          kind: "markdown",
          title: "Workflow Reports",
          version: 1,
        },
        spec: null,
        items,
        reports,
        updatedAt: reports[reports.length - 1]?.createdAt ?? Number(run.updated_at),
      };
    }

    if (!artifactRecord && !brokerRow && reports.length === 0) {
      return undefined;
    }

    const rawKind = String(artifactRecord?.kind ?? brokerRow?.kind ?? "file");
    const kind = (
      ["file", "markdown", "chart", "table", "metrics", "board"].includes(rawKind)
        ? rawKind
        : "file"
    ) as WorkflowRunArtifactSummary["kind"];

    const title =
      typeof artifactRecord?.title === "string"
        ? artifactRecord.title
        : brokerRow?.title ?? undefined;
    const description =
      typeof artifactRecord?.description === "string"
        ? artifactRecord.description
        : brokerRow?.description ?? undefined;
    const contentType =
      typeof artifactRecord?.contentType === "string"
        ? artifactRecord.contentType
        : brokerRow?.content_type ?? undefined;

    const summary: WorkflowRunArtifactSummary = {
      id: artifactId,
      kind,
      version: Math.max(
        1,
        Number(artifactRecord?.version ?? brokerRow?.version ?? 1),
      ),
      ...(title ? { title: title.slice(0, 120) } : {}),
      ...(description ? { description: description.slice(0, 500) } : {}),
      ...(contentType ? { contentType: contentType.slice(0, 128) } : {}),
      ...(artifactRecord?.primary === true || brokerRow?.primary_flag === 1
        ? { primary: true }
        : {}),
    };

    const rawSpec =
      artifactRecord?.spec && typeof artifactRecord.spec === "object" && !Array.isArray(artifactRecord.spec)
        ? (artifactRecord.spec as Record<string, unknown>)
        : brokerSpec ?? null;

    const previewText =
      typeof artifactRecord?.content === "string"
        ? artifactRecord.content
        : typeof brokerSpec?.previewText === "string"
          ? brokerSpec.previewText
          : undefined;

    return {
      artifact: summary,
      spec: rawSpec,
      ...(artifactRecord?.payload !== undefined ? { payload: artifactRecord.payload } : {}),
      ...(previewText !== undefined ? { previewText } : {}),
      items,
      reports,
      updatedAt: Number(brokerRow?.published_at ?? publishedAt),
    };
  }
}
