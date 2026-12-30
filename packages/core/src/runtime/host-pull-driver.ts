import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import {
  extractStructuredJson,
  normalizeTurnOutcome,
  type AdapterCapabilities,
  type HarnessAdapter,
  type HarnessProfile,
  type ModelTarget,
  type RuntimeDriver,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import type { EventBus } from "../bus/event-bus.js";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { PlexusDatabase } from "../storage/database.js";

export interface WorkerPullJobRecord {
  jobId: string;
  sessionId: string;
  harnessId: string;
  role?: string;
  cwd: string;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  status: "pending" | "claimed" | "completed" | "failed" | "cancelled";
  workerSessionId?: string;
  text?: string;
  structuredResult?: unknown;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

interface PendingJobEntry {
  record: WorkerPullJobRecord;
  resolveTurn: (outcome: TurnOutcome) => void;
}

interface RawWorkerJobRow {
  job_id: string;
  session_id: string;
  harness_id: string;
  role: string | null;
  cwd: string;
  prompt: string;
  output_schema_json: string | null;
  status: WorkerPullJobRecord["status"];
  worker_session_id: string | null;
  text: string | null;
  structured_result_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

function decodeWorkerJobRow(row: RawWorkerJobRow): WorkerPullJobRecord {
  return {
    jobId: row.job_id,
    sessionId: row.session_id,
    harnessId: row.harness_id,
    ...(row.role !== null ? { role: row.role } : {}),
    cwd: row.cwd,
    prompt: row.prompt,
    ...(row.output_schema_json !== null
      ? { outputSchema: JSON.parse(row.output_schema_json) as Record<string, unknown> }
      : {}),
    status: row.status,
    ...(row.worker_session_id !== null ? { workerSessionId: row.worker_session_id } : {}),
    ...(row.text !== null ? { text: row.text } : {}),
    ...(row.structured_result_json !== null
      ? { structuredResult: JSON.parse(row.structured_result_json) as unknown }
      : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Pull-based bridge enabling any MCP-capable host harness to claim and complete Plexus turns.
 * Backed by `plexus_worker_jobs` with atomic SQLite transactions when `db` is provided.
 */
export class HostPullBridge {
  private readonly memoryJobs = new Map<string, PendingJobEntry>();
  private readonly liveTurnWaiters = new Map<string, (outcome: TurnOutcome) => void>();

  constructor(
    private readonly bus: EventBus,
    private readonly db?: PlexusDatabase,
  ) {}

  enqueueTurn(input: {
    sessionId: string;
    harnessId: string;
    role?: string;
    cwd: string;
    prompt: string;
    outputSchema?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<TurnOutcome> {
    const jobId = `job_${randomUUID()}`;
    const now = Date.now();

    return new Promise<TurnOutcome>((resolveTurn) => {
      const record: WorkerPullJobRecord = {
        jobId,
        sessionId: input.sessionId,
        harnessId: input.harnessId,
        ...(input.role ? { role: input.role } : {}),
        cwd: input.cwd,
        prompt: input.prompt,
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };

      const settleTurn = (outcome: TurnOutcome) => {
        this.liveTurnWaiters.delete(jobId);
        resolveTurn(outcome);
      };

      if (input.signal?.aborted) {
        resolveTurn({ status: "cancelled", text: "", errorClass: "cancelled" });
        return;
      }

      this.liveTurnWaiters.set(jobId, settleTurn);

      if (this.db) {
        this.db.transaction(() => {
          this.db!.run(
            `INSERT INTO plexus_worker_jobs (
              job_id, session_id, harness_id, role, cwd, prompt, output_schema_json, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
            jobId,
            input.sessionId,
            input.harnessId,
            input.role ?? null,
            input.cwd,
            input.prompt,
            input.outputSchema ? JSON.stringify(input.outputSchema) : null,
            now,
            now,
          );
          this.bus.publish({
            scope: `harness:${input.harnessId}`,
            type: "worker.job_queued",
            senderId: input.sessionId,
            payload: { job: record },
          });
        });
      } else {
        this.memoryJobs.set(jobId, { record, resolveTurn: settleTurn });
        this.bus.publish({
          scope: `harness:${input.harnessId}`,
          type: "worker.job_queued",
          senderId: input.sessionId,
          payload: { job: record },
        });
      }

      const onAbort = () => {
        this.cancelJob(jobId);
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  listJobs(filter: { harnessId?: string; status?: WorkerPullJobRecord["status"] } = {}): WorkerPullJobRecord[] {
    if (this.db) {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter.harnessId) {
        clauses.push("harness_id = ?");
        params.push(filter.harnessId);
      }
      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(
          `SELECT job_id, session_id, harness_id, role, cwd, prompt, output_schema_json,
                  status, worker_session_id, text, structured_result_json, error, created_at, updated_at
           FROM plexus_worker_jobs ${where} ORDER BY created_at ASC`,
        )
        .all(...params) as unknown as RawWorkerJobRow[];
      return rows.map(decodeWorkerJobRow);
    }

    return [...this.memoryJobs.values()]
      .map((e) => e.record)
      .filter((j) => (!filter.harnessId || j.harnessId === filter.harnessId) && (!filter.status || j.status === filter.status))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  getJob(jobId: string): WorkerPullJobRecord | undefined {
    if (this.db) {
      const row = this.db
        .prepare(
          `SELECT job_id, session_id, harness_id, role, cwd, prompt, output_schema_json,
                  status, worker_session_id, text, structured_result_json, error, created_at, updated_at
           FROM plexus_worker_jobs WHERE job_id = ?`,
        )
        .get(jobId) as RawWorkerJobRow | undefined;
      return row ? decodeWorkerJobRow(row) : undefined;
    }
    return this.memoryJobs.get(jobId)?.record;
  }

  claimJob(jobId: string, workerSessionId: string): WorkerPullJobRecord {
    const now = Date.now();
    if (this.db) {
      return this.db.transaction(() => {
        const existing = this.getJob(jobId);
        if (!existing) {
          throw new Error(`Worker job "${jobId}" not found`);
        }
        if (existing.status !== "pending") {
          throw new Error(`Worker job "${jobId}" is already ${existing.status}`);
        }
        const res = this.db!.run(
          `UPDATE plexus_worker_jobs
           SET status = 'claimed', worker_session_id = ?, updated_at = ?
           WHERE job_id = ? AND status = 'pending'`,
          workerSessionId,
          now,
          jobId,
        );
        if (Number(res.changes) !== 1) {
          throw new Error(`Worker job "${jobId}" could not be claimed`);
        }
        const updated: WorkerPullJobRecord = {
          ...existing,
          status: "claimed",
          workerSessionId,
          updatedAt: now,
        };
        this.bus.publish({
          scope: `harness:${existing.harnessId}`,
          type: "worker.job_claimed",
          senderId: workerSessionId,
          payload: { job: updated },
        });
        return updated;
      });
    }

    const entry = this.memoryJobs.get(jobId);
    if (!entry) throw new Error(`Worker job "${jobId}" not found`);
    if (entry.record.status !== "pending") {
      throw new Error(`Worker job "${jobId}" is already ${entry.record.status}`);
    }
    entry.record.status = "claimed";
    entry.record.workerSessionId = workerSessionId;
    entry.record.updatedAt = now;
    this.bus.publish({
      scope: `harness:${entry.record.harnessId}`,
      type: "worker.job_claimed",
      senderId: workerSessionId,
      payload: { job: entry.record },
    });
    return entry.record;
  }

  completeJob(
    jobId: string,
    payload: {
      text?: string;
      structuredResult?: unknown;
      error?: string;
      status?: "completed" | "failed";
    },
  ): WorkerPullJobRecord {
    const now = Date.now();
    const text = payload.text ?? "";
    if (
      payload.status !== undefined &&
      payload.status !== "completed" &&
      payload.status !== "failed"
    ) {
      throw new Error(
        `Invalid worker job terminal status "${String(payload.status)}"; expected "completed" or "failed"`,
      );
    }
    const rawFinalStatus: "completed" | "failed" =
      payload.status === "failed" || payload.error ? "failed" : "completed";
    const preliminaryOutcome: TurnOutcome = normalizeTurnOutcome({
      status: rawFinalStatus,
      text,
      ...(payload.error ? { error: payload.error } : {}),
    });
    const finalStatus: "completed" | "failed" =
      preliminaryOutcome.status === "failed" ? "failed" : "completed";
    const finalError = preliminaryOutcome.status === "failed" ? preliminaryOutcome.error : undefined;

    if (this.db) {
      return this.db.transaction(() => {
        const existing = this.getJob(jobId);
        if (!existing) {
          throw new Error(`Worker job "${jobId}" not found`);
        }
        if (existing.status !== "pending" && existing.status !== "claimed") {
          throw new Error(`Worker job "${jobId}" is already ${existing.status}`);
        }
        const structuredResult =
          finalStatus === "completed"
            ? payload.structuredResult !== undefined
              ? payload.structuredResult
              : existing.outputSchema
                ? extractStructuredJson(text)
                : undefined
            : undefined;
        this.db!.run(
          `UPDATE plexus_worker_jobs
           SET status = ?, text = ?, structured_result_json = ?, error = ?, updated_at = ?
           WHERE job_id = ?`,
          finalStatus,
          text,
          structuredResult !== undefined ? JSON.stringify(structuredResult) : null,
          finalError ?? null,
          now,
          jobId,
        );
        const updated: WorkerPullJobRecord = {
          ...existing,
          status: finalStatus,
          text,
          ...(structuredResult !== undefined ? { structuredResult } : {}),
          ...(finalError ? { error: finalError } : {}),
          updatedAt: now,
        };
        this.bus.publish({
          scope: `harness:${existing.harnessId}`,
          type: "worker.job_completed",
          senderId: existing.workerSessionId ?? existing.sessionId,
          payload: { job: updated },
        });
        const waiter = this.liveTurnWaiters.get(jobId);
        if (waiter) {
          this.db!.afterCommit(() => {
            waiter(
              normalizeTurnOutcome({
                ...preliminaryOutcome,
                status: finalStatus,
                text,
                ...(structuredResult !== undefined ? { structuredResult } : {}),
                ...(finalError ? { error: finalError } : {}),
              }),
            );
          });
        }
        return updated;
      });
    }

    const entry = this.memoryJobs.get(jobId);
    if (!entry) throw new Error(`Worker job "${jobId}" not found`);
    const structuredResult =
      finalStatus === "completed"
        ? payload.structuredResult !== undefined
          ? payload.structuredResult
          : entry.record.outputSchema
            ? extractStructuredJson(text)
            : undefined
        : undefined;
    entry.record.status = finalStatus;
    entry.record.text = text;
    entry.record.structuredResult = structuredResult;
    entry.record.error = finalError;
    entry.record.updatedAt = now;
    this.memoryJobs.delete(jobId);

    this.bus.publish({
      scope: `harness:${entry.record.harnessId}`,
      type: "worker.job_completed",
      senderId: entry.record.workerSessionId ?? entry.record.sessionId,
      payload: { job: entry.record },
    });

    entry.resolveTurn(
      normalizeTurnOutcome({
        ...preliminaryOutcome,
        status: finalStatus,
        text,
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        ...(finalError ? { error: finalError } : {}),
      }),
    );
    return entry.record;
  }

  private cancelJob(jobId: string): void {
    const now = Date.now();
    if (this.db) {
      this.db.transaction(() => {
        const existing = this.getJob(jobId);
        if (!existing || (existing.status !== "pending" && existing.status !== "claimed")) return;
        this.db!.run(
          `UPDATE plexus_worker_jobs SET status = 'cancelled', updated_at = ? WHERE job_id = ?`,
          now,
          jobId,
        );
        const waiter = this.liveTurnWaiters.get(jobId);
        if (waiter) {
          this.db!.afterCommit(() => {
            waiter({ status: "cancelled", text: existing.text ?? "", errorClass: "cancelled" });
          });
        }
      });
      return;
    }

    const entry = this.memoryJobs.get(jobId);
    if (!entry) return;
    if (entry.record.status === "pending" || entry.record.status === "claimed") {
      entry.record.status = "cancelled";
      entry.record.updatedAt = now;
      this.memoryJobs.delete(jobId);
      entry.resolveTurn({ status: "cancelled", text: entry.record.text ?? "", errorClass: "cancelled" });
    }
  }

  cancelBySession(sessionId: string): void {
    if (this.db) {
      const openRows = this.db
        .prepare(
          `SELECT job_id FROM plexus_worker_jobs
           WHERE session_id = ? AND status IN ('pending', 'claimed')`,
        )
        .all(sessionId) as Array<{ job_id: string }>;
      for (const row of openRows) {
        this.cancelJob(row.job_id);
      }
      return;
    }

    for (const [jobId, entry] of [...this.memoryJobs.entries()]) {
      if (entry.record.sessionId === sessionId) {
        this.cancelJob(jobId);
      }
    }
  }
}

export class HostPullHarnessAdapter implements HarnessAdapter, AsyncDisposable {
  private readonly sessions = new Map<
    string,
    { record: SessionRecord; systemPrompt?: string; firstTurnSent: boolean }
  >();
  readonly runtime: RuntimeDriver;

  constructor(
    private readonly profile: HarnessProfile,
    private readonly bridge: HostPullBridge,
    private readonly providers: ProviderRegistryStore,
  ) {
    this.runtime = {
      harnessId: profile.id,
      tier: "L1",
      isAvailable: async () => this.profile.enabled,
      ownsModel: (target: ModelTarget) => {
        if (!this.profile.enabled) return false;
        if (target.harnessId === this.profile.id || target.providerId === this.profile.id) return true;
        if (this.profile.defaultForExternalModels) {
          return this.providers.get(target.providerId) !== undefined;
        }
        return false;
      },
      spawnSession: async (input: SpawnSessionInput) => {
        const now = Date.now();
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: this.profile.id,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.role ? { role: input.role } : {}),
          createdAt: now,
          updatedAt: now,
        };
        this.sessions.set(input.sessionId, {
          record,
          systemPrompt: input.systemPrompt,
          firstTurnSent: false,
        });
        return record;
      },
      sendTurn: async (input: SendTurnInput, onEvent) => {
        const state = this.sessions.get(input.sessionId);
        if (!state) {
          return {
            status: "failed",
            text: "",
            error: `Unknown session "${input.sessionId}"`,
            errorClass: "unavailable",
          };
        }
        state.record = { ...state.record, status: "running", updatedAt: Date.now() };
        const promptParts: string[] = [];
        if (!state.firstTurnSent && state.systemPrompt?.trim()) {
          promptParts.push(state.systemPrompt.trim());
        }
        promptParts.push(input.prompt);
        state.firstTurnSent = true;

        const outcome = await this.bridge.enqueueTurn({
          sessionId: input.sessionId,
          harnessId: this.profile.id,
          role: state.record.role,
          cwd: state.record.cwd,
          prompt: promptParts.join("\n\n"),
          outputSchema: input.outputSchema,
          signal: input.signal,
        });
        if (outcome.text) {
          onEvent?.({ kind: "token", data: { delta: outcome.text } });
        }
        state.record = { ...state.record, status: outcome.status, updatedAt: Date.now() };
        return outcome;
      },
      cancelSession: async (sessionId: string) => {
        this.bridge.cancelBySession(sessionId);
        const state = this.sessions.get(sessionId);
        if (state) {
          state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
        }
      },
      terminateSession: async (sessionId: string) => {
        this.bridge.cancelBySession(sessionId);
        this.sessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId: string) => this.sessions.get(sessionId)?.record,
      dispose: async () => this.dispose(),
      [Symbol.asyncDispose]: async () => this.dispose(),
    };
  }

  async dispose(): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) {
      this.bridge.cancelBySession(sessionId);
    }
    this.sessions.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  staticDescriptor() {
    return {
      harnessId: this.profile.id,
      displayName: this.profile.displayName,
      enabled: this.profile.enabled,
      ownedModelPrefixes: [this.profile.id],
      ownsModel: (target: ModelTarget) => this.runtime.ownsModel(target),
    };
  }

  async capabilities(): Promise<AdapterCapabilities> {
    return {
      harnessId: this.profile.id,
      displayName: this.profile.displayName,
      tiers: ["L1"],
      nativeRuntimeAvailable: this.profile.enabled,
      nativeUiPushAvailable: true,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [this.profile.id],
    };
  }
}
