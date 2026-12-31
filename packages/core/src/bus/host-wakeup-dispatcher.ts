import {
  computeJsonEnvelopeOverheadBytes,
  normalizeOwnerHostKind,
  type BusEventEnvelope,
  type HostBridgeCapabilities,
  type OwnerHostKind,
  type WakeupCallbackPayload,
} from "@plexus/protocol";
import type { ActiveHostBridgeRecord, HostBridgeRegistry } from "../daemon/host-bridge-registry.js";
import { resolveEffectiveOwnerTarget } from "../daemon/owner-target.js";
import type { PlexusDatabase } from "../storage/database.js";
import {
  OutboxDeliveryError,
  type OutboxEntry,
  type OutboxStore,
} from "../storage/outbox.js";
import type { SqliteJournalStore } from "../storage/sqlite-journal-store.js";
import type { SessionRegistryStore } from "../daemon/session-store.js";
import type { EventBus } from "./event-bus.js";
import { holeInteractionId, wakeDedupeKey, type InteractionStore } from "./interactions.js";
import {
  formatBudgetedBridgeReplyWakeup,
  formatBudgetedGroupWakeup,
  formatWorkflowWakeupMessage,
  HOST_WAKEUP_EVENT_KIND_SET,
} from "./wakeup-formatter.js";

export const TOPIC_HOST_WAKEUP = "host.wakeup";
export const WAKEUP_CURSOR_META_KEY = "wakeup_dispatcher_cursor_seq";

const CATCHUP_PAGE_SIZE = 200;
const CATCHUP_RETRY_MS = 250;
const WAKEUP_CALLBACK_TIMEOUT_MS = 30_000;
const ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

export interface HostWakeupDispatcherOptions {
  db: PlexusDatabase;
  bus: EventBus;
  outbox: OutboxStore;
  bridges: HostBridgeRegistry;
  journal: SqliteJournalStore;
  sessions: SessionRegistryStore;
  interactions?: InteractionStore;
  wakeLocalSession: (sessionId: string, prompt: string) => Promise<boolean>;
  scheduleDrain: () => void;
  fetchImpl?: typeof fetch;
  onLog?: (level: "info" | "warn", event: string, data: Record<string, unknown>) => void;
}

/**
 * Single-authority Core wakeup dispatcher.
 *
 * Guarantees:
 * - Baseline cursor is initialized BEFORE boot recovery hooks emit new events (zero missed boot wakeups,
 *   zero historical replay storm on first upgrade).
 * - Paginated catch-up processes arbitrary backlogs (200, 201, 600+) and NEVER advances the cursor
 *   past an event whose enqueue failed; failed events retry cleanly from the persisted cursor.
 * - Resolves authoritative `(ownerHost, sessionId)` strictly; NEVER falls back across hosts.
 * - Routes multi-bridge hosts by exact owning bridge for `sessionId` before falling back to newest bridge.
 * - Persists every wakeup into `plexus_outbox` with full-lifecycle `wakeId = wake:${seq}:${host}:${sid}`.
 * - Post-delivery telemetry (`wakeup.delivered`) errors NEVER throw back into the delivery handler
 *   (preventing duplicate external sends under `SQLITE_BUSY`).
 * - Immediately dead-letters HTTP 410 / 404 `session_not_found` and publishes `wakeup.target_missing`.
 */
export class HostWakeupDispatcher {
  private unsubscribe?: () => void;
  private readonly fetchImpl: typeof fetch;
  private disposed = false;
  private catchUpPending = false;
  private catchUpTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingAuditEvents: Array<{
    scope: string;
    type: string;
    payload: Record<string, unknown>;
  }> = [];

  constructor(private readonly opts: HostWakeupDispatcherOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /**
   * Establishes the first-boot baseline cursor at current `MAX(sequence)` BEFORE boot recovery
   * publishes new events, so fresh recovery notifications are caught up while legacy history is skipped.
   */
  initCursorBaseline(): number {
    if (!this.opts.db.isOpen) return 0;
    const latestSeq = this.opts.bus.latestSequence();
    const raw = this.opts.db.initMetaIfAbsent(WAKEUP_CURSOR_META_KEY, String(latestSeq));
    return Math.max(0, Number.parseInt(raw, 10) || 0);
  }

  /** Starts durable paginated catch-up and attaches the live bus subscription. */
  start(): void {
    if (this.unsubscribe || this.disposed) return;
    this.initCursorBaseline();
    this.catchUpFromCursor();

    this.unsubscribe = this.opts.bus.subscribe((envelope) => {
      if (this.disposed) return;
      this.onBusEvent(envelope);
    });
  }

  stop(): void {
    this.disposed = true;
    if (this.catchUpTimer !== undefined) {
      clearTimeout(this.catchUpTimer);
      this.catchUpTimer = undefined;
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private getPersistedCursor(): number {
    const raw = this.opts.db.getMeta(WAKEUP_CURSOR_META_KEY);
    return Math.max(0, Number.parseInt(raw ?? "0", 10) || 0);
  }

  private scheduleCatchUpRetry(): void {
    if (this.disposed || this.catchUpTimer !== undefined) return;
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = undefined;
      if (this.disposed || !this.opts.db.isOpen) return;
      this.flushPendingAuditEvents();
      this.catchUpFromCursor();
    }, CATCHUP_RETRY_MS);
    this.catchUpTimer.unref?.();
  }

  private publishAuditBestEffort(evt: {
    scope: string;
    type: string;
    payload: Record<string, unknown>;
  }): void {
    if (!this.opts.db.isOpen) return;
    try {
      this.opts.bus.publish(evt);
    } catch (err) {
      if (this.pendingAuditEvents.length < 256) {
        this.pendingAuditEvents.push(evt);
      }
      this.opts.onLog?.("warn", "wakeup.audit_publish_deferred", {
        type: evt.type,
        error: err instanceof Error ? err.message : String(err),
      });
      this.scheduleCatchUpRetry();
    }
  }

  private flushPendingAuditEvents(): void {
    if (!this.opts.db.isOpen || this.pendingAuditEvents.length === 0) return;
    while (this.pendingAuditEvents.length > 0) {
      const next = this.pendingAuditEvents[0]!;
      try {
        this.opts.bus.publish(next);
        this.pendingAuditEvents.shift();
      } catch {
        this.scheduleCatchUpRetry();
        return;
      }
    }
  }

  /**
   * Processes backlog events in contiguous ascending pages from the persisted cursor.
   * Stops immediately on any enqueue/DB error without advancing cursor past the failed sequence.
   */
  catchUpFromCursor(): boolean {
    if (this.disposed || !this.opts.db.isOpen) return false;
    this.flushPendingAuditEvents();
    let cursorSeq: number;
    try {
      cursorSeq = this.getPersistedCursor();
    } catch (err) {
      this.catchUpPending = true;
      this.opts.onLog?.("warn", "wakeup.dispatcher.cursor_read_error", {
        error: err instanceof Error ? err.message : String(err),
      });
      this.scheduleCatchUpRetry();
      return false;
    }

    for (;;) {
      let page: BusEventEnvelope[];
      try {
        page = this.opts.bus.list({
          afterSeq: cursorSeq,
          limit: CATCHUP_PAGE_SIZE,
        });
      } catch (err) {
        this.catchUpPending = true;
        this.opts.onLog?.("warn", "wakeup.dispatcher.catchup_read_error", {
          afterSeq: cursorSeq,
          error: err instanceof Error ? err.message : String(err),
        });
        this.scheduleCatchUpRetry();
        return false;
      }

      if (page.length === 0) {
        this.catchUpPending = false;
        return true;
      }

      for (const env of page) {
        if (!this.processEnvelopeContiguously(env)) {
          this.catchUpPending = true;
          this.scheduleCatchUpRetry();
          return false;
        }
        cursorSeq = env.sequence;
      }

      if (page.length < CATCHUP_PAGE_SIZE) {
        this.catchUpPending = false;
        return true;
      }
    }
  }

  /** Outbox worker handler for `TOPIC_HOST_WAKEUP`. */
  async handleOutboxEntry(entry: OutboxEntry): Promise<void> {
    this.flushPendingAuditEvents();
    const payload = entry.payload as unknown as WakeupCallbackPayload;
    const ownerHost = normalizeOwnerHostKind(entry.ownerHost ?? payload.ownerHost);
    const sessionId = (entry.ownerSessionId ?? payload.sessionId ?? "").trim();
    const message = typeof payload.message === "string" ? payload.message : "";
    const wakeId = entry.wakeId ?? payload.wakeId ?? `wake:${entry.id}`;
    const runId = entry.runId ?? payload.runId;
    const scope = runId ? `run:${runId}` : `session:${sessionId || "global"}`;

    if (!ownerHost || ownerHost === "unknown" || !sessionId || !message) {
      this.publishAuditBestEffort({
        scope,
        type: "wakeup.dead_letter",
        payload: {
          wakeId,
          ...(runId ? { runId } : {}),
          ownerHost: ownerHost ?? "unknown",
          sessionId,
          reason: "invalid_wakeup_target",
        },
      });
      throw new OutboxDeliveryError("Invalid wakeup target or empty message", {
        deadLetterReason: "invalid_wakeup_target",
      });
    }

    // Reusable synchronous freshness check run both at entry AND immediately before
    // any local/external side-effect (after async `/resolve-sessions` probes) so cancelled or
    // re-bound wakeups NEVER POST to a stale owner session.
    const payloadInteractionId =
      typeof payload.metadata?.interactionId === "string"
        ? payload.metadata.interactionId.trim()
        : undefined;
    const isGroupWakeup = payload.eventType === "group.native_wakeup";
    const isBridgeWakeup =
      payload.eventType === "bridge.turn_ended" ||
      payload.eventType === "bridge.failed" ||
      payload.eventType === "bridge.interrupted";
    const resolveLiveGroupContext = ():
      | {
          alive: true;
          groupId: string;
          groupName: string;
          boardId?: string;
          channel: string;
          seq: number;
          fromAlias: string;
          targetAlias: string;
          body: string;
          roster: string[];
          skills: string[];
          images: Record<string, unknown>[];
          files: Record<string, unknown>[];
        }
      | { alive: false }
      | undefined => {
      if (!isGroupWakeup || !this.opts.db.isOpen) return undefined;
      const gId = entry.groupId ?? (typeof payload.metadata?.groupId === "string" ? payload.metadata.groupId : "");
      const gHarness =
        entry.groupHarnessId ??
        normalizeOwnerHostKind(typeof payload.metadata?.harnessId === "string" ? payload.metadata.harnessId : ownerHost);
      const gNative =
        entry.groupNativeSessionId ??
        (typeof payload.metadata?.nativeSessionId === "string" ? payload.metadata.nativeSessionId : sessionId);
      const gMemberInst =
        entry.groupMemberInstanceId ??
        (typeof payload.metadata?.memberInstanceId === "string" ? payload.metadata.memberInstanceId : "");
      const gSeq =
        entry.groupMessageSeq ??
        (typeof payload.metadata?.groupMessageSeq === "number"
          ? payload.metadata.groupMessageSeq
          : typeof payload.metadata?.seq === "number"
            ? payload.metadata.seq
            : 0);
      if (!gMemberInst) {
        // Real v0.1.7 GroupService and migrated rows always carry `memberInstanceId`; allow
        // pre-formatted synthetic inline `group.native_wakeup` test events without DB rows to pass through.
        if (!gId) return undefined;
        const groupExists = this.opts.db
          .prepare(`SELECT 1 FROM plexus_groups WHERE group_id = ? LIMIT 1`)
          .get(gId);
        return groupExists ? { alive: false } : undefined;
      }
      if (!gId || !gHarness || !gNative || gSeq <= 0) {
        return { alive: false };
      }
      const groupRow = this.opts.db
        .prepare(`SELECT name, board_id FROM plexus_groups WHERE group_id = ? LIMIT 1`)
        .get(gId) as { name?: string; board_id?: string | null } | undefined;
      if (!groupRow) return { alive: false };
      const memberRow = this.opts.db
        .prepare(
          `SELECT alias FROM plexus_group_members
           WHERE group_id = ? AND harness_id = ? AND native_session_id = ? AND member_instance_id = ? AND state != 'removed'
           LIMIT 1`,
        )
        .get(gId, gHarness, gNative, gMemberInst) as { alias?: string } | undefined;
      if (!memberRow?.alias) return { alive: false };
      const msgRow = this.opts.db
        .prepare(
          `SELECT channel, from_alias, body, metadata_json
           FROM plexus_group_messages
           WHERE group_id = ? AND seq = ?
           LIMIT 1`,
        )
        .get(gId, gSeq) as
        | { channel?: string; from_alias?: string; body?: string; metadata_json?: string | null }
        | undefined;
      if (!msgRow) return { alive: false };
      const rosterRows = this.opts.db
        .prepare(
          `SELECT alias FROM plexus_group_members WHERE group_id = ? AND state != 'removed' ORDER BY joined_at ASC`,
        )
        .all(gId) as Array<{ alias: string }>;
      let msgMeta: Record<string, unknown> = {};
      if (msgRow.metadata_json) {
        try {
          msgMeta = JSON.parse(msgRow.metadata_json) as Record<string, unknown>;
        } catch {
          msgMeta = {};
        }
      }
      return {
        alive: true,
        groupId: gId,
        groupName: groupRow.name || gId,
        ...(groupRow.board_id ? { boardId: groupRow.board_id } : {}),
        channel: msgRow.channel || "main",
        seq: gSeq,
        fromAlias: msgRow.from_alias || "用户",
        targetAlias: memberRow.alias, // Always uses LIVE current alias even after offline rename!
        body: msgRow.body ?? "",
        roster: rosterRows.map((r) => `@${r.alias}`),
        skills: Array.isArray(msgMeta.skills) ? (msgMeta.skills as string[]) : [],
        images: Array.isArray(msgMeta.images) ? (msgMeta.images as Record<string, unknown>[]) : [],
        files: Array.isArray(msgMeta.files) ? (msgMeta.files as Record<string, unknown>[]) : [],
      };
    };

    const resolveLiveBridgeContext = ():
      | {
          valid: true;
          taskId: string;
          name?: string;
          kind: string;
          turn?: number;
          eventSeq: number;
          rawBody: string;
          summary: string;
          replyDelivery: "inline" | "notify_only";
          maxInlineChars?: number;
        }
      | { valid: false }
      | undefined => {
      if (!isBridgeWakeup || !this.opts.db.isOpen) return undefined;
      const bTaskId =
        entry.bridgeTaskId ??
        (typeof payload.metadata?.bridgeTaskId === "string"
          ? payload.metadata.bridgeTaskId
          : typeof payload.metadata?.taskId === "string"
            ? payload.metadata.taskId
            : "");
      const bEventSeq =
        entry.bridgeEventSeq ??
        (typeof payload.metadata?.bridgeEventSeq === "number"
          ? payload.metadata.bridgeEventSeq
          : 0);
      if (!bTaskId || bEventSeq <= 0) return { valid: false };
      const evRow = this.opts.db
        .prepare(
          `SELECT e.kind, e.summary, e.body, e.turn, t.name
           FROM plexus_bridge_events e
           JOIN plexus_bridge_tasks t ON t.task_id = e.task_id
           WHERE e.task_id = ? AND e.seq = ?
           LIMIT 1`,
        )
        .get(bTaskId, bEventSeq) as
        | {
            kind?: string;
            summary?: string;
            body?: string | null;
            turn?: number | null;
            name?: string | null;
          }
        | undefined;
      if (!evRow) return { valid: false };
      return {
        valid: true,
        taskId: bTaskId,
        ...(evRow.name ? { name: evRow.name } : {}),
        kind: evRow.kind || payload.eventType.replace(/^bridge\./, ""),
        ...(evRow.turn !== null && evRow.turn !== undefined ? { turn: Number(evRow.turn) } : {}),
        eventSeq: bEventSeq,
        rawBody: evRow.body ?? evRow.summary ?? "",
        summary: evRow.summary ?? "",
        replyDelivery:
          payload.metadata?.replyDelivery === "notify_only" ? "notify_only" : "inline",
        ...(typeof payload.metadata?.maxInlineChars === "number"
          ? { maxInlineChars: payload.metadata.maxInlineChars }
          : {}),
      };
    };

    const isDeliveryStillFresh = (): boolean => {
      if (this.opts.db.isOpen) {
        if (!this.opts.outbox.isClaimStillCurrent(entry.id, entry.claimToken, entry.deliveryEpoch)) {
          return false;
        }
        if (payloadInteractionId && this.opts.interactions) {
          const currentInter = this.opts.interactions.get(payloadInteractionId);
          if (
            currentInter &&
            currentInter.status !== "pending" &&
            currentInter.status !== "escalated"
          ) {
            return false;
          }
        }
        if (isGroupWakeup) {
          const liveGroup = resolveLiveGroupContext();
          if (liveGroup && !liveGroup.alive) {
            if (entry.groupId && entry.groupHarnessId && entry.groupNativeSessionId && entry.groupMemberInstanceId) {
              this.opts.outbox.cancelByGroupMember(
                entry.groupId,
                entry.groupHarnessId,
                entry.groupNativeSessionId,
                entry.groupMemberInstanceId,
              );
            }
            return false;
          }
        }
        if (isBridgeWakeup) {
          const liveBridge = resolveLiveBridgeContext();
          if (liveBridge && !liveBridge.valid) {
            return false;
          }
        }
        if (runId) {
          const liveRun = this.opts.journal.getRun(runId);
          if (liveRun) {
            const liveHost = normalizeOwnerHostKind(liveRun.ownerHost);
            const liveParent = liveRun.parentSessionId?.trim();
            if ((liveHost && liveHost !== ownerHost) || (liveParent && liveParent !== sessionId)) {
              return false;
            }
          }
        }
      }
      return true;
    };

    if (!isDeliveryStillFresh()) {
      return;
    }

    const buildCallbackBody = (message: string): WakeupCallbackPayload => ({
      wakeId,
      eventSeq: typeof payload.eventSeq === "number" ? payload.eventSeq : 0,
      eventType: typeof payload.eventType === "string" ? payload.eventType : "workflow.notification",
      ownerHost,
      sessionId,
      ...(runId ? { runId } : {}),
      ...(payload.runName ? { runName: payload.runName } : {}),
      message,
      ...(payload.metadata ? { metadata: payload.metadata } : {}),
    });

    const buildMessageForCapabilities = (
      capabilities?: HostBridgeCapabilities,
    ): string => {
      const overheadBytes = computeJsonEnvelopeOverheadBytes(
        buildCallbackBody("") as unknown as Record<string, unknown>,
      );

      if (isBridgeWakeup) {
        const liveBridge = resolveLiveBridgeContext();
        if (liveBridge?.valid) {
          return formatBudgetedBridgeReplyWakeup({
            taskId: liveBridge.taskId,
            name: liveBridge.name,
            kind: liveBridge.kind,
            turn: liveBridge.turn,
            eventSeq: liveBridge.eventSeq,
            rawBody: liveBridge.rawBody,
            summary: liveBridge.summary,
            replyDelivery: liveBridge.replyDelivery,
            maxInlineChars: liveBridge.maxInlineChars,
            capabilities,
            bodyEnvelopeOverheadBytes: overheadBytes,
          });
        }
      }
      if (isGroupWakeup) {
        const liveGroup = resolveLiveGroupContext();
        if (liveGroup?.alive) {
          return formatBudgetedGroupWakeup({
            groupId: liveGroup.groupId,
            groupName: liveGroup.groupName,
            boardId: liveGroup.boardId,
            channel: liveGroup.channel,
            seq: liveGroup.seq,
            fromAlias: liveGroup.fromAlias,
            targetAlias: liveGroup.targetAlias,
            body: liveGroup.body,
            roster: liveGroup.roster,
            skills: liveGroup.skills,
            images: liveGroup.images,
            files: liveGroup.files,
            capabilities,
            bodyEnvelopeOverheadBytes: overheadBytes,
          });
        }
      }
      return message;
    };

    if (ownerHost === "plexus") {
      const localMessage = buildMessageForCapabilities(undefined);
      const ok = await this.opts.wakeLocalSession(sessionId, localMessage);
      if (!ok) {
        this.publishAuditBestEffort({
          scope,
          type: "wakeup.target_missing",
          payload: {
            wakeId,
            ...(runId ? { runId } : {}),
            ownerHost,
            sessionId,
            reason: "session_not_found",
          },
        });
        throw new OutboxDeliveryError(
          `Local Plexus session "${sessionId}" is missing or closed`,
          { deadLetterReason: "session_not_found" },
        );
      }
      // Post-delivery telemetry is strictly best-effort so SQLITE_BUSY NEVER triggers a resend.
      this.publishAuditBestEffort({
        scope,
        type: "wakeup.delivered",
        payload: {
          wakeId,
          ...(runId ? { runId } : {}),
          ownerHost,
          sessionId,
          eventType: payload.eventType,
        },
      });
      return;
    }

    // External host delivery: STRICTLY route only to matching `ownerHost` (NEVER cross-host fallback).
    // When multiple bridges for the same host are online and `sessionId` is not in any cached summary
    // (e.g. >200 sessions), probe each candidate's `/resolve-sessions` before selecting target or dead-lettering.
    const candidates = this.opts.bridges.listActiveBridgesForHost(ownerHost);
    if (candidates.length === 0) {
      this.publishAuditBestEffort({
        scope,
        type: "wakeup.owner_unresolved",
        payload: {
          wakeId,
          ...(runId ? { runId } : {}),
          ownerHost,
          sessionId,
          reason: "host_bridge_offline",
          attempts: entry.attempts,
        },
      });
      throw new OutboxDeliveryError(
        `Host bridge "${ownerHost}" is offline; wakeup parked for reconnect (never falling back to another host)`,
        {
          parkOfflineHost: ownerHost,
          postParkCheckOnline: () => this.opts.bridges.hasOnlineBridge(ownerHost),
        },
      );
    }

    const selectNextBridge = async (
      pool: readonly ActiveHostBridgeRecord[],
      triedBridges: ReadonlySet<ActiveHostBridgeRecord>,
    ): Promise<{
      bridge?: ActiveHostBridgeRecord;
      transientError: boolean;
      sawStaleDuringProbe: boolean;
    }> => {
      const remaining = pool.filter(
        (b) => !triedBridges.has(b) && this.opts.bridges.isBridgeCurrent(b),
      );
      if (remaining.length === 0) return { transientError: false, sawStaleDuringProbe: false };
      const cachedMatch = remaining.find((b) => {
        const cached = b.confirmedSessions.get(sessionId) ?? b.sessions.get(sessionId);
        return cached !== undefined && cached.archived !== true;
      });
      if (cachedMatch) {
        return { bridge: cachedMatch, transientError: false, sawStaleDuringProbe: false };
      }
      if (remaining.length === 1 && triedBridges.size === 0) {
        return { bridge: remaining[0], transientError: false, sawStaleDuringProbe: false };
      }
      let sawError = false;
      let sawStaleDuringProbe = false;
      for (const cand of remaining) {
        const probe = await this.opts.bridges.resolveSessionOnBridge(
          cand,
          sessionId,
          this.fetchImpl,
        );
        const stillCurrent = this.opts.bridges.isBridgeCurrent(cand);
        if (!stillCurrent || probe === "stale") {
          sawStaleDuringProbe = true;
          continue;
        }
        if (probe === "found") {
          return { bridge: cand, transientError: false, sawStaleDuringProbe };
        }
        if (probe === "error") {
          sawError = true;
        }
      }
      return { transientError: sawError, sawStaleDuringProbe };
    };

    const triedBridges = new Set<ActiveHostBridgeRecord>();
    let liveCandidates = candidates;
    const selectNextCurrentBridge = async (): Promise<{
      bridge?: ActiveHostBridgeRecord;
      transientError: boolean;
      sawReplacement: boolean;
    }> => {
      let transientError = false;
      let sawReplacement = false;
      for (let pass = 0; pass < 3; pass += 1) {
        liveCandidates = this.opts.bridges.listActiveBridgesForHost(ownerHost);
        const res = await selectNextBridge(liveCandidates, triedBridges);
        if (!isDeliveryStillFresh()) {
          return { transientError: false, sawReplacement: false };
        }
        if (res.bridge) {
          return { bridge: res.bridge, transientError: false, sawReplacement };
        }
        if (res.transientError) {
          transientError = true;
        }
        const refreshed = this.opts.bridges.listActiveBridgesForHost(ownerHost);
        const hasUntriedNewer = refreshed.some(
          (b) => !triedBridges.has(b) && !liveCandidates.includes(b),
        );
        if (hasUntriedNewer) {
          sawReplacement = true;
          continue;
        }
        if (res.sawStaleDuringProbe) {
          sawReplacement = true;
        }
        break;
      }
      return { transientError, sawReplacement };
    };

    const initialSelection = await selectNextCurrentBridge();
    // Re-check freshness AFTER async `/resolve-sessions` before emitting audits or posting.
    if (!isDeliveryStillFresh()) {
      return;
    }
    if (!initialSelection.bridge) {
      if (initialSelection.transientError || initialSelection.sawReplacement) {
        const detail = initialSelection.transientError
          ? `Transient failure resolving session "${sessionId}" across ${liveCandidates.length} "${ownerHost}" bridges`
          : `Host "${ownerHost}" bridge generation changed while resolving "${sessionId}"; retrying`;
        this.publishAuditBestEffort({
          scope,
          type: "wakeup.retrying",
          payload: {
            wakeId,
            ...(runId ? { runId } : {}),
            ownerHost,
            sessionId,
            attempts: entry.attempts,
            error: detail,
          },
        });
        throw new OutboxDeliveryError(detail, {
          backoffMs: Math.min(60_000, 1_000 * Math.pow(2, Math.min(6, Math.max(0, entry.attempts - 1)))),
          maxAttempts: 60,
        });
      }
      const currentlyOnline = this.opts.bridges.listActiveBridgesForHost(ownerHost);
      if (currentlyOnline.length === 0) {
        throw new OutboxDeliveryError(
          `Host bridge "${ownerHost}" went offline during session resolution; parked for reconnect`,
          {
            parkOfflineHost: ownerHost,
            postParkCheckOnline: () => this.opts.bridges.hasOnlineBridge(ownerHost),
          },
        );
      }
      this.publishAuditBestEffort({
        scope,
        type: "wakeup.target_missing",
        payload: {
          wakeId,
          ...(runId ? { runId } : {}),
          ownerHost,
          sessionId,
          status: 410,
          code: "session_not_found",
          error: `No online "${ownerHost}" bridge owns session "${sessionId}"`,
        },
      });
      throw new OutboxDeliveryError(
        `Target session "${sessionId}" not owned by any active "${ownerHost}" bridge`,
        { deadLetterReason: "session_not_found" },
      );
    }

    let bridge = initialSelection.bridge;
    const baseEventSeq = typeof payload.eventSeq === "number" ? payload.eventSeq : 0;
    const baseEventType =
      typeof payload.eventType === "string" ? payload.eventType : "workflow.notification";

    const dispatchToBridge = async (
      targetBridge: ActiveHostBridgeRecord,
      capOverride?: HostBridgeCapabilities,
    ): Promise<
      | { ok: true; deliveryMode?: string }
      | { ok: false; missing: true; status: number; errorCode: string; sourceSeq?: number; bodyText: string }
      | {
          ok: false;
          missing: false;
          shrinkRetry?: HostBridgeCapabilities;
          detail: string;
          status?: number;
        }
    > => {
      const effectiveCaps = capOverride ?? targetBridge.capabilities;
      const budgetedMessage = buildMessageForCapabilities(effectiveCaps);
      const callbackBody: WakeupCallbackPayload = buildCallbackBody(budgetedMessage);
      // JSON body `wakeId` is authoritative; omit redundant header if non-ASCII to prevent ByteString TypeError.
      const headers: Record<string, string> = {
        Authorization: `Bearer ${targetBridge.callbackToken}`,
        "Content-Type": "application/json",
      };
      if (ASCII_HEADER_VALUE_RE.test(wakeId)) {
        headers["X-Plexus-Wake-Id"] = wakeId;
      }

      let response: Response;
      try {
        response = await this.fetchImpl(targetBridge.callbackUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(callbackBody),
          signal: AbortSignal.timeout(WAKEUP_CALLBACK_TIMEOUT_MS),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          missing: false,
          detail: `Callback network failure for "${ownerHost}": ${msg}`,
        };
      }
      if (response.ok) {
        let deliveryMode: string | undefined;
        try {
          const okBody = (await response.json()) as { delivered?: unknown };
          if (typeof okBody?.delivered === "string") {
            deliveryMode = okBody.delivered;
          }
        } catch {
          // Non-JSON 2xx is valid.
        }
        return { ok: true, ...(deliveryMode ? { deliveryMode } : {}) };
      }
      let bodyText = "";
      let bodyJson: Record<string, unknown> | undefined;
      try {
        bodyText = await response.text();
        if (bodyText.trim()) {
          bodyJson = JSON.parse(bodyText) as Record<string, unknown>;
        }
      } catch {
        // Ignore non-JSON error body.
      }
      const errorCode = typeof bodyJson?.code === "string" ? bodyJson.code : "";
      const sourceSeq =
        typeof bodyJson?.sourceSeq === "number" && Number.isFinite(bodyJson.sourceSeq)
          ? Math.max(0, Math.floor(bodyJson.sourceSeq))
          : undefined;
      const isTargetMissing =
        response.status === 410 ||
        (response.status === 404 && errorCode === "session_not_found");
      if (isTargetMissing) {
        return {
          ok: false,
          missing: true,
          status: response.status,
          errorCode: errorCode || "session_not_found",
          ...(sourceSeq !== undefined ? { sourceSeq } : {}),
          bodyText,
        };
      }
      // Handle HTTP 413 reporting exact safe physical ceiling by shrinking & retrying once cleanly.
      if (response.status === 413 && !capOverride && bodyJson) {
        const maxChars =
          typeof bodyJson.maxContentChars === "number" && bodyJson.maxContentChars > 0
            ? Math.floor(bodyJson.maxContentChars)
            : typeof bodyJson.maxMessageChars === "number" && bodyJson.maxMessageChars > 0
              ? Math.floor(bodyJson.maxMessageChars)
              : undefined;
        const maxBytes =
          typeof bodyJson.maxContentBytes === "number" && bodyJson.maxContentBytes > 0
            ? Math.floor(bodyJson.maxContentBytes)
            : typeof bodyJson.maxBodyBytes === "number" && bodyJson.maxBodyBytes > 0
              ? Math.floor(bodyJson.maxBodyBytes)
              : undefined;
        if (maxChars !== undefined || maxBytes !== undefined) {
          return {
            ok: false,
            missing: false,
            status: 413,
            shrinkRetry: {
              ...(targetBridge.capabilities ?? {}),
              ...(maxChars !== undefined ? { maxMessageChars: maxChars } : {}),
              ...(maxBytes !== undefined ? { maxBodyBytes: maxBytes } : {}),
              ...(maxChars !== undefined && targetBridge.capabilities?.argvEncoding === "win32_createprocess"
                ? { maxArgvChars: maxChars }
                : {}),
              ...(maxBytes !== undefined && targetBridge.capabilities?.argvEncoding === "posix_utf8_arg"
                ? { maxArgvBytes: maxBytes }
                : {}),
            },
            detail: `Bridge reported HTTP 413 ceiling`,
          };
        }
      }
      return {
        ok: false,
        missing: false,
        status: response.status,
        detail: `Host "${ownerHost}" callback returned HTTP ${response.status}: ${bodyText.slice(0, 256)}`,
      };
    };

    let outcome:
      | { ok: true; deliveryMode?: string }
      | { ok: false; missing: true; status: number; errorCode: string; sourceSeq?: number; bodyText: string }
      | { ok: false; missing: false; status?: number; shrinkRetry?: HostBridgeCapabilities; detail: string };

    // Exhaust ALL remaining candidate bridges on 410 while re-checking BOTH delivery freshness AND
    // bridge registration-generation / mutationSeq snapshot freshness before EVERY external HTTP POST.
    let hadStaleMissing = false;
    let staleImmediateRetryBudget = 1;
    for (;;) {
      if (!isDeliveryStillFresh()) {
        return;
      }
      if (!this.opts.bridges.isBridgeCurrent(bridge)) {
        const reselected = await selectNextCurrentBridge();
        if (!isDeliveryStillFresh()) {
          return;
        }
        if (reselected.bridge) {
          bridge = reselected.bridge;
          continue;
        }
        outcome = {
          ok: false,
          missing: false,
          detail: `Selected "${ownerHost}" bridge generation changed before delivery; retrying on latest registry`,
        };
        break;
      }
      const deliverySnap = this.opts.bridges.snapshotBridge(bridge);
      triedBridges.add(bridge);
      outcome = await dispatchToBridge(bridge);
      if (!outcome.ok && !outcome.missing && outcome.shrinkRetry) {
        // Re-check freshness then immediately retry once shrunk to bridge-reported 413 ceiling.
        if (!isDeliveryStillFresh()) return;
        outcome = await dispatchToBridge(bridge, outcome.shrinkRetry);
      }
      if (outcome.ok || !outcome.missing) {
        break;
      }
      const delRes = this.opts.bridges.evictSession(
        bridge.bridgeId,
        deliverySnap,
        sessionId,
        {
          reason: "410",
          ...(outcome.sourceSeq !== undefined ? { sourceSeq: outcome.sourceSeq } : {}),
        },
      );
      if (delRes === "stale") {
        // Snapshot mutated/renewed mid-flight: NEVER dead-letter based on a stale 410!
        hadStaleMissing = true;
        const latestCached = this.opts.bridges.isBridgeCurrent(bridge)
          ? (bridge.confirmedSessions.get(sessionId) ?? bridge.sessions.get(sessionId))
          : undefined;
        if (
          latestCached &&
          latestCached.archived !== true &&
          staleImmediateRetryBudget > 0
        ) {
          staleImmediateRetryBudget -= 1;
          triedBridges.delete(bridge);
          continue;
        }
        const nextSelectionAfterStale = await selectNextCurrentBridge();
        if (!isDeliveryStillFresh()) {
          return;
        }
        if (nextSelectionAfterStale.bridge) {
          bridge = nextSelectionAfterStale.bridge;
          continue;
        }
        outcome = {
          ok: false,
          missing: false,
          detail: `Host "${ownerHost}" bridge catalog updated while delivering "${sessionId}" (stale HTTP ${outcome.status}); retrying`,
        };
        break;
      }
      const nextSelection = await selectNextCurrentBridge();
      if (!isDeliveryStillFresh()) {
        return;
      }
      if (nextSelection.bridge) {
        bridge = nextSelection.bridge;
        continue;
      }
      if (
        hadStaleMissing ||
        nextSelection.transientError ||
        nextSelection.sawReplacement ||
        this.opts.bridges.listActiveBridgesForHost(ownerHost).length === 0
      ) {
        outcome = {
          ok: false,
          missing: false,
          detail: nextSelection.transientError
            ? `Transient failure verifying sibling "${ownerHost}" bridges for "${sessionId}"`
            : `Host "${ownerHost}" bridge changed generation while verifying "${sessionId}" after 410; retrying`,
        };
      }
      break;
    }

    if (outcome.ok) {
      // External callback already succeeded (HTTP 2xx): NEVER throw on local telemetry DB busy!
      this.publishAuditBestEffort({
        scope,
        type: "wakeup.delivered",
        payload: {
          wakeId,
          ...(runId ? { runId } : {}),
          ownerHost,
          sessionId,
          eventType: baseEventType,
          ...(outcome.deliveryMode ? { deliveryMode: outcome.deliveryMode } : {}),
        },
      });
      return;
    }

    if (outcome.missing) {
      this.publishAuditBestEffort({
        scope,
        type: "wakeup.target_missing",
        payload: {
          wakeId,
          ...(runId ? { runId } : {}),
          ownerHost,
          sessionId,
          status: outcome.status,
          code: outcome.errorCode,
          error: outcome.bodyText.slice(0, 512),
        },
      });
      throw new OutboxDeliveryError(
        `Target session "${sessionId}" on host "${ownerHost}" no longer exists (HTTP ${outcome.status})`,
        { deadLetterReason: "session_not_found" },
      );
    }

    this.publishAuditBestEffort({
      scope,
      type: "wakeup.retrying",
      payload: {
        wakeId,
        ...(runId ? { runId } : {}),
        ownerHost,
        sessionId,
        ...(outcome.status !== undefined ? { status: outcome.status } : {}),
        attempts: entry.attempts,
        error: outcome.detail,
      },
    });
    throw new OutboxDeliveryError(outcome.detail, {
      backoffMs: Math.min(60_000, 1_000 * Math.pow(2, Math.min(6, Math.max(0, entry.attempts - 1)))),
      maxAttempts: 60,
    });
  }

  private resolveTargetForEnvelope(
    envelope: BusEventEnvelope,
  ): { ownerHost: OwnerHostKind; sessionId: string; runId?: string; runName?: string; metadata?: Record<string, unknown> } | undefined {
    const payload = envelope.payload ?? {};
    const interaction =
      typeof payload.interaction === "object" && payload.interaction !== null
        ? (payload.interaction as Record<string, unknown>)
        : undefined;

    const runId =
      (typeof payload.runId === "string" && payload.runId.trim()) ||
      (typeof interaction?.runId === "string" && interaction.runId.trim()) ||
      (envelope.scope.startsWith("run:") ? envelope.scope.slice(4) : undefined);

    const runRecord = runId ? this.opts.journal.getRun(runId) : undefined;
    const runName =
      (typeof payload.runName === "string" && payload.runName.trim()) ||
      runRecord?.name ||
      runId;

    if (envelope.type === "group.native_wakeup") {
      if (payload.legacyUnverifiable === true) {
        this.publishAuditBestEffort({
          scope: envelope.scope,
          type: "wakeup.legacy_skipped",
          payload: {
            eventSeq: envelope.sequence,
            reason:
              typeof payload.legacyUnverifiableReason === "string"
                ? payload.legacyUnverifiableReason
                : "legacy_member_identity_unverifiable",
          },
        });
        return undefined;
      }
      const targetConv =
        (typeof payload.targetConversationId === "string" && payload.targetConversationId.trim()) ||
        (typeof payload.nativeSessionId === "string" && payload.nativeSessionId.trim()) ||
        "";
      if (!targetConv) return undefined;
      const explicitHost =
        normalizeOwnerHostKind(typeof payload.ownerHost === "string" ? payload.ownerHost : undefined) ??
        normalizeOwnerHostKind(typeof payload.harnessId === "string" ? payload.harnessId : undefined) ??
        "antigravity";
      return {
        ownerHost: explicitHost,
        sessionId: targetConv,
        metadata: {
          ...(typeof payload.projectId === "string" ? { projectId: payload.projectId } : {}),
          ...(typeof payload.groupId === "string" ? { groupId: payload.groupId } : {}),
          harnessId: explicitHost,
          nativeSessionId: targetConv,
          ...(typeof payload.memberInstanceId === "string"
            ? { memberInstanceId: payload.memberInstanceId }
            : {}),
          ...(typeof payload.targetAlias === "string" ? { targetAlias: payload.targetAlias } : {}),
          ...(typeof payload.seq === "number" ? { seq: payload.seq, groupMessageSeq: payload.seq } : {}),
        },
      };
    }

    if (
      envelope.type === "bridge.turn_ended" ||
      envelope.type === "bridge.failed" ||
      envelope.type === "bridge.interrupted"
    ) {
      if (envelope.type === "bridge.turn_ended" && payload.reportOnTurnEnd === false) {
        return undefined;
      }
      const taskId = typeof payload.taskId === "string" ? payload.taskId.trim() : "";
      const bridgeEventSeq =
        typeof payload.bridgeEventSeq === "number" ? payload.bridgeEventSeq : 0;
      if (!taskId || bridgeEventSeq <= 0) return undefined;
      // Anti-spoofing & ownership verification: confirm persisted event + non-detached
      // top-level task ownership in SQLite so nested tasks (`parent_task_id` / `task:*`) can NEVER
      // wake foreign external sessions!
      const persistedEv = this.opts.db
        .prepare(
          `SELECT e.recipient, t.parent_task_id, t.caller, t.owner_host, t.owner_session_id, t.prior_owner_json
           FROM plexus_bridge_events e
           JOIN plexus_bridge_tasks t ON t.task_id = e.task_id
           WHERE e.task_id = ? AND e.seq = ?
           LIMIT 1`,
        )
        .get(taskId, bridgeEventSeq) as
        | {
            recipient: string;
            parent_task_id: string | null;
            caller: string;
            owner_host: string | null;
            owner_session_id: string | null;
            prior_owner_json: string | null;
          }
        | undefined;
      if (!persistedEv) return undefined;
      if (
        persistedEv.parent_task_id ||
        persistedEv.caller.startsWith("task:") ||
        persistedEv.recipient.startsWith("task:")
      ) {
        return undefined;
      }
      if (persistedEv.prior_owner_json) {
        try {
          const parsedPrior = JSON.parse(persistedEv.prior_owner_json) as { detached?: unknown };
          if (parsedPrior?.detached === true) return undefined;
        } catch {
          // Ignore malformed JSON.
        }
      }

      const ownerHost = normalizeOwnerHostKind(persistedEv.owner_host ?? undefined);
      const ownerSessionId = (persistedEv.owner_session_id ?? "").trim();
      if (!ownerHost || ownerHost === "unknown" || !ownerSessionId || ownerSessionId.startsWith("task:")) {
        return undefined;
      }
      // Only push-capable hosts (local `plexus`, Kettu/Antigravity HostBridges, or any host with an
      // active online HostBridge) should enqueue durable Outbox wakeups; pull-only CLI hosts (e.g.
      // `claude`/`codex` using `plexus wait` + `plexus inbox`) must not accumulate eternal
      // `parked_offline` rows that block GC and EventBus retention.
      const pushCapable =
        ownerHost === "plexus" ||
        ownerHost === "kettu" ||
        ownerHost === "antigravity" ||
        this.opts.bridges.hasOnlineBridge(ownerHost);
      if (!pushCapable) {
        return undefined;
      }
      return {
        ownerHost,
        sessionId: ownerSessionId,
        metadata: {
          bridgeTaskId: taskId,
          taskId,
          bridgeEventSeq,
          ...(typeof payload.dispatchTurnSeq === "number"
            ? { dispatchTurnSeq: payload.dispatchTurnSeq }
            : {}),
          ...(payload.replyDelivery === "notify_only" || payload.replyDelivery === "inline"
            ? { replyDelivery: payload.replyDelivery }
            : {}),
          ...(typeof payload.maxInlineChars === "number"
            ? { maxInlineChars: payload.maxInlineChars }
            : {}),
        },
      };
    }

    // Single-authority interaction routing: local `plexus` parent sessions are woken by
    // InteractionStore TOPIC_WAKE_PARENT, and parent Bridge tasks (`task:*`) by BridgeService.
    if (envelope.type === "interaction.raised" && interaction) {
      const iHost = normalizeOwnerHostKind(
        typeof interaction.ownerHost === "string" ? interaction.ownerHost : undefined,
      );
      const iParent =
        typeof interaction.parentSessionId === "string" ? interaction.parentSessionId.trim() : "";
      const iResponder =
        typeof interaction.responderId === "string" ? interaction.responderId.trim() : "";
      if (iHost === "plexus" || iParent.startsWith("task:") || iResponder.startsWith("task:")) {
        return undefined;
      }
    }

    // When a durable `dwf_run` record exists, its live authoritative `(ownerHost, parentSessionId)`
    // ALWAYS takes precedence over stale historical event payloads so catch-up after a hot `rebindOwner()`
    // delivers exclusively to the new lead session.
    const explicitHost =
      (runRecord?.ownerHost?.trim() || undefined) ??
      (typeof payload.ownerHost === "string" && payload.ownerHost.trim() ? payload.ownerHost.trim() : undefined) ??
      (typeof interaction?.ownerHost === "string" && interaction.ownerHost.trim()
        ? interaction.ownerHost.trim()
        : undefined);

    const explicitSession =
      (runRecord?.parentSessionId?.trim() || undefined) ??
      (typeof payload.ownerSessionId === "string" && payload.ownerSessionId.trim()
        ? payload.ownerSessionId.trim()
        : undefined) ??
      (typeof payload.parentSessionId === "string" && payload.parentSessionId.trim()
        ? payload.parentSessionId.trim()
        : undefined) ??
      (typeof interaction?.parentSessionId === "string" && interaction.parentSessionId.trim()
        ? interaction.parentSessionId.trim()
        : undefined);

    // Resolve interactionId when this wakeup corresponds to a cancellable interaction
    let interactionId: string | undefined;
    if (envelope.type === "interaction.raised" && typeof interaction?.interactionId === "string") {
      interactionId = interaction.interactionId.trim() || undefined;
    } else if (envelope.type === "workflow.escalation-raised") {
      const ev =
        typeof payload.event === "object" && payload.event !== null
          ? (payload.event as Record<string, unknown>)
          : undefined;
      const qid =
        (typeof ev?.qid === "string" ? ev.qid.trim() : "") ||
        (typeof payload.qid === "string" ? payload.qid.trim() : "");
      if (qid) interactionId = qid;
    } else if (envelope.type === "workflow.hole-reached" && runId) {
      const ev =
        typeof payload.event === "object" && payload.event !== null
          ? (payload.event as Record<string, unknown>)
          : undefined;
      const inst =
        typeof ev?.instance === "object" && ev.instance !== null
          ? (ev.instance as Record<string, unknown>)
          : undefined;
      const siteId =
        (typeof inst?.siteId === "string" ? inst.siteId.trim() : "") ||
        (typeof payload.siteId === "string" ? payload.siteId.trim() : "");
      if (siteId) interactionId = holeInteractionId(runId, siteId);
    }

    const resolved = resolveEffectiveOwnerTarget({
      explicitHost,
      parentSessionId: explicitSession,
      isPlexusSession: (sid) => Boolean(this.opts.sessions.get(sid)),
      lookupBridgeHost: (sid) => this.opts.bridges.lookupHostForSession(sid),
      fallbackLegacy: true,
    });
    if (!resolved) return undefined;

    const metadata: Record<string, unknown> = {
      ...(typeof payload.projectId === "string" ? { projectId: payload.projectId } : {}),
      ...(interactionId ? { interactionId } : {}),
    };

    return {
      ownerHost: resolved.host,
      sessionId: resolved.sessionId,
      ...(runId ? { runId } : {}),
      ...(runName ? { runName } : {}),
      ...(interactionId ? { interactionId } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
  }

  private processEnvelopeContiguously(envelope: BusEventEnvelope): boolean {
    if (!this.opts.db.isOpen) return false;
    try {
      let enqueuedNew = false;
      if (HOST_WAKEUP_EVENT_KIND_SET.has(envelope.type)) {
        const message = formatWorkflowWakeupMessage(envelope);
        if (message) {
          const target = this.resolveTargetForEnvelope(envelope) as
            | {
                ownerHost: OwnerHostKind;
                sessionId: string;
                runId?: string;
                runName?: string;
                interactionId?: string;
                metadata?: Record<string, unknown>;
              }
            | undefined;
          if (target) {
            // Skip enqueueing if the backing interaction is already resolved/cancelled.
            const backingInteraction =
              target.interactionId && this.opts.interactions
                ? this.opts.interactions.get(target.interactionId)
                : undefined;
            const interactionStillOpen =
              !backingInteraction ||
              backingInteraction.status === "pending" ||
              backingInteraction.status === "escalated";
            if (interactionStillOpen) {
              const wakeId = `wake:${envelope.sequence}:${target.ownerHost}:${target.sessionId}`;
              const dedupeKey = target.interactionId
                ? wakeDedupeKey(target.interactionId)
                : undefined;
              // Scope `dedupeCompleted: true` STRICTLY to twin escalation events (`interaction.raised`
              // for `broker_escalation` + `workflow.escalation-raised` sharing the same `qid`).
              // NEVER set `dedupeCompleted` on `workflow.hole-reached`, which legitimately re-fires on
              // user-initiated Nudge and on re-reach after cancel/resume (Item 5).
              const rawInterPayload =
                typeof envelope.payload?.interaction === "object" &&
                envelope.payload.interaction !== null
                  ? (envelope.payload.interaction as Record<string, unknown>)
                  : undefined;
              const isEscalationTwin =
                envelope.type === "workflow.escalation-raised" ||
                (envelope.type === "interaction.raised" &&
                  rawInterPayload?.sourceKind === "broker_escalation");
              const targetMeta = target.metadata ?? {};
              const res = this.opts.outbox.enqueue({
                topic: TOPIC_HOST_WAKEUP,
                laneKey: `owner:${target.ownerHost}:${target.sessionId}`,
                ...(dedupeKey
                  ? { dedupeKey, ...(isEscalationTwin ? { dedupeCompleted: true } : {}) }
                  : {}),
                ownerHost: target.ownerHost,
                ownerSessionId: target.sessionId,
                ...(target.runId ? { runId: target.runId } : {}),
                wakeId,
                sourceBusSeq: envelope.sequence,
                ...(typeof targetMeta.bridgeTaskId === "string"
                  ? { bridgeTaskId: targetMeta.bridgeTaskId }
                  : {}),
                ...(typeof targetMeta.bridgeEventSeq === "number"
                  ? { bridgeEventSeq: targetMeta.bridgeEventSeq }
                  : {}),
                ...(typeof targetMeta.groupId === "string" ? { groupId: targetMeta.groupId } : {}),
                ...(typeof targetMeta.harnessId === "string"
                  ? { groupHarnessId: targetMeta.harnessId }
                  : {}),
                ...(typeof targetMeta.nativeSessionId === "string"
                  ? { groupNativeSessionId: targetMeta.nativeSessionId }
                  : {}),
                ...(typeof targetMeta.memberInstanceId === "string"
                  ? { groupMemberInstanceId: targetMeta.memberInstanceId }
                  : {}),
                ...(typeof targetMeta.groupMessageSeq === "number"
                  ? { groupMessageSeq: targetMeta.groupMessageSeq }
                  : {}),
                payload: {
                  wakeId,
                  eventSeq: envelope.sequence,
                  eventType: envelope.type,
                  ownerHost: target.ownerHost,
                  sessionId: target.sessionId,
                  ...(target.runId ? { runId: target.runId } : {}),
                  ...(target.runName ? { runName: target.runName } : {}),
                  message,
                  ...(target.metadata ? { metadata: target.metadata } : {}),
                },
              });
              enqueuedNew = res.enqueued;
            }
          }
        }
      }
      this.opts.db.setMeta(WAKEUP_CURSOR_META_KEY, String(envelope.sequence));
      if (enqueuedNew) {
        this.opts.scheduleDrain();
      }
      return true;
    } catch (err) {
      this.opts.onLog?.("warn", "wakeup.dispatcher.enqueue_error", {
        sequence: envelope.sequence,
        type: envelope.type,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private onBusEvent(envelope: BusEventEnvelope): void {
    if (!this.opts.db.isOpen) return;
    // If an earlier event failed to enqueue, NEVER skip over it; keep cursor behind the gap and retry!
    if (this.catchUpPending) {
      this.scheduleCatchUpRetry();
      return;
    }
    let persistedCursor: number;
    try {
      persistedCursor = this.getPersistedCursor();
    } catch (err) {
      this.catchUpPending = true;
      this.opts.onLog?.("warn", "wakeup.dispatcher.cursor_read_error", {
        sequence: envelope.sequence,
        error: err instanceof Error ? err.message : String(err),
      });
      this.scheduleCatchUpRetry();
      return;
    }
    if (envelope.sequence <= persistedCursor) {
      return;
    }
    if (envelope.sequence > persistedCursor + 1) {
      // Gap detected (e.g. concurrent writes) — catch up in strict sequence order.
      this.catchUpFromCursor();
      return;
    }
    if (!this.processEnvelopeContiguously(envelope)) {
      this.catchUpPending = true;
      this.scheduleCatchUpRetry();
    }
  }
}
