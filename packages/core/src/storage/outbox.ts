import type { Clock } from "../kernel/clock.js";
import { systemClock } from "../kernel/clock.js";
import type { SessionLaneRegistry } from "../kernel/session-lane.js";
import type { PlexusDatabase } from "./database.js";

export type OutboxStatus = "pending" | "running" | "completed" | "cancelled" | "dead";

export interface OutboxEntry<T = Record<string, unknown>> {
  id: number;
  topic: string;
  laneKey?: string;
  dedupeKey?: string;
  payload: T;
  status: OutboxStatus;
  attempts: number;
  availableAt: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueOutboxInput {
  topic: string;
  laneKey?: string;
  dedupeKey?: string;
  payload: Record<string, unknown>;
  availableAt?: number;
}

interface RawOutboxRow {
  id: number;
  topic: string;
  lane_key: string | null;
  dedupe_key: string | null;
  payload_json: string;
  status: OutboxStatus;
  attempts: number;
  available_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function decodeRow(row: RawOutboxRow): OutboxEntry {
  return {
    id: Number(row.id),
    topic: row.topic,
    ...(row.lane_key !== null ? { laneKey: row.lane_key } : {}),
    ...(row.dedupe_key !== null ? { dedupeKey: row.dedupe_key } : {}),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    status: row.status,
    attempts: Number(row.attempts),
    availableAt: Number(row.available_at),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Transactional outbox ledger supporting idempotent `dedupeKey`, backoff retries, and lane routing. */
export class OutboxStore {
  constructor(
    private readonly db: PlexusDatabase,
    private readonly clock: Clock = systemClock,
  ) {}

  enqueue(input: EnqueueOutboxInput): { enqueued: boolean; id: number } {
    return this.db.transaction(() => {
      if (input.dedupeKey) {
        const existing = this.db
          .prepare(
            `SELECT id FROM plexus_outbox
             WHERE dedupe_key = ? AND status IN ('pending', 'running')
             LIMIT 1`,
          )
          .get(input.dedupeKey) as { id: number } | undefined;
        if (existing) {
          return { enqueued: false, id: Number(existing.id) };
        }
      }

      const now = this.clock.now();
      const availableAt = input.availableAt ?? now;
      const result = this.db.run(
        `INSERT INTO plexus_outbox (
          topic, lane_key, dedupe_key, payload_json, status, attempts, available_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        input.topic,
        input.laneKey ?? null,
        input.dedupeKey ?? null,
        JSON.stringify(input.payload),
        availableAt,
        now,
        now,
      );
      return { enqueued: true, id: Number(result.lastInsertRowid) };
    });
  }

  claimBatch(limit = 16, now = this.clock.now()): OutboxEntry[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id, topic, lane_key, dedupe_key, payload_json, status, attempts, available_at, last_error, created_at, updated_at
           FROM plexus_outbox
           WHERE status = 'pending' AND available_at <= ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(now, limit) as unknown as RawOutboxRow[];

      const claimed: OutboxEntry[] = [];
      for (const row of rows) {
        const res = this.db.run(
          `UPDATE plexus_outbox
           SET status = 'running', attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
          now,
          row.id,
        );
        if (Number(res.changes) === 1) {
          claimed.push(
            decodeRow({
              ...row,
              status: "running",
              attempts: Number(row.attempts) + 1,
              updated_at: now,
            }),
          );
        }
      }
      return claimed;
    });
  }

  complete(id: number): void {
    const now = this.clock.now();
    this.db.run(
      `UPDATE plexus_outbox SET status = 'completed', updated_at = ? WHERE id = ?`,
      now,
      id,
    );
  }

  fail(id: number, error: string, backoffMs = 1_000, maxAttempts = 5): void {
    const now = this.clock.now();
    this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT attempts FROM plexus_outbox WHERE id = ?`)
        .get(id) as { attempts: number } | undefined;
      if (!row) return;
      const exhausted = Number(row.attempts) >= maxAttempts;
      this.db.run(
        `UPDATE plexus_outbox
         SET status = ?, available_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
        exhausted ? "dead" : "pending",
        now + Math.max(0, backoffMs),
        error.slice(0, 2_048),
        now,
        id,
      );
    });
  }

  cancelByDedupeKey(dedupeKey: string): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', updated_at = ?
       WHERE dedupe_key = ? AND status IN ('pending', 'running')`,
      now,
      dedupeKey,
    );
    return Number(res.changes);
  }

  listPending(topic?: string): OutboxEntry[] {
    const rows = topic
      ? (this.db
          .prepare(
            `SELECT id, topic, lane_key, dedupe_key, payload_json, status, attempts, available_at, last_error, created_at, updated_at
             FROM plexus_outbox WHERE topic = ? AND status IN ('pending', 'running') ORDER BY id ASC`,
          )
          .all(topic) as unknown as RawOutboxRow[])
      : (this.db
          .prepare(
            `SELECT id, topic, lane_key, dedupe_key, payload_json, status, attempts, available_at, last_error, created_at, updated_at
             FROM plexus_outbox WHERE status IN ('pending', 'running') ORDER BY id ASC`,
          )
          .all() as unknown as RawOutboxRow[]);
    return rows.map(decodeRow);
  }

  get(id: number): OutboxEntry | undefined {
    const row = this.db
      .prepare(
        `SELECT id, topic, lane_key, dedupe_key, payload_json, status, attempts, available_at, last_error, created_at, updated_at
         FROM plexus_outbox WHERE id = ?`,
      )
      .get(id) as RawOutboxRow | undefined;
    return row ? decodeRow(row) : undefined;
  }
}

export type OutboxHandler = (entry: OutboxEntry) => Promise<void> | void;

export interface OutboxWorkerOptions {
  store: OutboxStore;
  lanes: SessionLaneRegistry;
  handlers?: ReadonlyMap<string, OutboxHandler>;
  clock?: Clock;
  pollMs?: number;
  backoffMs?: number;
  maxAttempts?: number;
}

/** Dispatches claimed outbox records serially per `laneKey` using registered topic handlers. */
export class OutboxWorker implements AsyncDisposable {
  private readonly clock: Clock;
  private readonly handlers = new Map<string, OutboxHandler>();
  private readonly pollMs: number;
  private readonly backoffMs: number;
  private readonly maxAttempts: number;
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private running = false;
  private activeDrain: Promise<number> | undefined;

  constructor(private readonly opts: OutboxWorkerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.pollMs = opts.pollMs ?? 250;
    this.backoffMs = opts.backoffMs ?? 1_000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    if (opts.handlers) {
      for (const [topic, handler] of opts.handlers.entries()) {
        this.handlers.set(topic, handler);
      }
    }
  }

  registerHandler(topic: string, handler: OutboxHandler): void {
    this.handlers.set(topic, handler);
  }

  async drainOnce(limit = 16): Promise<number> {
    if (this.activeDrain) {
      return this.activeDrain;
    }
    this.activeDrain = this.drainImpl(limit).finally(() => {
      this.activeDrain = undefined;
    });
    return this.activeDrain;
  }

  private async drainImpl(limit: number): Promise<number> {
    const claimed = this.opts.store.claimBatch(limit, this.clock.now());
    if (claimed.length === 0) return 0;

    await Promise.all(
      claimed.map((entry) =>
        this.opts.lanes.enqueue(entry.laneKey ?? `outbox:${entry.topic}`, async () => {
          const handler = this.handlers.get(entry.topic);
          if (!handler) {
            this.opts.store.fail(
              entry.id,
              `No handler registered for outbox topic "${entry.topic}"`,
              this.backoffMs,
              this.maxAttempts,
            );
            return;
          }
          try {
            await handler(entry);
            this.opts.store.complete(entry.id);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.opts.store.fail(entry.id, msg, this.backoffMs, this.maxAttempts);
          }
        }),
      ),
    );
    return claimed.length;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const scheduleNext = () => {
      if (!this.running) return;
      this.timer = this.clock.setTimeout(() => {
        void this.drainOnce().finally(scheduleNext);
      }, this.pollMs);
    };
    scheduleNext();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  async dispose(): Promise<void> {
    this.stop();
    if (this.activeDrain) {
      await this.activeDrain;
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
