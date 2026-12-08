import type { SQLInputValue } from "node:sqlite";
import type { BusEventEnvelope } from "@plexus/protocol";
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

/**
 * Durable SQLite-backed monotonic event bus with cursor `afterSeq` replay
 * and synchronous live fan-out for HTTP SSE, WebSocket, and daemon subscribers.
 */
export class EventBus {
  private readonly subscribers = new Set<Subscriber>();

  constructor(private readonly db: PlexusDatabase) {}

  publish(input: PublishBusEventInput): BusEventEnvelope {
    const { scopeType } = parseScopeType(input.scope);
    const createdAt = Date.now();
    const payloadJson = JSON.stringify(input.payload);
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
