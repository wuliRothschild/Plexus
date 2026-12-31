import { createHash, randomUUID } from "node:crypto";
import {
  computeJsonEnvelopeOverheadBytes,
  normalizeOwnerHostKind,
  validateHostTransportBudget,
  type BridgeExternalDispatchDeliveryMode,
  type BridgeReplyDelivery,
  type BridgeTaskOrigin,
  type HostBridgeCapabilities,
  type HostBridgeEvent,
  type HostBridgeTurnOutcome,
  type OwnerHostKind,
} from "@plexus/protocol";
import type { ActiveHostBridgeRecord } from "../../daemon/host-bridge-registry.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import {
  readAntigravityTranscriptTurns,
  readKettuThreadTurns,
  type ReadExternalTranscriptResult,
} from "../../runtime/native-session-discovery.js";

export const BRIDGE_DISPATCH_MARKER_PREFIX = "\n\n<!-- plexus-dispatch:";
export const BRIDGE_DISPATCH_MARKER_SUFFIX = " -->";
export const BRIDGE_DISPATCH_ID_LEN = 16; // "dsp_" + 12 hex chars
export const BRIDGE_DISPATCH_MARKER_CHARS =
  BRIDGE_DISPATCH_MARKER_PREFIX.length +
  BRIDGE_DISPATCH_ID_LEN +
  BRIDGE_DISPATCH_MARKER_SUFFIX.length; // 23 + 16 + 4 = 43 UTF-16 code units

const ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

class AbortExternalDispatchTx extends Error {
  constructor(readonly settledBeforePreempt = false) {
    super("abort_external_dispatch_tx");
  }
}

const DEFAULT_KETTU_CAPS: HostBridgeCapabilities = {
  maxMessageChars: 100_000,
  maxBodyBytes: 262_144,
};

export interface RawExternalDispatchRow {
  dispatch_id: string;
  task_id: string;
  execution_gen: number;
  dispatch_turn_seq: number;
  host_kind: string;
  host_session_id: string;
  pre_dispatch_watermark_json: string;
  prompt_fingerprint: string;
  delivery_mode: BridgeExternalDispatchDeliveryMode;
  state: "pending_send" | "dispatched" | "settled" | "failed" | "interrupted" | "superseded" | "superseded_settled";
  settled_native_turn_id: string | null;
  send_started_at: number;
  send_deadline_at: number;
  observed_turn_ended_at: number | null;
  terminal_flush_started_at: number | null;
  transcript_superseded: number;
  turn_ended_outcome: string | null;
  turn_ended_error: string | null;
  verification_attempts: number;
  idle_observed_since: number | null;
  idle_probe_count: number;
  report_on_turn_end: number;
  reply_delivery: BridgeReplyDelivery | null;
  max_inline_chars: number | null;
  created_at: number;
  updated_at: number;
}

export interface ExternalDispatchWatermark {
  maxPos: number;
  lastTurnEndedAt: number;
}

export interface ExternalTranscriptMatchResult {
  markerFound: boolean;
  completeReplyText?: string;
  replyEntryId?: string;
  hasLaterUserC: boolean;
  laterUserCHasReply: boolean;
  hasSecondLaterUserD: boolean;
}

export interface ExternalDispatchHooks {
  /**
   * Executes inside the SAME SQLite transaction as the `plexus_bridge_external_dispatches`
   * CAS transition to `'settled'`. Returns an optional post-commit callback for
   * in-memory slot release, waiter wakeup, and queued-turn draining.
   */
  commitDispatchSettledInTx: (opts: {
    taskId: string;
    executionGen: number;
    dispatchTurnSeq: number;
    replyText: string;
    report: boolean;
    replyDelivery?: BridgeReplyDelivery;
    maxInlineChars?: number;
  }) => (() => void) | void;
  /**
   * Executes inside the SAME SQLite transaction as the `plexus_bridge_external_dispatches`
   * CAS transition to terminal failure/interrupted/superseded.
   */
  commitDispatchTerminalFailureInTx: (opts: {
    taskId: string;
    executionGen: number;
    dispatchTurnSeq: number;
    dispatchId?: string;
    status: "failed" | "interrupted";
    code: string;
    message: string;
    report: boolean;
    replyDelivery?: BridgeReplyDelivery;
    maxInlineChars?: number;
  }) => (() => void) | void;
  getTaskMeta: (taskId: string) =>
    | {
        taskId: string;
        sessionId: string;
        caller: string;
        executionGen: number;
        status: string;
        detached: boolean;
        origin: BridgeTaskOrigin;
        reportOnTurnEnd: boolean;
        replyDelivery?: BridgeReplyDelivery;
        maxInlineChars?: number;
      }
    | undefined;
}

export interface ExternalDispatchControllerOptions {
  /** Override wall-clock source for deterministic unit testing. */
  now?: () => number;
  /** Override outbound HTTP fetch implementation. */
  fetchImpl?: typeof fetch;
  /** Override read-only external transcript reader (for deterministic tests). */
  readTranscriptOverride?: (opts: {
    hostKind: OwnerHostKind;
    hostSessionId: string;
  }) => ReadExternalTranscriptResult;
  /** Flush grace window after terminal observation or 2nd idle probe (default `60_000` ms). */
  flushWindowMs?: number;
  /** Idle grace window when marker never appeared and no turn end was observed (default `15_000` ms). */
  noMarkerIdleGraceMs?: number;
  /** Maximum grace window for an in-flight `pending_send` HTTP request (default `35_000` ms). */
  sendGraceMs?: number;
  /** Fast-path `session.turnEnded` retry delays in ms (default `[0, 150, 400, 1000]`). */
  fastPathRetryDelaysMs?: readonly number[];
  /** Adaptive confirmation spacing when `idle_probe_count === 1` (default `2_000` ms). */
  confirmProbeDelayMs?: number;
  /** Base verifier polling interval in ms (default `1_000` ms). */
  basePollDelayMs?: number;
  /** External callback HTTP timeout in ms (default `30_000` ms). */
  callbackTimeoutMs?: number;
  /** Optional home dir override for transcript readers. */
  userHomeDir?: string;
  /** Optional env override for transcript readers. */
  env?: NodeJS.ProcessEnv;
  /** Optional platform override. */
  platform?: NodeJS.Platform;
}

export class ExternalDispatchCapacityError extends Error {
  readonly status = 400;
  readonly code = "prompt_exceeds_host_transport_limit";

  constructor(
    message: string,
    readonly details: {
      maxPromptChars?: number;
      maxPromptBytes?: number;
      markerChars: number;
    },
  ) {
    super(message);
    this.name = "ExternalDispatchCapacityError";
  }
}

export class ExternalDispatchMissingSessionError extends Error {
  readonly status = 404;
  readonly code = "external_session_archived_or_missing";

  constructor(message: string) {
    super(message);
    this.name = "ExternalDispatchMissingSessionError";
  }
}

export class ExternalDispatchUnavailableError extends Error {
  readonly status = 503;
  readonly code = "external_host_bridge_unavailable";

  constructor(message: string) {
    super(message);
    this.name = "ExternalDispatchUnavailableError";
  }
}

export function makeExternalDispatchId(): string {
  return `dsp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function formatExternalDispatchPrompt(prompt: string, dispatchId: string): string {
  return `${prompt}${BRIDGE_DISPATCH_MARKER_PREFIX}${dispatchId}${BRIDGE_DISPATCH_MARKER_SUFFIX}`;
}

export function extractDispatchIdFromMarker(text: string): string | undefined {
  const m = /<!--\s*plexus-dispatch:(dsp_[a-f0-9]+)\s*-->/i.exec(text);
  return m?.[1];
}

function parseWatermark(raw: string | null | undefined): ExternalDispatchWatermark {
  if (!raw) return { maxPos: 0, lastTurnEndedAt: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<ExternalDispatchWatermark>;
    return {
      maxPos: typeof parsed.maxPos === "number" && Number.isFinite(parsed.maxPos) ? parsed.maxPos : 0,
      lastTurnEndedAt:
        typeof parsed.lastTurnEndedAt === "number" && Number.isFinite(parsed.lastTurnEndedAt)
          ? parsed.lastTurnEndedAt
          : 0,
    };
  } catch {
    return { maxPos: 0, lastTurnEndedAt: 0 };
  }
}

function normalizeDeliveryMode(raw: unknown): BridgeExternalDispatchDeliveryMode {
  if (raw === "sent" || raw === "queued" || raw === "steered" || raw === "interrupted") {
    return raw;
  }
  return "unknown";
}

function buildExternalDispatchRequestBody(opts: {
  wakeId: string;
  hostKind: OwnerHostKind;
  hostSessionId: string;
  message: string;
  dispatchId: string;
  taskId: string;
  executionGen: number;
  interrupt?: boolean;
}): Record<string, unknown> {
  return {
    wakeId: opts.wakeId,
    eventSeq: 0,
    eventType: "bridge.dispatch",
    ownerHost: opts.hostKind,
    sessionId: opts.hostSessionId,
    message: opts.message,
    metadata: {
      dispatchId: opts.dispatchId,
      taskId: opts.taskId,
      executionGen: opts.executionGen,
      ...(opts.interrupt ? { interrupt: true } : {}),
    },
  };
}

function isCleanTranscriptRead(read: ReadExternalTranscriptResult): boolean {
  return read.available === true && !read.readError;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Persisted 2-state (`pending_send` | `dispatched`) external-turn correlation engine &
 * 5-step live-evidence verifier for `attached_native` Kettu and Antigravity Bridge tasks.
 */
export class ExternalDispatchController {
  private readonly nowFn: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly flushWindowMs: number;
  private readonly noMarkerIdleGraceMs: number;
  private readonly sendGraceMs: number;
  private readonly fastPathRetryDelaysMs: readonly number[];
  private readonly confirmProbeDelayMs: number;
  private readonly basePollDelayMs: number;
  private readonly callbackTimeoutMs: number;
  private readonly inFlightExternalSends = new Set<string>();
  private readonly seenHostEventIds = new Set<string>();
  private verifierTimer?: ReturnType<typeof setTimeout>;
  private verifying = false;
  private pollBackoffStep = 0;
  private disposed = false;

  constructor(
    private readonly daemon: PlexusDaemon,
    private readonly hooks: ExternalDispatchHooks,
    private readonly opts: ExternalDispatchControllerOptions = {},
  ) {
    this.nowFn = opts.now ?? (() => Date.now());
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.flushWindowMs = opts.flushWindowMs ?? 60_000;
    this.noMarkerIdleGraceMs = opts.noMarkerIdleGraceMs ?? 15_000;
    this.sendGraceMs = opts.sendGraceMs ?? 35_000;
    this.fastPathRetryDelaysMs = opts.fastPathRetryDelaysMs ?? [0, 150, 400, 1_000];
    this.confirmProbeDelayMs = opts.confirmProbeDelayMs ?? 2_000;
    this.basePollDelayMs = opts.basePollDelayMs ?? 1_000;
    this.callbackTimeoutMs = opts.callbackTimeoutMs ?? 30_000;
  }

  dispose(): void {
    this.disposed = true;
    if (this.verifierTimer) {
      clearTimeout(this.verifierTimer);
      this.verifierTimer = undefined;
    }
    this.inFlightExternalSends.clear();
  }

  private getHostDefaultCapabilities(hostKind: OwnerHostKind): HostBridgeCapabilities | undefined {
    if (hostKind === "kettu") {
      return DEFAULT_KETTU_CAPS;
    }
    if (hostKind === "antigravity") {
      const platform = this.opts.platform ?? process.platform;
      return platform === "win32"
        ? {
            argvEncoding: "win32_createprocess",
            maxArgvChars: 31_000,
            maxBodyBytes: 1024 * 1024,
          }
        : {
            argvEncoding: "posix_utf8_arg",
            maxArgvBytes: 128_000,
            maxBodyBytes: 1024 * 1024,
          };
    }
    return undefined;
  }

  /**
   * Resolves effective physical transport capabilities strictly from the session-owning bridge
   * (or the sole active bridge when unambiguous; NEVER blindly picking an unrelated bridge
   * when multiple bridges are registered for `hostKind`).
   */
  private resolveTransportCapabilities(
    hostKind: OwnerHostKind,
    hostSessionId: string,
    preferredBridge?: ActiveHostBridgeRecord,
  ): HostBridgeCapabilities | undefined {
    let ownerBridge =
      preferredBridge ?? this.daemon.bridges.getExactActiveBridgeForSession(hostKind, hostSessionId);
    if (!ownerBridge) {
      const allActive = this.daemon.bridges.listActiveBridgesForHost(hostKind);
      if (allActive.length === 1) {
        ownerBridge = allActive[0];
      }
    }
    if (ownerBridge?.capabilities) {
      return ownerBridge.capabilities;
    }
    return this.getHostDefaultCapabilities(hostKind);
  }

  private assertPayloadFitsCapabilities(
    finalOutboundText: string,
    caps: HostBridgeCapabilities,
    opts: {
      hostKind: OwnerHostKind;
      hostSessionId: string;
      dispatchId: string;
      taskId: string;
      executionGen: number;
      interrupt?: boolean;
    },
  ): void {
    const envelopeOverheadBytes = computeJsonEnvelopeOverheadBytes(
      buildExternalDispatchRequestBody({
        wakeId: `bridge-dispatch:${opts.dispatchId}`,
        hostKind: opts.hostKind,
        hostSessionId: opts.hostSessionId,
        message: "",
        dispatchId: opts.dispatchId,
        taskId: opts.taskId,
        executionGen: opts.executionGen,
        ...(opts.interrupt ? { interrupt: true } : {}),
      }),
    );

    const check = validateHostTransportBudget(finalOutboundText, caps, {
      bodyEnvelopeOverheadBytes: envelopeOverheadBytes,
    });
    if (!check.ok) {
      const maxPromptChars =
        caps.maxMessageChars !== undefined
          ? Math.max(0, caps.maxMessageChars - BRIDGE_DISPATCH_MARKER_CHARS)
          : caps.maxArgvChars !== undefined
            ? Math.max(0, caps.maxArgvChars - BRIDGE_DISPATCH_MARKER_CHARS)
            : undefined;
      const bodyMaxBytes =
        caps.maxBodyBytes !== undefined
          ? Math.max(0, caps.maxBodyBytes - envelopeOverheadBytes - BRIDGE_DISPATCH_MARKER_CHARS)
          : undefined;
      const argvMaxBytes =
        caps.maxArgvBytes !== undefined
          ? Math.max(0, caps.maxArgvBytes - BRIDGE_DISPATCH_MARKER_CHARS)
          : undefined;
      const maxPromptBytes =
        bodyMaxBytes !== undefined && argvMaxBytes !== undefined
          ? Math.min(bodyMaxBytes, argvMaxBytes)
          : (argvMaxBytes ?? bodyMaxBytes);
      throw new ExternalDispatchCapacityError(
        `Outbound prompt + ${BRIDGE_DISPATCH_MARKER_CHARS}-char dispatch marker exceeds "${opts.hostKind}" physical transport limit (${check.reason ?? "capacity_exceeded"})`,
        {
          ...(maxPromptChars !== undefined ? { maxPromptChars } : {}),
          ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
          markerChars: BRIDGE_DISPATCH_MARKER_CHARS,
        },
      );
    }
  }

  /**
   * Pre-validates outbound prompt + exact 43-char `<!-- plexus-dispatch:<id> -->` marker against
   * physical host transport limits BEFORE writing any DB row or calling the external host bridge.
   * When `preResolve: true` (before forced-live owner resolution), ONLY rejects early when EVERY
   * active candidate bridge for `hostKind` demonstrably cannot accept the payload.
   */
  validateOutboundCapacity(opts: {
    hostKind: OwnerHostKind;
    hostSessionId: string;
    prompt: string;
    dispatchId: string;
    taskId: string;
    executionGen: number;
    interrupt?: boolean;
    bridge?: ActiveHostBridgeRecord;
    preResolve?: boolean;
  }): { finalOutboundText: string; markerChars: number } {
    const finalOutboundText = formatExternalDispatchPrompt(opts.prompt, opts.dispatchId);

    if (opts.preResolve && !opts.bridge) {
      const allActive = this.daemon.bridges.listActiveBridgesForHost(opts.hostKind);
      if (allActive.length > 0) {
        const defaultCaps = this.getHostDefaultCapabilities(opts.hostKind);
        let firstErr: ExternalDispatchCapacityError | undefined;
        for (const candidate of allActive) {
          const candidateCaps = candidate.capabilities ?? defaultCaps;
          if (!candidateCaps) {
            return { finalOutboundText, markerChars: BRIDGE_DISPATCH_MARKER_CHARS };
          }
          try {
            this.assertPayloadFitsCapabilities(finalOutboundText, candidateCaps, opts);
            // At least one active candidate bridge can carry this payload; defer authoritative
            // rejection until after forced-live owner resolution identifies the actual target.
            return { finalOutboundText, markerChars: BRIDGE_DISPATCH_MARKER_CHARS };
          } catch (err) {
            if (err instanceof ExternalDispatchCapacityError) {
              if (!firstErr) firstErr = err;
            } else {
              throw err;
            }
          }
        }
        if (firstErr) throw firstErr;
      }
      const fallbackCaps = this.getHostDefaultCapabilities(opts.hostKind);
      if (fallbackCaps) {
        this.assertPayloadFitsCapabilities(finalOutboundText, fallbackCaps, opts);
      }
      return { finalOutboundText, markerChars: BRIDGE_DISPATCH_MARKER_CHARS };
    }

    const caps = this.resolveTransportCapabilities(opts.hostKind, opts.hostSessionId, opts.bridge);
    if (!caps) {
      return { finalOutboundText, markerChars: BRIDGE_DISPATCH_MARKER_CHARS };
    }
    this.assertPayloadFitsCapabilities(finalOutboundText, caps, opts);
    return { finalOutboundText, markerChars: BRIDGE_DISPATCH_MARKER_CHARS };
  }

  /**
   * Resolves the authoritative live owning bridge for `(hostKind, hostSessionId)` and validates
   * physical transport capacity against that exact bridge (used before durable queueing on busy
   * external tasks so an unrelated larger bridge can never mask a smaller target's limit).
   */
  async validateTargetCapacityLive(opts: {
    hostKind: OwnerHostKind;
    hostSessionId: string;
    prompt: string;
    dispatchId: string;
    taskId: string;
    executionGen: number;
    interrupt?: boolean;
  }): Promise<void> {
    const live = await this.daemon.bridges.resolveLiveSessionRuntime(
      opts.hostKind,
      opts.hostSessionId,
      this.fetchImpl,
    );
    if (live.status === "missing" || (live.status === "found" && live.session.archived === true)) {
      throw new ExternalDispatchMissingSessionError(
        `Target "${opts.hostKind}" session "${opts.hostSessionId}" was not found or is archived`,
      );
    }
    if (live.status === "found" && this.daemon.bridges.isBridgeCurrent(live.bridge)) {
      this.validateOutboundCapacity({ ...opts, bridge: live.bridge });
      return;
    }
    // For resolve-capable bridges, an indeterminate (`unknown`/`offline`) live probe MUST NOT fall
    // back to a stale cached owner's capacity; return retryable 503 instead!
    const allActive = this.daemon.bridges.listActiveBridgesForHost(opts.hostKind);
    const onlyLegacyNonResolving =
      allActive.length > 0 && allActive.every((b) => b.capabilities?.resolveSessions === false);
    if (onlyLegacyNonResolving && allActive.length === 1) {
      this.validateOutboundCapacity({ ...opts, bridge: allActive[0]! });
      return;
    }
    throw new ExternalDispatchUnavailableError(
      `Target "${opts.hostKind}" session "${opts.hostSessionId}" live ownership could not be verified (status=${live.status})`,
    );
  }

  private readExternalTranscript(
    hostKind: OwnerHostKind,
    hostSessionId: string,
  ): ReadExternalTranscriptResult {
    if (this.opts.readTranscriptOverride) {
      return this.opts.readTranscriptOverride({ hostKind, hostSessionId });
    }
    if (hostKind === "kettu") {
      return readKettuThreadTurns({
        sessionId: hostSessionId,
        userHomeDir: this.opts.userHomeDir,
        env: this.opts.env,
        platform: this.opts.platform,
      });
    }
    if (hostKind === "antigravity") {
      const appDataDir = this.daemon.getAntigravityRuntimeContext()?.appDataDir;
      return readAntigravityTranscriptTurns({
        sessionId: hostSessionId,
        userHomeDir: this.opts.userHomeDir,
        ...(appDataDir ? { appDataDir } : {}),
        env: this.opts.env,
      });
    }
    return { available: false, entries: [], totalUserCount: 0, maxPos: 0 };
  }

  private async capturePreDispatchWatermark(
    hostKind: OwnerHostKind,
    hostSessionId: string,
  ): Promise<{
    watermark: ExternalDispatchWatermark;
    probeStatus: "found" | "missing" | "offline" | "unknown";
    ownerBridge?: ActiveHostBridgeRecord;
  }> {
    let maxPos = 0;
    let maxTranscriptEndedAt = 0;
    try {
      const snap = this.readExternalTranscript(hostKind, hostSessionId);
      if (isCleanTranscriptRead(snap)) {
        maxPos = snap.maxPos;
        for (const entry of snap.entries) {
          if (entry.kind === "agent" && typeof entry.createdAt === "number" && entry.createdAt > maxTranscriptEndedAt) {
            maxTranscriptEndedAt = entry.createdAt;
          }
        }
      }
    } catch {
      // Fall back to 0 if transcript file/DB is not yet initialized.
    }

    let lastTurnEndedAt = maxTranscriptEndedAt;
    let ownerBridge: ActiveHostBridgeRecord | undefined;
    let probeStatus: "found" | "missing" | "offline" | "unknown" = "unknown";
    try {
      const live = await this.daemon.bridges.resolveLiveSessionRuntime(
        hostKind,
        hostSessionId,
        this.fetchImpl,
      );
      probeStatus = live.status;
      if (live.status === "found") {
        if (live.session.archived === true) {
          probeStatus = "missing";
        } else {
          ownerBridge = live.bridge;
          if (typeof live.session.lastTurnEndedAt === "number") {
            lastTurnEndedAt = Math.max(lastTurnEndedAt, live.session.lastTurnEndedAt);
          }
        }
      }
    } catch {
      probeStatus = "unknown";
    }

    return {
      watermark: { maxPos, lastTurnEndedAt },
      probeStatus,
      ...(ownerBridge ? { ownerBridge } : {}),
    };
  }

  private analyzeTranscriptForDispatch(
    transcript: ReadExternalTranscriptResult,
    dispatchId: string,
  ): ExternalTranscriptMatchResult {
    const markerToken = `<!-- plexus-dispatch:${dispatchId} -->`;
    const entries = transcript.entries;
    let markerIdx = -1;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.kind === "user" && entry.text.includes(markerToken)) {
        markerIdx = i;
        break;
      }
    }
    if (markerIdx === -1) {
      return {
        markerFound: false,
        hasLaterUserC: false,
        laterUserCHasReply: false,
        hasSecondLaterUserD: false,
      };
    }

    const agentRepliesBeforeNextUser: Array<{ text: string; id?: string }> = [];
    let laterUserCIdx = -1;
    for (let i = markerIdx + 1; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.kind === "user") {
        laterUserCIdx = i;
        break;
      }
      if (entry.kind === "agent" && entry.complete && entry.text.trim().length > 0) {
        agentRepliesBeforeNextUser.push({ text: entry.text, id: entry.id });
      }
    }

    if (agentRepliesBeforeNextUser.length > 0) {
      const combined = agentRepliesBeforeNextUser.map((r) => r.text).join("\n\n");
      const lastId = agentRepliesBeforeNextUser[agentRepliesBeforeNextUser.length - 1]?.id;
      return {
        markerFound: true,
        completeReplyText: combined,
        ...(lastId ? { replyEntryId: lastId } : {}),
        hasLaterUserC: laterUserCIdx !== -1,
        laterUserCHasReply: false,
        hasSecondLaterUserD: false,
      };
    }

    let laterUserCHasReply = false;
    let hasSecondLaterUserD = false;
    if (laterUserCIdx !== -1) {
      for (let i = laterUserCIdx + 1; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.kind === "user") {
          hasSecondLaterUserD = true;
          break;
        }
        if (entry.kind === "agent" && entry.complete && entry.text.trim().length > 0) {
          laterUserCHasReply = true;
        }
      }
    }

    return {
      markerFound: true,
      hasLaterUserC: laterUserCIdx !== -1,
      laterUserCHasReply,
      hasSecondLaterUserD,
    };
  }

  /** Marks any `superseded` dispatches whose markers now have complete replies as `superseded_settled`. */
  private reconcileSupersededDispatches(
    hostKind: OwnerHostKind,
    hostSessionId: string,
    transcript: ReadExternalTranscriptResult,
  ): void {
    if (!this.daemon.db.isOpen || !isCleanTranscriptRead(transcript)) return;
    const supersededRows = this.daemon.db
      .prepare(
        `SELECT dispatch_id FROM plexus_bridge_external_dispatches
         WHERE host_kind = ? AND host_session_id = ? AND state = 'superseded'`,
      )
      .all(hostKind, hostSessionId) as Array<{ dispatch_id: string }>;
    if (supersededRows.length === 0) return;
    const now = this.nowFn();
    for (const row of supersededRows) {
      const match = this.analyzeTranscriptForDispatch(transcript, row.dispatch_id);
      if (match.markerFound && match.completeReplyText !== undefined) {
        this.daemon.db.run(
          `UPDATE plexus_bridge_external_dispatches
           SET state = 'superseded_settled', settled_native_turn_id = ?, updated_at = ?
           WHERE dispatch_id = ? AND state = 'superseded'`,
          match.replyEntryId ?? null,
          now,
          row.dispatch_id,
        );
      }
    }
  }

  /** Resets ONLY continuous-idle streak (`idle_observed_since`, `idle_probe_count`), NEVER clearing frozen timers. */
  resetContinuousIdleStreak(dispatchId: string, now = this.nowFn()): void {
    if (!this.daemon.db.isOpen) return;
    this.daemon.db.run(
      `UPDATE plexus_bridge_external_dispatches
       SET idle_observed_since = NULL, idle_probe_count = 0, updated_at = ?
       WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched')`,
      now,
      dispatchId,
    );
  }

  /** Startup recovery: resets ONLY continuous-idle streaks while preserving frozen timers & watermarks. */
  resetIdleStreaksOnStartup(now = this.nowFn()): number {
    if (!this.daemon.db.isOpen) return 0;
    const res = this.daemon.db.run(
      `UPDATE plexus_bridge_external_dispatches
       SET idle_observed_since = NULL, idle_probe_count = 0, updated_at = ?
       WHERE state IN ('pending_send', 'dispatched')`,
      now,
    );
    const activeCount = this.countActiveDispatches();
    if (activeCount > 0) {
      this.scheduleVerifierTick(this.basePollDelayMs);
    }
    return Number(res.changes ?? 0);
  }

  /**
   * Records host-level `observed_turn_ended_at` ONLY when authoritative numeric `endedAt > watermark`.
   * NEVER uses `Date.now()` for missing `endedAt` and NEVER mutates `terminal_flush_started_at`!
   */
  recordObservedTurnEnd(
    dispatch: RawExternalDispatchRow,
    authoritativeEndedAt: number | undefined,
    outcome: HostBridgeTurnOutcome | string | undefined,
    errorText: string | undefined,
    now = this.nowFn(),
  ): boolean {
    if (!this.daemon.db.isOpen) return false;
    if (typeof authoritativeEndedAt !== "number" || !Number.isFinite(authoritativeEndedAt)) {
      return false;
    }
    const watermark = parseWatermark(dispatch.pre_dispatch_watermark_json);
    if (authoritativeEndedAt <= watermark.lastTurnEndedAt) {
      return false;
    }
    this.daemon.db.run(
      `UPDATE plexus_bridge_external_dispatches
       SET observed_turn_ended_at = MAX(COALESCE(observed_turn_ended_at, 0), ?),
           turn_ended_outcome = COALESCE(turn_ended_outcome, ?),
           turn_ended_error = COALESCE(turn_ended_error, ?),
           updated_at = ?
       WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched')`,
      authoritativeEndedAt,
      outcome ?? null,
      errorText ?? null,
      now,
      dispatch.dispatch_id,
    );
    return true;
  }

  markActiveDispatchesSuperseded(taskId: string, now = this.nowFn()): number {
    if (!this.daemon.db.isOpen) return 0;
    const res = this.daemon.db.run(
      `UPDATE plexus_bridge_external_dispatches
       SET state = 'superseded', updated_at = ?
       WHERE task_id = ? AND state IN ('pending_send', 'dispatched')`,
      now,
      taskId,
    );
    return Number(res.changes ?? 0);
  }

  countActiveDispatches(): number {
    if (!this.daemon.db.isOpen) return 0;
    const row = this.daemon.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM plexus_bridge_external_dispatches d
         JOIN plexus_bridge_tasks t ON t.task_id = d.task_id
         WHERE t.origin = 'attached_native'
           AND d.state IN ('pending_send', 'dispatched')
           AND d.execution_gen = COALESCE(t.execution_gen, 1)`,
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getActiveDispatchForTask(taskId: string): RawExternalDispatchRow | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    return this.daemon.db
      .prepare(
        `SELECT * FROM plexus_bridge_external_dispatches
         WHERE task_id = ? AND state IN ('pending_send', 'dispatched')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(taskId) as RawExternalDispatchRow | undefined;
  }

  private getDispatchRow(dispatchId: string): RawExternalDispatchRow | undefined {
    if (!this.daemon.db.isOpen) return undefined;
    return this.daemon.db
      .prepare(`SELECT * FROM plexus_bridge_external_dispatches WHERE dispatch_id = ?`)
      .get(dispatchId) as RawExternalDispatchRow | undefined;
  }

  private isTaskDispatchCurrent(
    taskId: string,
    executionGen: number,
    opts?: { allowResumingTerminalStatus?: boolean },
  ): boolean {
    if (this.disposed || !this.daemon.db.isOpen) return false;
    const meta = this.hooks.getTaskMeta(taskId);
    if (!meta) return false;
    if (meta.detached || meta.origin !== "attached_native") return false;
    if (meta.executionGen !== executionGen) return false;
    if (
      !opts?.allowResumingTerminalStatus &&
      (meta.status === "cancelled" || meta.status === "failed" || meta.status === "interrupted")
    ) {
      return false;
    }
    return true;
  }

  /**
   * Dispatches a prompt to an `attached_native` Kettu or Antigravity session:
   * 1. Pre-validates physical transport capacity (prompt + 43-char marker).
   * 2. Captures pre-dispatch watermark + verified owning bridge (`resolveLiveSessionRuntime`).
   * 3. Transactionally fences task generation/ownership before inserting `pending_send` + persisted delivery policy.
   * 4. Sends HTTP callback to the verified owning bridge (with multi-bridge 410 failover) while holding `inFlightExternalSends`.
   * 5. Promotes to `dispatched` with exact preserved `delivery_mode` and arms the 5-step verifier.
   */
  async dispatchTurn(opts: {
    taskId: string;
    hostKind: OwnerHostKind;
    hostSessionId: string;
    executionGen: number;
    /** When set, atomically supersedes active dispatches & advances `execution_gen = preemptFromGen + 1` inside the single commit transaction AFTER live validation succeeds. */
    preemptFromGen?: number;
    /** When set, atomically advances a `cancelled` task's `execution_gen = resumeCancelledFromGen + 1` inside the single commit transaction AFTER live validation succeeds. */
    resumeCancelledFromGen?: number;
    /** Exact dispatch ID expected to be active during preemption; if already settled, caller restarts admission cleanly. */
    preemptDispatchId?: string;
    dispatchTurnSeq?: number;
    /** Runs inside the atomic SQLite commit transaction AFTER watermark & capacity checks succeed. */
    commitTurnStartedInTx?: (
      committedGen: number,
      meta?: { supersededTurnSeq?: number },
    ) => number | "settled_before_preempt" | undefined;
    prompt: string;
    interrupt?: boolean;
    report: boolean;
    replyDelivery?: BridgeReplyDelivery;
    maxInlineChars?: number;
  }): Promise<{
    dispatchId: string;
    deliveryMode: BridgeExternalDispatchDeliveryMode;
    aborted?: boolean;
    settledBeforePreempt?: boolean;
  }> {
    const dispatchId = makeExternalDispatchId();
    const expectedBaseGen =
      opts.preemptFromGen ?? opts.resumeCancelledFromGen ?? opts.executionGen;
    const effectiveGen =
      opts.preemptFromGen !== undefined
        ? opts.preemptFromGen + 1
        : opts.resumeCancelledFromGen !== undefined
          ? opts.resumeCancelledFromGen + 1
          : opts.executionGen;

    // Early pre-resolve capacity gate: ONLY rejects if EVERY active candidate bridge rejects payload.
    this.validateOutboundCapacity({
      hostKind: opts.hostKind,
      hostSessionId: opts.hostSessionId,
      prompt: opts.prompt,
      dispatchId,
      taskId: opts.taskId,
      executionGen: effectiveGen,
      ...(opts.interrupt ? { interrupt: true } : {}),
      preResolve: true,
    });

    const { watermark, probeStatus, ownerBridge } = await this.capturePreDispatchWatermark(
      opts.hostKind,
      opts.hostSessionId,
    );

    // Preserve explicit `missing` / `offline` / `unknown` live-probe outcomes without blindly
    // falling back to an unrelated bridge.
    if (probeStatus === "missing") {
      throw new ExternalDispatchMissingSessionError(
        `Target "${opts.hostKind}" session "${opts.hostSessionId}" was not found on any active host bridge`,
      );
    }

    let resolvedCandidateBridge: ActiveHostBridgeRecord | undefined;
    if (probeStatus === "found" && ownerBridge && this.daemon.bridges.isBridgeCurrent(ownerBridge)) {
      resolvedCandidateBridge = ownerBridge;
    } else if (probeStatus === "unknown") {
      // Never fall back to a stale cached catalog owner when ANY active bridge is resolve-capable
      //; legacy single non-resolving bridge remains supported explicitly.
      const allActive = this.daemon.bridges.listActiveBridgesForHost(opts.hostKind);
      const onlyLegacyNonResolving =
        allActive.length > 0 && allActive.every((b) => b.capabilities?.resolveSessions === false);
      if (onlyLegacyNonResolving && allActive.length === 1) {
        resolvedCandidateBridge = allActive[0];
      }
    }

    // Re-validate capacity against the exact verified owning bridge strictly BEFORE any DB commit.
    const { finalOutboundText } = this.validateOutboundCapacity({
      hostKind: opts.hostKind,
      hostSessionId: opts.hostSessionId,
      prompt: opts.prompt,
      dispatchId,
      taskId: opts.taskId,
      executionGen: effectiveGen,
      ...(opts.interrupt ? { interrupt: true } : {}),
      ...(resolvedCandidateBridge ? { bridge: resolvedCandidateBridge } : { preResolve: true }),
    });

    // Require a verified, current, non-archived owning bridge BEFORE committing queue consumption,
    // `pending_send` insert, or preemption!
    if (!resolvedCandidateBridge || !this.daemon.bridges.isBridgeCurrent(resolvedCandidateBridge)) {
      throw new ExternalDispatchUnavailableError(
        opts.preemptFromGen !== undefined
          ? `Cannot preempt active external dispatch on "${opts.hostKind}:${opts.hostSessionId}": owning host bridge is offline or unconfirmed`
          : `Cannot dispatch to "${opts.hostKind}:${opts.hostSessionId}": owning host bridge is offline or unconfirmed`,
      );
    }

    const now = this.nowFn();
    const fingerprint = createHash("sha256").update(opts.prompt, "utf8").digest("hex");
    const sendDeadlineAt = now + this.sendGraceMs;

    // Single atomic SQLite transaction AFTER watermark & capacity validation:
    // verifies generation/ownership, verifies the superseded dispatch identity if preempting,
    // commits task running + turn seq + transcript + cursor, and inserts `pending_send`!
    let settledBeforePreempt = false;
    let inserted = false;
    try {
      this.daemon.db.transaction(() => {
        if (
          !this.isTaskDispatchCurrent(opts.taskId, expectedBaseGen, {
            allowResumingTerminalStatus: Boolean(opts.commitTurnStartedInTx),
          })
        ) {
          throw new AbortExternalDispatchTx(false);
        }
        let supersededTurnSeq: number | undefined;
        if (opts.preemptFromGen !== undefined) {
          if (opts.preemptDispatchId) {
            const stillActiveTarget = this.daemon.db
              .prepare(
                `SELECT dispatch_turn_seq FROM plexus_bridge_external_dispatches
                 WHERE dispatch_id = ? AND task_id = ? AND state IN ('pending_send', 'dispatched') LIMIT 1`,
              )
              .get(opts.preemptDispatchId, opts.taskId) as
              | { dispatch_turn_seq: number | null }
              | undefined;
            if (!stillActiveTarget) {
              throw new AbortExternalDispatchTx(true);
            }
            const seq = Number(stillActiveTarget.dispatch_turn_seq ?? 0);
            if (Number.isFinite(seq) && seq > 0) supersededTurnSeq = Math.floor(seq);
          } else {
            const activeTarget = this.getActiveDispatchForTask(opts.taskId);
            const seq = Number(activeTarget?.dispatch_turn_seq ?? 0);
            if (Number.isFinite(seq) && seq > 0) supersededTurnSeq = Math.floor(seq);
          }
          this.markActiveDispatchesSuperseded(opts.taskId, now);
          const bumpUpd = this.daemon.db.run(
            `UPDATE plexus_bridge_tasks SET execution_gen = ?, updated_at = ?
             WHERE task_id = ? AND COALESCE(execution_gen, 1) = ?`,
            effectiveGen,
            now,
            opts.taskId,
            expectedBaseGen,
          );
          if (Number(bumpUpd.changes ?? 0) !== 1) {
            throw new AbortExternalDispatchTx(false);
          }
        } else {
          const existingActive = this.daemon.db
            .prepare(
              `SELECT 1 FROM plexus_bridge_external_dispatches
               WHERE task_id = ? AND state IN ('pending_send', 'dispatched') LIMIT 1`,
            )
            .get(opts.taskId);
          if (existingActive) {
            throw new AbortExternalDispatchTx(false);
          }
          if (opts.resumeCancelledFromGen !== undefined) {
            const bumpUpd = this.daemon.db.run(
              `UPDATE plexus_bridge_tasks SET execution_gen = ?, updated_at = ?
               WHERE task_id = ? AND COALESCE(execution_gen, 1) = ? AND status = 'cancelled'`,
              effectiveGen,
              now,
              opts.taskId,
              expectedBaseGen,
            );
            if (Number(bumpUpd.changes ?? 0) !== 1) {
              throw new AbortExternalDispatchTx(false);
            }
          }
        }
        const turnSeq = opts.commitTurnStartedInTx
          ? opts.commitTurnStartedInTx(
              effectiveGen,
              supersededTurnSeq !== undefined ? { supersededTurnSeq } : undefined,
            )
          : opts.dispatchTurnSeq;
        if (turnSeq === "settled_before_preempt") {
          throw new AbortExternalDispatchTx(true);
        }
        if (turnSeq === undefined) {
          throw new AbortExternalDispatchTx(false);
        }
        this.daemon.db.run(
          `INSERT INTO plexus_bridge_external_dispatches (
            dispatch_id, task_id, execution_gen, dispatch_turn_seq, host_kind, host_session_id,
            pre_dispatch_watermark_json, prompt_fingerprint, delivery_mode, state,
            send_started_at, send_deadline_at, transcript_superseded, verification_attempts,
            idle_probe_count, report_on_turn_end, reply_delivery, max_inline_chars,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'pending_send', ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)`,
          dispatchId,
          opts.taskId,
          effectiveGen,
          turnSeq,
          opts.hostKind,
          opts.hostSessionId,
          JSON.stringify(watermark),
          fingerprint,
          now,
          sendDeadlineAt,
          opts.report ? 1 : 0,
          opts.replyDelivery ?? null,
          opts.maxInlineChars ?? null,
          now,
          now,
        );
      });
      inserted = true;
    } catch (txErr) {
      if (txErr instanceof AbortExternalDispatchTx) {
        settledBeforePreempt = txErr.settledBeforePreempt;
        inserted = false;
      } else {
        throw txErr;
      }
    }
    if (!inserted) {
      return {
        dispatchId,
        deliveryMode: "unknown",
        aborted: true,
        ...(settledBeforePreempt ? { settledBeforePreempt: true } : {}),
      };
    }

    const wakeId = `bridge-dispatch:${dispatchId}`;
    // Track tried exact bridge snapshots (`bridgeId#epoch#mutationSeq`) so BOTH a new epoch E2
    // AND a newer same-epoch `mutationSeq` confirmation on the SAME bridge are re-probed!
    const triedBridgeKeys = new Set<string>();
    let targetBridge: ActiveHostBridgeRecord | undefined =
      resolvedCandidateBridge && this.daemon.bridges.isBridgeCurrent(resolvedCandidateBridge)
        ? resolvedCandidateBridge
        : undefined;

    if (!targetBridge) {
      // Host bridge is offline or unconfirmed right now; keep row in `pending_send` so verifier handles recovery cleanly.
      this.scheduleVerifierTick(this.basePollDelayMs);
      return { dispatchId, deliveryMode: "unknown" };
    }

    this.inFlightExternalSends.add(dispatchId);
    let deliveryMode: BridgeExternalDispatchDeliveryMode = "unknown";

    try {
      while (targetBridge) {
        // Re-verify generation, ownership, and pending_send state immediately before EVERY HTTP POST.
        const preSendRow = this.getDispatchRow(dispatchId);
        if (
          !this.isTaskDispatchCurrent(opts.taskId, effectiveGen) ||
          !preSendRow ||
          preSendRow.state !== "pending_send"
        ) {
          return { dispatchId, deliveryMode: "unknown", aborted: true };
        }
        if (!this.daemon.bridges.isBridgeCurrent(targetBridge)) {
          const reResolved = await this.daemon.bridges.resolveLiveSessionRuntime(
            opts.hostKind,
            opts.hostSessionId,
            this.fetchImpl,
            { excludeBridgeKeys: triedBridgeKeys },
          );
          if (reResolved.status === "found" && reResolved.session.archived !== true) {
            targetBridge = reResolved.bridge;
            continue;
          }
          break;
        }

        // Validate capacity for this exact candidate bridge before POST.
        this.validateOutboundCapacity({
          hostKind: opts.hostKind,
          hostSessionId: opts.hostSessionId,
          prompt: opts.prompt,
          dispatchId,
          taskId: opts.taskId,
          executionGen: effectiveGen,
          ...(opts.interrupt ? { interrupt: true } : {}),
          bridge: targetBridge,
        });

        const snap = this.daemon.bridges.snapshotBridge(targetBridge);
        const bridgeSnapKey = `${targetBridge.bridgeId}#${snap.epoch}#${snap.mutationSeq}`;
        triedBridgeKeys.add(bridgeSnapKey);
        const headers: Record<string, string> = {
          Authorization: `Bearer ${targetBridge.callbackToken}`,
          "Content-Type": "application/json",
        };
        if (ASCII_HEADER_VALUE_RE.test(wakeId)) {
          headers["X-Plexus-Wake-Id"] = wakeId;
        }

        const requestBody = buildExternalDispatchRequestBody({
          wakeId,
          hostKind: opts.hostKind,
          hostSessionId: opts.hostSessionId,
          message: finalOutboundText,
          dispatchId,
          taskId: opts.taskId,
          executionGen: effectiveGen,
          ...(opts.interrupt ? { interrupt: true } : {}),
        });

        const response = await this.fetchImpl(targetBridge.callbackUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(this.callbackTimeoutMs),
        });

        const bodyText = await response.text().catch(() => "");
        let parsedBody: Record<string, unknown> | undefined;
        try {
          const raw = JSON.parse(bodyText) as unknown;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            parsedBody = raw as Record<string, unknown>;
          }
        } catch {
          parsedBody = undefined;
        }

        if (response.ok) {
          deliveryMode = normalizeDeliveryMode(parsedBody?.delivered ?? parsedBody?.deliveryMode);
          if (this.daemon.db.isOpen) {
            this.daemon.db.run(
              `UPDATE plexus_bridge_external_dispatches
               SET state = 'dispatched', delivery_mode = ?, updated_at = ?
               WHERE dispatch_id = ? AND state = 'pending_send' AND execution_gen = ?`,
              deliveryMode,
              this.nowFn(),
              dispatchId,
              effectiveGen,
            );
          }
          break;
        }

        if (
          response.status === 410 ||
          (response.status === 404 &&
            (parsedBody?.code === "session_not_found" || parsedBody?.code === "session_archived"))
        ) {
          const sourceSeq =
            typeof parsedBody?.sourceSeq === "number" && Number.isFinite(parsedBody.sourceSeq)
              ? parsedBody.sourceSeq
              : undefined;
          const evictResult = this.daemon.bridges.evictSession(
            targetBridge.bridgeId,
            snap,
            opts.hostSessionId,
            {
              reason: "410",
              ...(sourceSeq !== undefined ? { sourceSeq } : {}),
            },
          );
          // When a non-stale eviction succeeded, also mark the post-eviction snapshot key tried so
          // we do not immediately re-probe the bridge we just cleanly evicted; when `evictResult === "stale"`,
          // the bridge already moved to a newer `(epoch, mutationSeq)`, so DO NOT exclude its current
          // snapshot and let `resolveLiveSessionRuntime` freshly re-probe it!
          if (evictResult !== "stale") {
            const postEvictSnap = this.daemon.bridges.snapshotBridge(targetBridge);
            triedBridgeKeys.add(
              `${targetBridge.bridgeId}#${postEvictSnap.epoch}#${postEvictSnap.mutationSeq}`,
            );
          }
          const fallbackProbe = await this.daemon.bridges.resolveLiveSessionRuntime(
            opts.hostKind,
            opts.hostSessionId,
            this.fetchImpl,
            { excludeBridgeKeys: triedBridgeKeys },
          );
          if (fallbackProbe.status === "found" && fallbackProbe.session.archived !== true) {
            const nextKey = `${fallbackProbe.bridge.bridgeId}#${fallbackProbe.bridge.epoch}#${fallbackProbe.bridge.mutationSeq}`;
            if (!triedBridgeKeys.has(nextKey)) {
              targetBridge = fallbackProbe.bridge;
              continue;
            }
          }
          // A stale eviction cannot independently establish permanent absence: if fallback is offline
          // or unknown (or if any bridge was still excluded after stale eviction), leave `pending_send`
          // for verifier convergence.
          if (
            fallbackProbe.status === "unknown" ||
            (evictResult === "stale" && fallbackProbe.status === "offline")
          ) {
            break;
          }
          const row = this.getDispatchRow(dispatchId);
          if (row && (row.state === "pending_send" || row.state === "dispatched")) {
            this.settleTerminalFailure(
              row,
              "failed",
              "external_session_archived_or_missing",
              `Target "${opts.hostKind}" session "${opts.hostSessionId}" no longer exists or is archived (HTTP ${response.status})`,
            );
          }
          break;
        }

        if (response.status === 413) {
          const row = this.getDispatchRow(dispatchId);
          if (row && (row.state === "pending_send" || row.state === "dispatched")) {
            this.settleTerminalFailure(
              row,
              "failed",
              "prompt_exceeds_host_transport_limit",
              `Host "${opts.hostKind}" rejected outbound prompt with HTTP 413 payload_too_large`,
            );
          }
          break;
        }
        // On 5xx / timeout / network failure, leave row in `pending_send` so 5-step verifier
        // checks transcript & live runtime state cleanly after `send_deadline_at`.
        break;
      }
    } catch (err) {
      if (err instanceof ExternalDispatchCapacityError) {
        // Capacity error on newly resolved bridge: mark dispatch failed cleanly and rethrow!
        const row = this.getDispatchRow(dispatchId);
        if (row && row.state === "pending_send") {
          this.settleTerminalFailure(row, "failed", err.code, err.message);
        }
        throw err;
      }
      // Leave row in `pending_send` for safe live-evidence verification!
    } finally {
      this.inFlightExternalSends.delete(dispatchId);
      if (!this.disposed && this.countActiveDispatches() > 0) {
        this.pollBackoffStep = 0;
        this.scheduleVerifierTick(this.basePollDelayMs);
      }
    }

    return { dispatchId, deliveryMode };
  }

  /**
   * Inbound host bridge event fast-path (`POST /api/host/bridges/:id/events`).
   * Verifies owning bridge identity (when provided), deduplicates by `eventId`, reconciles
   * `superseded` history, attempts bounded fast-path transcript reads (`0 -> 150ms -> 400ms -> 1000ms`),
   * and updates ONLY `observed_turn_ended_at` when authoritative numeric `lastTurnEndedAt` is present.
   */
  async handleHostBridgeEvent(ev: HostBridgeEvent, ctx?: { bridgeId?: string }): Promise<void> {
    if (this.disposed || !this.daemon.db.isOpen) return;
    if (ev.type !== "session.turnEnded") return;
    const hostKind = normalizeOwnerHostKind(ev.hostKind);
    const hostSessionId = ev.hostSessionId.trim();
    if (!hostKind || !hostSessionId) return;
    // Reject foreign-bridge events before deduplication or dispatch mutation.
    if (ctx?.bridgeId && !this.daemon.bridges.isBridgeAuthorizedForSession(ctx.bridgeId, hostSessionId)) {
      return;
    }
    if (ev.eventId) {
      if (this.seenHostEventIds.has(ev.eventId)) return;
      this.seenHostEventIds.add(ev.eventId);
      if (this.seenHostEventIds.size > 2048) {
        const oldest = this.seenHostEventIds.values().next().value;
        if (oldest !== undefined) this.seenHostEventIds.delete(oldest);
      }
    }

    // 1. Reconcile any superseded dispatches first so old turns can never misattribute to newer turns.
    try {
      const initialRead = this.readExternalTranscript(hostKind, hostSessionId);
      if (isCleanTranscriptRead(initialRead)) {
        this.reconcileSupersededDispatches(hostKind, hostSessionId, initialRead);
      }
    } catch {
      // Non-fatal on initial probe.
    }

    // 2. Locate active dispatch matching (hostKind, hostSessionId) and current execution_gen.
    const activeRow = this.daemon.db
      .prepare(
        `SELECT d.*
         FROM plexus_bridge_external_dispatches d
         JOIN plexus_bridge_tasks t ON t.task_id = d.task_id
         WHERE d.host_kind = ?
           AND d.host_session_id = ?
           AND d.state IN ('pending_send', 'dispatched')
           AND d.execution_gen = COALESCE(t.execution_gen, 1)
         ORDER BY d.created_at DESC
         LIMIT 1`,
      )
      .get(hostKind, hostSessionId) as RawExternalDispatchRow | undefined;
    if (!activeRow) return;

    // 3. Fast-path bounded transcript retries (`0 -> 150ms -> 400ms -> 1000ms`).
    for (const delayMs of this.fastPathRetryDelaysMs) {
      if (delayMs > 0) await sleep(delayMs);
      if (this.disposed || !this.daemon.db.isOpen) return;
      const fresh = this.getDispatchRow(activeRow.dispatch_id);
      if (!fresh || (fresh.state !== "pending_send" && fresh.state !== "dispatched")) {
        return;
      }
      if (!this.isTaskDispatchCurrent(fresh.task_id, fresh.execution_gen)) {
        return;
      }
      try {
        const readRes = this.readExternalTranscript(hostKind, hostSessionId);
        if (!isCleanTranscriptRead(readRes)) continue;
        this.reconcileSupersededDispatches(hostKind, hostSessionId, readRes);
        const match = this.analyzeTranscriptForDispatch(readRes, fresh.dispatch_id);
        if (match.markerFound && match.completeReplyText !== undefined) {
          this.settleWithReply(fresh, match.completeReplyText, match.replyEntryId);
          return;
        }
      } catch {
        // Retry on next delay.
      }
    }

    // 4. Still not flushed after fast retries: record authoritative numeric endedAt ONLY (NEVER `now`!).
    const latest = this.getDispatchRow(activeRow.dispatch_id);
    if (latest && (latest.state === "pending_send" || latest.state === "dispatched")) {
      const authoritativeEndedAt = ev.session?.lastTurn?.endedAt;
      if (typeof authoritativeEndedAt === "number") {
        this.recordObservedTurnEnd(
          latest,
          authoritativeEndedAt,
          ev.outcome,
          ev.error,
          this.nowFn(),
        );
      }
      this.scheduleVerifierTick(this.basePollDelayMs);
    }
  }

  private settleWithReply(
    row: RawExternalDispatchRow,
    replyText: string,
    replyEntryId?: string,
  ): boolean {
    if (!this.daemon.db.isOpen) return false;
    const now = this.nowFn();
    const persistedReport =
      row.report_on_turn_end !== null && row.report_on_turn_end !== undefined
        ? Number(row.report_on_turn_end) !== 0
        : (this.hooks.getTaskMeta(row.task_id)?.reportOnTurnEnd ?? true);
    const persistedReplyDelivery = row.reply_delivery ?? undefined;
    const persistedMaxInlineChars =
      typeof row.max_inline_chars === "number" ? row.max_inline_chars : undefined;

    let postCommit: (() => void) | undefined = undefined;
    const committed = this.daemon.db.transaction(() => {
      const upd = this.daemon.db.run(
        `UPDATE plexus_bridge_external_dispatches
         SET state = 'settled', settled_native_turn_id = ?, updated_at = ?
         WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched') AND execution_gen = ?`,
        replyEntryId ?? null,
        now,
        row.dispatch_id,
        row.execution_gen,
      );
      if (Number(upd.changes ?? 0) !== 1) return false;
      postCommit = this.hooks.commitDispatchSettledInTx({
        taskId: row.task_id,
        executionGen: row.execution_gen,
        dispatchTurnSeq: row.dispatch_turn_seq,
        replyText,
        report: persistedReport,
        ...(persistedReplyDelivery ? { replyDelivery: persistedReplyDelivery } : {}),
        ...(persistedMaxInlineChars !== undefined ? { maxInlineChars: persistedMaxInlineChars } : {}),
      }) ?? undefined;
      return true;
    });
    if (committed && typeof postCommit === "function") {
      (postCommit as () => void)();
    }
    return committed;
  }

  private settleTerminalFailure(
    row: RawExternalDispatchRow,
    status: "failed" | "interrupted",
    code: string,
    message: string,
    nextDispatchState: "failed" | "interrupted" | "superseded" = status,
  ): boolean {
    if (!this.daemon.db.isOpen) return false;
    const now = this.nowFn();
    const persistedReport =
      row.report_on_turn_end !== null && row.report_on_turn_end !== undefined
        ? Number(row.report_on_turn_end) !== 0
        : (this.hooks.getTaskMeta(row.task_id)?.reportOnTurnEnd ?? true);
    const persistedReplyDelivery = row.reply_delivery ?? undefined;
    const persistedMaxInlineChars =
      typeof row.max_inline_chars === "number" ? row.max_inline_chars : undefined;

    let postCommit: (() => void) | undefined = undefined;
    const committed = this.daemon.db.transaction(() => {
      const upd = this.daemon.db.run(
        `UPDATE plexus_bridge_external_dispatches
         SET state = ?, turn_ended_error = COALESCE(turn_ended_error, ?), updated_at = ?
         WHERE dispatch_id = ? AND state = ? AND execution_gen = ?`,
        nextDispatchState,
        `${code}: ${message}`,
        now,
        row.dispatch_id,
        row.state,
        row.execution_gen,
      );
      if (Number(upd.changes ?? 0) !== 1) return false;
      postCommit = this.hooks.commitDispatchTerminalFailureInTx({
        taskId: row.task_id,
        executionGen: row.execution_gen,
        dispatchTurnSeq: row.dispatch_turn_seq,
        dispatchId: row.dispatch_id,
        status,
        code,
        message,
        report: persistedReport,
        ...(persistedReplyDelivery ? { replyDelivery: persistedReplyDelivery } : {}),
        ...(persistedMaxInlineChars !== undefined ? { maxInlineChars: persistedMaxInlineChars } : {}),
      }) ?? undefined;
      return true;
    });
    if (committed && typeof postCommit === "function") {
      (postCommit as () => void)();
    }
    return committed;
  }

  private classifyMarkerPresentTerminalExit(row: RawExternalDispatchRow): {
    status: "failed" | "interrupted";
    code: string;
    message: string;
  } {
    const outcome = row.turn_ended_outcome;
    if (outcome === "cancelled") {
      return {
        status: "interrupted",
        code: "external_turn_aborted_offline",
        message: `External "${row.host_kind}" session aborted or cancelled before writing a reply`,
      };
    }
    if (
      outcome === "failed" ||
      outcome === "error" ||
      outcome === "limit" ||
      outcome === "refusal"
    ) {
      return {
        status: "failed",
        code: "external_turn_failed_offline",
        message:
          row.turn_ended_error?.trim() ||
          `External "${row.host_kind}" turn ended with outcome "${outcome}" without a final reply`,
      };
    }
    if (row.transcript_superseded === 1) {
      return {
        status: "interrupted",
        code: "external_turn_superseded_without_reply",
        message: `External "${row.host_kind}" turn was superseded by subsequent user turns without writing a reply`,
      };
    }
    return {
      status: "failed",
      code: "external_transcript_flush_timeout",
      message: `External "${row.host_kind}" turn finished without flushing a final reply within ${Math.round(this.flushWindowMs / 1000)}s`,
    };
  }

  /**
   * Executes ONE full verification pass over all active (`pending_send` | `dispatched`) external dispatches
   * implementing the exact 5-step monotonic live-evidence decision tree.
   */
  async runVerificationPassOnce(): Promise<number> {
    if (this.disposed || !this.daemon.db.isOpen || this.verifying) return 0;
    this.verifying = true;
    let processed = 0;
    try {
      const rows = this.daemon.db
        .prepare(
          `SELECT * FROM plexus_bridge_external_dispatches
           WHERE state IN ('pending_send', 'dispatched')
           ORDER BY created_at ASC`,
        )
        .all() as unknown as RawExternalDispatchRow[];

      for (const initialRow of rows) {
        if (this.disposed || !this.daemon.db.isOpen) break;
        processed += 1;
        await this.verifySingleDispatch(initialRow.dispatch_id);
      }
    } finally {
      this.verifying = false;
      this.scheduleNextVerifierTickFromState();
    }
    return processed;
  }

  private async verifySingleDispatch(dispatchId: string): Promise<void> {
    const row = this.getDispatchRow(dispatchId);
    if (!row || (row.state !== "pending_send" && row.state !== "dispatched")) return;

    const taskMeta = this.hooks.getTaskMeta(row.task_id);
    if (!taskMeta || taskMeta.executionGen !== row.execution_gen) {
      this.daemon.db.run(
        `UPDATE plexus_bridge_external_dispatches SET state = 'superseded', updated_at = ?
         WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched')`,
        this.nowFn(),
        dispatchId,
      );
      return;
    }

    const hostKind = normalizeOwnerHostKind(row.host_kind);
    if (!hostKind) return;
    const hostSessionId = row.host_session_id;
    const now = this.nowFn();

    // ---- Step 1: Clean Transcript Read (MUST require `available === true &&!readError`) ----
    let transcript: ReadExternalTranscriptResult;
    try {
      transcript = this.readExternalTranscript(hostKind, hostSessionId);
      if (!isCleanTranscriptRead(transcript)) {
        this.resetContinuousIdleStreak(dispatchId, now);
        return;
      }
    } catch {
      this.resetContinuousIdleStreak(dispatchId, now);
      return;
    }

    this.reconcileSupersededDispatches(hostKind, hostSessionId, transcript);
    const match = this.analyzeTranscriptForDispatch(transcript, dispatchId);

    // ---- Step 2: Complete Matched Reply Wins Immediately ----
    if (match.markerFound && match.completeReplyText !== undefined) {
      this.settleWithReply(row, match.completeReplyText, match.replyEntryId);
      return;
    }

    // ---- Step 3: Structural Transcript Supersession (Marker-Present Only) + Forced-Live Host Probe ----
    let currentRow = row;
    if (match.markerFound && match.hasLaterUserC) {
      if (match.laterUserCHasReply || match.hasSecondLaterUserD) {
        if (currentRow.transcript_superseded !== 1 || currentRow.terminal_flush_started_at === null) {
          this.daemon.db.run(
            `UPDATE plexus_bridge_external_dispatches
             SET terminal_flush_started_at = COALESCE(terminal_flush_started_at, ?),
                 transcript_superseded = 1,
                 state = CASE WHEN state = 'pending_send' THEN 'dispatched' ELSE state END,
                 updated_at = ?
             WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched') AND execution_gen = ?`,
            now,
            now,
            dispatchId,
            currentRow.execution_gen,
          );
          currentRow = this.getDispatchRow(dispatchId) ?? currentRow;
        }
      }
      if (
        currentRow.transcript_superseded === 1 &&
        currentRow.terminal_flush_started_at !== null &&
        now - currentRow.terminal_flush_started_at >= this.flushWindowMs
      ) {
        // Final clean transcript re-read before terminating
        try {
          const finalRead = this.readExternalTranscript(hostKind, hostSessionId);
          if (!isCleanTranscriptRead(finalRead)) {
            this.resetContinuousIdleStreak(dispatchId, now);
            return;
          }
          const finalMatch = this.analyzeTranscriptForDispatch(finalRead, dispatchId);
          if (finalMatch.markerFound && finalMatch.completeReplyText !== undefined) {
            this.settleWithReply(currentRow, finalMatch.completeReplyText, finalMatch.replyEntryId);
            return;
          }
        } catch {
          this.resetContinuousIdleStreak(dispatchId, now);
          return;
        }
        const exitInfo = this.classifyMarkerPresentTerminalExit(currentRow);
        this.settleTerminalFailure(currentRow, exitInfo.status, exitInfo.code, exitInfo.message);
        return;
      }
    }

    const live = await this.daemon.bridges.resolveLiveSessionRuntime(
      hostKind,
      hostSessionId,
      this.fetchImpl,
    );
    if (this.disposed || !this.daemon.db.isOpen) return;
    currentRow = this.getDispatchRow(dispatchId) ?? currentRow;
    if (currentRow.state !== "pending_send" && currentRow.state !== "dispatched") return;

    const afterProbeNow = this.nowFn();
    if (live.status === "offline" || live.status === "unknown") {
      this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
      return;
    }

    // ---- Step 4: Shared Missing / Archived Terminal Exit (BOTH Marker-Present & Marker-Absent) ----
    if (live.status !== "found" || live.session.archived === true) {
      try {
        const finalRead = this.readExternalTranscript(hostKind, hostSessionId);
        if (!isCleanTranscriptRead(finalRead)) {
          this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
          return;
        }
        const finalMatch = this.analyzeTranscriptForDispatch(finalRead, dispatchId);
        if (finalMatch.markerFound && finalMatch.completeReplyText !== undefined) {
          this.settleWithReply(currentRow, finalMatch.completeReplyText, finalMatch.replyEntryId);
          return;
        }
      } catch {
        this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
        return;
      }
      this.settleTerminalFailure(
        currentRow,
        "failed",
        "external_session_archived_or_missing",
        `External "${hostKind}" session "${hostSessionId}" is archived or no longer exists`,
        "superseded",
      );
      return;
    }

    // ---- Step 5: Live Idle Gate + Frozen-Once Flush Convergence ----
    const liveSession = live.session;
    const isKettuMarkerAbsent = hostKind === "kettu" && !match.markerFound;
    const isProvenIdleAndUnheld = isKettuMarkerAbsent
      ? liveSession.runtimeState === "idle" &&
        (liveSession.queueState === "empty" ||
          (liveSession.queueState === "has_items" && liveSession.ownQueuedCount === 0))
      : liveSession.runtimeState === "idle";

    if (!isProvenIdleAndUnheld) {
      // Preserves any already-frozen `terminal_flush_started_at` & `transcript_superseded`!
      this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
      return;
    }

    // Record authoritative `lastTurnEndedAt` watermark if newer than pre-dispatch watermark.
    if (typeof liveSession.lastTurnEndedAt === "number") {
      this.recordObservedTurnEnd(
        currentRow,
        liveSession.lastTurnEndedAt,
        liveSession.lastTurnOutcome,
        undefined,
        afterProbeNow,
      );
      currentRow = this.getDispatchRow(dispatchId) ?? currentRow;
    }

    // If marker present & followed by any later user turn C while proven idle, freeze supersession ONCE.
    if (match.markerFound && match.hasLaterUserC) {
      this.daemon.db.run(
        `UPDATE plexus_bridge_external_dispatches
         SET terminal_flush_started_at = COALESCE(terminal_flush_started_at, ?),
             transcript_superseded = 1,
             updated_at = ?
         WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched') AND execution_gen = ?`,
        afterProbeNow,
        afterProbeNow,
        dispatchId,
        currentRow.execution_gen,
      );
      currentRow = this.getDispatchRow(dispatchId) ?? currentRow;
    }

    // In-Flight Send Guard: never prematurely kill a `pending_send` while HTTP request is live or before `send_deadline_at`.
    if (
      currentRow.state === "pending_send" &&
      !match.markerFound &&
      (this.inFlightExternalSends.has(dispatchId) || afterProbeNow < currentRow.send_deadline_at)
    ) {
      this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
      return;
    }

    // Advance continuous-idle streak; freeze `terminal_flush_started_at` strictly ONCE on 2nd consecutive clean idle probe.
    const nextIdleSince = currentRow.idle_observed_since ?? afterProbeNow;
    const nextIdleCount = (currentRow.idle_probe_count ?? 0) + 1;
    const frozenFlushCandidate = nextIdleCount >= 2 ? nextIdleSince : null;
    const promoteState = match.markerFound && currentRow.state === "pending_send";

    this.daemon.db.run(
      `UPDATE plexus_bridge_external_dispatches
       SET state = CASE WHEN ? = 1 AND state = 'pending_send' THEN 'dispatched' ELSE state END,
           idle_observed_since = ?,
           idle_probe_count = ?,
           terminal_flush_started_at = CASE
             WHEN ? IS NOT NULL THEN COALESCE(terminal_flush_started_at, ?)
             ELSE terminal_flush_started_at
           END,
           verification_attempts = verification_attempts + 1,
           updated_at = ?
       WHERE dispatch_id = ? AND state IN ('pending_send', 'dispatched') AND execution_gen = ?`,
      promoteState ? 1 : 0,
      nextIdleSince,
      nextIdleCount,
      frozenFlushCandidate,
      frozenFlushCandidate,
      afterProbeNow,
      dispatchId,
      currentRow.execution_gen,
    );

    currentRow = this.getDispatchRow(dispatchId) ?? currentRow;
    const frozenStart = currentRow.terminal_flush_started_at;
    if (nextIdleCount < 2 || frozenStart === null) {
      return;
    }

    // Case 5A: Marker Present WITHOUT Complete Reply
    if (match.markerFound) {
      if (afterProbeNow - frozenStart < this.flushWindowMs) {
        return;
      }
      try {
        const finalRead = this.readExternalTranscript(hostKind, hostSessionId);
        if (!isCleanTranscriptRead(finalRead)) {
          this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
          return;
        }
        const finalMatch = this.analyzeTranscriptForDispatch(finalRead, dispatchId);
        if (finalMatch.markerFound && finalMatch.completeReplyText !== undefined) {
          this.settleWithReply(currentRow, finalMatch.completeReplyText, finalMatch.replyEntryId);
          return;
        }
      } catch {
        this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
        return;
      }
      const exitInfo = this.classifyMarkerPresentTerminalExit(currentRow);
      this.settleTerminalFailure(currentRow, exitInfo.status, exitInfo.code, exitInfo.message);
      return;
    }

    // Case 5B: Marker Absent (`pending_send` or `dispatched`)
    const hasObservedTurnEnd = currentRow.observed_turn_ended_at !== null;
    const waitSatisfied = hasObservedTurnEnd
      ? afterProbeNow - frozenStart >= this.flushWindowMs
      : afterProbeNow - nextIdleSince >= this.noMarkerIdleGraceMs;
    if (!waitSatisfied) {
      return;
    }

    // Final clean transcript re-read confirming zero marker before terminating.
    try {
      const finalRead = this.readExternalTranscript(hostKind, hostSessionId);
      if (!isCleanTranscriptRead(finalRead)) {
        this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
        return;
      }
      const finalMatch = this.analyzeTranscriptForDispatch(finalRead, dispatchId);
      if (finalMatch.markerFound) {
        if (finalMatch.completeReplyText !== undefined) {
          this.settleWithReply(currentRow, finalMatch.completeReplyText, finalMatch.replyEntryId);
        } else if (currentRow.state === "pending_send") {
          this.daemon.db.run(
            `UPDATE plexus_bridge_external_dispatches SET state = 'dispatched', updated_at = ?
             WHERE dispatch_id = ? AND state = 'pending_send' AND execution_gen = ?`,
            afterProbeNow,
            dispatchId,
            currentRow.execution_gen,
          );
        }
        return;
      }
    } catch {
      this.resetContinuousIdleStreak(dispatchId, afterProbeNow);
      return;
    }

    if (currentRow.state === "pending_send") {
      this.settleTerminalFailure(
        currentRow,
        "interrupted",
        "external_dispatch_ack_lost",
        `External "${hostKind}" dispatch was not acknowledged and did not appear in transcript`,
      );
      return;
    }
    if (
      (currentRow.delivery_mode === "sent" || currentRow.delivery_mode === "steered") &&
      hasObservedTurnEnd
    ) {
      this.settleTerminalFailure(
        currentRow,
        "failed",
        "external_transcript_flush_timeout",
        `External "${hostKind}" dispatch reported delivery="${currentRow.delivery_mode}" and turn end, but no marker/reply flushed within ${Math.round(this.flushWindowMs / 1000)}s`,
      );
      return;
    }
    this.settleTerminalFailure(
      currentRow,
      "interrupted",
      "external_queued_dispatch_not_executed",
      `External "${hostKind}" queued dispatch was evicted or never executed before session returned idle`,
    );
  }

  private scheduleNextVerifierTickFromState(): void {
    if (this.disposed || !this.daemon.db.isOpen) return;
    const activeRows = this.daemon.db
      .prepare(
        `SELECT idle_probe_count
         FROM plexus_bridge_external_dispatches d
         JOIN plexus_bridge_tasks t ON t.task_id = d.task_id
         WHERE t.origin = 'attached_native'
           AND d.state IN ('pending_send', 'dispatched')
           AND d.execution_gen = COALESCE(t.execution_gen, 1)`,
      )
      .all() as Array<{ idle_probe_count: number }>;
    if (activeRows.length === 0) {
      this.pollBackoffStep = 0;
      if (this.verifierTimer) {
        clearTimeout(this.verifierTimer);
        this.verifierTimer = undefined;
      }
      return;
    }
    const awaitingSecondIdleProbe = activeRows.some((r) => Number(r.idle_probe_count) === 1);
    if (awaitingSecondIdleProbe) {
      this.pollBackoffStep = 0;
      this.scheduleVerifierTick(this.confirmProbeDelayMs);
      return;
    }
    const schedule = [
      this.basePollDelayMs,
      Math.max(this.basePollDelayMs, 2_000),
      Math.max(this.basePollDelayMs, 5_000),
      Math.max(this.basePollDelayMs, 10_000),
    ];
    const delay = schedule[Math.min(this.pollBackoffStep, schedule.length - 1)]!;
    this.pollBackoffStep = Math.min(this.pollBackoffStep + 1, schedule.length - 1);
    this.scheduleVerifierTick(delay);
  }

  scheduleVerifierTick(delayMs: number): void {
    if (this.disposed) return;
    if (this.verifierTimer) clearTimeout(this.verifierTimer);
    this.verifierTimer = setTimeout(() => {
      this.verifierTimer = undefined;
      void this.runVerificationPassOnce().catch(() => {});
    }, Math.max(10, delayMs));
    this.verifierTimer.unref?.();
  }
}
