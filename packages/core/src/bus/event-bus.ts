import type { SQLInputValue } from "node:sqlite";
import {
  DEFAULT_DB_BUS_EVENT_MAX_AGE_DAYS,
  DEFAULT_DB_BUS_EVENT_MAX_ROWS,
  DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES,
  type BusEventEnvelope,
  type DatabaseRetentionSettings,
} from "@plexus/protocol";
import type { PlexusDatabase } from "../storage/database.js";

export interface PublishBusEventInput {
  scope: string;
  type: string;
  senderId?: string;
  targetIds?: string[];
  payload: Record<string, unknown>;
}

export interface ListBusEventsOptions {
  afterSeq?: number;
  scope?: string;
  types?: readonly string[];
  limit?: number;
}

export type BusListener = (event: BusEventEnvelope) => void;

interface Subscriber {
  scope?: string;
  listener: BusListener;
}

interface RawBusRow {
  sequence: number;
  scope_id: string;
  kind: string;
  payload_json: string;
  created_at: number;
}

function parseScopeType(scope: string): { scopeType: string; scopeId: string } {
  const idx = scope.indexOf(":");
  if (idx === -1) return { scopeType: "global", scopeId: scope };
  return { scopeType: scope.slice(0, idx), scopeId: scope };
}

function capPersistedBusPayloadJson(payload: Record<string, unknown>, maxBytes: number): string {
  const raw = JSON.stringify(payload);
  if (maxBytes <= 0 || Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  const maxFieldChars = Math.max(256, Math.floor(maxBytes / 4));
  const shrink = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") {
      if (value.length <= maxFieldChars) return value;
      return `${value.slice(0, maxFieldChars)}... [truncated ${value.length - maxFieldChars} chars]`;
    }
    if (depth >= 4 || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      return value.slice(0, 32).map((item) => shrink(item, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = shrink(v, depth + 1);
    }
    return out;
  };
  const shrunk = JSON.stringify({
    ...(shrink(payload, 0) as Record<string, unknown>),
    _payloadTruncated: true,
    _originalBytes: Buffer.byteLength(raw, "utf8"),
  });
  if (Buffer.byteLength(shrunk, "utf8") <= maxBytes) return shrunk;
  const previewLen = Math.max(128, Math.floor(maxBytes / 2));
  return JSON.stringify({
    _payloadTruncated: true,
    _originalBytes: Buffer.byteLength(raw, "utf8"),
    preview: raw.slice(0, previewLen),
  });
}

/**
 * Durable SQLite-backed monotonic event bus with cursor `afterSeq` replay
 * and synchronous live fan-out for HTTP SSE, WebSocket, and daemon subscribers.
 */
export class EventBus {
  private readonly subscribers = new Set<Subscriber>();

  constructor(
    private readonly db: PlexusDatabase,
    private readonly getRetention?: () => DatabaseRetentionSettings | undefined,
  ) {}

  publish(input: PublishBusEventInput): BusEventEnvelope {
    const { scopeType } = parseScopeType(input.scope);
    const createdAt = Date.now();
    const maxPayloadBytes =
      this.getRetention?.()?.maxBusPayloadBytes ?? DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES;
    const payloadJson = capPersistedBusPayloadJson(input.payload, maxPayloadBytes);
    const targetIdsJson = input.targetIds ? JSON.stringify(input.targetIds) : null;

    const envelope = this.db.transaction<BusEventEnvelope>(() => {
      const result = this.db.run(
        `INSERT INTO plexus_bus_events (
          scope_type, scope_id, kind, sender_id, target_ids_json, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        scopeType,
        input.scope,
        input.type,
        input.senderId ?? null,
        targetIdsJson,
        payloadJson,
        createdAt,
      );
      const sequence = Number(result.lastInsertRowid);
      const env: BusEventEnvelope = {
        sequence,
        scope: input.scope,
        type: input.type,
        payload: structuredClone(input.payload),
        createdAt,
      };
      this.db.afterCommit(() => {
        for (const sub of this.subscribers) {
          if (sub.scope !== undefined && sub.scope !== env.scope) continue;
          try {
            sub.listener(structuredClone(env));
          } catch {
            // Never allow one broken consumer to break bus fan-out.
          }
        }
      });
      return env;
    });
    return envelope;
  }

  latestSequence(): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(sequence), 0) AS seq FROM plexus_bus_events`)
      .get() as { seq: number } | undefined;
    return Number(row?.seq ?? 0);
  }

  list(opts: ListBusEventsOptions = {}): BusEventEnvelope[] {
    if (opts.types && opts.types.length === 0) return [];
    if (opts.limit !== undefined && opts.limit <= 0) return [];

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts.afterSeq !== undefined) {
      clauses.push("sequence > ?");
      params.push(opts.afterSeq);
    }
    if (opts.scope !== undefined) {
      clauses.push("scope_id = ?");
      params.push(opts.scope);
    }
    if (opts.types && opts.types.length > 0) {
      clauses.push(`kind IN (${opts.types.map(() => "?").join(", ")})`);
      params.push(...opts.types);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = opts.limit !== undefined ? " LIMIT ?" : "";
    if (opts.limit !== undefined) params.push(opts.limit);

    const rows = this.db
      .prepare(
        `SELECT sequence, scope_id, kind, payload_json, created_at
         FROM plexus_bus_events
         ${where}
         ORDER BY sequence ASC${limitSql}`,
      )
      .all(...params) as unknown as RawBusRow[];

    return rows.map((row) => ({
      sequence: Number(row.sequence),
      scope: row.scope_id,
      type: row.kind,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      createdAt: Number(row.created_at),
    }));
  }

  /**
   * Prunes expired or excess rows from `plexus_bus_events` according to retention policy
   * while strictly preserving rows above the durable HostWakeupDispatcher consumer cursor
   * AND rows referenced by active (`pending`, `running`, `parked_offline`) Outbox entries.
   */
  pruneExpired(opts?: { maxRows?: number; maxAgeDays?: number; now?: number }): number {
    const cfg = this.getRetention?.();
    const maxRows = opts?.maxRows ?? cfg?.busEventMaxRows ?? DEFAULT_DB_BUS_EVENT_MAX_ROWS;
    const maxAgeDays =
      opts?.maxAgeDays ?? cfg?.busEventMaxAgeDays ?? DEFAULT_DB_BUS_EVENT_MAX_AGE_DAYS;
    const now = opts?.now ?? Date.now();
    let deleted = 0;

    this.db.transaction(() => {
      const rawCursor = this.db.getMeta("wakeup_dispatcher_cursor_seq");
      const durableCursor =
        rawCursor !== undefined ? Math.max(0, Number.parseInt(rawCursor, 10) || 0) : undefined;
      const outboxGuard =
        `sequence NOT IN (SELECT source_bus_seq FROM plexus_outbox WHERE status IN ('pending', 'running', 'parked_offline') AND source_bus_seq IS NOT NULL)`;
      const cursorGuard = durableCursor !== undefined ? ` AND sequence <= ?` : "";

      if (maxAgeDays > 0) {
        const cutoff = now - maxAgeDays * 86_400_000;
        const params: SQLInputValue[] =
          durableCursor !== undefined ? [cutoff, durableCursor] : [cutoff];
        const res = this.db.run(
          `DELETE FROM plexus_bus_events WHERE created_at < ? AND ${outboxGuard}${cursorGuard}`,
          ...params,
        );
        deleted += Number(res.changes ?? 0);
      }
      if (maxRows > 0) {
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM plexus_bus_events`)
          .get() as { cnt?: number } | undefined;
        const total = Number(countRow?.cnt ?? 0);
        if (total > maxRows) {
          const excess = total - maxRows;
          const params: SQLInputValue[] =
            durableCursor !== undefined ? [durableCursor, excess] : [excess];
          const res = this.db.run(
            `DELETE FROM plexus_bus_events
             WHERE sequence IN (
               SELECT sequence FROM plexus_bus_events
               WHERE ${outboxGuard}${cursorGuard}
               ORDER BY sequence ASC
               LIMIT ?
             )`,
            ...params,
          );
          deleted += Number(res.changes ?? 0);
        }
      }
    });

    return deleted;
  }

  /**
   * Subscribes to live events with optional gapless `afterSeq` historical replay.
   */
  subscribe(
    listener: BusListener,
    opts: { scope?: string; afterSeq?: number } = {},
  ): () => void {
    let lastDelivered = opts.afterSeq ?? -1;
    const wrapped: BusListener = (event) => {
      if (event.sequence <= lastDelivered) return;
      lastDelivered = event.sequence;
      listener(event);
    };

    const sub: Subscriber = {
      scope: opts.scope,
      listener: wrapped,
    };

    if (opts.afterSeq !== undefined) {
      const missed = this.list({ scope: opts.scope, afterSeq: opts.afterSeq });
      for (const item of missed) {
        wrapped(item);
      }
    }

    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }
}
