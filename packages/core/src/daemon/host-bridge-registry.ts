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
  capabilities?: HostBridgeCapabilities;
  sessions: Map<string, HostSessionDescriptor>;
  registeredAt: number;
  lastHeartbeatAt: number;
  expiresAt: number;
}

export interface HostBridgeRegistryOptions {
  clock?: Clock;
  probeHealth?: (healthUrl: string, callbackToken: string) => Promise<boolean | HealthProbeResult>;
  isPidAlive?: (pid: number) => boolean;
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

  constructor(options: HostBridgeRegistryOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.probeHealthFn = options.probeHealth ?? defaultProbeHealth;
    this.isPidAliveFn = options.isPidAlive ?? isLocalPidAlive;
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
    for (const [id, bridge] of this.bridges.entries()) {
      if (bridge.expiresAt <= now) {
        this.bridges.delete(id);
        continue;
      }
      if (bridge.pid !== undefined && !this.isPidAliveFn(bridge.pid)) {
        this.bridges.delete(id);
      }
    }
  }

  snapshotBridge(bridge: ActiveHostBridgeRecord): BridgeSnapshot {
    return {
      ref: bridge,
      epoch: bridge.epoch,
      mutationSeq: bridge.mutationSeq,
    };
  }

  /** True strictly when `bridge` is still the exact live registered generation in this registry (P1-20). */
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

  /** Controlled catalog write gateway: verifies snapshot freshness and advances `mutationSeq`. */
  upsertBridgeSession(
    bridgeId: string,
    snap: BridgeSnapshot,
    desc: HostSessionDescriptor,
  ): BridgeSnapshot | undefined {
    if (!this.isBridgeSnapshotCurrent(bridgeId, snap)) return undefined;
    snap.ref.sessions.set(desc.sessionId, {
      ...desc,
      hostKind: snap.ref.hostKind,
      bridgeId: snap.ref.bridgeId,
    });
    snap.ref.mutationSeq += 1;
    return this.snapshotBridge(snap.ref);
  }

  /**
   * Controlled catalog deletion gateway: returns `"stale"` if the bridge renewed, mutated its
   * catalog, or changed generation after `snap` was captured (preventing late 410s from deleting
   * newly confirmed entries or dead-lettering active sessions).
   */
  deleteBridgeSession(
    bridgeId: string,
    snap: BridgeSnapshot,
    sessionId: string,
  ): "deleted" | "stale" | "absent" {
    if (!this.isBridgeSnapshotCurrent(bridgeId, snap)) return "stale";
    if (!snap.ref.sessions.has(sessionId)) return "absent";
    snap.ref.sessions.delete(sessionId);
    snap.ref.mutationSeq += 1;
    return "deleted";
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
        ...(parsed.capabilities ? { capabilities: parsed.capabilities } : {}),
        sessions: sessionsMap,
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

    return {
      bridge: this.toSummary(committed, this.clock.now()),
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
    existing.mutationSeq += 1;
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
    existing.mutationSeq += 1;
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
   * Resolves the exact active bridge owning `(hostKind, sessionId)` (non-archived) when multiple
   * bridges for the same host are online simultaneously; falls back to the newest active bridge
   * for `hostKind` only when no bridge currently reports `sessionId`.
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
        const cached = b.sessions.get(sid);
        if (!cached || cached.archived === true) continue;
        if (!bestOwner || b.lastHeartbeatAt > bestOwner.lastHeartbeatAt) {
          bestOwner = b;
        }
      }
      if (bestOwner) return bestOwner;
    }
    return this.getActiveBridgeForHost(hostKind);
  }

  /** True strictly when an active bridge for `hostKind` currently reports non-archived `sessionId`. */
  hasSessionOnHost(hostKind: OwnerHostKind, sessionId: string): boolean {
    const found = this.findSessionDescriptor(sessionId, hostKind);
    return found !== undefined && found.archived !== true;
  }

  /**
   * Probes a specific active bridge's `/resolve-sessions` endpoint for `sessionId` with snapshot
   * freshness verification so stale responses never overwrite newer heartbeat/archived updates.
   */
  async resolveSessionOnBridge(
    bridge: ActiveHostBridgeRecord,
    sessionId: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<"found" | "not_found" | "stale" | "error"> {
    const sid = sessionId.trim();
    if (!sid) return "not_found";
    if (!this.isBridgeCurrent(bridge)) return "stale";
    const cached = bridge.sessions.get(sid);
    if (cached) return cached.archived === true ? "not_found" : "found";
    if (bridge.capabilities?.resolveSessions === false) return "not_found";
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
      if (!res.ok) return "error";
      const data = (await res.json()) as { sessions?: unknown[] };
      if (!this.isBridgeSnapshotCurrent(bridge.bridgeId, snap)) {
        return "stale";
      }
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
        const updatedSnap = this.upsertBridgeSession(bridge.bridgeId, snap, desc);
        if (!updatedSnap) return "stale";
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
      for (const s of bridge.sessions.values()) {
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
