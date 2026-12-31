import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import {
  DEFAULT_DB_MAX_TOOL_RESULT_BYTES,
  DEFAULT_DB_SESSION_EVENT_MAX_AGE_DAYS,
  DEFAULT_DB_SESSION_EVENT_MAX_ROWS,
  SessionTranscriptEntrySchema,
  type DatabaseRetentionSettings,
  type SessionTranscriptEntry,
} from "@plexus/protocol";
import type { EventBus } from "../bus/event-bus.js";
import type { PlexusDatabase } from "../storage/database.js";
import type { SessionRegistryStore } from "./session-store.js";

export type SessionTranscriptAppendInput =
  | Omit<Extract<SessionTranscriptEntry, { kind: "user_message" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "text" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "reasoning" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "tool_call" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "tool_result" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "usage" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "system_notice" }>, "id" | "seq"> & { id?: string }
  | Omit<Extract<SessionTranscriptEntry, { kind: "turn_status" }>, "id" | "seq"> & { id?: string };

interface RawTranscriptRow {
  seq: number;
  id: string;
  session_id: string;
  turn_index: number | null;
  kind: string;
  payload_json: string;
  created_at: number;
}

interface RawLegacyBusRow {
  sequence: number;
  kind: string;
  sender_id: string | null;
  payload_json: string;
  created_at: number;
}

function decodeTranscriptRow(row: RawTranscriptRow): SessionTranscriptEntry | undefined {
  try {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    const { _privateBusRedacted: _droppedFlag, ...cleanPayload } = payload;
    const parsed = SessionTranscriptEntrySchema.safeParse({
      ...cleanPayload,
      id: row.id,
      seq: Number(row.seq),
      sessionId: row.session_id,
      kind: row.kind,
      timestamp:
        typeof cleanPayload.timestamp === "number" && Number.isFinite(cleanPayload.timestamp)
          ? cleanPayload.timestamp
          : Number(row.created_at),
      ...(row.turn_index !== null ? { turnIndex: Number(row.turn_index) } : {}),
    });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function stripEnvelopeFields(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  delete out.id;
  delete out.seq;
  delete out.sessionId;
  delete out.turnIndex;
  delete out.kind;
  return out;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function asNonNegInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
}

function hasEffectiveModelOutput(rows: readonly RawTranscriptRow[]): boolean {
  for (const row of rows) {
    if (row.kind === "tool_call" || row.kind === "tool_result") {
      return true;
    }
    if (row.kind === "text" || row.kind === "reasoning") {
      try {
        const payload = JSON.parse(row.payload_json) as { text?: unknown };
        if (typeof payload.text === "string" && payload.text.trim().length > 0) {
          return true;
        }
      } catch {
        // Ignore malformed text payload.
      }
    }
    if (row.kind === "turn_status") {
      try {
        const payload = JSON.parse(row.payload_json) as { status?: unknown };
        if (payload.status === "completed") {
          return true;
        }
      } catch {
        // Ignore malformed turn_status payload.
      }
    }
  }
  return false;
}

function isModelBoundaryNotice(row: RawTranscriptRow): boolean {
  if (row.kind !== "system_notice") return false;
  try {
    const payload = JSON.parse(row.payload_json) as { code?: unknown };
    return payload.code === "model_switched" || payload.code === "handoff";
  } catch {
    return false;
  }
}

function isActorPausedProviderNotice(row: RawTranscriptRow): boolean {
  if (row.kind !== "system_notice") return false;
  try {
    const payload = JSON.parse(row.payload_json) as { code?: unknown };
    return payload.code === "actor_paused_provider";
  } catch {
    return false;
  }
}

function truncateUtf8ForStorage(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const origBytes = Buffer.byteLength(text, "utf8");
  const suffix = `\n... [truncated ${origBytes - maxBytes} bytes to keep SQLite bounded]`;
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const buf = Buffer.from(text, "utf8");
  let end = Math.min(buf.length, budget);
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8")}${suffix}`;
}

function capTranscriptBodyForStorage(
  kind: SessionTranscriptEntry["kind"],
  body: Record<string, unknown>,
  maxToolResultBytes: number,
): Record<string, unknown> {
  if (maxToolResultBytes <= 0) return body;
  if (kind === "tool_result") {
    const next = { ...body };
    if (typeof next.output === "string") {
      next.output = truncateUtf8ForStorage(next.output, maxToolResultBytes);
    }
    if (typeof next.error === "string") {
      next.error = truncateUtf8ForStorage(next.error, maxToolResultBytes);
    }
    return next;
  }
  if (kind === "tool_call" && body.arguments !== undefined) {
    try {
      const serialized = JSON.stringify(body.arguments);
      if (Buffer.byteLength(serialized, "utf8") > maxToolResultBytes) {
        return {
          ...body,
          arguments: {
            _truncated: true,
            _originalBytes: Buffer.byteLength(serialized, "utf8"),
            preview: truncateUtf8ForStorage(serialized, Math.max(512, Math.floor(maxToolResultBytes / 2))),
          },
        };
      }
    } catch {
      // Ignore non-serializable arguments.
    }
  }
  return body;
}

/**
 * Pure SQLite store for ZCode-structured session transcripts (`plexus_session_events`),
 * with read-only fallback synthesis from legacy `plexus_bus_events` rows when needed.
 */
export interface SessionTranscriptMeta {
  sessionId: string;
  firstTurnSeq?: number;
  maxTurnIndex: number;
  prunedAt?: number;
  updatedAt: number;
}

export interface TranscriptPrefixIntegrityResult {
  expectedTurns?: number;
  meta?: SessionTranscriptMeta;
  /** True iff unpruned original turn 0 anchor is intact and `0..expectedTurns-1` completed contiguously. */
  prefixAnchorIntact: boolean;
  /** True iff `prefixAnchorIntact` AND zero turns >= `expectedTurns` were ever allocated or observed. */
  exactPrefixBoundaryMatches: boolean;
  completedTurnIndices: ReadonlySet<number>;
  maxActiveTurnIndex: number;
}

export class SessionTranscriptStore {
  constructor(
    private readonly db: PlexusDatabase,
    private readonly bus: EventBus,
    private readonly sessions: SessionRegistryStore,
    private readonly getRetention?: () => DatabaseRetentionSettings | undefined,
  ) {}

  private resolvePublishScope(sessionId: string, explicitScopeId?: string): string {
    if (explicitScopeId) return explicitScopeId;
    const meta = this.sessions.getWithMetadata(sessionId);
    if (meta?.scopeId) return meta.scopeId;
    const rec = this.sessions.get(sessionId);
    if (rec?.parentSessionId) return `run:${rec.parentSessionId}`;
    return `session:${sessionId}`;
  }

  private publishTranscriptEvent(
    entry: SessionTranscriptEntry,
    scopeId?: string,
    coalesced = false,
    redactBusPayload = false,
  ): void {
    const scope = this.resolvePublishScope(entry.sessionId, scopeId);
    const publishedEntry: Record<string, unknown> = redactBusPayload
      ? {
          id: entry.id,
          seq: entry.seq,
          sessionId: entry.sessionId,
          kind: entry.kind,
          timestamp: entry.timestamp,
          ...(entry.turnIndex !== undefined ? { turnIndex: entry.turnIndex } : {}),
          redacted: true,
        }
      : (entry as unknown as Record<string, unknown>);
    this.bus.publish({
      scope,
      type: "session.transcript",
      senderId: entry.sessionId,
      payload: {
        sessionId: entry.sessionId,
        entry: publishedEntry,
        ...(coalesced ? { coalesced: true } : {}),
        ...(redactBusPayload ? { redacted: true } : {}),
      },
    });
  }

  append(
    input: SessionTranscriptAppendInput,
    opts?: { scopeId?: string; publish?: boolean; redactBusPayload?: boolean },
  ): SessionTranscriptEntry {
    const id = input.id?.trim() || `tx_${randomUUID().slice(0, 12)}`;
    const timestamp = input.timestamp ?? Date.now();
    const turnIndex = input.turnIndex ?? null;
    const rawBody = stripEnvelopeFields({ ...input, timestamp } as Record<string, unknown>);
    const maxToolResultBytes =
      this.getRetention?.()?.maxToolResultBytes ?? DEFAULT_DB_MAX_TOOL_RESULT_BYTES;
    const body = capTranscriptBodyForStorage(input.kind, rawBody, maxToolResultBytes);
    const storedBody =
      opts?.redactBusPayload === true ? { ...body, _privateBusRedacted: true } : body;
    const payloadJson = JSON.stringify(storedBody);

    const seq = this.db.transaction<number>(() => {
      const res = this.db.run(
        `INSERT INTO plexus_session_events (
          id, session_id, turn_index, kind, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        input.sessionId,
        turnIndex,
        input.kind,
        payloadJson,
        timestamp,
      );
      const insertedSeq = Number(res.lastInsertRowid);
      if (turnIndex !== null) {
        this.db.run(
          `INSERT INTO plexus_session_transcript_meta (
            session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            first_turn_seq = CASE
              WHEN plexus_session_transcript_meta.pruned_at IS NULL
                THEN COALESCE(plexus_session_transcript_meta.first_turn_seq, excluded.first_turn_seq)
              ELSE plexus_session_transcript_meta.first_turn_seq
            END,
            max_turn_index = MAX(plexus_session_transcript_meta.max_turn_index, excluded.max_turn_index),
            updated_at = excluded.updated_at`,
          input.sessionId,
          insertedSeq,
          turnIndex,
          timestamp,
        );
      }
      return insertedSeq;
    });

    const entry = SessionTranscriptEntrySchema.parse({
      ...body,
      id,
      seq,
      sessionId: input.sessionId,
      kind: input.kind,
      timestamp,
      ...(turnIndex !== null ? { turnIndex } : {}),
    });

    if (opts?.publish !== false) {
      this.publishTranscriptEvent(entry, opts?.scopeId, false, opts?.redactBusPayload === true);
    }
    return entry;
  }

  /**
   * Coalesces consecutive streaming `text` / `reasoning` deltas for the same session/turn
   * into the latest matching row when no other event intervened, keeping SQLite bounded.
   */
  appendStreamDelta(
    input: {
      sessionId: string;
      turnIndex?: number;
      kind: "text" | "reasoning";
      delta: string;
      timestamp?: number;
    },
    opts?: { scopeId?: string; publish?: boolean },
  ): SessionTranscriptEntry | undefined {
    if (!input.delta) return undefined;
    const timestamp = input.timestamp ?? Date.now();
    const expectedTurn = input.turnIndex ?? null;

    const updated = this.db.transaction<SessionTranscriptEntry | undefined>(() => {
      const latest = this.db
        .prepare(
          `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
           FROM plexus_session_events
           WHERE session_id = ?
           ORDER BY seq DESC
           LIMIT 1`,
        )
        .get(input.sessionId) as RawTranscriptRow | undefined;

      if (
        latest &&
        latest.kind === input.kind &&
        (latest.turn_index ?? null) === expectedTurn
      ) {
        try {
          const prevPayload = JSON.parse(latest.payload_json) as { text?: unknown; timestamp?: unknown };
          const prevText = typeof prevPayload.text === "string" ? prevPayload.text : "";
          const nextBody = {
            ...prevPayload,
            text: prevText + input.delta,
            timestamp: typeof prevPayload.timestamp === "number" ? prevPayload.timestamp : latest.created_at,
          };
          this.db.run(
            `UPDATE plexus_session_events SET payload_json = ? WHERE seq = ?`,
            JSON.stringify(nextBody),
            latest.seq,
          );
          return SessionTranscriptEntrySchema.parse({
            ...nextBody,
            id: latest.id,
            seq: Number(latest.seq),
            sessionId: latest.session_id,
            kind: input.kind,
            ...(latest.turn_index !== null ? { turnIndex: Number(latest.turn_index) } : {}),
          });
        } catch {
          return undefined;
        }
      }
      return undefined;
    });

    if (updated) {
      if (opts?.publish !== false) {
        this.publishTranscriptEvent(updated, opts?.scopeId, true);
      }
      return updated;
    }

    return this.append(
      {
        sessionId: input.sessionId,
        kind: input.kind,
        text: input.delta,
        timestamp,
        ...(input.turnIndex !== undefined ? { turnIndex: input.turnIndex } : {}),
      },
      opts,
    );
  }

  getLatestSeq(sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM plexus_session_events WHERE session_id = ?`)
      .get(sessionId) as { max_seq?: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }

  getTranscriptMeta(sessionId: string): SessionTranscriptMeta | undefined {
    const row = this.db
      .prepare(
        `SELECT session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
         FROM plexus_session_transcript_meta
         WHERE session_id = ?`,
      )
      .get(sessionId) as
      | {
          session_id: string;
          first_turn_seq: number | null;
          max_turn_index: number;
          pruned_at: number | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      ...(row.first_turn_seq !== null ? { firstTurnSeq: Number(row.first_turn_seq) } : {}),
      maxTurnIndex: Number(row.max_turn_index),
      ...(row.pruned_at !== null ? { prunedAt: Number(row.pruned_at) } : {}),
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * Verifies zero-based transcript prefix integrity against a consumed `messageBoundary`
   * (2 messages per completed model turn: turn indices `0..expectedTurns-1`).
   * Requires persisted provenance metadata (`plexus_session_transcript_meta`) to positively prove
   * that turn 0 was never pruned/re-numbered and that no suffix turns exist past `expectedTurns-1`.
   */
  verifyTranscriptPrefixIntegrity(
    sessionId: string,
    consumedBoundary: number | undefined,
  ): TranscriptPrefixIntegrityResult {
    const expectedTurns =
      consumedBoundary !== undefined &&
      Number.isSafeInteger(consumedBoundary) &&
      consumedBoundary > 0 &&
      consumedBoundary % 2 === 0
        ? consumedBoundary / 2
        : undefined;
    const meta = this.getTranscriptMeta(sessionId);
    const entries = this.list(sessionId);
    const completedTurnIndices = new Set<number>();
    let maxActiveTurnIndex = -1;
    let earliestTurnSeq: number | undefined;

    for (const entry of entries) {
      if (typeof entry.turnIndex === "number" && Number.isSafeInteger(entry.turnIndex) && entry.turnIndex >= 0) {
        if (earliestTurnSeq === undefined || entry.seq < earliestTurnSeq) {
          earliestTurnSeq = entry.seq;
        }
        if (entry.kind === "turn_status" && entry.status === "completed") {
          completedTurnIndices.add(entry.turnIndex);
        }
        if (entry.kind === "user_message" || entry.kind === "text" || entry.kind === "turn_status") {
          if (entry.turnIndex > maxActiveTurnIndex) {
            maxActiveTurnIndex = entry.turnIndex;
          }
        }
      }
    }

    const contiguousZeroBasedPrefix =
      expectedTurns !== undefined &&
      Array.from({ length: expectedTurns }, (_, index) => index).every((index) =>
        completedTurnIndices.has(index),
      );
    const prefixAnchorIntact =
      expectedTurns !== undefined &&
      meta !== undefined &&
      meta.prunedAt === undefined &&
      meta.firstTurnSeq !== undefined &&
      earliestTurnSeq === meta.firstTurnSeq &&
      contiguousZeroBasedPrefix;
    const exactPrefixBoundaryMatches =
      prefixAnchorIntact &&
      expectedTurns !== undefined &&
      meta !== undefined &&
      meta.maxTurnIndex === expectedTurns - 1 &&
      completedTurnIndices.size === expectedTurns &&
      maxActiveTurnIndex === expectedTurns - 1;

    return {
      ...(expectedTurns !== undefined ? { expectedTurns } : {}),
      ...(meta ? { meta } : {}),
      prefixAnchorIntact,
      exactPrefixBoundaryMatches,
      completedTurnIndices,
      maxActiveTurnIndex,
    };
  }

  nextTurnIndex(sessionId: string): number {
    const liveRow = this.db
      .prepare(
        `SELECT COALESCE(MAX(turn_index), -1) AS max_turn
         FROM plexus_session_events WHERE session_id = ?`,
      )
      .get(sessionId) as { max_turn?: number } | undefined;
    const metaRow = this.db
      .prepare(
        `SELECT max_turn_index FROM plexus_session_transcript_meta WHERE session_id = ?`,
      )
      .get(sessionId) as { max_turn_index?: number } | undefined;
    const liveMax = Number(liveRow?.max_turn ?? -1);
    const metaMax = Number(metaRow?.max_turn_index ?? -1);
    return Math.max(liveMax, metaMax, -1) + 1;
  }

  deleteAfterSeq(sessionId: string, seqInclusive: number): number {
    return this.db.transaction(() => {
      const affected = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, MAX(turn_index) AS max_turn
           FROM plexus_session_events
           WHERE session_id = ? AND seq >= ? AND turn_index IS NOT NULL`,
        )
        .get(sessionId, seqInclusive) as { cnt?: number; max_turn?: number | null } | undefined;
      const res = this.db.run(
        `DELETE FROM plexus_session_events WHERE session_id = ? AND seq >= ?`,
        sessionId,
        seqInclusive,
      );
      if (Number(affected?.cnt ?? 0) > 0) {
        const now = Date.now();
        const maxTurn = affected?.max_turn ?? -1;
        this.db.run(
          `INSERT INTO plexus_session_transcript_meta (
            session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
          ) VALUES (?, NULL, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            max_turn_index = MAX(plexus_session_transcript_meta.max_turn_index, excluded.max_turn_index),
            pruned_at = COALESCE(plexus_session_transcript_meta.pruned_at, excluded.pruned_at),
            updated_at = excluded.updated_at`,
          sessionId,
          Number(maxTurn),
          now,
          now,
        );
      }
      return Number(res.changes ?? 0);
    });
  }

  deleteByTurn(sessionId: string, turnIndex: number): number {
    return this.db.transaction(() => {
      const res = this.db.run(
        `DELETE FROM plexus_session_events WHERE session_id = ? AND turn_index = ?`,
        sessionId,
        turnIndex,
      );
      const deleted = Number(res.changes ?? 0);
      if (deleted > 0) {
        const now = Date.now();
        this.db.run(
          `INSERT INTO plexus_session_transcript_meta (
            session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
          ) VALUES (?, NULL, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            max_turn_index = MAX(plexus_session_transcript_meta.max_turn_index, excluded.max_turn_index),
            pruned_at = COALESCE(plexus_session_transcript_meta.pruned_at, excluded.pruned_at),
            updated_at = excluded.updated_at`,
          sessionId,
          turnIndex,
          now,
          now,
        );
      }
      return deleted;
    });
  }

  deleteBySession(sessionId: string): number {
    return this.db.transaction(() => {
      const res = this.db.run(
        `DELETE FROM plexus_session_events WHERE session_id = ?`,
        sessionId,
      );
      this.db.run(
        `DELETE FROM plexus_session_transcript_meta WHERE session_id = ?`,
        sessionId,
      );
      return Number(res.changes ?? 0);
    });
  }

  /**
   * Atomically rekeys all transcript events and provenance metadata from `oldSessionId` to
   * `newSessionId` (preserving exact `seq` ordering and `first_turn_seq` anchors).
   */
  rekeySession(oldSessionId: string, newSessionId: string): void {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
    this.db.transaction(() => {
      const oldMeta = this.getTranscriptMeta(oldSessionId);
      this.db.run(
        `UPDATE plexus_session_events SET session_id = ? WHERE session_id = ?`,
        newSessionId,
        oldSessionId,
      );
      this.db.run(
        `DELETE FROM plexus_session_transcript_meta WHERE session_id = ?`,
        oldSessionId,
      );
      if (oldMeta) {
        const now = Date.now();
        this.db.run(
          `INSERT INTO plexus_session_transcript_meta (
            session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            first_turn_seq = CASE
              WHEN plexus_session_transcript_meta.pruned_at IS NULL AND excluded.pruned_at IS NULL
                THEN COALESCE(plexus_session_transcript_meta.first_turn_seq, excluded.first_turn_seq)
              ELSE NULL
            END,
            max_turn_index = MAX(plexus_session_transcript_meta.max_turn_index, excluded.max_turn_index),
            pruned_at = COALESCE(plexus_session_transcript_meta.pruned_at, excluded.pruned_at),
            updated_at = excluded.updated_at`,
          newSessionId,
          oldMeta.firstTurnSeq ?? null,
          oldMeta.maxTurnIndex,
          oldMeta.prunedAt ?? null,
          now,
        );
      }
    });
  }

  /**
   * Prunes expired or excess rows from `plexus_session_events` for non-running sessions.
   * Atomically records `max_turn_index` and `pruned_at` in `plexus_session_transcript_meta`
   * BEFORE deleting rows so turn indices never wrap back to 0 and pruned history is never
   * mistaken for an intact prefix.
   */
  pruneExpired(opts?: { maxRows?: number; maxAgeDays?: number; now?: number }): number {
    const cfg = this.getRetention?.();
    const maxRows = opts?.maxRows ?? cfg?.sessionEventMaxRows ?? DEFAULT_DB_SESSION_EVENT_MAX_ROWS;
    const maxAgeDays =
      opts?.maxAgeDays ?? cfg?.sessionEventMaxAgeDays ?? DEFAULT_DB_SESSION_EVENT_MAX_AGE_DAYS;
    const now = opts?.now ?? Date.now();
    let deleted = 0;

    const markPrunedSessions = (rows: Array<{ session_id: string; max_turn: number | null }>) => {
      const stmt = this.db.prepare(
        `INSERT INTO plexus_session_transcript_meta (
          session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
        ) VALUES (?, NULL, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          max_turn_index = MAX(plexus_session_transcript_meta.max_turn_index, excluded.max_turn_index),
          pruned_at = COALESCE(plexus_session_transcript_meta.pruned_at, excluded.pruned_at),
          updated_at = excluded.updated_at`,
      );
      for (const r of rows) {
        stmt.run(r.session_id, Number(r.max_turn ?? -1), now, now);
      }
    };

    this.db.transaction(() => {
      if (maxAgeDays > 0) {
        const cutoff = now - maxAgeDays * 86_400_000;
        const affectedAge = this.db
          .prepare(
            `SELECT session_id, MAX(turn_index) AS max_turn
             FROM plexus_session_events
             WHERE created_at < ?
               AND session_id NOT IN (
                 SELECT session_id FROM plexus_sessions WHERE status = 'running'
               )
             GROUP BY session_id`,
          )
          .all(cutoff) as Array<{ session_id: string; max_turn: number | null }>;
        if (affectedAge.length > 0) {
          markPrunedSessions(affectedAge);
        }
        const res = this.db.run(
          `DELETE FROM plexus_session_events
           WHERE created_at < ?
             AND session_id NOT IN (
               SELECT session_id FROM plexus_sessions WHERE status = 'running'
             )`,
          cutoff,
        );
        deleted += Number(res.changes ?? 0);
      }
      if (maxRows > 0) {
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM plexus_session_events`)
          .get() as { cnt?: number } | undefined;
        const total = Number(countRow?.cnt ?? 0);
        if (total > maxRows) {
          const excess = total - maxRows;
          const affectedExcess = this.db
            .prepare(
              `SELECT session_id, MAX(turn_index) AS max_turn
               FROM (
                 SELECT session_id, turn_index
                 FROM plexus_session_events
                 WHERE session_id NOT IN (
                   SELECT session_id FROM plexus_sessions WHERE status = 'running'
                 )
                 ORDER BY seq ASC
                 LIMIT ?
               )
               GROUP BY session_id`,
            )
            .all(excess) as Array<{ session_id: string; max_turn: number | null }>;
          if (affectedExcess.length > 0) {
            markPrunedSessions(affectedExcess);
          }
          const res = this.db.run(
            `DELETE FROM plexus_session_events
             WHERE seq IN (
               SELECT seq FROM plexus_session_events
               WHERE session_id NOT IN (
                 SELECT session_id FROM plexus_sessions WHERE status = 'running'
               )
               ORDER BY seq ASC
               LIMIT ?
             )`,
            excess,
          );
          deleted += Number(res.changes ?? 0);
        }
      }
    });

    return deleted;
  }

  /**
   * Copies transcript rows from `sourceSessionId` into `targetSessionId`, optionally bounded
   * inclusively by `upToTurnIndex` or `upToSeq`, assigning fresh event IDs while preserving
   * exact chronological ordering, turn indices, and honest provenance metadata.
   */
  copyTranscript(
    sourceSessionId: string,
    targetSessionId: string,
    opts?: { upToTurnIndex?: number; upToSeq?: number; scopeId?: string; publish?: boolean },
  ): SessionTranscriptEntry[] {
    const clauses = ["session_id = ?"];
    const params: SQLInputValue[] = [sourceSessionId];
    if (opts?.upToTurnIndex !== undefined) {
      clauses.push("(turn_index IS NULL OR turn_index <= ?)");
      params.push(opts.upToTurnIndex);
    }
    if (opts?.upToSeq !== undefined) {
      clauses.push("seq <= ?");
      params.push(opts.upToSeq);
    }

    const copied: Array<{ entry: SessionTranscriptEntry; redacted: boolean }> = [];
    this.db.transaction(() => {
      const sourceMeta = this.getTranscriptMeta(sourceSessionId);
      let rows = this.db
        .prepare(
          `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
           FROM plexus_session_events
           WHERE ${clauses.join(" AND ")}
           ORDER BY seq ASC`,
        )
        .all(...params) as unknown as RawTranscriptRow[];

      if (opts?.upToTurnIndex !== undefined) {
        let maxTurnedSeq = -1;
        for (const r of rows) {
          if (r.turn_index !== null && Number(r.seq) > maxTurnedSeq) {
            maxTurnedSeq = Number(r.seq);
          }
        }
        // Exclude trailing unturned notices appended after the bounded prefix turns.
        rows = rows.filter((r) => r.turn_index !== null || (maxTurnedSeq >= 0 && Number(r.seq) <= maxTurnedSeq));
      }

      let copiedFirstTurnSeq: number | undefined;
      let copiedMaxTurn = -1;
      let sourceAnchorCopied = false;

      for (const row of rows) {
        const freshId = `tx_${randomUUID().slice(0, 12)}`;
        const res = this.db.run(
          `INSERT INTO plexus_session_events (
            id, session_id, turn_index, kind, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          freshId,
          targetSessionId,
          row.turn_index,
          row.kind,
          row.payload_json,
          row.created_at,
        );
        const insertedSeq = Number(res.lastInsertRowid);
        if (row.turn_index !== null) {
          const ti = Number(row.turn_index);
          if (copiedFirstTurnSeq === undefined) copiedFirstTurnSeq = insertedSeq;
          if (ti > copiedMaxTurn) copiedMaxTurn = ti;
          if (sourceMeta?.firstTurnSeq !== undefined && Number(row.seq) === sourceMeta.firstTurnSeq) {
            sourceAnchorCopied = true;
          }
        }
        let isPrivateRedacted = false;
        try {
          const parsedRow = JSON.parse(row.payload_json) as { _privateBusRedacted?: unknown };
          isPrivateRedacted = parsedRow._privateBusRedacted === true;
        } catch {
          // Ignore malformed payload json.
        }
        const decoded = decodeTranscriptRow({
          ...row,
          id: freshId,
          seq: insertedSeq,
          session_id: targetSessionId,
        });
        if (decoded) copied.push({ entry: decoded, redacted: isPrivateRedacted });
      }

      if (copiedMaxTurn >= 0 || sourceMeta) {
        const now = Date.now();
        const sourceTrusted =
          sourceMeta !== undefined &&
          sourceMeta.prunedAt === undefined &&
          sourceMeta.firstTurnSeq !== undefined &&
          sourceAnchorCopied;
        this.db.run(
          `INSERT INTO plexus_session_transcript_meta (
            session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            first_turn_seq = CASE
              WHEN plexus_session_transcript_meta.pruned_at IS NULL AND excluded.pruned_at IS NULL
                THEN COALESCE(plexus_session_transcript_meta.first_turn_seq, excluded.first_turn_seq)
              ELSE NULL
            END,
            max_turn_index = MAX(plexus_session_transcript_meta.max_turn_index, excluded.max_turn_index),
            pruned_at = COALESCE(plexus_session_transcript_meta.pruned_at, excluded.pruned_at),
            updated_at = excluded.updated_at`,
          targetSessionId,
          sourceTrusted ? (copiedFirstTurnSeq ?? null) : null,
          copiedMaxTurn,
          sourceTrusted ? null : now,
          now,
        );
      }
    });

    if (opts?.publish) {
      for (const item of copied) {
        this.publishTranscriptEvent(item.entry, opts.scopeId, false, item.redacted);
      }
    }
    return copied.map((item) => item.entry);
  }

  private lookupLastUnansweredUserTurn(sessionId: string):
    | {
        maxTurn: number;
        rows: RawTranscriptRow[];
        userRow: RawTranscriptRow;
        decoded: Extract<SessionTranscriptEntry, { kind: "user_message" }>;
      }
    | undefined {
    const turnRow = this.db
      .prepare(
        `SELECT MAX(turn_index) AS max_turn
         FROM plexus_session_events
         WHERE session_id = ? AND turn_index IS NOT NULL`,
      )
      .get(sessionId) as { max_turn?: number | null } | undefined;
    if (turnRow?.max_turn === null || turnRow?.max_turn === undefined) {
      return undefined;
    }
    const maxTurn = Number(turnRow.max_turn);
    const rows = this.db
      .prepare(
        `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
         FROM plexus_session_events
         WHERE session_id = ? AND turn_index = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId, maxTurn) as unknown as RawTranscriptRow[];
    if (rows.length === 0 || hasEffectiveModelOutput(rows)) {
      return undefined;
    }
    const userRow = rows.find((r) => r.kind === "user_message");
    if (!userRow) return undefined;

    // Never cross a subsequent model_switched / handoff boundary into an older model's prompt.
    const postBoundaryRows = this.db
      .prepare(
        `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
         FROM plexus_session_events
         WHERE session_id = ? AND seq > ? AND kind = 'system_notice'`,
      )
      .all(sessionId, userRow.seq) as unknown as RawTranscriptRow[];
    if (postBoundaryRows.some(isModelBoundaryNotice)) {
      return undefined;
    }

    const decoded = decodeTranscriptRow(userRow);
    if (!decoded || decoded.kind !== "user_message") return undefined;
    return { maxTurn, rows, userRow, decoded };
  }

  /**
   * Returns the latest `user_message` turn when that turn produced zero effective model output
   * (no text, reasoning, tool calls/results, or completed status) and no later model switch intervened.
   */
  findLastUnansweredUserTurn(sessionId: string):
    | {
        turnIndex: number;
        entry: Extract<SessionTranscriptEntry, { kind: "user_message" }>;
      }
    | undefined {
    const found = this.lookupLastUnansweredUserTurn(sessionId);
    if (!found) return undefined;
    return { turnIndex: found.maxTurn, entry: found.decoded };
  }

  /**
   * Atomically prepares an idempotent retry of the latest unanswered `user_message` turn:
   * increments `retryCount` on that existing `user_message` row, prunes stale failed
   * `turn_status` / zero-output `usage` / parked-provider notices after it, and emits
   * `session.transcript_pruned`.
   */
  prepareRetryTurn(
    sessionId: string,
    opts?: {
      scopeId?: string;
      matchText?: string;
      matchPredicate?: (
        prevText: string,
        prevEntry: Extract<SessionTranscriptEntry, { kind: "user_message" }>,
      ) => boolean;
      publish?: boolean;
    },
  ):
    | {
        turnIndex: number;
        entry: Extract<SessionTranscriptEntry, { kind: "user_message" }>;
        removedSeqs: number[];
        awaitingFullPromptDelivery: boolean;
      }
    | undefined {
    const result = this.db.transaction(() => {
      const found = this.lookupLastUnansweredUserTurn(sessionId);
      if (!found) return undefined;
      const { maxTurn, rows, userRow, decoded } = found;

      if (opts?.matchText !== undefined && decoded.text.trim() !== opts.matchText.trim()) {
        return undefined;
      }
      if (opts?.matchPredicate && !opts.matchPredicate(decoded.text, decoded)) {
        return undefined;
      }

      const removedSeqs = rows
        .filter(
          (r) =>
            r.seq > userRow.seq &&
            (r.kind === "turn_status" || r.kind === "usage" || isActorPausedProviderNotice(r)),
        )
        .map((r) => Number(r.seq));
      for (const seq of removedSeqs) {
        this.db.run(
          `DELETE FROM plexus_session_events WHERE session_id = ? AND seq = ?`,
          sessionId,
          seq,
        );
      }

      const nextRetryCount = (decoded.retryCount ?? 0) + 1;
      const now = Date.now();
      const prevBody = JSON.parse(userRow.payload_json) as Record<string, unknown>;
      const isPrivateBusRedacted = prevBody._privateBusRedacted === true;
      const nextBody: Record<string, unknown> = {
        ...prevBody,
        retryCount: nextRetryCount,
        timestamp: now,
      };
      this.db.run(
        `UPDATE plexus_session_events SET payload_json = ? WHERE seq = ?`,
        JSON.stringify(nextBody),
        userRow.seq,
      );

      const { _privateBusRedacted: _droppedFlag, ...parseableBody } = nextBody;
      const updatedEntry = SessionTranscriptEntrySchema.parse({
        ...parseableBody,
        id: userRow.id,
        seq: Number(userRow.seq),
        sessionId: userRow.session_id,
        kind: "user_message",
        ...(userRow.turn_index !== null ? { turnIndex: Number(userRow.turn_index) } : {}),
      });
      if (updatedEntry.kind !== "user_message") return undefined;

      return {
        turnIndex: maxTurn,
        entry: updatedEntry,
        removedSeqs,
        isPrivateBusRedacted,
      };
    });

    if (result && opts?.publish !== false) {
      const scope = this.resolvePublishScope(sessionId, opts?.scopeId);
      const publishedUpdatedEntry: Record<string, unknown> = result.isPrivateBusRedacted
        ? {
            ...(result.entry as unknown as Record<string, unknown>),
            text: "[redacted private wake payload]",
          }
        : (result.entry as unknown as Record<string, unknown>);
      this.bus.publish({
        scope,
        type: "session.transcript_pruned",
        senderId: sessionId,
        payload: {
          sessionId,
          turnIndex: result.turnIndex,
          removedSeqs: result.removedSeqs,
          updatedEntry: publishedUpdatedEntry,
          ...(result.isPrivateBusRedacted ? { redacted: true } : {}),
        },
      });
    }
    return result
      ? {
          turnIndex: result.turnIndex,
          entry: result.entry,
          removedSeqs: result.removedSeqs,
          awaitingFullPromptDelivery: result.entry.awaitingFullPromptDelivery === true,
        }
      : undefined;
  }

  /**
   * Transactionally updates `awaitingFullPromptDelivery` on the canonical `user_message` row
   * identified by `opts.entrySeq` / `opts.entryId` (or earliest `seq ASC` for `(sessionId, turnIndex)`
   * so same-turn steer rows never diverge from `lookupLastUnansweredUserTurn`).
   */
  setUserMessageAwaitingFullPromptDelivery(
    sessionId: string,
    turnIndex: number,
    awaiting: boolean,
    opts?: { entrySeq?: number; entryId?: string },
  ): boolean {
    return this.db.transaction(() => {
      const row =
        opts?.entrySeq !== undefined
          ? (this.db
              .prepare(
                `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
                 FROM plexus_session_events
                 WHERE session_id = ? AND seq = ? AND kind = 'user_message'
                 LIMIT 1`,
              )
              .get(sessionId, opts.entrySeq) as RawTranscriptRow | undefined)
          : opts?.entryId
            ? (this.db
                .prepare(
                  `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
                   FROM plexus_session_events
                   WHERE session_id = ? AND id = ? AND kind = 'user_message'
                   LIMIT 1`,
                )
                .get(sessionId, opts.entryId) as RawTranscriptRow | undefined)
            : (this.db
                .prepare(
                  `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
                   FROM plexus_session_events
                   WHERE session_id = ? AND turn_index = ? AND kind = 'user_message'
                   ORDER BY seq ASC
                   LIMIT 1`,
                )
                .get(sessionId, turnIndex) as RawTranscriptRow | undefined);
      if (!row) return false;
      const prevBody = JSON.parse(row.payload_json) as Record<string, unknown>;
      const nextBody: Record<string, unknown> = { ...prevBody };
      if (awaiting) {
        nextBody.awaitingFullPromptDelivery = true;
      } else {
        delete nextBody.awaitingFullPromptDelivery;
      }
      const { _privateBusRedacted: _droppedFlag, ...parseableBody } = nextBody;
      SessionTranscriptEntrySchema.parse({
        ...parseableBody,
        id: row.id,
        seq: Number(row.seq),
        sessionId: row.session_id,
        kind: "user_message",
        timestamp:
          typeof parseableBody.timestamp === "number" && Number.isFinite(parseableBody.timestamp)
            ? parseableBody.timestamp
            : Number(row.created_at),
        ...(row.turn_index !== null ? { turnIndex: Number(row.turn_index) } : {}),
      });
      this.db.run(
        `UPDATE plexus_session_events SET payload_json = ? WHERE seq = ?`,
        JSON.stringify(nextBody),
        row.seq,
      );
      return true;
    });
  }

  list(sessionId: string, opts: { afterSeq?: number; limit?: number } = {}): SessionTranscriptEntry[] {
    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [sessionId];
    if (opts.afterSeq !== undefined) {
      clauses.push("seq > ?");
      params.push(opts.afterSeq);
    }
    const limitSql = opts.limit !== undefined && opts.limit > 0 ? " LIMIT ?" : "";
    if (opts.limit !== undefined && opts.limit > 0) {
      params.push(Math.floor(opts.limit));
    }

    const rows = this.db
      .prepare(
        `SELECT seq, id, session_id, turn_index, kind, payload_json, created_at
         FROM plexus_session_events
         WHERE ${clauses.join(" AND ")}
         ORDER BY seq ASC${limitSql}`,
      )
      .all(...params) as unknown as RawTranscriptRow[];

    if (rows.length > 0) {
      return rows
        .map(decodeTranscriptRow)
        .filter((item): item is SessionTranscriptEntry => item !== undefined);
    }

    // Only synthesize from legacy bus events when the session has zero dedicated transcript rows yet.
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM plexus_session_events WHERE session_id = ?`)
      .get(sessionId) as { cnt?: number } | undefined;
    if (Number(countRow?.cnt ?? 0) > 0) {
      return [];
    }

    return this.synthesizeLegacyBusTranscript(sessionId, opts.afterSeq, opts.limit);
  }

  /**
   * Returns true iff `turnIndex` on `sessionId` already has a terminal `turn_status` entry
   * (`completed`, `failed`, or `cancelled`).
   */
  hasTerminalTurnStatus(sessionId: string, turnIndex: number): boolean {
    if (!Number.isFinite(turnIndex) || turnIndex < 0) return false;
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM plexus_session_events
         WHERE session_id = ? AND turn_index = ? AND kind = 'turn_status'`,
      )
      .all(sessionId, Math.floor(turnIndex)) as Array<{ payload_json: string }>;
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as { status?: unknown };
        if (typeof payload.status === "string" && payload.status !== "started") {
          return true;
        }
      } catch {
        // Ignore malformed turn_status payload.
      }
    }
    return false;
  }

  /** Returns true iff `sessionId` has at least one transcript entry recorded for `turnIndex`. */
  hasTurnEntry(sessionId: string, turnIndex: number): boolean {
    if (!Number.isFinite(turnIndex) || turnIndex < 0) return false;
    const hit = this.db
      .prepare(`SELECT 1 FROM plexus_session_events WHERE session_id = ? AND turn_index = ? LIMIT 1`)
      .get(sessionId, Math.floor(turnIndex));
    return Boolean(hit);
  }

  /**
   * Resolves which logical turn (if any) needs a boot-recovery `turn_status: "cancelled"` boundary.
   * Uses `preferredTurnIndex` (e.g. Bridge `last_turn_seq`) and logical per-turn termination state
   * rather than the physical last inserted row, so a late steer appended to an already-completed
   * earlier turn never overwrites that completed turn or hides the real interrupted turn.
   */
  resolveUnterminatedTurnForRecovery(
    sessionId: string,
    preferredTurnIndex?: number,
  ): { shouldAppendCancel: boolean; turnIndex?: number } {
    const entries = this.list(sessionId);
    const turnState = new Map<number, { hasAny: boolean; hasTerminal: boolean }>();
    for (const entry of entries) {
      if (typeof entry.turnIndex !== "number" || !Number.isFinite(entry.turnIndex) || entry.turnIndex < 0) {
        continue;
      }
      const idx = Math.floor(entry.turnIndex);
      let state = turnState.get(idx);
      if (!state) {
        state = { hasAny: true, hasTerminal: false };
        turnState.set(idx, state);
      }
      if (entry.kind === "turn_status" && "status" in entry && entry.status !== "started") {
        state.hasTerminal = true;
      }
    }

    const highestUnterminated = (minExclusive?: number): number | undefined => {
      let best: number | undefined;
      for (const [idx, st] of turnState.entries()) {
        if (st.hasTerminal) continue;
        if (minExclusive !== undefined && idx <= minExclusive) continue;
        if (best === undefined || idx > best) best = idx;
      }
      return best;
    };

    if (
      preferredTurnIndex !== undefined &&
      Number.isFinite(preferredTurnIndex) &&
      preferredTurnIndex > 0
    ) {
      const pref = Math.floor(preferredTurnIndex);
      const prefState = turnState.get(pref);
      if (prefState) {
        if (!prefState.hasTerminal) {
          return { shouldAppendCancel: true, turnIndex: pref };
        }
        const nextUnterm = highestUnterminated(pref);
        return nextUnterm !== undefined
          ? { shouldAppendCancel: true, turnIndex: nextUnterm }
          : { shouldAppendCancel: false };
      }
      const anyUnterm = highestUnterminated();
      return anyUnterm !== undefined
        ? { shouldAppendCancel: true, turnIndex: anyUnterm }
        : { shouldAppendCancel: true, turnIndex: pref };
    }

    if (turnState.size > 0) {
      const anyUnterm = highestUnterminated();
      return anyUnterm !== undefined
        ? { shouldAppendCancel: true, turnIndex: anyUnterm }
        : { shouldAppendCancel: false };
    }

    const last = entries[entries.length - 1];
    return {
      shouldAppendCancel: Boolean(last && (last.kind !== "turn_status" || last.status === "started")),
    };
  }

  private synthesizeLegacyBusTranscript(
    sessionId: string,
    afterSeq?: number,
    limit?: number,
  ): SessionTranscriptEntry[] {
    const rawLimit = limit !== undefined && limit > 0 ? Math.min(4_000, limit * 8) : 2_000;
    const busRows = this.db
      .prepare(
        `SELECT sequence, kind, sender_id, payload_json, created_at
         FROM plexus_bus_events
         WHERE (sender_id = ? OR json_extract(payload_json, '$.sessionId') = ?)
           AND kind IN ('session.token', 'session.reasoning', 'session.tool_start', 'session.tool_end', 'session.usage', 'session.handoff')
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(sessionId, sessionId, rawLimit) as unknown as RawLegacyBusRow[];

    const out: SessionTranscriptEntry[] = [];
    const appendTextOrReasoning = (
      kind: "text" | "reasoning",
      delta: string,
      seq: number,
      timestamp: number,
    ) => {
      if (!delta) return;
      const last = out[out.length - 1];
      if (last && last.kind === kind) {
        last.text += delta;
        return;
      }
      out.push({
        id: `legacy_${seq}`,
        seq,
        sessionId,
        timestamp,
        kind,
        text: delta,
      });
    };

    for (const row of busRows) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const seq = Number(row.sequence);
      const ts = Number(row.created_at);

      if (row.kind === "session.token") {
        const delta = typeof payload.delta === "string" ? payload.delta : typeof payload.text === "string" ? payload.text : "";
        appendTextOrReasoning("text", delta, seq, ts);
      } else if (row.kind === "session.reasoning") {
        const delta = typeof payload.delta === "string" ? payload.delta : typeof payload.text === "string" ? payload.text : "";
        appendTextOrReasoning("reasoning", delta, seq, ts);
      } else if (row.kind === "session.tool_start") {
        const callId = asNonEmptyString(payload.toolCallId) ?? `call_${seq}`;
        const toolName = asNonEmptyString(payload.toolName) ?? "tool";
        out.push({
          id: `legacy_${seq}`,
          seq,
          sessionId,
          timestamp: ts,
          kind: "tool_call",
          callId,
          toolName,
          ...(asNonEmptyString(payload.title) ? { title: asNonEmptyString(payload.title) } : {}),
          ...(asNonEmptyString(payload.toolKind) ? { toolKind: asNonEmptyString(payload.toolKind) } : {}),
          ...(asNonEmptyString(payload.target) ? { target: asNonEmptyString(payload.target) } : {}),
          ...(payload.arguments !== undefined ? { arguments: payload.arguments } : {}),
          status: "running",
        });
      } else if (row.kind === "session.tool_end") {
        const callId = asNonEmptyString(payload.toolCallId) ?? `call_${seq}`;
        const ok = payload.ok !== false;
        out.push({
          id: `legacy_${seq}`,
          seq,
          sessionId,
          timestamp: ts,
          kind: "tool_result",
          callId,
          ...(asNonEmptyString(payload.toolName) ? { toolName: asNonEmptyString(payload.toolName) } : {}),
          status: ok ? "completed" : "failed",
          ...(asNonEmptyString(payload.output) ? { output: asNonEmptyString(payload.output) } : {}),
          ...(asNonEmptyString(payload.error) ? { error: asNonEmptyString(payload.error) } : {}),
          ...(asNonNegInt(payload.durationMs) !== undefined
            ? { durationMs: asNonNegInt(payload.durationMs) }
            : {}),
        });
      } else if (row.kind === "session.usage") {
        const inputTokens = asNonNegInt(payload.inputTokens) ?? 0;
        const outputTokens = asNonNegInt(payload.outputTokens) ?? 0;
        const cachedReadTokens = asNonNegInt(payload.cachedReadTokens ?? payload.cachedTokens);
        const cachedWriteTokens = asNonNegInt(payload.cachedWriteTokens);
        const thoughtTokens = asNonNegInt(payload.thoughtTokens);
        const totalTokens =
          asNonNegInt(payload.totalTokens) ??
          inputTokens + outputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0);
        out.push({
          id: `legacy_${seq}`,
          seq,
          sessionId,
          timestamp: ts,
          kind: "usage",
          inputTokens,
          outputTokens,
          ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
          ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
          ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
          totalTokens,
        });
      } else if (row.kind === "session.handoff") {
        const handoff =
          payload.handoff && typeof payload.handoff === "object"
            ? (payload.handoff as Record<string, unknown>)
            : undefined;
        out.push({
          id: `legacy_${seq}`,
          seq,
          sessionId,
          timestamp: ts,
          kind: "system_notice",
          code: "handoff",
          message:
            asNonEmptyString(handoff?.summary) ??
            `Handoff -> ${asNonEmptyString(handoff?.toModel) ?? "next model"}`,
          ...(handoff ? { metadata: handoff } : {}),
        });
      }
    }

    const filtered =
      afterSeq !== undefined ? out.filter((entry) => entry.seq > afterSeq) : out;
    return limit !== undefined && limit > 0 ? filtered.slice(-Math.floor(limit)) : filtered;
  }
}
