import { resolve } from "node:path";
import {
  deriveBridgeSiblingUrl,
  HostBridgeHeartbeatSchema,
  HostBridgeRegistrationSchema,
  HostBridgeSessionsUpdateSchema,
  HostSessionDescriptorSchema,
  isLoopbackCallbackUrl,
  normalizeOwnerHostKind,
  type HostBridgeCapabilities,
  type HostBridgeRegistration,
  type HostBridgeSummary,
  type HostSessionDescriptor,
  type OwnerHostKind,
  type SessionRecord,
} from "@plexus/protocol";
import type { Clock } from "../kernel/clock.js";
import { systemClock } from "../kernel/clock.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const DEFAULT_LEASE_TTL_MS = 180_000;
const KETTU_DEFAULT_HEARTBEAT_MS = 300_000;
const KETTU_MIN_LEASE_TTL_MS = 720_000;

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
  capabilities?: HostBridgeCapabilities;
  sessions: Map<string, HostSessionDescriptor>;
  registeredAt: number;
  lastHeartbeatAt: number;
  expiresAt: number;
}

export interface HostBridgeRegistryOptions {
  clock?: Clock;
  probeHealth?: (healthUrl: string, callbackToken: string) => Promise<boolean>;
}

async function defaultProbeHealth(healthUrl: string, callbackToken: string): Promise<boolean> {
  try {
    const res = await fetch(healthUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${callbackToken}` },
      signal: AbortSignal.timeout(2_500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function computeLeaseTtl(hostKind: OwnerHostKind, heartbeatIntervalMs?: number, explicitLeaseTtlMs?: number): {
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

/**
 * In-memory authoritative registry for external host bridges (`kettu`, `antigravity`, future IDEs).
 * Enforces loopback-only callback URLs, keeps `callbackToken` strictly in process memory,
 * supports heartbeat/lease negotiation (eliminating Kettu 5m heartbeat lease gaps),
 * and aggregates live host session descriptors for exact-session `cwd`/permission lookup & UI switching.
 */
function maskBridgeCallbackUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length >= 2) {
      // Mask any path secret prefix (e.g. Kettu's `/<secret>/plexus/wakeup`) while preserving endpoint shape.
      const tail = segments.slice(-2).join("/");
      const maskedPrefix = segments.length > 2 ? "/[redacted]/" : "/";
      return `${parsed.origin}${maskedPrefix}${tail}`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[redacted]";
  }
}

export class HostBridgeRegistry {
  private readonly bridges = new Map<string, ActiveHostBridgeRecord>();
  private readonly clock: Clock;
  private readonly probeHealthFn: (healthUrl: string, callbackToken: string) => Promise<boolean>;

  constructor(options: HostBridgeRegistryOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.probeHealthFn = options.probeHealth ?? defaultProbeHealth;
  }

  private pruneExpired(now = this.clock.now()): void {
    for (const [id, bridge] of this.bridges.entries()) {
      // Keep stale bridges only briefly? Prune completely once expired past leaseTtl.
      if (bridge.expiresAt <= now) {
        this.bridges.delete(id);
      }
    }
  }

  async register(rawInput: unknown): Promise<{
    bridge: HostBridgeSummary;
    replacedExisting: boolean;
  }> {
    const parsed: HostBridgeRegistration = HostBridgeRegistrationSchema.parse(rawInput);
    if (!isLoopbackCallbackUrl(parsed.callbackUrl)) {
      throw new Error(
        `Host bridge callbackUrl must target loopback (127.0.0.1 / localhost / ::1); got "${parsed.callbackUrl}"`,
      );
    }

    const now = this.clock.now();
    this.pruneExpired(now);

    const existing = this.bridges.get(parsed.bridgeId);
    let replacedExisting = false;
    if (existing && existing.callbackUrl !== parsed.callbackUrl) {
      const sameToken = existing.callbackToken === parsed.callbackToken;
      const newerEpoch =
        parsed.epoch !== undefined && parsed.epoch > existing.epoch;
      if (!sameToken && !newerEpoch) {
        const stillAlive = await this.probeHealthFn(existing.healthUrl, existing.callbackToken);
        if (stillAlive) {
          throw new Error(
            `Bridge "${parsed.bridgeId}" is already registered and healthy at another callback endpoint`,
          );
        }
      }
      replacedExisting = true;
    } else if (existing) {
      replacedExisting = true;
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
        ? Math.max(parsed.epoch, existing ? existing.epoch + 1 : 1)
        : (existing?.epoch ?? 0) + 1;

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
      ...(parsed.capabilities ? { capabilities: parsed.capabilities } : {}),
      sessions: sessionsMap,
      registeredAt: existing?.registeredAt ?? now,
      lastHeartbeatAt: now,
      expiresAt: now + leaseTtlMs,
    };

    this.bridges.set(parsed.bridgeId, record);
    return {
      bridge: this.toSummary(record, now),
      replacedExisting,
    };
  }

  heartbeat(bridgeId: string, rawInput: unknown = {}): HostBridgeSummary | undefined {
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
    if (parsed.sessions) {
      existing.sessions.clear();
      for (const s of parsed.sessions) {
        existing.sessions.set(s.sessionId, {
          ...s,
          hostKind: existing.hostKind,
          bridgeId: existing.bridgeId,
        });
      }
    }
    return this.toSummary(existing, now);
  }

  updateSessions(bridgeId: string, rawInput: unknown): HostBridgeSummary | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    const existing = this.bridges.get(bridgeId);
    if (!existing) return undefined;
    const parsed = HostBridgeSessionsUpdateSchema.parse(rawInput);
    if (parsed.epoch !== undefined && parsed.epoch < existing.epoch) {
      return undefined;
    }
    if (parsed.replace) {
      existing.sessions.clear();
    }
    for (const s of parsed.sessions) {
      existing.sessions.set(s.sessionId, {
        ...s,
        hostKind: existing.hostKind,
        bridgeId: existing.bridgeId,
      });
    }
    existing.lastHeartbeatAt = now;
    existing.expiresAt = now + existing.leaseTtlMs;
    return this.toSummary(existing, now);
  }

  unregister(bridgeId: string, epoch?: number): boolean {
    const existing = this.bridges.get(bridgeId);
    if (!existing) return false;
    if (epoch !== undefined && epoch < existing.epoch) {
      return false;
    }
    return this.bridges.delete(bridgeId);
  }

  private toSummary(record: ActiveHostBridgeRecord, now = this.clock.now()): HostBridgeSummary {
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
      sessionCount: record.sessions.size,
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
   * Resolves the exact active bridge owning `(hostKind, sessionId)` when multiple bridges for the
   * same host are online simultaneously; falls back to the newest active bridge for `hostKind`
   * only when no bridge currently reports `sessionId`.
   */
  getActiveBridgeForSession(
    hostKind: OwnerHostKind,
    sessionId?: string,
  ): ActiveHostBridgeRecord | undefined {
    const now = this.clock.now();
    this.pruneExpired(now);
    const sid = sessionId?.trim();
    if (sid) {
      let bestOwner: ActiveHostBridgeRecord | undefined;
      for (const b of this.bridges.values()) {
        if (b.hostKind !== hostKind || b.expiresAt <= now) continue;
        if (!b.sessions.has(sid)) continue;
        if (!bestOwner || b.lastHeartbeatAt > bestOwner.lastHeartbeatAt) {
          bestOwner = b;
        }
      }
      if (bestOwner) return bestOwner;
    }
    return this.getActiveBridgeForHost(hostKind);
  }

  /** True strictly when `bridge` is still the exact live registered generation in this registry (P1-20). */
  isBridgeCurrent(bridge: ActiveHostBridgeRecord): boolean {
    const now = this.clock.now();
    const current = this.bridges.get(bridge.bridgeId);
    return current === bridge && current.expiresAt > now;
  }

  /** True strictly when an active bridge for `hostKind` currently reports `sessionId`. */
  hasSessionOnHost(hostKind: OwnerHostKind, sessionId: string): boolean {
    return this.findSessionDescriptor(sessionId, hostKind) !== undefined;
  }

  /**
   * Probes a specific active bridge's `/resolve-sessions` endpoint for `sessionId` (used when
   * multiple same-host bridges are online and `sessionId` fell past the 200-session catalog summary).
   */
  async resolveSessionOnBridge(
    bridge: ActiveHostBridgeRecord,
    sessionId: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<"found" | "not_found" | "error"> {
    const sid = sessionId.trim();
    if (!sid) return "not_found";
    if (bridge.sessions.has(sid)) return "found";
    if (bridge.capabilities?.resolveSessions === false) return "not_found";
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
      if (!res.ok) return "error";
      const data = (await res.json()) as { sessions?: unknown[] };
      if (!Array.isArray(data.sessions)) return "not_found";
      for (const item of data.sessions) {
        if (!item || typeof item !== "object") continue;
        const raw = item as Record<string, unknown>;
        const foundSid = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
        if (foundSid !== sid) continue;
        const parsedDesc = HostSessionDescriptorSchema.safeParse({
          ...raw,
          sessionId: foundSid,
          hostKind: bridge.hostKind,
          bridgeId: bridge.bridgeId,
          updatedAt:
            typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
              ? Math.floor(raw.updatedAt)
              : this.clock.now(),
        });
        const parsedOrigin = HostSessionDescriptorSchema.shape.origin.safeParse(raw.origin);
        const desc: HostSessionDescriptor = parsedDesc.success
          ? parsedDesc.data
          : {
              sessionId: foundSid,
              hostKind: bridge.hostKind,
              bridgeId: bridge.bridgeId,
              ...(typeof raw.title === "string" ? { title: raw.title } : {}),
              ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
              ...(typeof raw.projectName === "string" ? { projectName: raw.projectName } : {}),
              ...(raw.permissionPolicy === "read-only" ||
              raw.permissionPolicy === "ask" ||
              raw.permissionPolicy === "auto-edit" ||
              raw.permissionPolicy === "full-auto"
                ? { permissionPolicy: raw.permissionPolicy }
                : {}),
              ...(parsedOrigin.success && parsedOrigin.data ? { origin: parsedOrigin.data } : {}),
              ...(typeof raw.parentSessionId === "string"
                ? { parentSessionId: raw.parentSessionId }
                : {}),
              ...(typeof raw.archived === "boolean" ? { archived: raw.archived } : {}),
              updatedAt:
                typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
                  ? Math.floor(raw.updatedAt)
                  : this.clock.now(),
            };
        bridge.sessions.set(foundSid, desc);
        return desc.archived === true ? "not_found" : "found";
      }
      return "not_found";
    } catch {
      return "error";
    }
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
      const found = bridge.sessions.get(sid);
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
      for (const s of bridge.sessions.values()) {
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
   * Plexus-managed standalone sessions, optionally prioritizing exact `cwd` matches at the top.
   */
  listAggregatedSessions(opts: {
    host?: string;
    cwd?: string;
    plexusSessions?: readonly SessionRecord[];
  } = {}): HostSessionDescriptor[] {
    const now = this.clock.now();
    this.pruneExpired(now);
    const filterHost = normalizeOwnerHostKind(opts.host);
    const normCwd = opts.cwd?.trim() ? resolve(opts.cwd.trim()).toLowerCase() : undefined;

    const deduped = new Map<string, HostSessionDescriptor>();
    for (const bridge of this.bridges.values()) {
      if (bridge.expiresAt <= now) continue;
      if (filterHost && bridge.hostKind !== filterHost) continue;
      for (const s of bridge.sessions.values()) {
        if (s.archived === true) continue;
        const key = `${s.hostKind}:${s.sessionId}`;
        const prev = deduped.get(key);
        if (!prev || s.updatedAt > prev.updatedAt) {
          deduped.set(key, s);
        }
      }
    }

    if ((!filterHost || filterHost === "plexus") && opts.plexusSessions) {
      for (const ps of opts.plexusSessions) {
        if (ps.status === "cancelled" || ps.status === "failed") continue;
        if (ps.mode === "workflow") continue;
        const key = `plexus:${ps.sessionId}`;
        if (!deduped.has(key)) {
          deduped.set(key, {
            sessionId: ps.sessionId,
            hostKind: "plexus",
            title: ps.role || ps.sessionId,
            cwd: ps.cwd,
            origin: "plexus",
            ...(ps.parentSessionId ? { parentSessionId: ps.parentSessionId } : {}),
            updatedAt: ps.updatedAt,
          });
        }
      }
    }

    const list = [...deduped.values()];
    list.sort((a, b) => {
      if (normCwd) {
        const aMatch = a.cwd ? resolve(a.cwd).toLowerCase() === normCwd : false;
        const bMatch = b.cwd ? resolve(b.cwd).toLowerCase() === normCwd : false;
        if (aMatch !== bMatch) return aMatch ? -1 : 1;
      }
      return b.updatedAt - a.updatedAt;
    });
    return list;
  }

  /** Queries a bridge's `/resolve-sessions` endpoint on demand (for hosts with >200 sessions). */
  async resolveSessionsRemote(
    hostKind: OwnerHostKind,
    sessionIds: readonly string[],
  ): Promise<HostSessionDescriptor[]> {
    if (sessionIds.length === 0) return [];
    const bridge = this.getActiveBridgeForHost(hostKind);
    if (!bridge || bridge.capabilities?.resolveSessions === false) return [];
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
        bridge.sessions.set(sid, desc);
        out.push(desc);
      }
      return out;
    } catch {
      return [];
    }
  }
}
