import {
  normalizeOwnerHostKind,
  type BusEventEnvelope,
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
  formatWorkflowWakeupMessage,
  HOST_WAKEUP_EVENT_KIND_SET,
} from "./wakeup-formatter.js";

export const TOPIC_HOST_WAKEUP = "host.wakeup";
export const WAKEUP_CURSOR_META_KEY = "wakeup_dispatcher_cursor_seq";

const CATCHUP_PAGE_SIZE = 200;
const CATCHUP_RETRY_MS = 250;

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

    // P0-4 / P0-5: Reusable synchronous freshness check run both at entry AND immediately before
    // any local/external side-effect (after async `/resolve-sessions` probes) so cancelled or
    // re-bound wakeups NEVER POST to a stale owner session.
    const payloadInteractionId =
      typeof payload.metadata?.interactionId === "string"
        ? payload.metadata.interactionId.trim()
        : undefined;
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

    if (ownerHost === "plexus") {
      const ok = await this.opts.wakeLocalSession(sessionId, message);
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
    // (e.g. >200 sessions), probe each candidate's `/resolve-sessions` before selecting target or dead-lettering (P1-20).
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
        `Host bridge "${ownerHost}" is offline; wakeup queued for reconnect (never falling back to another host)`,
        {
          backoffMs: Math.min(60_000, 1_000 * Math.pow(2, Math.min(6, Math.max(0, entry.attempts - 1)))),
          maxAttempts: 120,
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
        const cached = b.sessions.get(sessionId);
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
    // Re-check freshness AFTER async `/resolve-sessions` before emitting audits or posting (P0-4/P0-5).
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
          `Host bridge "${ownerHost}" went offline during session resolution; retrying on reconnect`,
          {
            backoffMs: Math.min(60_000, 1_000 * Math.pow(2, Math.min(6, Math.max(0, entry.attempts - 1)))),
            maxAttempts: 120,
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
    const callbackBody: WakeupCallbackPayload = {
      wakeId,
      eventSeq: typeof payload.eventSeq === "number" ? payload.eventSeq : 0,
      eventType: typeof payload.eventType === "string" ? payload.eventType : "workflow.notification",
      ownerHost,
      sessionId,
      ...(runId ? { runId } : {}),
      ...(payload.runName ? { runName: payload.runName } : {}),
      message,
      ...(payload.metadata ? { metadata: payload.metadata } : {}),
    };

    const dispatchToBridge = async (
      targetBridge: ActiveHostBridgeRecord,
    ): Promise<
      | { ok: true }
      | { ok: false; missing: true; status: number; errorCode: string; bodyText: string }
      | { ok: false; missing: false; detail: string; status?: number }
    > => {
      let response: Response;
      try {
        response = await this.fetchImpl(targetBridge.callbackUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${targetBridge.callbackToken}`,
            "Content-Type": "application/json",
            "X-Plexus-Wake-Id": wakeId,
          },
          body: JSON.stringify(callbackBody),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          missing: false,
          detail: `Callback network failure for "${ownerHost}": ${msg}`,
        };
      }
      if (response.ok) return { ok: true };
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
      const isTargetMissing =
        response.status === 410 ||
        (response.status === 404 && errorCode === "session_not_found");
      if (isTargetMissing) {
        return {
          ok: false,
          missing: true,
          status: response.status,
          errorCode: errorCode || "session_not_found",
          bodyText,
        };
      }
      return {
        ok: false,
        missing: false,
        status: response.status,
        detail: `Host "${ownerHost}" callback returned HTTP ${response.status}: ${bodyText.slice(0, 256)}`,
      };
    };

    let outcome:
      | { ok: true }
      | { ok: false; missing: true; status: number; errorCode: string; bodyText: string }
      | { ok: false; missing: false; status?: number; detail: string };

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
      if (outcome.ok || !outcome.missing) {
        break;
      }
      const delRes = this.opts.bridges.deleteBridgeSession(
        bridge.bridgeId,
        deliverySnap,
        sessionId,
      );
      if (delRes === "stale") {
        // Snapshot mutated/renewed mid-flight: NEVER dead-letter based on a stale 410!
        hadStaleMissing = true;
        const latestCached = this.opts.bridges.isBridgeCurrent(bridge)
          ? bridge.sessions.get(sessionId)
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
          eventType: callbackBody.eventType,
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
      const targetConv =
        typeof payload.targetConversationId === "string" ? payload.targetConversationId.trim() : "";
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
        },
      };
    }

    // P0-5: When a durable `dwf_run` record exists, its live authoritative `(ownerHost, parentSessionId)`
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

    // Resolve interactionId when this wakeup corresponds to a cancellable interaction (P0-4)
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
            // Skip enqueueing if the backing interaction is already resolved/cancelled (P0-4).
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
