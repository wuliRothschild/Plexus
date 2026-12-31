import { randomUUID } from "node:crypto";
import type { WakeupStatusSummary } from "@plexus/protocol";
import type { Clock } from "../kernel/clock.js";
import { systemClock } from "../kernel/clock.js";
import type { SessionLaneRegistry } from "../kernel/session-lane.js";
import type { PlexusDatabase } from "./database.js";

export type OutboxStatus =
  | "pending"
  | "running"
  | "parked_offline"
  | "completed"
  | "cancelled"
  | "dead";

const ACTIVE_OUTBOX_STATUSES_SQL = "('pending', 'running', 'parked_offline')";

export interface OutboxClaimGuard {
  claimToken: string;
  deliveryEpoch: number;
}

export interface OutboxEntry<T = Record<string, unknown>> {
  id: number;
  topic: string;
  laneKey?: string;
  dedupeKey?: string;
  claimToken?: string;
  deliveryEpoch: number;
  ownerHost?: string;
  ownerSessionId?: string;
  runId?: string;
  wakeId?: string;
  deadLetterReason?: string;
  sourceBusSeq?: number;
  bridgeTaskId?: string;
  bridgeEventSeq?: number;
  groupId?: string;
  groupHarnessId?: string;
  groupNativeSessionId?: string;
  groupMemberInstanceId?: string;
  groupMessageSeq?: number;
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
  /** When true, also deduplicate against already-`completed` rows (still allows re-enqueue after `cancelled`). */
  dedupeCompleted?: boolean;
  ownerHost?: string;
  ownerSessionId?: string;
  runId?: string;
  wakeId?: string;
  sourceBusSeq?: number;
  bridgeTaskId?: string;
  bridgeEventSeq?: number;
  groupId?: string;
  groupHarnessId?: string;
  groupNativeSessionId?: string;
  groupMemberInstanceId?: string;
  groupMessageSeq?: number;
  payload: Record<string, unknown>;
  availableAt?: number;
}

/**
 * Structured error thrown by outbox topic handlers to customize retry backoff,
 * max-attempt budget, offline parking, or immediate terminal dead-lettering (e.g. HTTP 410 / 404 session_not_found).
 */
export class OutboxDeliveryError extends Error {
  readonly deadLetterReason?: string;
  readonly parkOfflineHost?: string;
  readonly postParkCheckOnline?: () => boolean;
  readonly backoffMs?: number;
  readonly maxAttempts?: number;

  constructor(
    message: string,
    opts?: {
      deadLetterReason?: string;
      parkOfflineHost?: string;
      postParkCheckOnline?: () => boolean;
      backoffMs?: number;
      maxAttempts?: number;
    },
  ) {
    super(message);
    this.name = "OutboxDeliveryError";
    if (opts?.deadLetterReason) this.deadLetterReason = opts.deadLetterReason;
    if (opts?.parkOfflineHost) this.parkOfflineHost = opts.parkOfflineHost;
    if (opts?.postParkCheckOnline) this.postParkCheckOnline = opts.postParkCheckOnline;
    if (opts?.backoffMs !== undefined) this.backoffMs = opts.backoffMs;
    if (opts?.maxAttempts !== undefined) this.maxAttempts = opts.maxAttempts;
  }
}

interface RawOutboxRow {
  id: number;
  topic: string;
  lane_key: string | null;
  dedupe_key: string | null;
  claim_token: string | null;
  delivery_epoch: number;
  owner_host: string | null;
  owner_session_id: string | null;
  run_id: string | null;
  wake_id: string | null;
  dead_letter_reason: string | null;
  source_bus_seq: number | null;
  bridge_task_id: string | null;
  bridge_event_seq: number | null;
  group_id: string | null;
  group_harness_id: string | null;
  group_native_session_id: string | null;
  group_member_instance_id: string | null;
  group_message_seq: number | null;
  payload_json: string;
  status: OutboxStatus;
  attempts: number;
  available_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

const SELECT_OUTBOX_COLS = `
  id, topic, lane_key, dedupe_key, claim_token, delivery_epoch,
  owner_host, owner_session_id, run_id, wake_id, dead_letter_reason,
  source_bus_seq, bridge_task_id, bridge_event_seq,
  group_id, group_harness_id, group_native_session_id, group_member_instance_id, group_message_seq,
  payload_json, status, attempts, available_at, last_error, created_at, updated_at
`.trim();

function decodeRow(row: RawOutboxRow): OutboxEntry {
  return {
    id: Number(row.id),
    topic: row.topic,
    ...(row.lane_key !== null ? { laneKey: row.lane_key } : {}),
    ...(row.dedupe_key !== null ? { dedupeKey: row.dedupe_key } : {}),
    ...(row.claim_token !== null ? { claimToken: row.claim_token } : {}),
    deliveryEpoch: Number(row.delivery_epoch ?? 0),
    ...(row.owner_host !== null ? { ownerHost: row.owner_host } : {}),
    ...(row.owner_session_id !== null ? { ownerSessionId: row.owner_session_id } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.wake_id !== null ? { wakeId: row.wake_id } : {}),
    ...(row.dead_letter_reason !== null ? { deadLetterReason: row.dead_letter_reason } : {}),
    ...(row.source_bus_seq !== null ? { sourceBusSeq: Number(row.source_bus_seq) } : {}),
    ...(row.bridge_task_id !== null ? { bridgeTaskId: row.bridge_task_id } : {}),
    ...(row.bridge_event_seq !== null ? { bridgeEventSeq: Number(row.bridge_event_seq) } : {}),
    ...(row.group_id !== null ? { groupId: row.group_id } : {}),
    ...(row.group_harness_id !== null ? { groupHarnessId: row.group_harness_id } : {}),
    ...(row.group_native_session_id !== null
      ? { groupNativeSessionId: row.group_native_session_id }
      : {}),
    ...(row.group_member_instance_id !== null
      ? { groupMemberInstanceId: row.group_member_instance_id }
      : {}),
    ...(row.group_message_seq !== null ? { groupMessageSeq: Number(row.group_message_seq) } : {}),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    status: row.status,
    attempts: Number(row.attempts),
    availableAt: Number(row.available_at),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Transactional outbox ledger supporting full-lifecycle `wakeId` idempotency,
 * `claim_token` + `delivery_epoch` CAS guards, capped exponential backoff,
 * terminal dead-lettering, crash recovery, and atomic hot retargeting by `runId`.
 */
export class OutboxStore {
  constructor(
    private readonly db: PlexusDatabase,
    private readonly clock: Clock = systemClock,
  ) {}

  enqueue(input: EnqueueOutboxInput): { enqueued: boolean; id: number } {
    return this.db.transaction(() => {
      // Full-lifecycle idempotency for wakeups (covers pending, running, completed, dead).
      if (input.wakeId) {
        const existingWake = this.db
          .prepare(
            `SELECT id FROM plexus_outbox
             WHERE wake_id = ? AND status != 'cancelled'
             LIMIT 1`,
          )
          .get(input.wakeId) as { id: number } | undefined;
        if (existingWake) {
          return { enqueued: false, id: Number(existingWake.id) };
        }
      }

      if (input.dedupeKey) {
        const dedupeStatuses = input.dedupeCompleted
          ? "('pending', 'running', 'parked_offline', 'completed')"
          : ACTIVE_OUTBOX_STATUSES_SQL;
        const existing = this.db
          .prepare(
            `SELECT id FROM plexus_outbox
             WHERE dedupe_key = ? AND status IN ${dedupeStatuses}
             LIMIT 1`,
          )
          .get(input.dedupeKey) as { id: number } | undefined;
        if (existing) {
          return { enqueued: false, id: Number(existing.id) };
        }
      }

      const now = this.clock.now();
      const availableAt = input.availableAt ?? now;
      const meta =
        typeof input.payload.metadata === "object" && input.payload.metadata !== null
          ? (input.payload.metadata as Record<string, unknown>)
          : undefined;
      const sourceBusSeq =
        input.sourceBusSeq ??
        (typeof input.payload.eventSeq === "number" ? input.payload.eventSeq : undefined);
      const bridgeTaskId =
        input.bridgeTaskId ??
        (typeof meta?.bridgeTaskId === "string"
          ? meta.bridgeTaskId
          : typeof meta?.taskId === "string"
            ? meta.taskId
            : undefined);
      const bridgeEventSeq =
        input.bridgeEventSeq ??
        (typeof meta?.bridgeEventSeq === "number" ? meta.bridgeEventSeq : undefined);
      const groupId =
        input.groupId ?? (typeof meta?.groupId === "string" ? meta.groupId : undefined);
      const groupHarnessId =
        input.groupHarnessId ??
        (typeof meta?.harnessId === "string" ? meta.harnessId : undefined);
      const groupNativeSessionId =
        input.groupNativeSessionId ??
        (typeof meta?.nativeSessionId === "string" ? meta.nativeSessionId : undefined);
      const groupMemberInstanceId =
        input.groupMemberInstanceId ??
        (typeof meta?.memberInstanceId === "string" ? meta.memberInstanceId : undefined);
      const groupMessageSeq =
        input.groupMessageSeq ??
        (typeof meta?.groupMessageSeq === "number"
          ? meta.groupMessageSeq
          : typeof meta?.seq === "number"
            ? meta.seq
            : undefined);

      const result = this.db.run(
        `INSERT INTO plexus_outbox (
          topic, lane_key, dedupe_key, claim_token, delivery_epoch,
          owner_host, owner_session_id, run_id, wake_id, dead_letter_reason,
          source_bus_seq, bridge_task_id, bridge_event_seq,
          group_id, group_harness_id, group_native_session_id, group_member_instance_id, group_message_seq,
          payload_json, status, attempts, available_at, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, 0, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        input.topic,
        input.laneKey ?? null,
        input.dedupeKey ?? null,
        input.ownerHost ?? null,
        input.ownerSessionId ?? null,
        input.runId ?? null,
        input.wakeId ?? null,
        sourceBusSeq ?? null,
        bridgeTaskId ?? null,
        bridgeEventSeq ?? null,
        groupId ?? null,
        groupHarnessId ?? null,
        groupNativeSessionId ?? null,
        groupMemberInstanceId ?? null,
        groupMessageSeq ?? null,
        JSON.stringify(input.payload),
        availableAt,
        now,
        now,
      );
      return { enqueued: true, id: Number(result.lastInsertRowid) };
    });
  }

  /** Resets rows stranded in `running` from a prior daemon crash before live dispatch starts. */
  recoverStaleRunningOnBoot(now = this.clock.now()): number {
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'pending', claim_token = NULL, available_at = ?, updated_at = ?
       WHERE status = 'running'`,
      now,
      now,
    );
    return Number(res.changes ?? 0);
  }

  /**
   * Phase 1 short transaction: claims ready `pending` entries with a fresh `claim_token`
   * and incremented `delivery_epoch` so Phase 2 delivery runs completely outside DB write locks.
   */
  claimBatch(limit = 16, now = this.clock.now()): OutboxEntry[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT ${SELECT_OUTBOX_COLS}
           FROM plexus_outbox
           WHERE status = 'pending' AND available_at <= ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(now, limit) as unknown as RawOutboxRow[];

      const claimed: OutboxEntry[] = [];
      for (const row of rows) {
        const claimToken = randomUUID();
        const nextEpoch = Number(row.delivery_epoch ?? 0) + 1;
        const res = this.db.run(
          `UPDATE plexus_outbox
           SET status = 'running',
               claim_token = ?,
               delivery_epoch = ?,
               attempts = attempts + 1,
               updated_at = ?
           WHERE id = ? AND status = 'pending'`,
          claimToken,
          nextEpoch,
          now,
          row.id,
        );
        if (Number(res.changes) === 1) {
          claimed.push(
            decodeRow({
              ...row,
              status: "running",
              claim_token: claimToken,
              delivery_epoch: nextEpoch,
              attempts: Number(row.attempts) + 1,
              updated_at: now,
            }),
          );
        }
      }
      return claimed;
    });
  }

  /**
   * Re-checks row freshness inside the execution lane right before invoking an external handler.
   * Returns the current row only if status is still `running` with the exact `claimToken` & `deliveryEpoch`.
   */
  verifyClaimedFreshness(id: number, guard: OutboxClaimGuard): OutboxEntry | undefined {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_OUTBOX_COLS}
         FROM plexus_outbox
         WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
      )
      .get(id, guard.claimToken, guard.deliveryEpoch) as RawOutboxRow | undefined;
    return row ? decodeRow(row) : undefined;
  }

  /**
   * Releases a claimed `running` row back to `pending` when pre-dispatch freshness check
   * encounters a transient DB error, strictly honoring `claim_token` + `delivery_epoch` CAS.
   */
  releaseClaim(id: number, guard: OutboxClaimGuard, backoffMs = 250): boolean {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'pending',
           claim_token = NULL,
           available_at = ?,
           attempts = MAX(0, attempts - 1),
           updated_at = ?
       WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
      now + Math.max(0, backoffMs),
      now,
      id,
      guard.claimToken,
      guard.deliveryEpoch,
    );
    return Number(res.changes) === 1;
  }

  /**
   * Single-source atomic completion transaction: commits BOTH `plexus_outbox.status = 'completed'`
   * CAS (`claim_token + delivery_epoch`, `changes === 1`) AND, when persisted Group confirmation
   * metadata is present on the row, advances the single matching `plexus_group_members.last_read_seq`
   * in the exact same SQLite transaction (surviving `SQLITE_BUSY` retries with zero lost callbacks!).
   */
  complete(id: number, guard?: OutboxClaimGuard): boolean {
    const now = this.clock.now();
    return this.db.transaction(() => {
      const row = guard
        ? (this.db
            .prepare(
              `SELECT group_id, group_harness_id, group_native_session_id,
                      group_member_instance_id, group_message_seq
               FROM plexus_outbox
               WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
            )
            .get(id, guard.claimToken, guard.deliveryEpoch) as
            | {
                group_id: string | null;
                group_harness_id: string | null;
                group_native_session_id: string | null;
                group_member_instance_id: string | null;
                group_message_seq: number | null;
              }
            | undefined)
        : (this.db
            .prepare(
              `SELECT group_id, group_harness_id, group_native_session_id,
                      group_member_instance_id, group_message_seq
               FROM plexus_outbox
               WHERE id = ? AND status = 'running'`,
            )
            .get(id) as
            | {
                group_id: string | null;
                group_harness_id: string | null;
                group_native_session_id: string | null;
                group_member_instance_id: string | null;
                group_message_seq: number | null;
              }
            | undefined);
      if (!row) return false;

      const res = guard
        ? this.db.run(
            `UPDATE plexus_outbox
             SET status = 'completed', claim_token = NULL, last_error = NULL, updated_at = ?
             WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
            now,
            id,
            guard.claimToken,
            guard.deliveryEpoch,
          )
        : this.db.run(
            `UPDATE plexus_outbox
             SET status = 'completed', claim_token = NULL, last_error = NULL, updated_at = ?
             WHERE id = ? AND status = 'running'`,
            now,
            id,
          );
      if (Number(res.changes) !== 1) return false;

      if (
        row.group_id &&
        row.group_harness_id &&
        row.group_native_session_id &&
        row.group_member_instance_id &&
        row.group_message_seq !== null &&
        Number(row.group_message_seq) > 0
      ) {
        this.db.run(
          `UPDATE plexus_group_members
           SET last_read_seq = MAX(last_read_seq, ?), updated_at = ?
           WHERE group_id = ? AND harness_id = ? AND native_session_id = ?
             AND member_instance_id = ? AND state != 'removed'`,
          Number(row.group_message_seq),
          now,
          row.group_id,
          row.group_harness_id,
          row.group_native_session_id,
          row.group_member_instance_id,
        );
      }
      return true;
    });
  }

  /**
   * Parks a claimed `running` entry in `parked_offline` when zero active host bridges are online,
   * rolling back the claim attempt increment so prolonged offline absence never exhausts `maxAttempts`.
   */
  parkOffline(id: number, guard: OutboxClaimGuard, error: string): boolean {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'parked_offline',
           claim_token = NULL,
           attempts = MAX(0, attempts - 1),
           available_at = ?,
           last_error = ?,
           updated_at = ?
       WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
      now,
      error.slice(0, 2_048),
      now,
      id,
      guard.claimToken,
      guard.deliveryEpoch,
    );
    return Number(res.changes) === 1;
  }

  /** Wakes all `parked_offline` entries targeting `ownerHost` back to `pending` preserving their original `wake_id`. */
  wakeParkedForHost(ownerHost: string, now = this.clock.now()): number {
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'pending', available_at = ?, updated_at = ?
       WHERE owner_host = ? AND status = 'parked_offline'`,
      now,
      now,
      ownerHost,
    );
    return Number(res.changes ?? 0);
  }

  fail(
    id: number,
    error: string,
    backoffMs = 1_000,
    maxAttempts = 5,
    guard?: OutboxClaimGuard,
  ): boolean {
    const now = this.clock.now();
    return this.db.transaction(() => {
      const row = guard
        ? (this.db
            .prepare(
              `SELECT attempts FROM plexus_outbox
               WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
            )
            .get(id, guard.claimToken, guard.deliveryEpoch) as { attempts: number } | undefined)
        : (this.db
            .prepare(`SELECT attempts FROM plexus_outbox WHERE id = ? AND status = 'running'`)
            .get(id) as { attempts: number } | undefined);
      if (!row) return false;
      const exhausted = Number(row.attempts) >= maxAttempts;
      const res = guard
        ? this.db.run(
            `UPDATE plexus_outbox
             SET status = ?,
                 claim_token = NULL,
                 available_at = ?,
                 last_error = ?,
                 dead_letter_reason = CASE WHEN ? THEN COALESCE(dead_letter_reason, 'max_attempts_exhausted') ELSE dead_letter_reason END,
                 updated_at = ?
             WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
            exhausted ? "dead" : "pending",
            now + Math.max(0, backoffMs),
            error.slice(0, 2_048),
            exhausted ? 1 : 0,
            now,
            id,
            guard.claimToken,
            guard.deliveryEpoch,
          )
        : this.db.run(
            `UPDATE plexus_outbox
             SET status = ?,
                 claim_token = NULL,
                 available_at = ?,
                 last_error = ?,
                 dead_letter_reason = CASE WHEN ? THEN COALESCE(dead_letter_reason, 'max_attempts_exhausted') ELSE dead_letter_reason END,
                 updated_at = ?
             WHERE id = ? AND status = 'running'`,
            exhausted ? "dead" : "pending",
            now + Math.max(0, backoffMs),
            error.slice(0, 2_048),
            exhausted ? 1 : 0,
            now,
            id,
          );
      return Number(res.changes) === 1;
    });
  }

  markDeadLetter(
    id: number,
    reason: string,
    error: string,
    guard?: OutboxClaimGuard,
  ): boolean {
    const now = this.clock.now();
    const res = guard
      ? this.db.run(
          `UPDATE plexus_outbox
           SET status = 'dead', claim_token = NULL, dead_letter_reason = ?, last_error = ?, updated_at = ?
           WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?`,
          reason.slice(0, 128),
          error.slice(0, 2_048),
          now,
          id,
          guard.claimToken,
          guard.deliveryEpoch,
        )
      : this.db.run(
          `UPDATE plexus_outbox
           SET status = 'dead', claim_token = NULL, dead_letter_reason = ?, last_error = ?, updated_at = ?
           WHERE id = ? AND status IN ('pending', 'running')`,
          reason.slice(0, 128),
          error.slice(0, 2_048),
          now,
          id,
        );
    return Number(res.changes) === 1;
  }

  /**
   * Synchronously verifies that a claimed running outbox entry has NOT been cancelled, retargeted,
   * or superseded (epoch-bumped) during async pre-delivery work such as `/resolve-sessions`.
   */
  isClaimStillCurrent(id: number, claimToken: string | undefined, deliveryEpoch: number): boolean {
    if (!claimToken) return true;
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM plexus_outbox
         WHERE id = ? AND status = 'running' AND claim_token = ? AND delivery_epoch = ?
         LIMIT 1`,
      )
      .get(id, claimToken, deliveryEpoch) as { ok: number } | undefined;
    return Boolean(row);
  }

  cancelByDedupeKey(dedupeKey: string): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
       WHERE dedupe_key = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
      now,
      dedupeKey,
    );
    return Number(res.changes);
  }

  cancelByRun(runId: string): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
       WHERE run_id = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
      now,
      runId,
    );
    return Number(res.changes);
  }

  cancelByInteraction(interactionId: string): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
       WHERE status IN ${ACTIVE_OUTBOX_STATUSES_SQL}
         AND (dedupe_key = ? OR json_extract(payload_json, '$.metadata.interactionId') = ?)`,
      now,
      `wake:interaction:${interactionId}`,
      interactionId,
    );
    return Number(res.changes);
  }

  /** Atomically updates targetAlias metadata on waiting/parked Group Outbox rows matching the 4-tuple. */
  updateGroupMemberAlias(
    groupId: string,
    canonicalHarnessId: string,
    nativeSessionId: string,
    memberInstanceId: string,
    nextAlias: string,
  ): number {
    const now = this.clock.now();
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id, payload_json
           FROM plexus_outbox
           WHERE group_id = ? AND group_harness_id = ?
             AND group_native_session_id = ? AND group_member_instance_id = ?
             AND status IN ('pending', 'parked_offline')`,
        )
        .all(groupId, canonicalHarnessId, nativeSessionId, memberInstanceId) as Array<{
        id: number;
        payload_json: string;
      }>;
      let updated = 0;
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
          const meta =
            typeof parsed.metadata === "object" && parsed.metadata !== null
              ? { ...(parsed.metadata as Record<string, unknown>), targetAlias: nextAlias }
              : { targetAlias: nextAlias };
          parsed.metadata = meta;
          const res = this.db.run(
            `UPDATE plexus_outbox SET payload_json = ?, updated_at = ? WHERE id = ?`,
            JSON.stringify(parsed),
            now,
            row.id,
          );
          updated += Number(res.changes ?? 0);
        } catch {
          // Keep original payload if unparseable.
        }
      }
      return updated;
    });
  }

  cancelByGroupMember(
    groupId: string,
    canonicalHarnessId: string,
    nativeSessionId: string,
    memberInstanceId: string,
  ): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
       WHERE group_id = ? AND group_harness_id = ?
         AND group_native_session_id = ? AND group_member_instance_id = ?
         AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
      now,
      groupId,
      canonicalHarnessId,
      nativeSessionId,
      memberInstanceId,
    );
    return Number(res.changes ?? 0);
  }

  cancelByGroup(groupId: string): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
       WHERE group_id = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
      now,
      groupId,
    );
    return Number(res.changes ?? 0);
  }

  cancelByBridgeTask(taskId: string): number {
    const now = this.clock.now();
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET status = 'cancelled', claim_token = NULL, delivery_epoch = delivery_epoch + 1, updated_at = ?
       WHERE bridge_task_id = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
      now,
      taskId,
    );
    return Number(res.changes ?? 0);
  }

  /** Returns true when any active (`pending`/`running`/`parked_offline`) Outbox entry references this Bridge task/event. */
  hasActiveBridgeRef(bridgeTaskId: string, bridgeEventSeq?: number): boolean {
    const row =
      bridgeEventSeq !== undefined
        ? this.db
            .prepare(
              `SELECT 1 FROM plexus_outbox
               WHERE bridge_task_id = ? AND bridge_event_seq = ?
                 AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}
               LIMIT 1`,
            )
            .get(bridgeTaskId, bridgeEventSeq)
        : this.db
            .prepare(
              `SELECT 1 FROM plexus_outbox
               WHERE bridge_task_id = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}
               LIMIT 1`,
            )
            .get(bridgeTaskId);
    return Boolean(row);
  }

  /**
   * Atomically retargets unacknowledged wakeups belonging to `runId` toward a new lead owner,
   * bumping `delivery_epoch` and clearing `claim_token` so any in-flight attempt targeting the
   * previous owner aborts cleanly without delivering or resurrecting the old target.
   */
  retargetPendingByRun(
    runId: string,
    target: { ownerHost: string; ownerSessionId: string; ownerLabel?: string },
  ): number {
    const now = this.clock.now();
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT ${SELECT_OUTBOX_COLS}
           FROM plexus_outbox
           WHERE run_id = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
        )
        .all(runId) as unknown as RawOutboxRow[];
      if (rows.length === 0) return 0;

      const nextLaneKey = `owner:${target.ownerHost}:${target.ownerSessionId}`;
      let updated = 0;
      for (const row of rows) {
        let nextPayloadJson = row.payload_json;
        let nextWakeId = row.wake_id;
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
          parsed.ownerHost = target.ownerHost;
          parsed.sessionId = target.ownerSessionId;
          parsed.parentSessionId = target.ownerSessionId;
          if (target.ownerLabel) parsed.ownerLabel = target.ownerLabel;
          const eventSeq = typeof parsed.eventSeq === "number" ? parsed.eventSeq : undefined;
          if (eventSeq !== undefined) {
            const candidateWakeId = `wake:${eventSeq}:${target.ownerHost}:${target.ownerSessionId}`;
            const clash = this.db
              .prepare(
                `SELECT id FROM plexus_outbox
                 WHERE wake_id = ? AND id != ? AND status != 'cancelled'
                 LIMIT 1`,
              )
              .get(candidateWakeId, row.id) as { id: number } | undefined;
            if (!clash) {
              nextWakeId = candidateWakeId;
              parsed.wakeId = candidateWakeId;
            }
          }
          nextPayloadJson = JSON.stringify(parsed);
        } catch {
          // Keep original payload JSON if unparseable.
        }
        const res = this.db.run(
          `UPDATE plexus_outbox
           SET owner_host = ?,
               owner_session_id = ?,
               lane_key = ?,
               wake_id = ?,
               payload_json = ?,
               status = 'pending',
               claim_token = NULL,
               delivery_epoch = delivery_epoch + 1,
               available_at = ?,
               last_error = NULL,
               updated_at = ?
           WHERE id = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL}`,
          target.ownerHost,
          target.ownerSessionId,
          nextLaneKey,
          nextWakeId,
          nextPayloadJson,
          now,
          now,
          row.id,
        );
        updated += Number(res.changes ?? 0);
      }
      return updated;
    });
  }

  /**
   * Immediately wakes parked offline entries and clears backoff timers for pending wakeups
   * targeting `ownerHost` when that host's bridge registers or reconnects.
   */
  resetBackoffForHost(ownerHost: string, now = this.clock.now()): number {
    const parkedWoken = this.wakeParkedForHost(ownerHost, now);
    const res = this.db.run(
      `UPDATE plexus_outbox
       SET available_at = ?, updated_at = ?
       WHERE owner_host = ? AND status = 'pending' AND available_at > ?`,
      now,
      now,
      ownerHost,
      now,
    );
    return parkedWoken + Number(res.changes ?? 0);
  }

  /** Summarizes the latest wakeup delivery health for a workflow run. */
  getLatestWakeupStatusForRun(runId: string): WakeupStatusSummary {
    const row = this.db
      .prepare(
        `SELECT status, wake_id, last_error, attempts, dead_letter_reason, updated_at
         FROM plexus_outbox
         WHERE run_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
      )
      .get(runId) as
      | {
          status: OutboxStatus;
          wake_id: string | null;
          last_error: string | null;
          attempts: number;
          dead_letter_reason: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) {
      return { state: "idle" };
    }
    let state: WakeupStatusSummary["state"] = "idle";
    if (row.status === "completed") {
      state = "delivered";
    } else if (row.status === "parked_offline") {
      state = "offline";
    } else if (row.status === "dead") {
      state = row.dead_letter_reason === "session_not_found" ? "target_missing" : "dead_letter";
    } else if (row.status === "pending" || row.status === "running") {
      if (row.last_error && /offline|bridge/i.test(row.last_error)) {
        state = "offline";
      } else if (Number(row.attempts) > 0) {
        state = "retrying";
      } else {
        state = "retrying";
      }
    }
    return {
      state,
      ...(row.wake_id ? { lastWakeId: row.wake_id } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      attempts: Number(row.attempts ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  /** Prunes aged terminal outbox rows while retaining recent full-lifecycle wake_id deduplication. */
  pruneExpired(opts?: { maxAgeDays?: number; maxRows?: number; now?: number }): number {
    const maxAgeDays = opts?.maxAgeDays ?? 7;
    const maxRows = opts?.maxRows ?? 50_000;
    const now = opts?.now ?? this.clock.now();
    let deleted = 0;

    this.db.transaction(() => {
      if (maxAgeDays > 0) {
        const cutoff = now - maxAgeDays * 86_400_000;
        const res = this.db.run(
          `DELETE FROM plexus_outbox
           WHERE status IN ('completed', 'cancelled', 'dead') AND updated_at < ?`,
          cutoff,
        );
        deleted += Number(res.changes ?? 0);
      }
      if (maxRows > 0) {
        const cntRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM plexus_outbox WHERE status IN ('completed', 'cancelled', 'dead')`,
          )
          .get() as { cnt?: number } | undefined;
        const total = Number(cntRow?.cnt ?? 0);
        if (total > maxRows) {
          const excess = total - maxRows;
          const res = this.db.run(
            `DELETE FROM plexus_outbox
             WHERE id IN (
               SELECT id FROM plexus_outbox
               WHERE status IN ('completed', 'cancelled', 'dead')
               ORDER BY updated_at ASC, id ASC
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

  listPending(topic?: string): OutboxEntry[] {
    const rows = topic
      ? (this.db
          .prepare(
            `SELECT ${SELECT_OUTBOX_COLS}
             FROM plexus_outbox WHERE topic = ? AND status IN ${ACTIVE_OUTBOX_STATUSES_SQL} ORDER BY id ASC`,
          )
          .all(topic) as unknown as RawOutboxRow[])
      : (this.db
          .prepare(
            `SELECT ${SELECT_OUTBOX_COLS}
             FROM plexus_outbox WHERE status IN ${ACTIVE_OUTBOX_STATUSES_SQL} ORDER BY id ASC`,
          )
          .all() as unknown as RawOutboxRow[]);
    return rows.map(decodeRow);
  }

  get(id: number): OutboxEntry | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_OUTBOX_COLS} FROM plexus_outbox WHERE id = ?`)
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
  maxBackoffMs?: number;
  maxAttempts?: number;
  onError?: (err: unknown, context: string) => void;
}

type PendingOutboxFinalizer =
  | { kind: "complete"; id: number; guard: OutboxClaimGuard }
  | {
      kind: "fail";
      id: number;
      guard: OutboxClaimGuard;
      message: string;
      backoffMs: number;
      maxAttempts: number;
    }
  | {
      kind: "dead_letter";
      id: number;
      guard: OutboxClaimGuard;
      reason: string;
      message: string;
    }
  | {
      kind: "park_offline";
      id: number;
      guard: OutboxClaimGuard;
      ownerHost: string;
      message: string;
      postParkCheckOnline?: () => boolean;
    }
  | { kind: "release"; id: number; guard: OutboxClaimGuard; backoffMs: number };

/**
 * Dispatches claimed outbox records serially per `laneKey` using registered topic handlers.
 * Hardened against `SQLITE_BUSY`, stale lane deliveries after hot retargeting, and transient
 * DB errors on `verifyClaimedFreshness`, `complete`, `fail`, and `markDeadLetter`.
 */
export class OutboxWorker implements AsyncDisposable {
  private readonly clock: Clock;
  private readonly handlers = new Map<string, OutboxHandler>();
  private readonly pollMs: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private readonly pendingFinalizers = new Map<number, PendingOutboxFinalizer>();
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private running = false;
  private activeDrain: Promise<number> | undefined;

  constructor(private readonly opts: OutboxWorkerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.pollMs = opts.pollMs ?? 250;
    this.backoffMs = opts.backoffMs ?? 1_000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 60_000;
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

  private flushPendingFinalizers(): void {
    if (this.pendingFinalizers.size === 0) return;
    for (const [id, pending] of [...this.pendingFinalizers.entries()]) {
      try {
        if (pending.kind === "complete") {
          this.opts.store.complete(pending.id, pending.guard);
        } else if (pending.kind === "fail") {
          this.opts.store.fail(
            pending.id,
            pending.message,
            pending.backoffMs,
            pending.maxAttempts,
            pending.guard,
          );
        } else if (pending.kind === "dead_letter") {
          this.opts.store.markDeadLetter(
            pending.id,
            pending.reason,
            pending.message,
            pending.guard,
          );
        } else if (pending.kind === "park_offline") {
          const parked = this.opts.store.parkOffline(pending.id, pending.guard, pending.message);
          if (parked && pending.postParkCheckOnline?.()) {
            this.opts.store.wakeParkedForHost(pending.ownerHost);
          }
        } else {
          this.opts.store.releaseClaim(pending.id, pending.guard, pending.backoffMs);
        }
        this.pendingFinalizers.delete(id);
      } catch (err) {
        this.opts.onError?.(err, `outbox.${pending.kind}.retry:${id}`);
      }
    }
  }

  private safeComplete(id: number, guard: OutboxClaimGuard): void {
    try {
      this.opts.store.complete(id, guard);
      this.pendingFinalizers.delete(id);
    } catch (err) {
      // External delivery already succeeded — queue DB-only completion retry; NEVER fail() or resend.
      this.pendingFinalizers.set(id, { kind: "complete", id, guard });
      this.opts.onError?.(err, `outbox.complete.busy:${id}`);
    }
  }

  private safeFail(
    id: number,
    message: string,
    backoffMs: number,
    maxAttempts: number,
    guard: OutboxClaimGuard,
  ): void {
    try {
      this.opts.store.fail(id, message, backoffMs, maxAttempts, guard);
      this.pendingFinalizers.delete(id);
    } catch (err) {
      this.pendingFinalizers.set(id, {
        kind: "fail",
        id,
        guard,
        message,
        backoffMs,
        maxAttempts,
      });
      this.opts.onError?.(err, `outbox.fail:${id}`);
    }
  }

  private safeDeadLetter(
    id: number,
    reason: string,
    message: string,
    guard: OutboxClaimGuard,
  ): void {
    try {
      this.opts.store.markDeadLetter(id, reason, message, guard);
      this.pendingFinalizers.delete(id);
    } catch (err) {
      this.pendingFinalizers.set(id, {
        kind: "dead_letter",
        id,
        guard,
        reason,
        message,
      });
      this.opts.onError?.(err, `outbox.dead_letter:${id}`);
    }
  }

  private safeParkOffline(
    id: number,
    ownerHost: string,
    message: string,
    guard: OutboxClaimGuard,
    postParkCheckOnline?: () => boolean,
  ): void {
    try {
      const parked = this.opts.store.parkOffline(id, guard, message);
      this.pendingFinalizers.delete(id);
      if (parked && postParkCheckOnline?.()) {
        this.opts.store.wakeParkedForHost(ownerHost);
      }
    } catch (err) {
      this.pendingFinalizers.set(id, {
        kind: "park_offline",
        id,
        guard,
        ownerHost,
        message,
        postParkCheckOnline,
      });
      this.opts.onError?.(err, `outbox.park_offline:${id}`);
    }
  }

  private safeReleaseClaim(id: number, guard: OutboxClaimGuard, backoffMs = 250): void {
    try {
      this.opts.store.releaseClaim(id, guard, backoffMs);
      this.pendingFinalizers.delete(id);
    } catch (err) {
      this.pendingFinalizers.set(id, { kind: "release", id, guard, backoffMs });
      this.opts.onError?.(err, `outbox.release:${id}`);
    }
  }

  async drainOnce(limit = 16): Promise<number> {
    if (this.activeDrain) {
      return this.activeDrain;
    }
    this.activeDrain = this.drainImpl(limit)
      .catch((err) => {
        this.opts.onError?.(err, "outbox.drainOnce");
        return 0;
      })
      .finally(() => {
        this.activeDrain = undefined;
      });
    return this.activeDrain;
  }

  private async drainImpl(limit: number): Promise<number> {
    this.flushPendingFinalizers();
    let claimed: OutboxEntry[];
    try {
      claimed = this.opts.store.claimBatch(limit, this.clock.now());
    } catch (err) {
      this.opts.onError?.(err, "outbox.claimBatch");
      return 0;
    }
    if (claimed.length === 0) return 0;

    await Promise.all(
      claimed.map((entry) =>
        this.opts.lanes.enqueue(entry.laneKey ?? `outbox:${entry.topic}`, async () => {
          const guard: OutboxClaimGuard = {
            claimToken: entry.claimToken ?? "",
            deliveryEpoch: entry.deliveryEpoch,
          };

          // Re-verify row freshness inside the lane right before external dispatch so
          // entries retargeted or cancelled while waiting in the lane NEVER deliver to old targets.
          let freshEntry: OutboxEntry | undefined;
          try {
            freshEntry = this.opts.store.verifyClaimedFreshness(entry.id, guard);
          } catch (err) {
            this.opts.onError?.(err, `outbox.verifyFreshness:${entry.id}`);
            // Release claim cleanly (or queue release retry) so the row NEVER strands in `running`.
            this.safeReleaseClaim(entry.id, guard, Math.min(250, this.backoffMs));
            return;
          }
          if (!freshEntry) {
            return;
          }

          const handler = this.handlers.get(freshEntry.topic);
          if (!handler) {
            this.safeFail(
              freshEntry.id,
              `No handler registered for outbox topic "${freshEntry.topic}"`,
              this.backoffMs,
              this.maxAttempts,
              guard,
            );
            return;
          }
          try {
            await handler(freshEntry);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof OutboxDeliveryError && err.parkOfflineHost) {
              this.safeParkOffline(
                freshEntry.id,
                err.parkOfflineHost,
                msg,
                guard,
                err.postParkCheckOnline,
              );
              return;
            }
            if (err instanceof OutboxDeliveryError && err.deadLetterReason) {
              this.safeDeadLetter(freshEntry.id, err.deadLetterReason, msg, guard);
              return;
            }
            const expBackoff = Math.min(
              this.maxBackoffMs,
              this.backoffMs * Math.pow(2, Math.max(0, freshEntry.attempts - 1)),
            );
            const nextBackoff =
              err instanceof OutboxDeliveryError && err.backoffMs !== undefined
                ? err.backoffMs
                : expBackoff;
            const nextMaxAttempts =
              err instanceof OutboxDeliveryError && err.maxAttempts !== undefined
                ? err.maxAttempts
                : this.maxAttempts;
            this.safeFail(freshEntry.id, msg, nextBackoff, nextMaxAttempts, guard);
            return;
          }
          this.safeComplete(freshEntry.id, guard);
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
      const timer = this.clock.setTimeout(() => {
        void this.drainOnce()
          .catch((err) => {
            this.opts.onError?.(err, "outbox.poll");
          })
          .finally(scheduleNext);
      }, this.pollMs);
      if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
      this.timer = timer;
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
    this.flushPendingFinalizers();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
