import { resolve } from "node:path";
import {
  deriveBridgeSiblingUrl,
  HostBridgeHeartbeatSchema,
  HostBridgeRegistrationSchema,
  HostBridgeResolveSessionResultSchema,
  HostBridgeResolveSessionsResponseSchema,
  HostBridgeSessionsUpdateSchema,
  HostSessionDescriptorSchema,
  isLoopbackCallbackUrl,
  normalizeOwnerHostKind,
  type HostBridgeCapabilities,
  type HostBridgeRegistration,
  type HostBridgeResolveSessionResult,
  type HostBridgeSummary,
  type HostSessionDescriptor,
  type NativeHarnessSessionSummary,
  type OwnerHostKind,
  type SessionRecord,
} from "@plexus/protocol";
import type { Clock } from "../kernel/clock.js";
import { systemClock } from "../kernel/clock.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const DEFAULT_LEASE_TTL_MS = 180_000;
const KETTU_DEFAULT_HEARTBEAT_MS = 300_000;
const KETTU_MIN_LEASE_TTL_MS = 720_000;

export type HealthProbeResult = "alive" | "dead" | "transient";

export interface BridgeSnapshot {
  readonly ref: ActiveHostBridgeRecord;
  readonly epoch: number;
  readonly mutationSeq: number;
}

export interface BridgeSessionEviction {
  catalogVersion: number;
  evictedAtMs: number;
  reason: "410" | "archived";
  sourceSeq?: number;
  requiresResolveToClear: boolean;
}

interface StagedCatalogBatch {
  epoch: number;
  replace: boolean;
  startCatalogVersion: number;
  baseCatalogVersion?: number;
  sourceSeq?: number;
  sessions: Map<string, HostSessionDescriptor>;
  startedAt: number;
}

export interface ActiveHostBridgeRecord {
  bridgeId: string;
  hostKind: OwnerHostKind;
  callbackUrl: string;
  healthUrl: string;
  resolveSessionsUrl: string;
  /** Secret kept strictly in memory — NEVER serialized to SQLite, logs, or HTTP GET responses. */
  callbackToken: string;
  pid?: number;
  version?: string;
  heartbeatIntervalMs: number;
  leaseTtlMs: number;
  epoch: number;
  /** Monotonic per-record mutation counter incremented on every registration, heartbeat, or catalog change. */
  mutationSeq: number;
  /** Monotonic catalog version incremented on every session catalog change or eviction. */
  catalogVersion: number;
  capabilities?: HostBridgeCapabilities;
  sessions: Map<string, HostSessionDescriptor>;
  /** On-demand confirmed sessions surviving bulk catalog refreshes until explicitly evicted/archived. */
  confirmedSessions: Map<string, HostSessionDescriptor>;
  /** Eviction tombstones fencing stale in-flight catalog batches and out-of-order lifecycle pushes. */
  evictions: Map<string, BridgeSessionEviction>;
  /** Per-session monotonic sourceSeq high-water mark for this bridge epoch. */
  lastSessionSourceSeq: Map<string, number>;
  /** In-progress multi-batch staged catalog syncs keyed by `syncBatchId`. */
  stagedBatches: Map<string, StagedCatalogBatch>;
  registeredAt: number;
  lastHeartbeatAt: number;
  expiresAt: number;
}

export interface HostBridgeRegistryOptions {
  clock?: Clock;
  probeHealth?: (healthUrl: string, callbackToken: string) => Promise<boolean | HealthProbeResult>;
  isPidAlive?: (pid: number) => boolean;
  onChange?: (reason: string, hostKind?: OwnerHostKind) => void;
}

export function isLocalPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return false;
    // EPERM (process exists, owned by another privilege level) or other OS errors -> treat as alive.
    return true;
  }
}

async function defaultProbeHealth(
  healthUrl: string,
  callbackToken: string,
): Promise<HealthProbeResult> {
  try {
    const res = await fetch(healthUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${callbackToken}` },
      signal: AbortSignal.timeout(2_500),
    });
    if (res.ok) return "alive";
    if (res.status === 404 || res.status === 410) return "dead";
    return "transient";
  } catch (err) {
    const errObj = err as { name?: string; code?: string; cause?: { code?: string }; message?: string };
    const code = errObj?.code ?? errObj?.cause?.code ?? "";
    const msg = (errObj?.message ?? "").toLowerCase();
    if (
      code === "ECONNREFUSED" ||
      code === "ENOTFOUND" ||
      code === "ERR_CONNECTION_REFUSED" ||
      msg.includes("econnrefused") ||
      msg.includes("connection refused")
    ) {
      return "dead";
    }
    return "transient";
  }
}

function normalizeHealthProbeResult(raw: boolean | HealthProbeResult): HealthProbeResult {
  if (raw === true) return "alive";
  if (raw === false) return "dead";
  return raw;
}

function computeLeaseTtl(
  hostKind: OwnerHostKind,
  heartbeatIntervalMs?: number,
  explicitLeaseTtlMs?: number,
): {
  heartbeatIntervalMs: number;
  leaseTtlMs: number;
} {
  const effectiveHb =
    heartbeatIntervalMs ??
    (hostKind === "kettu" ? KETTU_DEFAULT_HEARTBEAT_MS : DEFAULT_HEARTBEAT_INTERVAL_MS);
  const minimumSafeTtl = Math.max(
    hostKind === "kettu" ? KETTU_MIN_LEASE_TTL_MS : DEFAULT_LEASE_TTL_MS,
    effectiveHb * 2 + 120_000,
  );
  const effectiveLease =
    explicitLeaseTtlMs !== undefined ? Math.max(explicitLeaseTtlMs, minimumSafeTtl) : minimumSafeTtl;
  return { heartbeatIntervalMs: effectiveHb, leaseTtlMs: effectiveLease };
}

function maskBridgeCallbackUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length >= 2) {
      const tail = segments.slice(-2).join("/");
      const maskedPrefix = segments.length > 2 ? "/[redacted]/" : "/";
      return `${parsed.origin}${maskedPrefix}${tail}`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[redacted]";
  }
}

export function normalizePathForPlatformCompare(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const resolved = resolve(trimmed).replace(/[\\/]+$/, "") || resolve(trimmed);
  return platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
}

const INTERNAL_SESSION_MODES = new Set(["workflow", "bridge", "group", "kanban", "teamwork"]);
const INTERNAL_SCOPE_PREFIXES = ["run:", "group:", "kanban:", "bridge:", "team:"];
const INTERNAL_SESSION_ID_PREFIXES = ["sess_bt_", "bt_", "grp_", "wf_"];

/**
 * Single authoritative predicate for genuine interactive standalone Plexus sessions
 * (persisted with `mode: "session"` and no parent/internal workflow/bridge/group scope).
 */
export function isStandalonePlexusSession(ps: SessionRecord): boolean {
  if (ps.status === "cancelled" || ps.status === "failed") return false;
  const mode = ps.mode?.trim().toLowerCase();
  if (mode && mode !== "session") return false;
  if (mode && INTERNAL_SESSION_MODES.has(mode)) return false;
  if (ps.parentSessionId && ps.parentSessionId.trim().length > 0) return false;
  const scopeId = ps.scopeId?.trim().toLowerCase() ?? "";
  if (scopeId && INTERNAL_SCOPE_PREFIXES.some((prefix) => scopeId.startsWith(prefix))) {
    return false;
  }
  const sid = ps.sessionId.trim().toLowerCase();
  if (INTERNAL_SESSION_ID_PREFIXES.some((prefix) => sid.startsWith(prefix))) {
    return false;
  }
  return true;
}

/**
 * In-memory authoritative registry for external host bridges (`kettu`, `antigravity`, future IDEs).
 * Enforces loopback-only callback URLs, keeps `callbackToken` strictly in process memory,
 * supports heartbeat/lease negotiation, dead-PID pruning, snapshot-guarded concurrent health probes,
 * and aggregates live host session descriptors with read-only native discovery.
 */
export class HostBridgeRegistry {
  private readonly bridges = new Map<string, ActiveHostBridgeRecord>();
  private readonly clock: Clock;
  private readonly probeHealthFn: (
    healthUrl: string,
    callbackToken: string,
  ) => Promise<boolean | HealthProbeResult>;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private onChangeCb?: (reason: string, hostKind?: OwnerHostKind) => void;
  private reaperTimer?: ReturnType<typeof setInterval>;

  constructor(options: HostBridgeRegistryOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.probeHealthFn = options.probeHealth ?? defaultProbeHealth;
    this.isPidAliveFn = options.isPidAlive ?? isLocalPidAlive;
    this.onChangeCb = options.onChange;
  }

  /** Attaches or updates a change notification callback emitted on every bridge/catalog mutation. */
  setOnChange(cb?: (reason: string, hostKind?: OwnerHostKind) => void): void {
    this.onChangeCb = cb;
  }

  private emitChange(reason: string, hostKind?: OwnerHostKind): void {
    try {
      this.onChangeCb?.(reason, hostKind);
    } catch {
      // Never allow observer errors to break registry mutations.
    }
  }

  /** Starts a lifecycle-managed background reaper that evicts expired/dead-PID bridges and emits `host.bridge_changed`. */
  startReaper(intervalMs = 15_000): void {
    if (this.reaperTimer) return;
    const period = Math.max(500, intervalMs);
    this.reaperTimer = setInterval(() => {
      this.pruneExpired(this.clock.now());
    }, period);
    this.reaperTimer.unref?.();
  }

  stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
  }

  /** Exact lookup of an active bridge record by ID (including epoch/hostKind verification for `/events`). */
  getActiveBridgeById(bridgeId: string): ActiveHostBridgeRecord | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    const b = this.bridges.get(bridgeId);
    if (!b || b.expiresAt <= now) return undefined;
    return b;
  }

  /** True when `bridge` currently owns `sessionId` in its catalog or confirmed-sessions map. */
  hasExplicitSessionOnBridge(bridge: ActiveHostBridgeRecord, sessionId: string): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    return this.getBridgeSessionMapEntry(bridge, sid) !== undefined;
  }

  /** True when another active bridge for `hostKind` (excluding `excludeBridgeId`) explicitly owns `sessionId`. */
  hasOtherBridgeOwningSession(
    hostKind: OwnerHostKind,
    excludeBridgeId: string,
    sessionId: string,
  ): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    const now = this.clock.now();
    this.pruneExpired(now);
    for (const b of this.bridges.values()) {
      if (b.bridgeId === excludeBridgeId || b.hostKind !== hostKind || b.expiresAt <= now) continue;
      if (this.getBridgeSessionMapEntry(b, sid) !== undefined) {
        return true;
      }
    }
    return false;
  }

  /** True when active bridge `bridgeId` currently owns `sessionId` (or no other bridge does after confirmation). */
  isBridgeAuthorizedForSession(bridgeId: string, sessionId: string): boolean {
    const live = this.getActiveBridgeById(bridgeId);
    if (!live) return false;
    return this.hasExplicitSessionOnBridge(live, sessionId);
  }

  private async probeHealthNormalized(
    healthUrl: string,
    callbackToken: string,
  ): Promise<HealthProbeResult> {
    try {
      const raw = await this.probeHealthFn(healthUrl, callbackToken);
      return normalizeHealthProbeResult(raw);
    } catch {
      return "transient";
    }
  }

  private pruneExpired(now = this.clock.now()): void {
    const prunedHosts = new Set<OwnerHostKind>();
    for (const [id, bridge] of this.bridges.entries()) {
      if (bridge.expiresAt <= now) {
        this.bridges.delete(id);
        prunedHosts.add(bridge.hostKind);
        continue;
      }
      if (bridge.pid !== undefined && !this.isPidAliveFn(bridge.pid)) {
        this.bridges.delete(id);
        prunedHosts.add(bridge.hostKind);
      }
    }
    for (const host of prunedHosts) {
      this.emitChange("bridge_expired", host);
    }
  }

  private isBlockedByEviction(
    eviction: BridgeSessionEviction | undefined,
    desc: HostSessionDescriptor,
    opts: {
      startCatalogVersion: number;
      sourceSeq?: number;
      isLifecycleEvent?: boolean;
    },
  ): boolean {
    if (!eviction) return false;
    if (eviction.requiresResolveToClear) {
      return true;
    }
    if (opts.isLifecycleEvent) {
      if (
        eviction.sourceSeq !== undefined &&
        (opts.sourceSeq === undefined || opts.sourceSeq <= eviction.sourceSeq)
      ) {
        return true;
      }
      return false;
    }
    if (eviction.catalogVersion > opts.startCatalogVersion) {
      return true;
    }
    if (
      eviction.sourceSeq !== undefined &&
      (opts.sourceSeq === undefined || opts.sourceSeq <= eviction.sourceSeq)
    ) {
      return true;
    }
    if (eviction.reason === "410" && desc.updatedAt <= eviction.evictedAtMs) {
      return true;
    }
    return false;
  }

  private applyCatalogSessionsWithFreshnessGate(
    existing: ActiveHostBridgeRecord,
    sessions: readonly HostSessionDescriptor[],
    opts: {
      replace: boolean;
      startCatalogVersion: number;
      sourceSeq?: number;
      isLifecycleEvent?: boolean;
    },
  ): boolean {
    const now = this.clock.now();
    let changed = false;

    if (opts.isLifecycleEvent) {
      for (const raw of sessions) {
        const sid = raw.sessionId;
        const normalized: HostSessionDescriptor = {
          ...raw,
          hostKind: existing.hostKind,
          bridgeId: existing.bridgeId,
        };
        if (opts.sourceSeq !== undefined) {
          const prevSeq = existing.lastSessionSourceSeq.get(sid);
          if (prevSeq !== undefined && opts.sourceSeq <= prevSeq) {
            continue;
          }
        }
        if (normalized.archived === true) {
          existing.sessions.delete(sid);
          existing.confirmedSessions.delete(sid);
          for (const staged of existing.stagedBatches.values()) {
            staged.sessions.delete(sid);
          }
          existing.catalogVersion += 1;
          existing.evictions.set(sid, {
            catalogVersion: existing.catalogVersion,
            evictedAtMs: now,
            reason: "archived",
            ...(opts.sourceSeq !== undefined ? { sourceSeq: opts.sourceSeq } : {}),
            requiresResolveToClear: false,
          });
          if (opts.sourceSeq !== undefined) {
            existing.lastSessionSourceSeq.set(sid, opts.sourceSeq);
          }
          changed = true;
          continue;
        }
        const ev = existing.evictions.get(sid);
        if (
          this.isBlockedByEviction(ev, normalized, {
            startCatalogVersion: opts.startCatalogVersion,
            sourceSeq: opts.sourceSeq,
            isLifecycleEvent: true,
          })
        ) {
          continue;
        }
        existing.evictions.delete(sid);
        existing.sessions.set(sid, normalized);
        existing.confirmedSessions.set(sid, normalized);
        if (opts.sourceSeq !== undefined) {
          existing.lastSessionSourceSeq.set(sid, opts.sourceSeq);
        }
        existing.catalogVersion += 1;
        changed = true;
      }
      return changed;
    }

    // Catalog batch path (staged `/sessions`, `replace: true|false`, OR legacy `/heartbeat.sessions`).
    if (opts.replace) {
      const nextCatalog = new Map<string, HostSessionDescriptor>();
      for (const raw of sessions) {
        const sid = raw.sessionId;
        const normalized: HostSessionDescriptor = {
          ...raw,
          hostKind: existing.hostKind,
          bridgeId: existing.bridgeId,
        };
        if (normalized.archived === true) {
          existing.confirmedSessions.delete(sid);
          existing.evictions.set(sid, {
            catalogVersion: existing.catalogVersion + 1,
            evictedAtMs: now,
            reason: "archived",
            ...(opts.sourceSeq !== undefined ? { sourceSeq: opts.sourceSeq } : {}),
            requiresResolveToClear: false,
          });
          continue;
        }
        const ev = existing.evictions.get(sid);
        if (
          this.isBlockedByEviction(ev, normalized, {
            startCatalogVersion: opts.startCatalogVersion,
            sourceSeq: opts.sourceSeq,
            isLifecycleEvent: false,
          })
        ) {
          continue;
        }
        if (ev && opts.startCatalogVersion > 0) {
          existing.evictions.delete(sid);
        }
        nextCatalog.set(sid, normalized);
      }
      existing.sessions = nextCatalog;
      existing.catalogVersion += 1;
      return true;
    }

    // Unversioned/incremental `replace: false` or legacy `/heartbeat.sessions` (never clears active evictions or confirmedSessions).
    for (const raw of sessions) {
      const sid = raw.sessionId;
      const normalized: HostSessionDescriptor = {
        ...raw,
        hostKind: existing.hostKind,
        bridgeId: existing.bridgeId,
      };
      if (normalized.archived === true) {
        existing.sessions.delete(sid);
        existing.confirmedSessions.delete(sid);
        existing.evictions.set(sid, {
          catalogVersion: existing.catalogVersion + 1,
          evictedAtMs: now,
          reason: "archived",
          ...(opts.sourceSeq !== undefined ? { sourceSeq: opts.sourceSeq } : {}),
          requiresResolveToClear: false,
        });
        changed = true;
        continue;
      }
      const ev = existing.evictions.get(sid);
      if (
        this.isBlockedByEviction(ev, normalized, {
          startCatalogVersion: opts.startCatalogVersion,
          sourceSeq: opts.sourceSeq,
          isLifecycleEvent: false,
        })
      ) {
        continue;
      }
      existing.sessions.set(sid, normalized);
      changed = true;
    }
    if (changed) {
      existing.catalogVersion += 1;
    }
    return changed;
  }

  snapshotBridge(bridge: ActiveHostBridgeRecord): BridgeSnapshot {
    return {
      ref: bridge,
      epoch: bridge.epoch,
      mutationSeq: bridge.mutationSeq,
    };
  }

  /** True strictly when `bridge` is still the exact live registered generation in this registry. */
  isBridgeCurrent(bridge: ActiveHostBridgeRecord): boolean {
    const now = this.clock.now();
    const current = this.bridges.get(bridge.bridgeId);
    if (current !== bridge || current.expiresAt <= now) return false;
    if (current.pid !== undefined && !this.isPidAliveFn(current.pid)) return false;
    return true;
  }

  /**
   * True strictly when `bridgeId` still holds the exact live record, epoch, and `mutationSeq`
   * captured before an async health probe, remote session resolution, or wakeup HTTP POST.
   */
  isBridgeSnapshotCurrent(bridgeId: string, snap: BridgeSnapshot): boolean {
    const now = this.clock.now();
    const current = this.bridges.get(bridgeId);
    if (current !== snap.ref || current.expiresAt <= now) return false;
    if (current.pid !== undefined && !this.isPidAliveFn(current.pid)) return false;
    return current.epoch === snap.epoch && current.mutationSeq === snap.mutationSeq;
  }

  /** Controlled catalog write gateway: verifies snapshot freshness, updates `confirmedSessions`, clears evictions, and advances `mutationSeq` & `catalogVersion`. */
  upsertBridgeSession(
    bridgeId: string,
    snap: BridgeSnapshot,
    desc: HostSessionDescriptor,
  ): BridgeSnapshot | undefined {
    if (!this.isBridgeSnapshotCurrent(bridgeId, snap)) return undefined;
    const normalized: HostSessionDescriptor = {
      ...desc,
      hostKind: snap.ref.hostKind,
      bridgeId: snap.ref.bridgeId,
    };
    if (normalized.archived === true) {
      snap.ref.sessions.delete(normalized.sessionId);
      snap.ref.confirmedSessions.delete(normalized.sessionId);
      snap.ref.catalogVersion += 1;
      snap.ref.evictions.set(normalized.sessionId, {
        catalogVersion: snap.ref.catalogVersion,
        evictedAtMs: this.clock.now(),
        reason: "archived",
        requiresResolveToClear: false,
      });
    } else {
      snap.ref.evictions.delete(normalized.sessionId);
      snap.ref.sessions.set(normalized.sessionId, normalized);
      snap.ref.confirmedSessions.set(normalized.sessionId, normalized);
      snap.ref.catalogVersion += 1;
    }
    snap.ref.mutationSeq += 1;
    this.emitChange("session_confirmed", snap.ref.hostKind);
    return this.snapshotBridge(snap.ref);
  }

  /**
   * Controlled catalog eviction gateway (`410` / `archived`): verifies snapshot freshness, deletes
   * from BOTH `sessions` and `confirmedSessions`, records a version-fenced eviction tombstone
   * (with `requiresResolveToClear = true` on un-sequenced `410` so only authoritative `/resolve-sessions`
   * can clear it!), and emits `host.bridge_changed`.
   */
  evictSession(
    bridgeId: string,
    snap: BridgeSnapshot,
    sessionId: string,
    opts?: { reason?: "410" | "archived"; sourceSeq?: number },
  ): "deleted" | "stale" | "absent" {
    if (!this.isBridgeSnapshotCurrent(bridgeId, snap)) return "stale";
    const existed =
      snap.ref.sessions.has(sessionId) || snap.ref.confirmedSessions.has(sessionId);
    snap.ref.sessions.delete(sessionId);
    snap.ref.confirmedSessions.delete(sessionId);
    for (const staged of snap.ref.stagedBatches.values()) {
      staged.sessions.delete(sessionId);
    }
    const reason = opts?.reason ?? "410";
    snap.ref.catalogVersion += 1;
    snap.ref.mutationSeq += 1;
    if (opts?.sourceSeq !== undefined) {
      const prevSeq = snap.ref.lastSessionSourceSeq.get(sessionId);
      snap.ref.lastSessionSourceSeq.set(
        sessionId,
        prevSeq !== undefined ? Math.max(prevSeq, opts.sourceSeq) : opts.sourceSeq,
      );
    }
    snap.ref.evictions.set(sessionId, {
      catalogVersion: snap.ref.catalogVersion,
      evictedAtMs: this.clock.now(),
      reason,
      ...(opts?.sourceSeq !== undefined ? { sourceSeq: opts.sourceSeq } : {}),
      requiresResolveToClear: reason === "410" && opts?.sourceSeq === undefined,
    });
    this.emitChange("session_evicted", snap.ref.hostKind);
    return existed ? "deleted" : "absent";
  }

  /** Backwards-compatible alias delegating to `evictSession`. */
  deleteBridgeSession(
    bridgeId: string,
    snap: BridgeSnapshot,
    sessionId: string,
    opts?: { reason?: "410" | "archived"; sourceSeq?: number },
  ): "deleted" | "stale" | "absent" {
    return this.evictSession(bridgeId, snap, sessionId, opts);
  }

  async register(rawInput: unknown): Promise<{
    bridge: HostBridgeSummary;
    catalogVersion: number;
    replacedExisting: boolean;
  }> {
    const parsed: HostBridgeRegistration = HostBridgeRegistrationSchema.parse(rawInput);
    if (!isLoopbackCallbackUrl(parsed.callbackUrl)) {
      throw new Error(
        `Host bridge callbackUrl must target loopback (127.0.0.1 / localhost / ::1); got "${parsed.callbackUrl}"`,
      );
    }

    let replacedExisting = false;
    let committed: ActiveHostBridgeRecord | undefined;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const now = this.clock.now();
      this.pruneExpired(now);

      const existing = this.bridges.get(parsed.bridgeId);
      if (existing && parsed.epoch !== undefined && parsed.epoch < existing.epoch) {
        throw new Error(
          `Stale registration epoch ${parsed.epoch} for bridge "${parsed.bridgeId}" (current epoch ${existing.epoch})`,
        );
      }

      if (existing && existing.callbackUrl !== parsed.callbackUrl) {
        const sameToken = existing.callbackToken === parsed.callbackToken;
        const newerEpoch = parsed.epoch !== undefined && parsed.epoch > existing.epoch;
        if (!sameToken && !newerEpoch) {
          const snap = this.snapshotBridge(existing);
          const health = await this.probeHealthNormalized(existing.healthUrl, existing.callbackToken);
          // Re-verify generation, epoch, and heartbeat/catalog mutations after async probe!
          if (!this.isBridgeSnapshotCurrent(parsed.bridgeId, snap)) {
            const latest = this.bridges.get(parsed.bridgeId);
            if (latest && parsed.epoch !== undefined && parsed.epoch <= latest.epoch) {
              throw new Error(
                `Stale registration epoch ${parsed.epoch} for bridge "${parsed.bridgeId}" (superseded by epoch ${latest.epoch})`,
              );
            }
            continue;
          }
          if (health !== "dead") {
            throw new Error(
              `Bridge "${parsed.bridgeId}" is already registered and healthy at another callback endpoint`,
            );
          }
        }
        replacedExisting = true;
      } else if (existing) {
        replacedExisting = true;
      }

      const commitNow = this.clock.now();
      const latestExisting = this.bridges.get(parsed.bridgeId);
      if (latestExisting && parsed.epoch !== undefined && parsed.epoch < latestExisting.epoch) {
        throw new Error(
          `Stale registration epoch ${parsed.epoch} for bridge "${parsed.bridgeId}" (current epoch ${latestExisting.epoch})`,
        );
      }
      if (latestExisting !== existing) {
        continue;
      }

      const { heartbeatIntervalMs, leaseTtlMs } = computeLeaseTtl(
        parsed.hostKind,
        parsed.heartbeatIntervalMs,
        parsed.leaseTtlMs,
      );
      const sessionsMap = new Map<string, HostSessionDescriptor>();
      if (parsed.sessions) {
        for (const s of parsed.sessions) {
          sessionsMap.set(s.sessionId, { ...s, hostKind: parsed.hostKind, bridgeId: parsed.bridgeId });
        }
      }

      const nextEpoch =
        parsed.epoch !== undefined
          ? Math.max(parsed.epoch, latestExisting ? latestExisting.epoch + 1 : 1)
          : (latestExisting?.epoch ?? 0) + 1;

      const record: ActiveHostBridgeRecord = {
        bridgeId: parsed.bridgeId,
        hostKind: parsed.hostKind,
        callbackUrl: parsed.callbackUrl,
        healthUrl: deriveBridgeSiblingUrl(parsed.callbackUrl, "health"),
        resolveSessionsUrl: deriveBridgeSiblingUrl(parsed.callbackUrl, "resolve-sessions"),
        callbackToken: parsed.callbackToken,
        ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
        ...(parsed.version ? { version: parsed.version } : {}),
        heartbeatIntervalMs,
        leaseTtlMs,
        epoch: nextEpoch,
        mutationSeq: (latestExisting?.mutationSeq ?? 0) + 1,
        catalogVersion: 1,
        ...(parsed.capabilities ? { capabilities: parsed.capabilities } : {}),
        sessions: sessionsMap,
        confirmedSessions: new Map<string, HostSessionDescriptor>(),
        evictions: new Map<string, BridgeSessionEviction>(),
        lastSessionSourceSeq: new Map<string, number>(),
        stagedBatches: new Map<string, StagedCatalogBatch>(),
        registeredAt: latestExisting?.registeredAt ?? commitNow,
        lastHeartbeatAt: commitNow,
        expiresAt: commitNow + leaseTtlMs,
      };

      this.bridges.set(parsed.bridgeId, record);
      committed = record;
      break;
    }

    if (!committed) {
      throw new Error(`Concurrent bridge registration contention for "${parsed.bridgeId}"; please retry`);
    }

    // Proactively prune dead sibling bridges of the same hostKind without evicting live or transient ones.
    const siblings = [...this.bridges.values()].filter(
      (b) => b.hostKind === committed.hostKind && b.bridgeId !== committed.bridgeId,
    );
    if (siblings.length > 0) {
      await Promise.all(
        siblings.map(async (sibling) => {
          const snap = this.snapshotBridge(sibling);
          if (sibling.pid !== undefined && !this.isPidAliveFn(sibling.pid)) {
            if (this.isBridgeSnapshotCurrent(sibling.bridgeId, snap)) {
              this.bridges.delete(sibling.bridgeId);
            }
            return;
          }
          const health = await this.probeHealthNormalized(sibling.healthUrl, sibling.callbackToken);
          if (health === "dead" && this.isBridgeSnapshotCurrent(sibling.bridgeId, snap)) {
            this.bridges.delete(sibling.bridgeId);
          }
        }),
      );
    }

    this.emitChange("bridge_registered", committed.hostKind);

    return {
      bridge: this.toSummary(committed, this.clock.now()),
      catalogVersion: committed.catalogVersion,
      replacedExisting,
    };
  }

  heartbeat(
    bridgeId: string,
    rawInput: unknown = {},
  ): (HostBridgeSummary & { catalogVersion: number }) | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    const existing = this.bridges.get(bridgeId);
    if (!existing) return undefined;
    const parsed = HostBridgeHeartbeatSchema.parse(rawInput);
    if (parsed.epoch !== undefined && parsed.epoch < existing.epoch) {
      return undefined;
    }
    existing.lastHeartbeatAt = now;
    existing.expiresAt = now + existing.leaseTtlMs;
    let catalogChanged = false;
    if (parsed.sessions) {
      // Legacy `/heartbeat.sessions` runs through the unified freshness/eviction gate with startCatalogVersion = 0
      // (filtering out active evictions and NEVER clearing confirmedSessions!).
      catalogChanged = this.applyCatalogSessionsWithFreshnessGate(existing, parsed.sessions, {
        replace: false,
        startCatalogVersion: 0,
        isLifecycleEvent: false,
      });
    }
    if (catalogChanged) {
      existing.mutationSeq += 1;
      this.emitChange("bridge_heartbeat_sessions", existing.hostKind);
    }
    return { ...this.toSummary(existing, now), catalogVersion: existing.catalogVersion };
  }

  updateSessions(
    bridgeId: string,
    rawInput: unknown,
  ): (HostBridgeSummary & { catalogVersion: number }) | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    const existing = this.bridges.get(bridgeId);
    if (!existing) return undefined;
    const parsed = HostBridgeSessionsUpdateSchema.parse(rawInput);
    if (parsed.epoch !== undefined && parsed.epoch < existing.epoch) {
      return undefined;
    }
    existing.lastHeartbeatAt = now;
    existing.expiresAt = now + existing.leaseTtlMs;

    const isLifecycleEvent = parsed.updateKind === "lifecycle_event";
    let changed = false;

    if (isLifecycleEvent) {
      changed = this.applyCatalogSessionsWithFreshnessGate(existing, parsed.sessions, {
        replace: false,
        startCatalogVersion: parsed.baseCatalogVersion ?? existing.catalogVersion,
        sourceSeq: parsed.sourceSeq,
        isLifecycleEvent: true,
      });
    } else if (parsed.syncBatchId) {
      // Multi-batch staged catalog sync fenced by pre-collection `baseCatalogVersion` and `sourceSeq`.
      let batch = existing.stagedBatches.get(parsed.syncBatchId);
      if (!batch || batch.epoch !== existing.epoch) {
        const clampedStart =
          parsed.baseCatalogVersion !== undefined
            ? Math.min(parsed.baseCatalogVersion, existing.catalogVersion)
            : 0;
        batch = {
          epoch: existing.epoch,
          replace: parsed.replace,
          startCatalogVersion: clampedStart,
          baseCatalogVersion: parsed.baseCatalogVersion,
          sourceSeq: parsed.sourceSeq,
          sessions: new Map<string, HostSessionDescriptor>(),
          startedAt: now,
        };
        existing.stagedBatches.set(parsed.syncBatchId, batch);
      } else {
        if (parsed.replace) batch.replace = true;
        if (parsed.sourceSeq !== undefined) {
          batch.sourceSeq =
            batch.sourceSeq !== undefined ? Math.max(batch.sourceSeq, parsed.sourceSeq) : parsed.sourceSeq;
        }
      }
      for (const s of parsed.sessions) {
        batch.sessions.set(s.sessionId, s);
      }
      if (parsed.final !== false) {
        existing.stagedBatches.delete(parsed.syncBatchId);
        if (batch.epoch === existing.epoch) {
          changed = this.applyCatalogSessionsWithFreshnessGate(existing, [...batch.sessions.values()], {
            replace: batch.replace,
            startCatalogVersion: batch.startCatalogVersion,
            sourceSeq: batch.sourceSeq,
            isLifecycleEvent: false,
          });
        }
      }
      // Clean up abandoned stale staged batches (>5 minutes old).
      for (const [bid, st] of existing.stagedBatches.entries()) {
        if (now - st.startedAt > 300_000) {
          existing.stagedBatches.delete(bid);
        }
      }
    } else {
      const startCatalogVersion =
        parsed.baseCatalogVersion !== undefined
          ? Math.min(parsed.baseCatalogVersion, existing.catalogVersion)
          : 0;
      changed = this.applyCatalogSessionsWithFreshnessGate(existing, parsed.sessions, {
        replace: parsed.replace,
        startCatalogVersion,
        sourceSeq: parsed.sourceSeq,
        isLifecycleEvent: false,
      });
    }

    if (changed) {
      existing.mutationSeq += 1;
      this.emitChange("bridge_sessions_updated", existing.hostKind);
    }
    return { ...this.toSummary(existing, now), catalogVersion: existing.catalogVersion };
  }

  unregister(bridgeId: string, epoch?: number): boolean {
    const existing = this.bridges.get(bridgeId);
    if (!existing) return false;
    if (epoch !== undefined && epoch < existing.epoch) {
      return false;
    }
    const deleted = this.bridges.delete(bridgeId);
    if (deleted) {
      this.emitChange("bridge_unregistered", existing.hostKind);
    }
    return deleted;
  }

  private getBridgeSessionMapEntry(
    bridge: ActiveHostBridgeRecord,
    sessionId: string,
  ): HostSessionDescriptor | undefined {
    return bridge.confirmedSessions.get(sessionId) ?? bridge.sessions.get(sessionId);
  }

  private collectBridgeSessions(bridge: ActiveHostBridgeRecord): HostSessionDescriptor[] {
    const merged = new Map<string, HostSessionDescriptor>();
    for (const [sid, s] of bridge.sessions.entries()) {
      merged.set(sid, s);
    }
    for (const [sid, s] of bridge.confirmedSessions.entries()) {
      merged.set(sid, s);
    }
    return [...merged.values()];
  }

  private toSummary(record: ActiveHostBridgeRecord, now = this.clock.now()): HostBridgeSummary {
    const uniqueCount = new Set([
      ...record.sessions.keys(),
      ...record.confirmedSessions.keys(),
    ]).size;
    return {
      bridgeId: record.bridgeId,
      hostKind: record.hostKind,
      callbackUrl: maskBridgeCallbackUrl(record.callbackUrl),
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
      ...(record.version ? { version: record.version } : {}),
      heartbeatIntervalMs: record.heartbeatIntervalMs,
      leaseTtlMs: record.leaseTtlMs,
      epoch: record.epoch,
      status: record.expiresAt > now ? "online" : "stale",
      sessionCount: uniqueCount,
      ...(record.capabilities ? { capabilities: record.capabilities } : {}),
      registeredAt: record.registeredAt,
      lastHeartbeatAt: record.lastHeartbeatAt,
      expiresAt: record.expiresAt,
    };
  }

  /** Returns sanitized summaries for HTTP GET endpoints (NEVER exposes `callbackToken`). */
  listBridges(): HostBridgeSummary[] {
    const now = this.clock.now();
    this.pruneExpired(now);
    return [...this.bridges.values()]
      .sort((a, b) => b.lastHeartbeatAt - a.lastHeartbeatAt)
      .map((b) => this.toSummary(b, now));
  }

  /** Internal Core lookup returning active bridge record (including secret token) for `hostKind`. */
  getActiveBridgeForHost(hostKind: OwnerHostKind): ActiveHostBridgeRecord | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    let best: ActiveHostBridgeRecord | undefined;
    for (const b of this.bridges.values()) {
      if (b.hostKind !== hostKind || b.expiresAt <= now) continue;
      if (!best || b.lastHeartbeatAt > best.lastHeartbeatAt) {
        best = b;
      }
    }
    return best;
  }

  /** Returns all active (non-expired) bridges for `hostKind`, newest heartbeat first. */
  listActiveBridgesForHost(hostKind: OwnerHostKind): ActiveHostBridgeRecord[] {
    const now = this.clock.now();
    this.pruneExpired(now);
    const out: ActiveHostBridgeRecord[] = [];
    for (const b of this.bridges.values()) {
      if (b.hostKind === hostKind && b.expiresAt > now) {
        out.push(b);
      }
    }
    out.sort((a, b) => b.lastHeartbeatAt - a.lastHeartbeatAt);
    return out;
  }

  /**
   * Returns ONLY an active bridge that explicitly reports non-archived `sessionId` in its
   * catalog or confirmed cache (NEVER falling back to an unrelated newest bridge).
   */
  getExactActiveBridgeForSession(
    hostKind: OwnerHostKind,
    sessionId: string,
  ): ActiveHostBridgeRecord | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    const sid = sessionId.trim();
    if (!sid) return undefined;
    let bestOwner: ActiveHostBridgeRecord | undefined;
    for (const b of this.bridges.values()) {
      if (b.hostKind !== hostKind || b.expiresAt <= now) continue;
      const cached = this.getBridgeSessionMapEntry(b, sid);
      if (!cached || cached.archived === true) continue;
      if (!bestOwner || b.lastHeartbeatAt > bestOwner.lastHeartbeatAt) {
        bestOwner = b;
      }
    }
    return bestOwner;
  }

  /**
   * Resolves the exact active bridge owning `(hostKind, sessionId)` (non-archived) when multiple
   * bridges for the same host are online simultaneously; falls back to the newest active bridge
   * for `hostKind` only when no bridge currently reports `sessionId`.
   */
  getActiveBridgeForSession(
    hostKind: OwnerHostKind,
    sessionId?: string,
  ): ActiveHostBridgeRecord | undefined {
    const sid = sessionId?.trim();
    if (sid) {
      const exact = this.getExactActiveBridgeForSession(hostKind, sid);
      if (exact) return exact;
    }
    return this.getActiveBridgeForHost(hostKind);
  }

  /** True strictly when an active bridge for `hostKind` currently reports non-archived `sessionId`. */
  hasSessionOnHost(hostKind: OwnerHostKind, sessionId: string): boolean {
    const found = this.findSessionDescriptor(sessionId, hostKind);
    return found !== undefined && found.archived !== true;
  }

  private parseResolvedSessionItem(
    raw: Record<string, unknown>,
    bridge: ActiveHostBridgeRecord,
    fallbackSid: string,
  ): HostBridgeResolveSessionResult {
    const foundSid = typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId.trim() : fallbackSid;
    const candidate = {
      ...raw,
      sessionId: foundSid,
      hostKind: bridge.hostKind,
      bridgeId: bridge.bridgeId,
      updatedAt:
        typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
          ? Math.floor(raw.updatedAt)
          : this.clock.now(),
    };
    const strictParsed = HostBridgeResolveSessionResultSchema.safeParse(candidate);
    if (strictParsed.success) {
      return strictParsed.data;
    }
    const parsedOrigin = HostSessionDescriptorSchema.shape.origin.safeParse(raw.origin);
    const parsedPolicy = HostSessionDescriptorSchema.shape.permissionPolicy.safeParse(
      raw.permissionPolicy,
    );
    const parsedRuntime = HostBridgeResolveSessionResultSchema.shape.runtimeState.safeParse(
      raw.runtimeState,
    );
    const parsedOutcome = HostBridgeResolveSessionResultSchema.shape.lastTurnOutcome.safeParse(
      raw.lastTurnOutcome,
    );
    const parsedQueue = HostBridgeResolveSessionResultSchema.shape.queueState.safeParse(
      raw.queueState,
    );
    return {
      sessionId: foundSid,
      hostKind: bridge.hostKind,
      bridgeId: bridge.bridgeId,
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
      ...(typeof raw.projectId === "string" ? { projectId: raw.projectId } : {}),
      ...(typeof raw.projectName === "string" ? { projectName: raw.projectName } : {}),
      ...(parsedPolicy.success && parsedPolicy.data ? { permissionPolicy: parsedPolicy.data } : {}),
      ...(parsedOrigin.success && parsedOrigin.data ? { origin: parsedOrigin.data } : {}),
      ...(typeof raw.parentSessionId === "string" ? { parentSessionId: raw.parentSessionId } : {}),
      ...(typeof raw.archived === "boolean" ? { archived: raw.archived } : {}),
      ...(parsedRuntime.success && parsedRuntime.data ? { runtimeState: parsedRuntime.data } : {}),
      ...(parsedOutcome.success && parsedOutcome.data ? { lastTurnOutcome: parsedOutcome.data } : {}),
      ...(typeof raw.lastTurnEndedAt === "number" && Number.isFinite(raw.lastTurnEndedAt)
        ? { lastTurnEndedAt: Math.max(0, Math.floor(raw.lastTurnEndedAt)) }
        : {}),
      ...(typeof raw.waitingCount === "number" && Number.isFinite(raw.waitingCount)
        ? { waitingCount: Math.max(0, Math.floor(raw.waitingCount)) }
        : {}),
      ...(parsedQueue.success && parsedQueue.data ? { queueState: parsedQueue.data } : {}),
      ...(typeof raw.queuePaused === "boolean" ? { queuePaused: raw.queuePaused } : {}),
      ...(typeof raw.ownQueuedCount === "number" && Number.isFinite(raw.ownQueuedCount)
        ? { ownQueuedCount: Math.max(0, Math.floor(raw.ownQueuedCount)) }
        : {}),
      ...(typeof raw.ownQueuedOldestAt === "number" && Number.isFinite(raw.ownQueuedOldestAt)
        ? { ownQueuedOldestAt: Math.max(0, Math.floor(raw.ownQueuedOldestAt)) }
        : {}),
      ...(typeof raw.totalQueuedCount === "number" && Number.isFinite(raw.totalQueuedCount)
        ? { totalQueuedCount: Math.max(0, Math.floor(raw.totalQueuedCount)) }
        : {}),
      updatedAt: candidate.updatedAt,
    };
  }

  private toBaseDescriptor(resolved: HostBridgeResolveSessionResult): HostSessionDescriptor {
    const {
      runtimeState: _r,
      lastTurnOutcome: _o,
      lastTurnEndedAt: _e,
      waitingCount: _w,
      queueState: _q,
      queuePaused: _p,
      ownQueuedCount: _oc,
      ownQueuedOldestAt: _oa,
      totalQueuedCount: _tc,
      ...base
    } = resolved;
    return base;
  }

  /**
   * Probes a specific active bridge's `/resolve-sessions` endpoint for `sessionId` returning rich
   * `HostBridgeResolveSessionResult` metadata with snapshot freshness verification.
   */
  async resolveSessionDetailOnBridge(
    bridge: ActiveHostBridgeRecord,
    sessionId: string,
    fetchImpl: typeof fetch = fetch,
    opts?: { bypassCache?: boolean },
  ): Promise<
    | { status: "found"; session: HostBridgeResolveSessionResult }
    | { status: "not_found" | "stale" | "error" }
  > {
    const sid = sessionId.trim();
    if (!sid) return { status: "not_found" };
    if (!this.isBridgeCurrent(bridge)) return { status: "stale" };
    if (!opts?.bypassCache) {
      const cached = this.getBridgeSessionMapEntry(bridge, sid);
      if (cached) {
        return cached.archived === true
          ? { status: "not_found" }
          : { status: "found", session: cached };
      }
    }
    if (bridge.capabilities?.resolveSessions === false) return { status: "not_found" };
    const snap = this.snapshotBridge(bridge);
    try {
      const res = await fetchImpl(bridge.resolveSessionsUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bridge.callbackToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sessionIds: [sid] }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return { status: "error" };
      const rawJson = (await res.json()) as unknown;
      if (!this.isBridgeSnapshotCurrent(bridge.bridgeId, snap)) {
        return { status: "stale" };
      }
      const parsedResp = HostBridgeResolveSessionsResponseSchema.safeParse(rawJson);
      const rawSessions = parsedResp.success
        ? parsedResp.data.sessions
        : rawJson && typeof rawJson === "object" && Array.isArray((rawJson as { sessions?: unknown[] }).sessions)
          ? ((rawJson as { sessions: unknown[] }).sessions)
          : undefined;
      if (!rawSessions) return { status: "not_found" };
      for (const item of rawSessions) {
        if (!item || typeof item !== "object") continue;
        const raw = item as Record<string, unknown>;
        const foundSid = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
        if (foundSid !== sid) continue;
        const resolved = this.parseResolvedSessionItem(raw, bridge, sid);
        const updatedSnap = this.upsertBridgeSession(
          bridge.bridgeId,
          snap,
          this.toBaseDescriptor(resolved),
        );
        if (!updatedSnap) return { status: "stale" };
        return { status: "found", session: resolved };
      }
      return { status: "not_found" };
    } catch {
      return { status: "error" };
    }
  }

  /**
   * Probes a specific active bridge's `/resolve-sessions` endpoint for `sessionId` with snapshot
   * freshness verification, returning `"found"` only for non-archived matches.
   */
  async resolveSessionOnBridge(
    bridge: ActiveHostBridgeRecord,
    sessionId: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<"found" | "not_found" | "stale" | "error"> {
    const res = await this.resolveSessionDetailOnBridge(bridge, sessionId, fetchImpl);
    if (res.status === "found") {
      return res.session.archived === true ? "not_found" : "found";
    }
    return res.status;
  }

  /**
   * Forced-live runtime query ALWAYS bypassing `sessions` & `confirmedSessions` caches: queries
   * active bridges for `hostKind` via fresh authenticated `POST /plexus/resolve-sessions` and
   * returns authoritative live `runtimeState`, `lastTurnOutcome`, `lastTurnEndedAt`, `waitingCount`,
   * and Kettu queue metadata without ever falling back to cached catalog entries.
   */
  async resolveLiveSessionRuntime(
    hostKind: OwnerHostKind,
    sessionId: string,
    fetchImpl: typeof fetch = fetch,
    opts?: { excludeBridgeIds?: ReadonlySet<string>; excludeBridgeKeys?: ReadonlySet<string> },
  ): Promise<
    | { status: "found"; session: HostBridgeResolveSessionResult; bridge: ActiveHostBridgeRecord }
    | { status: "missing" | "offline" | "unknown" }
  > {
    const sid = sessionId.trim();
    if (!sid) return { status: "missing" };
    const bridges = this.listActiveBridgesForHost(hostKind).filter(
      (b) =>
        !opts?.excludeBridgeIds?.has(b.bridgeId) &&
        !opts?.excludeBridgeKeys?.has(`${b.bridgeId}#${b.epoch}`) &&
        !opts?.excludeBridgeKeys?.has(`${b.bridgeId}#${b.epoch}#${b.mutationSeq}`),
    );
    if (bridges.length === 0) return { status: "offline" };
    let sawErrorOrStale = false;
    let queriedAny = false;
    for (const bridge of bridges) {
      if (bridge.capabilities?.resolveSessions === false) {
        sawErrorOrStale = true;
        continue;
      }
      queriedAny = true;
      let res = await this.resolveSessionDetailOnBridge(bridge, sid, fetchImpl, {
        bypassCache: true,
      });
      if (res.status === "stale" && this.isBridgeCurrent(bridge)) {
        // Retry once when a concurrent mutation bumped `mutationSeq` on the same live bridge.
        res = await this.resolveSessionDetailOnBridge(bridge, sid, fetchImpl, {
          bypassCache: true,
        });
      }
      if (res.status === "found") {
        // Skip explicitly archived descriptors so failover/initial resolution continues probing
        // remaining legitimate owners before settling absence.
        if (res.session.archived === true) {
          continue;
        }
        return { status: "found", session: res.session, bridge };
      }
      if (res.status === "error" || res.status === "stale") {
        sawErrorOrStale = true;
      }
    }
    if (!queriedAny || sawErrorOrStale) {
      return { status: "unknown" };
    }
    return { status: "missing" };
  }

  /**
   * Multi-bridge on-demand confirmation helper (used by `/api/host/sessions/preview` and UI pickers):
   * checks caches first, then probes ALL active bridges for `hostKind` updating `confirmedSessions`.
   */
  async resolveSessionAcrossHostBridges(
    hostKind: OwnerHostKind,
    sessionId: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{
    found: boolean;
    online: boolean;
    session?: HostBridgeResolveSessionResult;
    bridge?: ActiveHostBridgeRecord;
  }> {
    const sid = sessionId.trim();
    const bridges = this.listActiveBridgesForHost(hostKind);
    if (bridges.length === 0) {
      return { found: false, online: false };
    }
    for (const bridge of bridges) {
      const cached = this.getBridgeSessionMapEntry(bridge, sid);
      if (cached && cached.archived !== true) {
        return { found: true, online: true, session: cached, bridge };
      }
    }
    for (const bridge of bridges) {
      let res = await this.resolveSessionDetailOnBridge(bridge, sid, fetchImpl, {
        bypassCache: true,
      });
      if (res.status === "stale" && this.isBridgeCurrent(bridge)) {
        // Retry once when a concurrent mutation bumped `mutationSeq` on the same live bridge.
        res = await this.resolveSessionDetailOnBridge(bridge, sid, fetchImpl, {
          bypassCache: true,
        });
      }
      if (res.status === "found" && res.session.archived !== true) {
        return { found: true, online: true, session: res.session, bridge };
      }
    }
    return { found: false, online: true };
  }

  hasOnlineBridge(hostKind: OwnerHostKind): boolean {
    return this.getActiveBridgeForHost(hostKind) !== undefined;
  }

  /** Exact lookup of a session descriptor by `(hostKind, sessionId)` (or any bridge if host omitted). */
  findSessionDescriptor(
    sessionId: string,
    hostKind?: OwnerHostKind | string,
  ): HostSessionDescriptor | undefined {
    const sid = sessionId.trim();
    if (!sid) return undefined;
    const now = this.clock.now();
    this.pruneExpired(now);
    const normalizedHost = normalizeOwnerHostKind(hostKind);
    let best: HostSessionDescriptor | undefined;
    for (const bridge of this.bridges.values()) {
      if (bridge.expiresAt <= now) continue;
      if (normalizedHost && bridge.hostKind !== normalizedHost) continue;
      const found = this.getBridgeSessionMapEntry(bridge, sid);
      if (found && (!best || found.updatedAt > best.updatedAt)) {
        best = found;
      }
    }
    return best;
  }

  /** Returns the host kind owning `sessionId` if reported by any online bridge. */
  lookupHostForSession(sessionId: string): OwnerHostKind | undefined {
    return this.findSessionDescriptor(sessionId)?.hostKind;
  }

  /** Returns all active (non-archived) descriptors reported for a specific host kind. */
  listHostSessionsByKind(hostKind: OwnerHostKind): HostSessionDescriptor[] {
    const now = this.clock.now();
    this.pruneExpired(now);
    const deduped = new Map<string, HostSessionDescriptor>();
    for (const bridge of this.bridges.values()) {
      if (bridge.expiresAt <= now || bridge.hostKind !== hostKind) continue;
      for (const s of this.collectBridgeSessions(bridge)) {
        if (s.archived === true) continue;
        const prev = deduped.get(s.sessionId);
        if (!prev || s.updatedAt > prev.updatedAt) {
          deduped.set(s.sessionId, s);
        }
      }
    }
    return [...deduped.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Aggregates all live external host sessions (excluding `archived === true`) together with
   * read-only native discovered sessions and genuine standalone Plexus sessions (`mode: "session"`).
   * Explicitly separates `hostOnline` from per-session `reachability` (`bridge_confirmed` |
   * `native_unverified` | `offline`) and suppresses archived bridge sessions from native resurrection.
   */
  listAggregatedSessions(opts: {
    host?: string;
    cwd?: string;
    cwdScope?: "all" | "exact";
    plexusSessions?: readonly SessionRecord[];
    nativeSessions?: readonly NativeHarnessSessionSummary[];
    archivedNativeKeys?: ReadonlySet<string>;
    platform?: NodeJS.Platform;
  } = {}): HostSessionDescriptor[] {
    const now = this.clock.now();
    this.pruneExpired(now);
    const platform = opts.platform ?? process.platform;
    const filterHost = normalizeOwnerHostKind(opts.host);
    const normCwd = opts.cwd?.trim()
      ? normalizePathForPlatformCompare(opts.cwd.trim(), platform)
      : undefined;
    const exactOnly = opts.cwdScope === "exact" && Boolean(normCwd);

    const onlineHostKinds = new Set<OwnerHostKind>();
    const archivedKeys = new Set<string>(opts.archivedNativeKeys ?? []);
    const deduped = new Map<string, HostSessionDescriptor>();

    for (const bridge of this.bridges.values()) {
      if (bridge.expiresAt <= now) continue;
      onlineHostKinds.add(bridge.hostKind);
      for (const [evSid, ev] of bridge.evictions.entries()) {
        if (ev.reason === "archived") {
          archivedKeys.add(`${bridge.hostKind}:${evSid}`);
        }
      }
      for (const s of this.collectBridgeSessions(bridge)) {
        const key = `${s.hostKind}:${s.sessionId}`;
        if (s.archived === true) {
          archivedKeys.add(key);
          continue;
        }
        if (filterHost && bridge.hostKind !== filterHost) continue;
        const prev = deduped.get(key);
        if (!prev || s.updatedAt > prev.updatedAt) {
          deduped.set(key, {
            ...s,
            hostOnline: true,
            reachability: "bridge_confirmed",
            bridgeOnline: true,
          });
        }
      }
    }

    // Merge read-only native/local sessions: enrich bridge-confirmed records or add unverified/offline entries.
    if (opts.nativeSessions) {
      for (const ns of opts.nativeSessions) {
        const mappedHost = normalizeOwnerHostKind(ns.harnessId);
        if (!mappedHost) continue;
        const key = `${mappedHost}:${ns.nativeSessionId}`;
        if (ns.archived === true) {
          archivedKeys.add(key);
          continue;
        }
        if (archivedKeys.has(key)) continue;
        if (filterHost && mappedHost !== filterHost) continue;

        const existing = deduped.get(key);
        const parsedOrigin = HostSessionDescriptorSchema.shape.origin.safeParse(ns.origin);
        const parsedPolicy = HostSessionDescriptorSchema.shape.permissionPolicy.safeParse(
          ns.permissionPolicy,
        );
        if (existing) {
          const bridgeTitle = existing.title?.trim() ?? "";
          const nativeTitle = ns.title?.trim() ?? "";
          const useNativeTitle = !bridgeTitle && Boolean(nativeTitle);
          deduped.set(key, {
            ...existing,
            ...(useNativeTitle
              ? {
                  title: nativeTitle.slice(0, 512),
                  ...(ns.titleFromContent !== undefined
                    ? { titleFromContent: ns.titleFromContent }
                    : {}),
                }
              : {}),
            ...(!existing.cwd && ns.cwd ? { cwd: ns.cwd } : {}),
            ...(!existing.projectId && ns.projectId ? { projectId: ns.projectId } : {}),
            ...(!existing.projectName && ns.projectName ? { projectName: ns.projectName } : {}),
            ...(!existing.model && ns.model ? { model: ns.model } : {}),
            ...(existing.turnCount === undefined && ns.turnCount !== undefined
              ? { turnCount: ns.turnCount }
              : {}),
            ...(!existing.firstPrompt && ns.firstPrompt ? { firstPrompt: ns.firstPrompt } : {}),
            ...(!existing.lastReplyPreview && ns.lastReplyPreview
              ? { lastReplyPreview: ns.lastReplyPreview }
              : {}),
            ...(!existing.source && ns.source ? { source: ns.source } : {}),
            ...(!existing.permissionPolicy && parsedPolicy.success && parsedPolicy.data
              ? { permissionPolicy: parsedPolicy.data }
              : {}),
            updatedAt: Math.max(existing.updatedAt, ns.updatedAt),
          });
        } else {
          const hostOnline = onlineHostKinds.has(mappedHost);
          deduped.set(key, {
            sessionId: ns.nativeSessionId,
            hostKind: mappedHost,
            title: ns.title.slice(0, 512),
            ...(ns.cwd ? { cwd: ns.cwd } : {}),
            ...(ns.projectId ? { projectId: ns.projectId } : {}),
            ...(ns.projectName ? { projectName: ns.projectName } : {}),
            origin: parsedOrigin.success && parsedOrigin.data ? parsedOrigin.data : "native",
            ...(ns.parentSessionId ? { parentSessionId: ns.parentSessionId } : {}),
            ...(parsedPolicy.success && parsedPolicy.data
              ? { permissionPolicy: parsedPolicy.data }
              : {}),
            ...(ns.model ? { model: ns.model } : {}),
            ...(ns.turnCount !== undefined ? { turnCount: ns.turnCount } : {}),
            ...(ns.firstPrompt ? { firstPrompt: ns.firstPrompt } : {}),
            ...(ns.lastReplyPreview ? { lastReplyPreview: ns.lastReplyPreview } : {}),
            ...(ns.source ? { source: ns.source } : {}),
            ...(ns.titleFromContent !== undefined
              ? { titleFromContent: ns.titleFromContent }
              : {}),
            hostOnline,
            reachability: hostOnline ? "native_unverified" : "offline",
            bridgeOnline: false,
            updatedAt: ns.updatedAt,
          });
        }
      }
    }

    if ((!filterHost || filterHost === "plexus") && opts.plexusSessions) {
      for (const ps of opts.plexusSessions) {
        if (!isStandalonePlexusSession(ps)) continue;
        const key = `plexus:${ps.sessionId}`;
        if (!deduped.has(key)) {
          const modelStr = ps.modelTarget
            ? `${ps.modelTarget.providerId}/${ps.modelTarget.modelId}`
            : undefined;
          deduped.set(key, {
            sessionId: ps.sessionId,
            hostKind: "plexus",
            title: (ps.role || ps.sessionId).slice(0, 512),
            cwd: ps.cwd,
            origin: "plexus",
            ...(modelStr ? { model: modelStr } : {}),
            source: "plexus",
            hostOnline: true,
            reachability: "bridge_confirmed",
            bridgeOnline: true,
            updatedAt: ps.updatedAt,
          });
        }
      }
    }

    let list = [...deduped.values()].filter((item) => !archivedKeys.has(`${item.hostKind}:${item.sessionId}`));

    if (exactOnly && normCwd) {
      list = list.filter(
        (item) =>
          Boolean(item.cwd) && normalizePathForPlatformCompare(item.cwd!, platform) === normCwd,
      );
    }

    list.sort((a, b) => {
      if (normCwd) {
        const aMatch = a.cwd
          ? normalizePathForPlatformCompare(a.cwd, platform) === normCwd
          : false;
        const bMatch = b.cwd
          ? normalizePathForPlatformCompare(b.cwd, platform) === normCwd
          : false;
        if (aMatch !== bMatch) return aMatch ? -1 : 1;
      }
      return b.updatedAt - a.updatedAt;
    });
    return list;
  }

  /** Queries a bridge's `/resolve-sessions` endpoint on demand with snapshot freshness verification. */
  async resolveSessionsRemote(
    hostKind: OwnerHostKind,
    sessionIds: readonly string[],
  ): Promise<HostSessionDescriptor[]> {
    if (sessionIds.length === 0) return [];
    const bridge = this.getActiveBridgeForHost(hostKind);
    if (!bridge || bridge.capabilities?.resolveSessions === false) return [];
    let snap = this.snapshotBridge(bridge);
    try {
      const res = await fetch(bridge.resolveSessionsUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bridge.callbackToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sessionIds }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { sessions?: unknown[] };
      if (!this.isBridgeSnapshotCurrent(bridge.bridgeId, snap)) {
        return [];
      }
      if (!Array.isArray(data.sessions)) return [];
      const out: HostSessionDescriptor[] = [];
      for (const item of data.sessions) {
        if (!item || typeof item !== "object") continue;
        const raw = item as Record<string, unknown>;
        const sid = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
        if (!sid) continue;
        const desc: HostSessionDescriptor = {
          sessionId: sid,
          hostKind: bridge.hostKind,
          bridgeId: bridge.bridgeId,
          ...(typeof raw.title === "string" ? { title: raw.title } : {}),
          ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
          ...(typeof raw.projectName === "string" ? { projectName: raw.projectName } : {}),
          ...(typeof raw.archived === "boolean" ? { archived: raw.archived } : {}),
          updatedAt:
            typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
              ? Math.floor(raw.updatedAt)
              : this.clock.now(),
        };
        const nextSnap = this.upsertBridgeSession(bridge.bridgeId, snap, desc);
        if (!nextSnap) break;
        snap = nextSnap;
        out.push(desc);
      }
      return out;
    } catch {
      return [];
    }
  }
}
