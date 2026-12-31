// @ts-check
/// <reference types="@kettuai/plugin-api" />

/**
 * Plexus Multi-Host Wakeup Bridge for Kettu (API v1).
 *
 * Pure ES2022 sandbox script (zero Node.js globals, zero DOM, zero Buffer/TextEncoder).
 * - Opens a persistent Kettu loopback listener (`network.listen`) preserving its `/<secret>` path prefix.
 * - Registers this Kettu host with local PlexusDaemon over loopback using an in-memory Bearer callbackToken.
 * - Declares exact physical transport ceilings (`maxMessageChars: 100000`, `maxBodyBytes: 262144`).
 * - Syncs all 6 Kettu SessionOrigin types + exact projectPath + mapped permissionPolicy via staged `catalogVersion`-fenced `/sessions` batches and lease-only `/heartbeat`.
 * - Pushes immediate `lifecycle_event` updates on `session.archived` / `session.unarchived` and `session.turnEnded` notifications to `/events`.
 * - Delivers authoritative wakeups via `sessions.send({ id, text })` with 512-entry FIFO idempotency preserving `delivered` mode.
 */

const PLUGIN_VERSION = "0.1.7";
const LISTENER_NAME = "plexus-wakeup";
const DEFAULT_DAEMON_URL = "http://127.0.0.1:41777";
const HEARTBEAT_INTERVAL_MS = 300_000;
const LEASE_TTL_MS = 720_000;
const MAX_MESSAGE_CHARS = 100_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_OUTBOUND_BODY_BYTES = 220 * 1024;
const MAX_BATCH_SESSIONS = 500;
const MAX_TITLE_CHARS = 512;
const MAX_BODY_READ_MS = 10_000;
const MAX_WAKE_RING = 512;
const NOTIFY_COOLDOWN_MS = 60_000;
const SYNC_DEBOUNCE_MS = 300;

const STORAGE_BRIDGE_ID_KEY = "plexus.bridgeId.v1";
const STORAGE_EPOCH_KEY = "plexus.epoch.v1";
const STORAGE_WAKE_RING_KEY = "plexus.wakeRing.v1";
const STORAGE_WAKE_META_KEY = "plexus.wakeMeta.v1";

/** @type {readonly import('@kettuai/plugin-api').SessionOrigin[]} */
const ALL_KETTU_ORIGINS = ["user", "subagent", "routine", "task", "bot_main", "bot_work"];

/**
 * @typedef {object} WakeRingEntry
 * @property {string} id
 * @property {string} delivered
 * @property {number} at
 */

/**
 * @typedef {object} BridgeState
 * @property {string | null} bridgeId
 * @property {number} epoch
 * @property {number} catalogVersion
 * @property {number} localCatalogSeq
 * @property {number} syncBatchSeq
 * @property {number} turnEventSeq
 * @property {string | null} callbackToken
 * @property {string | null} listenerHandle
 * @property {string | null} listenerUrl
 * @property {string | null} callbackUrl
 * @property {string} daemonUrl
 * @property {boolean} registered
 * @property {number | null} lastHeartbeatAt
 * @property {number} lastSessionCount
 * @property {string | null} lastError
 * @property {number} lastNotifyAt
 * @property {Promise<boolean> | null} inFlight
 * @property {number | null} syncTimer
 */

/** @type {BridgeState} */
const regState = {
  bridgeId: null,
  epoch: 0,
  catalogVersion: 0,
  localCatalogSeq: 0,
  syncBatchSeq: 0,
  turnEventSeq: 0,
  callbackToken: null,
  listenerHandle: null,
  listenerUrl: null,
  callbackUrl: null,
  daemonUrl: DEFAULT_DAEMON_URL,
  registered: false,
  lastHeartbeatAt: null,
  lastSessionCount: 0,
  lastError: null,
  lastNotifyAt: 0,
  inFlight: null,
  syncTimer: null,
};

/** @type {Map<string, number>} Local eviction high-water marks (`sessionId -> localCatalogSeq`). */
const localEvictionSeqs = new Map();

/**
 * Pure ES2022 UTF-8 byte counter (no Buffer or TextEncoder required in sandbox).
 * @param {string} str
 * @returns {number}
 */
function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Constant-time string comparison for Bearer tokens.
 * @param {string} expected
 * @param {string} candidate
 * @returns {boolean}
 */
function timingSafeEqualStr(expected, candidate) {
  if (typeof expected !== "string" || typeof candidate !== "string") return false;
  const maxLen = Math.max(expected.length, candidate.length);
  let diff = expected.length ^ candidate.length;
  for (let i = 0; i < maxLen; i += 1) {
    const a = i < expected.length ? expected.charCodeAt(i) : 0;
    const b = i < candidate.length ? candidate.charCodeAt(i) : 0;
    diff |= a ^ b;
  }
  return diff === 0 && expected.length > 0;
}

/**
 * Validates that a daemon URL targets loopback strictly (http/https on 127.0.0.1, localhost, [::1]).
 * @param {string} raw
 * @returns {string | null}
 */
function normalizeLoopbackDaemonUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const match = /^(https?):\/\/(\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?(\/.*)?$/i.exec(trimmed);
  if (!match) return null;
  const proto = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  const port = match[3] ? Number(match[3]) : proto === "https" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const portSuffix = match[3] ? `:${port}` : "";
  return `${proto}://${host}${portSuffix}`;
}

/**
 * Masks the secret path segment of Kettu's listener URL for safe display in UI/tools.
 * @param {string | null} url
 * @returns {string}
 */
function maskListenerUrl(url) {
  if (!url) return "—";
  return url.replace(/(http:\/\/127\.0\.0\.1:\d+\/)[^/]+/i, "$1***");
}

/**
 * Maps Kettu session permission mode string into Plexus PermissionPolicy.
 * @param {string | null | undefined} mode
 * @returns {"full-auto" | "auto-edit" | "ask" | "read-only" | undefined}
 */
function mapKettuModeToPermissionPolicy(mode) {
  if (!mode || typeof mode !== "string") return undefined;
  const normalized = mode.trim().toLowerCase();
  if (
    normalized === "full-access" ||
    normalized === "full_access" ||
    normalized === "full-auto" ||
    normalized === "full" ||
    normalized === "auto" ||
    normalized === "bypass" ||
    normalized === "bypasspermissions" ||
    normalized === "yolo"
  ) {
    return "full-auto";
  }
  if (
    normalized === "accept-edits" ||
    normalized === "accept_edits" ||
    normalized === "auto-edit" ||
    normalized === "acceptedits"
  ) {
    return "auto-edit";
  }
  if (normalized === "read-only" || normalized === "readonly" || normalized === "plan") {
    return "read-only";
  }
  if (normalized === "ask" || normalized === "default") {
    return "ask";
  }
  return undefined;
}

/**
 * Maps a raw Kettu outcome string to Plexus HostBridgeTurnOutcome.
 * @param {unknown} raw
 * @returns {"end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "failed" | "error" | "limit" | "unknown" | undefined}
 */
function normalizeTurnOutcome(raw) {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (
    v === "end_turn" ||
    v === "max_tokens" ||
    v === "max_turn_requests" ||
    v === "refusal" ||
    v === "cancelled" ||
    v === "failed" ||
    v === "error" ||
    v === "limit" ||
    v === "unknown"
  ) {
    return v;
  }
  return "unknown";
}

/**
 * Derives authoritative live `runtimeState` from Kettu `SessionInfo`, separating foreground /
 * reporting-back turn activity from independent non-reporting background timers/monitors per
 * official `SessionBackground` contract.
 * @param {import('@kettuai/plugin-api').SessionInfo} info
 * @returns {"busy" | "idle" | "unknown"}
 */
function deriveKettuRuntimeState(info) {
  if (!info || typeof info !== "object") return "unknown";
  const st = info.state;
  const doing = info.doing ?? null;
  const turnStartedAt = info.turnStartedAt ?? null;
  const waiting =
    typeof info.waiting === "number" && Number.isFinite(info.waiting) ? info.waiting : 0;
  const bg = info.background ?? null;

  const bgHasValidShape =
    bg === null ||
    (typeof bg === "object" &&
      typeof bg.reportsBack === "boolean" &&
      typeof bg.other === "boolean");
  const bgReportingOrOther =
    bg !== null &&
    typeof bg === "object" &&
    (bg.reportsBack === true || bg.other === true);

  if (
    st === "running" ||
    st === "starting" ||
    st === "awaiting_permission" ||
    doing !== null ||
    turnStartedAt !== null ||
    waiting > 0 ||
    bgReportingOrOther
  ) {
    return "busy";
  }

  if (
    (st === "ready" || st === "closed" || st === "failed") &&
    doing === null &&
    turnStartedAt === null &&
    waiting === 0 &&
    bgHasValidShape
  ) {
    return "idle";
  }

  // Conservative fallback (including auth_required or untyped/malformed background objects)
  return "unknown";
}

/**
 * Converts a Kettu SessionInfo into a Plexus HostSessionDescriptor.
 * @param {import('@kettuai/plugin-api').SessionInfo} info
 */
function toHostSessionDescriptor(info) {
  const cwd =
    typeof info.projectPath === "string" && info.projectPath.trim()
      ? info.projectPath.trim()
      : typeof info.project === "string" && info.project.trim()
        ? info.project.trim()
        : undefined;
  const rawPolicy = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (info))
    .permissionPolicy;
  const explicitPolicy =
    rawPolicy === "read-only" ||
    rawPolicy === "ask" ||
    rawPolicy === "auto-edit" ||
    rawPolicy === "full-auto"
      ? rawPolicy
      : undefined;
  const permissionPolicy = mapKettuModeToPermissionPolicy(info.mode) ?? explicitPolicy;
  const rawTitle = typeof info.title === "string" ? info.title.trim() : "";
  const title = rawTitle.length > MAX_TITLE_CHARS ? rawTitle.slice(0, MAX_TITLE_CHARS) : rawTitle;
  /** @type {Record<string, unknown>} */
  const desc = {
    sessionId: info.id,
    hostKind: "kettu",
    ...(regState.bridgeId ? { bridgeId: regState.bridgeId } : {}),
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(typeof info.projectKey === "string" && info.projectKey.trim()
      ? { projectId: info.projectKey.trim() }
      : {}),
    ...(typeof info.projectName === "string" && info.projectName.trim()
      ? { projectName: info.projectName.trim() }
      : {}),
    ...(info.origin ? { origin: info.origin } : {}),
    ...(typeof info.parentId === "string" && info.parentId.trim()
      ? { parentSessionId: info.parentId.trim() }
      : {}),
    archived: Boolean(info.archived),
    ...(permissionPolicy ? { permissionPolicy } : {}),
    updatedAt:
      typeof info.updatedAt === "number" && Number.isFinite(info.updatedAt) && info.updatedAt >= 0
        ? Math.floor(info.updatedAt)
        : Date.now(),
  };
  return desc;
}

/**
 * Builds a JSON ListenerAnswer (always stringified body per Kettu Plugin API).
 * @param {number} status
 * @param {unknown} payload
 * @returns {import('@kettuai/plugin-api').ListenerAnswer}
 */
function jsonAnswer(status, payload) {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  };
}

/**
 * Reads an HTTP request body from either direct `req.body` or streaming `req.bodyHandle`.
 * Enforces 256 KiB byte cap and 10s read timeout, always closing `bodyHandle` in `finally`.
 * @param {import('@kettuai/plugin-api').ListenerRequest} req
 * @returns {Promise<{ ok: true, text: string } | { ok: false, status: number, code?: string, error: string }>}
 */
async function readRequestBodyText(req) {
  if (!req.bodyHandle) {
    if (req.body === null || req.body === undefined) {
      return { ok: true, text: "" };
    }
    if (req.encoding === "base64") {
      try {
        const decoded = await kettu.call("encoding.base64Decode", {
          data: req.body,
          output: "utf8",
        });
        if (decoded.byteLength > MAX_BODY_BYTES) {
          return {
            ok: false,
            status: 413,
            code: "payload_too_large",
            error: "Request body exceeds 256 KiB limit",
          };
        }
        return { ok: true, text: decoded.text ?? "" };
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error: `Invalid base64 request body: ${errorMessage(err)}`,
        };
      }
    }
    if (utf8ByteLength(req.body) > MAX_BODY_BYTES) {
      return {
        ok: false,
        status: 413,
        code: "payload_too_large",
        error: "Request body exceeds 256 KiB limit",
      };
    }
    return { ok: true, text: req.body };
  }

  const handle = req.bodyHandle;
  const deadline = Date.now() + MAX_BODY_READ_MS;
  let totalBytes = 0;
  let text = "";
  const TIMEOUT_SENTINEL = Symbol("body_read_timeout");
  try {
    for (;;) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { ok: false, status: 408, error: "Timed out reading request body" };
      }
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const readPromise = kettu.call("network.read", handle, { encoding: "text" });
      readPromise.catch(() => {});
      const raceResult = await Promise.race([
        readPromise,
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(TIMEOUT_SENTINEL), remainingMs);
        }),
      ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
      if (raceResult === TIMEOUT_SENTINEL) {
        return { ok: false, status: 408, error: "Timed out reading request body" };
      }
      const chunk = /** @type {{ data?: string | null; done?: boolean }} */ (raceResult);
      if (chunk.data) {
        totalBytes += utf8ByteLength(chunk.data);
        if (totalBytes > MAX_BODY_BYTES) {
          return {
            ok: false,
            status: 413,
            code: "payload_too_large",
            error: "Request body exceeds 256 KiB limit",
          };
        }
        text += chunk.data;
      }
      if (chunk.done) break;
    }
    return { ok: true, text };
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: `Failed reading request stream: ${errorMessage(err)}`,
    };
  } finally {
    try {
      await kettu.call("network.close", handle);
    } catch {
      // Ignore already-closed handle errors.
    }
  }
}

/**
 * Safely extracts an error message across VM/sandbox realm boundaries.
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return String(err ?? "");
}

/**
 * Escapes regex metacharacters in a literal string.
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks whether an error thrown by Kettu's `sessions.get` / `sessions.send` / `sessions.queue`
 * is an official target-session-missing or archived condition (never guesses 410 on transient errors).
 * @param {unknown} err
 * @param {string} [targetSessionId]
 * @returns {boolean}
 */
function isOfficialSessionNotFoundError(err, targetSessionId) {
  const msg = errorMessage(err).replace(/^error:\s*/i, "").trim();
  if (!msg) return false;
  if (targetSessionId) {
    const escapedId = escapeRegExp(targetSessionId);
    if (
      new RegExp(`^no session(?:\\s+|:\\s*)${escapedId}(?:$|[.,;:])`, "i").test(msg) ||
      new RegExp(
        `^session\\s+["'\`]?${escapedId}["'\`]?\\s+(?:not found|does not exist|is archived|archived|deleted)(?:$|[.,;:])`,
        "i",
      ).test(msg) ||
      new RegExp(`^unknown session(?:\\s+|:\\s*)${escapedId}(?:$|[.,;:])`, "i").test(msg)
    ) {
      return true;
    }
  }
  if (
    /\b(?:transport|endpoint|socket|pipe|ipc|rpc|network|connection|timeout|manager|metadata|cache|store|index|provider|service|bus|channel|queue|lock|busy|sqlite|db)\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return (
    /^no session(?:\s+found)?$/i.test(msg) ||
    /^session\s+(?:not found|does not exist|is archived|archived|deleted)$/i.test(msg) ||
    /^unknown session$/i.test(msg)
  );
}

/**
 * Detects deterministic Kettu message-length overflow errors so callers receive HTTP 413 instead of 503.
 * @param {unknown} err
 * @returns {boolean}
 */
function isMessageTooLongError(err) {
  const msg = errorMessage(err).toLowerCase();
  return (
    (msg.includes("too long") ||
      msg.includes("too large") ||
      msg.includes("exceeds") ||
      msg.includes("length limit") ||
      msg.includes("100000") ||
      msg.includes("100,000")) &&
    (msg.includes("text") || msg.includes("message") || msg.includes("char") || msg.includes("body"))
  );
}

/** @type {Map<string, Promise<import('@kettuai/plugin-api').ListenerAnswer>>} */
const inFlightWakes = new Map();
/**
 * Tracks wakeIds whose `sessions.send()` already succeeded in this process while `storage.set()`
 * failed transiently, retaining `{ delivered, at }` so retries persist without re-sending.
 * @type {Map<string, { delivered: string; at: number }>}
 */
const deliveredPendingPersist = new Map();
/** @type {string[] | null} */
let wakeRingCache = null;
/** @type {Record<string, { delivered: string; at: number }> | null} */
let wakeMetaCache = null;
/** @type {Promise<void>} */
let wakeRingChain = Promise.resolve();

/**
 * Serializes all reads and writes to the 512-entry FIFO wakeId ring.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function serializeWakeRingOp(fn) {
  const next = wakeRingChain.then(fn, fn);
  wakeRingChain = next.then(
    () => {},
    () => {},
  );
  return next;
}

/**
 * Loads the persisted wakeId ring (`string[]`) and delivery-mode metadata (`{ delivered, at }`) once.
 * @returns {Promise<{ ring: string[]; meta: Record<string, { delivered: string; at: number }> }>}
 */
async function ensureWakeRingLoaded() {
  if (wakeRingCache === null) {
    const raw = await kettu.call("storage.get", STORAGE_WAKE_RING_KEY);
    wakeRingCache = Array.isArray(raw)
      ? raw.filter((item) => typeof item === "string" && item.length > 0).slice(-MAX_WAKE_RING)
      : [];
  }
  if (wakeMetaCache === null) {
    const rawMeta = await kettu.call("storage.get", STORAGE_WAKE_META_KEY);
    /** @type {Record<string, { delivered: string; at: number }>} */
    const parsedMeta = {};
    if (rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)) {
      for (const [k, v] of Object.entries(rawMeta)) {
        if (v && typeof v === "object" && typeof v.delivered === "string") {
          parsedMeta[k] = {
            delivered: v.delivered,
            at: typeof v.at === "number" ? v.at : 0,
          };
        }
      }
    }
    wakeMetaCache = parsedMeta;
  }
  return { ring: wakeRingCache, meta: wakeMetaCache };
}

/**
 * Checks whether a wakeId has already been committed to the serialized 512-entry FIFO ring.
 * @param {string} wakeId
 * @returns {Promise<WakeRingEntry | undefined>}
 */
function getCommittedWakeEntry(wakeId) {
  return serializeWakeRingOp(async () => {
    const { ring, meta } = await ensureWakeRingLoaded();
    if (!ring.includes(wakeId)) return undefined;
    const entry = meta[wakeId];
    return {
      id: wakeId,
      delivered: entry?.delivered ?? "sent",
      at: entry?.at ?? 0,
    };
  });
}

/**
 * Atomically appends a wakeId to the 512-entry FIFO `string[]` ring and commits its `{ delivered, at }` metadata.
 * @param {string} wakeId
 * @param {string} delivered
 * @returns {Promise<void>}
 */
function commitWakeEntry(wakeId, delivered) {
  return serializeWakeRingOp(async () => {
    const { ring, meta } = await ensureWakeRingLoaded();
    const nextRing = ring.filter((id) => id !== wakeId);
    nextRing.push(wakeId);
    while (nextRing.length > MAX_WAKE_RING) {
      const evicted = nextRing.shift();
      if (evicted) delete meta[evicted];
    }
    const nextMeta = { ...meta, [wakeId]: { delivered, at: Date.now() } };
    await kettu.call("storage.set", STORAGE_WAKE_RING_KEY, nextRing);
    wakeRingCache = nextRing;
    wakeMetaCache = nextMeta;
    try {
      await kettu.call("storage.set", STORAGE_WAKE_META_KEY, nextMeta);
    } catch {
      // Keep in-memory delivery metadata; ring commit already succeeded.
    }
  });
}

/**
 * Ensures persistent bridgeId, monotonic epoch, in-memory callbackToken, and Kettu loopback listener.
 */
async function ensureIdentityAndListener() {
  if (!regState.bridgeId) {
    const storedId = await kettu.call("storage.get", STORAGE_BRIDGE_ID_KEY);
    if (typeof storedId === "string" && storedId.trim().length > 0) {
      regState.bridgeId = storedId.trim();
    } else {
      const rand = await kettu.call("random.bytes", 8);
      regState.bridgeId = `kettu_${rand}`;
      await kettu.call("storage.set", STORAGE_BRIDGE_ID_KEY, regState.bridgeId);
    }
  }
  if (regState.epoch === 0) {
    const storedEpoch = await kettu.call("storage.get", STORAGE_EPOCH_KEY);
    const prev =
      typeof storedEpoch === "number" && Number.isInteger(storedEpoch) && storedEpoch >= 0
        ? storedEpoch
        : 0;
    regState.epoch = prev + 1;
    await kettu.call("storage.set", STORAGE_EPOCH_KEY, regState.epoch);
  }
  if (!regState.callbackToken) {
    regState.callbackToken = await kettu.call("random.bytes", 32);
  }
  if (!regState.listenerUrl || !regState.callbackUrl) {
    const listener = await kettu.call("network.listen", { name: LISTENER_NAME });
    regState.listenerHandle = listener.handle;
    regState.listenerUrl = listener.url;
    regState.callbackUrl = `${listener.url.replace(/\/+$/, "")}/plexus/wakeup`;
  }
}

/**
 * Collects active Kettu sessions across all registered projects and all 6 SessionOrigin kinds
 * within official `@kettuai/plugin-api` v1 bounds (`limit <= 200`), deduplicated by session ID.
 * Captures pre-collection `baseCatalogVersion` and monotonic `sourceSeq` before enumerating,
 * stripping any session evicted locally after snapshot.
 */
async function collectKettuSessionsSnapshot() {
  const baseCatalogVersion = regState.catalogVersion;
  const sourceSeq = ++regState.localCatalogSeq;

  /** @type {Map<string, import('@kettuai/plugin-api').SessionInfo>} */
  const byId = new Map();
  /** @param {{ sessions?: import('@kettuai/plugin-api').SessionInfo[] } | null | undefined} res */
  const absorb = (res) => {
    const list = Array.isArray(res?.sessions) ? res.sessions : [];
    for (const info of list) {
      if (!info || typeof info.id !== "string" || !info.id) continue;
      const prev = byId.get(info.id);
      if (!prev || (info.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
        byId.set(info.id, info);
      }
    }
  };

  for (const origin of ALL_KETTU_ORIGINS) {
    try {
      const res = await kettu.call("sessions.list", {
        origins: [origin],
        includeSubagents: origin === "subagent",
        includeArchived: false,
        limit: 200,
      });
      absorb(res);
    } catch {
      // Fall back to combined scan below if per-origin filter fails on a test stub.
    }
  }

  if (byId.size === 0) {
    const res = await kettu.call("sessions.list", {
      origins: [...ALL_KETTU_ORIGINS],
      includeSubagents: true,
      includeArchived: false,
      limit: 200,
    });
    absorb(res);
  }

  try {
    const projRes = await kettu.call("workspace.projects", { includeArchived: false });
    const projects = Array.isArray(projRes?.projects) ? projRes.projects : [];
    for (const proj of projects) {
      const rawProj = /** @type {{ projectKey?: unknown; key?: unknown }} */ (
        /** @type {unknown} */ (proj)
      );
      const projectKey =
        typeof rawProj?.projectKey === "string"
          ? rawProj.projectKey.trim()
          : typeof rawProj?.key === "string"
            ? rawProj.key.trim()
            : "";
      if (!projectKey) continue;
      let projectGotAny = false;
      for (const origin of ALL_KETTU_ORIGINS) {
        try {
          const res = await kettu.call("sessions.list", {
            projectKey,
            origins: [origin],
            includeSubagents: origin === "subagent",
            includeArchived: false,
            limit: 200,
          });
          const before = byId.size;
          absorb(res);
          if (byId.size > before) projectGotAny = true;
        } catch {
          // Ignore individual project × origin query errors cleanly.
        }
      }
      if (!projectGotAny) {
        try {
          const res = await kettu.call("sessions.list", {
            projectKey,
            origins: [...ALL_KETTU_ORIGINS],
            includeSubagents: true,
            includeArchived: false,
            limit: 200,
          });
          absorb(res);
        } catch {
          // Ignore individual project fallback query errors cleanly.
        }
      }
    }
  } catch {
    // Graceful degradation when `workspace.read` is absent or unavailable.
  }

  // Strip any session that was evicted/archived locally while enumeration was in flight!
  const mapped = [...byId.values()]
    .filter((info) => {
      const evSeq = localEvictionSeqs.get(info.id);
      return evSeq === undefined || evSeq <= sourceSeq;
    })
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map(toHostSessionDescriptor);
  regState.lastSessionCount = mapped.length;
  return { sessions: mapped, baseCatalogVersion, sourceSeq };
}

/**
 * Emits a throttled system notification when enabled by user settings.
 * @param {string} title
 * @param {string} body
 */
async function notifyFailureIfEnabled(title, body) {
  try {
    const enabled = await kettu.call("settings.get", "notifyOnFailure");
    if (!enabled) return;
    const now = Date.now();
    if (now - regState.lastNotifyAt < NOTIFY_COOLDOWN_MS) return;
    regState.lastNotifyAt = now;
    await kettu.call("system.notify", {
      id: "plexus-bridge-alert",
      title,
      body,
    });
  } catch {
    // Ignore notification restrictions in headless/test hosts.
  }
}

/**
 * Updates the concise single-line plugin status bar text.
 * @param {string} text
 */
async function setStatusLine(text) {
  try {
    await kettu.call("status.set", text.slice(0, 120));
  } catch {
    // Ignore status errors.
  }
}

/**
 * Reads configured loopback daemonUrl and secret daemonToken.
 */
async function readDaemonConfig() {
  const rawUrl = await kettu.call("settings.get", "daemonUrl");
  const urlStr = typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim() : DEFAULT_DAEMON_URL;
  const daemonUrl = normalizeLoopbackDaemonUrl(urlStr);
  const daemonToken = await kettu.call("settings.secret", "daemonToken");
  return {
    daemonUrl,
    rawUrl: urlStr,
    daemonToken: typeof daemonToken === "string" && daemonToken.trim() ? daemonToken.trim() : null,
  };
}

/**
 * Synchronizes `regState.epoch` and `regState.catalogVersion` with authoritative values from PlexusDaemon.
 * @param {string | undefined} bodyText
 */
async function adoptServerMetadata(bodyText) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return;
  try {
    const parsed = JSON.parse(bodyText);
    const serverEpoch = parsed?.bridge?.epoch;
    if (
      typeof serverEpoch === "number" &&
      Number.isInteger(serverEpoch) &&
      serverEpoch > regState.epoch
    ) {
      regState.epoch = serverEpoch;
      await kettu.call("storage.set", STORAGE_EPOCH_KEY, regState.epoch);
    }
    const serverCatVer =
      typeof parsed?.catalogVersion === "number"
        ? parsed.catalogVersion
        : typeof parsed?.bridge?.catalogVersion === "number"
          ? parsed.bridge.catalogVersion
          : undefined;
    if (
      typeof serverCatVer === "number" &&
      Number.isInteger(serverCatVer) &&
      serverCatVer >= 0
    ) {
      regState.catalogVersion = Math.max(regState.catalogVersion, serverCatVer);
    }
  } catch {
    // Ignore non-JSON or minimal daemon replies.
  }
}

/**
 * Splits a session list into byte-bounded staged batches strictly under `MAX_OUTBOUND_BODY_BYTES`.
 * @param {Array<Record<string, unknown>>} sessions
 * @param {(batch: Array<Record<string, unknown>>, idx: number, isFinal: boolean) => string} buildBatchBody
 * @returns {Array<{ body: string; count: number }>}
 */
function buildStagedSessionBatches(sessions, buildBatchBody) {
  if (sessions.length === 0) {
    return [{ body: buildBatchBody([], 0, true), count: 0 }];
  }
  /** @type {Array<Array<Record<string, unknown>>>} */
  const rawChunks = [];
  let idx = 0;
  while (idx < sessions.length) {
    /** @type {Array<Record<string, unknown>>} */
    const chunk = [];
    const chunkIdx = rawChunks.length;
    while (idx < sessions.length && chunk.length < MAX_BATCH_SESSIONS) {
      chunk.push(sessions[idx]);
      if (utf8ByteLength(buildBatchBody(chunk, chunkIdx, false)) > MAX_OUTBOUND_BODY_BYTES) {
        chunk.pop();
        if (chunk.length === 0) {
          const trimmed = { ...sessions[idx] };
          delete trimmed.title;
          chunk.push(trimmed);
          idx += 1;
        }
        break;
      }
      idx += 1;
    }
    if (chunk.length > 0) {
      rawChunks.push(chunk);
    }
  }
  return rawChunks.map((chunk, i) => ({
    body: buildBatchBody(chunk, i, i === rawChunks.length - 1),
    count: chunk.length,
  }));
}

/**
 * Splits a session list for initial `/register` plus optional staged overflow chunks.
 * @param {Array<Record<string, unknown>>} sessions
 * @param {(batch: Array<Record<string, unknown>>) => string} buildPrimaryBody
 * @param {(batch: Array<Record<string, unknown>>) => string} buildChunkBody
 */
function packRegisterPayloadsWithinLimit(sessions, buildPrimaryBody, buildChunkBody) {
  if (sessions.length <= MAX_BATCH_SESSIONS) {
    const fullBody = buildPrimaryBody(sessions);
    if (utf8ByteLength(fullBody) <= MAX_OUTBOUND_BODY_BYTES) {
      return { primaryBody: fullBody, primaryCount: sessions.length, overflowChunks: [] };
    }
  }
  /** @type {Array<Record<string, unknown>>} */
  const primaryBatch = [];
  let idx = 0;
  while (idx < sessions.length && primaryBatch.length < MAX_BATCH_SESSIONS) {
    primaryBatch.push(sessions[idx]);
    if (utf8ByteLength(buildPrimaryBody(primaryBatch)) > MAX_OUTBOUND_BODY_BYTES) {
      primaryBatch.pop();
      break;
    }
    idx += 1;
  }
  const primaryBody = buildPrimaryBody(primaryBatch);
  /** @type {Array<{ body: string; count: number }>} */
  const overflowChunks = [];
  while (idx < sessions.length) {
    /** @type {Array<Record<string, unknown>>} */
    const chunk = [];
    while (idx < sessions.length && chunk.length < MAX_BATCH_SESSIONS) {
      chunk.push(sessions[idx]);
      if (utf8ByteLength(buildChunkBody(chunk)) > MAX_OUTBOUND_BODY_BYTES) {
        chunk.pop();
        if (chunk.length === 0) {
          const trimmed = { ...sessions[idx] };
          delete trimmed.title;
          chunk.push(trimmed);
          idx += 1;
        }
        break;
      }
      idx += 1;
    }
    if (chunk.length > 0) {
      overflowChunks.push({ body: buildChunkBody(chunk), count: chunk.length });
    }
  }
  return { primaryBody, primaryCount: primaryBatch.length, overflowChunks };
}

/**
 * Posts an array of `/sessions` batches sequentially, propagating any chunk failure accurately.
 * @param {string} daemonUrl
 * @param {Record<string, string>} headers
 * @param {Array<{ body: string; count: number }>} batches
 * @returns {Promise<{ ok: boolean; syncedCount: number; status?: number; error?: string }>}
 */
async function postSessionBatches(daemonUrl, headers, batches) {
  if (!regState.bridgeId || batches.length === 0) {
    return { ok: true, syncedCount: 0 };
  }
  let syncedCount = 0;
  for (const batch of batches) {
    try {
      const res = await kettu.call(
        "network.fetch",
        `${daemonUrl}/api/host/bridges/${encodeURIComponent(regState.bridgeId)}/sessions`,
        {
          method: "POST",
          headers,
          body: batch.body,
          timeoutMs: 10_000,
        },
      );
      if (res.status >= 200 && res.status < 300) {
        await adoptServerMetadata(res.body);
        syncedCount += batch.count;
      } else {
        return {
          ok: false,
          syncedCount,
          status: res.status,
          error: `Session chunk sync failed (HTTP ${res.status})`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        syncedCount,
        error: `Session chunk sync failed: ${errorMessage(err)}`,
      };
    }
  }
  return { ok: true, syncedCount };
}

/**
 * Sends a targeted `updateKind: "lifecycle_event"` catalog update immediately on
 * `session.archived` or `session.unarchived`, carrying monotonic `sourceSeq`.
 * @param {import('@kettuai/plugin-api').SessionInfo} sessionInfo
 * @param {boolean} archived
 */
async function pushLifecycleSessionEvent(sessionInfo, archived) {
  if (!sessionInfo || typeof sessionInfo.id !== "string" || !sessionInfo.id) return;
  const sourceSeq = ++regState.localCatalogSeq;
  if (archived) {
    localEvictionSeqs.set(sessionInfo.id, sourceSeq);
  } else {
    localEvictionSeqs.delete(sessionInfo.id);
  }
  if (!regState.registered || !regState.bridgeId) {
    scheduleSessionSync();
    return;
  }
  const { daemonUrl, daemonToken } = await readDaemonConfig();
  if (!daemonUrl || !daemonToken) return;
  try {
    const desc = { ...toHostSessionDescriptor(sessionInfo), archived };
    const res = await kettu.call(
      "network.fetch",
      `${daemonUrl}/api/host/bridges/${encodeURIComponent(regState.bridgeId)}/sessions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${daemonToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          epoch: regState.epoch,
          replace: false,
          updateKind: "lifecycle_event",
          sourceSeq,
          sessions: [desc],
        }),
        timeoutMs: 10_000,
      },
    );
    if (res.status >= 200 && res.status < 300) {
      await adoptServerMetadata(res.body);
    }
  } catch {
    scheduleSessionSync();
  }
}

/**
 * Forwards `session.turnEnded` to PlexusDaemon `/api/host/bridges/:id/events` using real
 * `evt.outcome` and authoritative `evt.session?.lastTurn?.endedAt` (NEVER fabricated `Date.now()`).
 * @param {{ session?: import('@kettuai/plugin-api').SessionInfo; outcome?: string; durationMs?: number } | null | undefined} evt
 */
async function forwardTurnEndedEvent(evt) {
  const sessionObj = evt?.session;
  const sid =
    typeof sessionObj?.id === "string" && sessionObj.id.trim()
      ? sessionObj.id.trim()
      : typeof (/** @type {{ id?: unknown }} */ (/** @type {unknown} */ (evt)))?.id === "string"
        ? String((/** @type {{ id?: unknown }} */ (/** @type {unknown} */ (evt))).id).trim()
        : "";
  if (!sid || !regState.registered || !regState.bridgeId) return;
  const { daemonUrl, daemonToken } = await readDaemonConfig();
  if (!daemonUrl || !daemonToken) return;

  const eventId = `kettu_turn_${regState.bridgeId}_${regState.epoch}_${++regState.turnEventSeq}_${sid}`;
  const rawLastTurn = sessionObj?.lastTurn ?? null;
  const authoritativeEndedAt =
    typeof rawLastTurn?.endedAt === "number" && Number.isFinite(rawLastTurn.endedAt)
      ? Math.max(0, Math.floor(rawLastTurn.endedAt))
      : undefined;
  const outcome = normalizeTurnOutcome(evt?.outcome ?? rawLastTurn?.outcome);
  const durationMs =
    typeof evt?.durationMs === "number" && Number.isFinite(evt.durationMs)
      ? Math.max(0, Math.floor(evt.durationMs))
      : typeof rawLastTurn?.durationMs === "number" && Number.isFinite(rawLastTurn.durationMs)
        ? Math.max(0, Math.floor(rawLastTurn.durationMs))
        : undefined;

  /** @type {Record<string, unknown>} */
  const payload = {
    eventId,
    epoch: regState.epoch,
    type: "session.turnEnded",
    hostKind: "kettu",
    hostSessionId: sid,
    ...(outcome ? { outcome } : {}),
    ...(authoritativeEndedAt !== undefined ? { endedAt: authoritativeEndedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(sessionObj
      ? {
          session: {
            id: sid,
            ...(typeof sessionObj.state === "string" ? { state: sessionObj.state } : {}),
            ...(typeof sessionObj.archived === "boolean" ? { archived: sessionObj.archived } : {}),
            ...(rawLastTurn !== undefined
              ? {
                  lastTurn: rawLastTurn
                    ? {
                        ...(normalizeTurnOutcome(rawLastTurn.outcome)
                          ? { outcome: normalizeTurnOutcome(rawLastTurn.outcome) }
                          : {}),
                        ...(typeof rawLastTurn.endedAt === "number"
                          ? { endedAt: Math.max(0, Math.floor(rawLastTurn.endedAt)) }
                          : {}),
                        ...(rawLastTurn.durationMs !== undefined
                          ? { durationMs: rawLastTurn.durationMs }
                          : {}),
                      }
                    : null,
                }
              : {}),
          },
        }
      : {}),
  };

  try {
    await kettu.call(
      "network.fetch",
      `${daemonUrl}/api/host/bridges/${encodeURIComponent(regState.bridgeId)}/events`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${daemonToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        timeoutMs: 10_000,
      },
    );
  } catch {
    // Best-effort fast-path push; Core verifier converges cleanly from threads.db + resolve-sessions.
  }
}

/**
 * Registers or refreshes the Kettu host bridge with PlexusDaemon (single-flight safe).
 * Sends lease-only `POST /heartbeat` (omitting `sessions`) and staged `baseCatalogVersion`-fenced
 * `POST /sessions` batches.
 * @param {{ forceRegister?: boolean; leaseOnly?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
async function syncWithDaemon(opts = {}) {
  if (regState.inFlight) {
    return regState.inFlight;
  }
  const run = (async () => {
    try {
      await ensureIdentityAndListener();
      const { daemonUrl, rawUrl, daemonToken } = await readDaemonConfig();
      if (!daemonUrl) {
        regState.registered = false;
        regState.lastError = `Invalid non-loopback daemonUrl: ${rawUrl}`;
        await setStatusLine("Plexus daemonUrl must be loopback");
        return false;
      }
      regState.daemonUrl = daemonUrl;
      if (!daemonToken) {
        regState.registered = false;
        regState.lastError =
          "daemonToken secret is not configured — copy the token from your local Plexus daemon.token file into Plexus Bridge settings.";
        await setStatusLine("Set Plexus daemonToken from daemon.token");
        return false;
      }

      const headers = {
        authorization: `Bearer ${daemonToken}`,
        "content-type": "application/json",
      };

      const capabilities = {
        resolveSessions: true,
        sessionPermissionPolicy: true,
        maxMessageChars: MAX_MESSAGE_CHARS,
        maxBodyBytes: MAX_BODY_BYTES,
      };

      if (regState.registered && !opts.forceRegister && regState.bridgeId) {
        // 1. Pure lease-renewal heartbeat (strictly omits `sessions`!).
        const hbRes = await kettu.call(
          "network.fetch",
          `${daemonUrl}/api/host/bridges/${encodeURIComponent(regState.bridgeId)}/heartbeat`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ epoch: regState.epoch }),
            timeoutMs: 10_000,
          },
        );
        if (hbRes.status >= 200 && hbRes.status < 300) {
          await adoptServerMetadata(hbRes.body);
          if (!opts.leaseOnly) {
            // 2. Staged version-fenced `/sessions` swap (`syncBatchId`, `replace: true` on batch 0, `final: true` on last).
            const snap = await collectKettuSessionsSnapshot();
            const syncBatchId = `kettu_sync_${regState.epoch}_${++regState.syncBatchSeq}`;
            const batches = buildStagedSessionBatches(
              snap.sessions,
              (batch, batchIdx, isFinal) =>
                JSON.stringify({
                  epoch: regState.epoch,
                  syncBatchId,
                  replace: batchIdx === 0,
                  final: isFinal,
                  updateKind: "catalog_batch",
                  baseCatalogVersion: snap.baseCatalogVersion,
                  sourceSeq: snap.sourceSeq,
                  sessions: batch,
                }),
            );
            const batchRes = await postSessionBatches(daemonUrl, headers, batches);
            if (!batchRes.ok) {
              if (batchRes.status === 404) {
                regState.registered = false;
              } else {
                regState.registered = false;
                regState.lastSessionCount = batchRes.syncedCount;
                regState.lastError = batchRes.error ?? "Session chunk sync incomplete";
                await setStatusLine("Plexus session sync incomplete (retrying)");
                scheduleSessionSync();
                return false;
              }
            } else {
              regState.lastSessionCount = snap.sessions.length;
              regState.lastHeartbeatAt = Date.now();
              regState.lastError = null;
              await setStatusLine(`Connected to Plexus (${snap.sessions.length} sessions)`);
              return true;
            }
          } else {
            regState.lastHeartbeatAt = Date.now();
            regState.lastError = null;
            return true;
          }
        } else if (hbRes.status === 401 || hbRes.status === 403) {
          regState.registered = false;
          regState.lastError = `Plexus rejected daemonToken (HTTP ${hbRes.status}) — verify it matches your local Plexus daemon.token file.`;
          await setStatusLine("Plexus token rejected");
          await notifyFailureIfEnabled(
            "Plexus Bridge Authentication Failed",
            "Verify your Plexus daemonToken matches your local Plexus daemon.token file.",
          );
          return false;
        } else {
          // 404 (daemon restarted) or 5xx falls through to fresh registration.
          regState.registered = false;
        }
      }

      // Fresh registration path: snapshot sessions, send initial /register + any overflow chunks.
      const snap = await collectKettuSessionsSnapshot();
      const buildOverflowChunkBody =
        /** @param {Array<Record<string, unknown>>} batch */ (batch) =>
          JSON.stringify({
            epoch: regState.epoch,
            replace: false,
            updateKind: "catalog_batch",
            baseCatalogVersion: regState.catalogVersion,
            sourceSeq: snap.sourceSeq,
            sessions: batch,
          });
      const packedReg = packRegisterPayloadsWithinLimit(
        snap.sessions,
        (batch) =>
          JSON.stringify({
            bridgeId: regState.bridgeId,
            hostKind: "kettu",
            callbackUrl: regState.callbackUrl,
            callbackToken: regState.callbackToken,
            version: PLUGIN_VERSION,
            heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
            leaseTtlMs: LEASE_TTL_MS,
            epoch: regState.epoch,
            capabilities,
            sessions: batch,
          }),
        buildOverflowChunkBody,
      );

      const regRes = await kettu.call("network.fetch", `${daemonUrl}/api/host/bridges/register`, {
        method: "POST",
        headers,
        body: packedReg.primaryBody,
        timeoutMs: 10_000,
      });

      if (regRes.status >= 200 && regRes.status < 300) {
        await adoptServerMetadata(regRes.body);
        if (packedReg.overflowChunks.length > 0) {
          const repacked = packRegisterPayloadsWithinLimit(
            snap.sessions,
            (batch) =>
              JSON.stringify({
                bridgeId: regState.bridgeId,
                hostKind: "kettu",
                callbackUrl: regState.callbackUrl,
                callbackToken: regState.callbackToken,
                version: PLUGIN_VERSION,
                heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
                leaseTtlMs: LEASE_TTL_MS,
                epoch: regState.epoch,
                capabilities,
                sessions: batch,
              }),
            buildOverflowChunkBody,
          );
          const chunkRes = await postSessionBatches(daemonUrl, headers, repacked.overflowChunks);
          if (!chunkRes.ok) {
            regState.registered = false;
            regState.lastSessionCount = repacked.primaryCount + chunkRes.syncedCount;
            regState.lastError = chunkRes.error ?? "Session chunk sync incomplete";
            await setStatusLine("Plexus session sync incomplete (retrying)");
            scheduleSessionSync();
            return false;
          }
        }
        regState.registered = true;
        regState.lastSessionCount = snap.sessions.length;
        regState.lastHeartbeatAt = Date.now();
        regState.lastError = null;
        await setStatusLine(`Connected to Plexus (${snap.sessions.length} sessions)`);
        return true;
      }

      regState.registered = false;
      regState.lastError = `Register failed (HTTP ${regRes.status})`;
      await setStatusLine(`Plexus register error (${regRes.status})`);
      if (regRes.status === 401 || regRes.status === 403) {
        await notifyFailureIfEnabled(
          "Plexus Bridge Authentication Failed",
          "Verify your Plexus daemonToken matches your local Plexus daemon.token file.",
        );
      }
      return false;
    } catch (err) {
      regState.registered = false;
      regState.lastError = errorMessage(err);
      await setStatusLine("Waiting for Plexus daemon");
      return false;
    } finally {
      regState.inFlight = null;
    }
  })();

  regState.inFlight = run;
  return run;
}

/**
 * Schedules a debounced session-catalog refresh to PlexusDaemon.
 */
function scheduleSessionSync() {
  if (regState.syncTimer !== null) {
    clearTimeout(regState.syncTimer);
  }
  regState.syncTimer = setTimeout(() => {
    regState.syncTimer = null;
    void syncWithDaemon();
  }, SYNC_DEBOUNCE_MS);
}

/**
 * Validates incoming Bearer authorization header against in-memory callbackToken.
 * @param {import('@kettuai/plugin-api').ListenerRequest} req
 * @returns {boolean}
 */
function isAuthorizedRequest(req) {
  if (!regState.callbackToken) return false;
  const auth = req.headers?.authorization ?? "";
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
  const token = auth.slice("Bearer ".length).trim();
  return timingSafeEqualStr(regState.callbackToken, token);
}

/**
 * Handles `POST /plexus/wakeup`.
 * @param {import('@kettuai/plugin-api').ListenerRequest} req
 * @returns {Promise<import('@kettuai/plugin-api').ListenerAnswer>}
 */
async function handleWakeupRequest(req) {
  if (req.method !== "POST") {
    return jsonAnswer(405, { ok: false, error: "Method not allowed" });
  }
  const bodyRes = await readRequestBodyText(req);
  if (!bodyRes.ok) {
    return jsonAnswer(bodyRes.status, {
      ok: false,
      ...(bodyRes.code ? { code: bodyRes.code } : {}),
      ...(bodyRes.status === 413
        ? { maxMessageChars: MAX_MESSAGE_CHARS, maxBodyBytes: MAX_BODY_BYTES }
        : {}),
      error: bodyRes.error,
    });
  }

  /** @type {Record<string, unknown>} */
  let payload;
  try {
    const parsed = JSON.parse(bodyRes.text || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonAnswer(400, { ok: false, error: "Wakeup body must be a JSON object" });
    }
    payload = parsed;
  } catch {
    return jsonAnswer(400, { ok: false, error: "Malformed JSON body" });
  }

  const ownerHost = typeof payload.ownerHost === "string" ? payload.ownerHost.trim().toLowerCase() : "";
  const wakeId = typeof payload.wakeId === "string" ? payload.wakeId.trim() : "";
  const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
  const message = typeof payload.message === "string" ? payload.message : "";

  if (ownerHost !== "kettu") {
    return jsonAnswer(400, {
      ok: false,
      code: "owner_host_mismatch",
      error: `Refused wakeup for non-kettu ownerHost "${ownerHost || "missing"}"`,
    });
  }
  if (!wakeId || !sessionId || !message.trim()) {
    return jsonAnswer(400, {
      ok: false,
      code: "invalid_payload",
      error: "wakeId, sessionId, and non-empty message are required",
    });
  }

  // Deterministic 413 payload_too_large when exceeding Kettu's 100,000-character message limit!
  if (message.length > MAX_MESSAGE_CHARS) {
    return jsonAnswer(413, {
      ok: false,
      code: "payload_too_large",
      maxMessageChars: MAX_MESSAGE_CHARS,
      maxBodyBytes: MAX_BODY_BYTES,
      error: `Message length ${message.length} exceeds Kettu limit (${MAX_MESSAGE_CHARS} chars)`,
    });
  }

  const existingInFlight = inFlightWakes.get(wakeId);
  if (existingInFlight) {
    const firstResult = await existingInFlight;
    const status = firstResult.status ?? 200;
    if (status >= 200 && status < 300) {
      let prevDelivered = "sent";
      try {
        const parsedFirst =
          typeof firstResult.body === "string" ? JSON.parse(firstResult.body || "{}") : {};
        if (typeof parsedFirst?.delivered === "string") prevDelivered = parsedFirst.delivered;
      } catch {
        // Ignore parse error.
      }
      return jsonAnswer(200, {
        ok: true,
        deduplicated: true,
        wakeId,
        sessionId,
        delivered: prevDelivered,
      });
    }
    return firstResult;
  }

  const work = (async () => {
    const committed = await getCommittedWakeEntry(wakeId);
    if (committed) {
      deliveredPendingPersist.delete(wakeId);
      return jsonAnswer(200, {
        ok: true,
        deduplicated: true,
        wakeId,
        sessionId,
        delivered: committed.delivered,
      });
    }

    const pendingPersist = deliveredPendingPersist.get(wakeId);
    if (pendingPersist) {
      try {
        await commitWakeEntry(wakeId, pendingPersist.delivered);
        deliveredPendingPersist.delete(wakeId);
        return jsonAnswer(200, {
          ok: true,
          deduplicated: true,
          wakeId,
          sessionId,
          delivered: pendingPersist.delivered,
        });
      } catch (err) {
        return jsonAnswer(503, {
          ok: false,
          code: "wake_persistence_failed",
          error: `Wakeup already delivered; retrying idempotency persistence failed: ${errorMessage(err)}`,
        });
      }
    }

    // Verify target session existence and active status using positional `sessions.get(id)`.
    let targetSession;
    try {
      targetSession = await kettu.call("sessions.get", sessionId);
    } catch (err) {
      if (isOfficialSessionNotFoundError(err, sessionId)) {
        const sourceSeq = ++regState.localCatalogSeq;
        localEvictionSeqs.set(sessionId, sourceSeq);
        await notifyFailureIfEnabled(
          "Plexus Wakeup Target Missing",
          `Kettu session ${sessionId} was not found. Rebind the workflow lead session in Plexus.`,
        );
        return jsonAnswer(410, {
          ok: false,
          code: "session_not_found",
          sourceSeq,
          error: errorMessage(err),
        });
      }
      return jsonAnswer(503, {
        ok: false,
        code: "session_lookup_failed",
        error: errorMessage(err),
      });
    }

    if (targetSession.archived === true) {
      const sourceSeq = ++regState.localCatalogSeq;
      localEvictionSeqs.set(sessionId, sourceSeq);
      await notifyFailureIfEnabled(
        "Plexus Wakeup Target Archived",
        `Kettu session ${sessionId} is archived. Rebind the workflow lead session in Plexus.`,
      );
      return jsonAnswer(410, {
        ok: false,
        code: "session_not_found",
        sourceSeq,
        error: `Session "${sessionId}" is archived`,
      });
    }

    // Deliver wakeup via official object-argument `sessions.send({ id, text })`.
    let delivery;
    try {
      delivery = await kettu.call("sessions.send", { id: sessionId, text: message });
    } catch (err) {
      if (isMessageTooLongError(err)) {
        return jsonAnswer(413, {
          ok: false,
          code: "payload_too_large",
          maxMessageChars: MAX_MESSAGE_CHARS,
          maxBodyBytes: MAX_BODY_BYTES,
          error: errorMessage(err),
        });
      }
      let confirmedMissing = false;
      try {
        const recheck = await kettu.call("sessions.get", sessionId);
        confirmedMissing = recheck?.archived === true;
      } catch (recheckErr) {
        confirmedMissing = isOfficialSessionNotFoundError(recheckErr, sessionId);
      }
      if (confirmedMissing) {
        const sourceSeq = ++regState.localCatalogSeq;
        localEvictionSeqs.set(sessionId, sourceSeq);
        return jsonAnswer(410, {
          ok: false,
          code: "session_not_found",
          sourceSeq,
          error: errorMessage(err),
        });
      }
      return jsonAnswer(503, {
        ok: false,
        code: "session_send_failed",
        error: errorMessage(err),
      });
    }

    const deliveredMode =
      typeof delivery?.delivered === "string" && delivery.delivered.trim()
        ? delivery.delivered.trim()
        : "sent";

    deliveredPendingPersist.set(wakeId, { delivered: deliveredMode, at: Date.now() });

    try {
      await commitWakeEntry(wakeId, deliveredMode);
      deliveredPendingPersist.delete(wakeId);
    } catch (err) {
      return jsonAnswer(503, {
        ok: false,
        code: "wake_persistence_failed",
        error: `Delivered wakeup but failed to persist idempotency state: ${errorMessage(err)}`,
      });
    }

    return jsonAnswer(200, {
      ok: true,
      wakeId,
      sessionId,
      delivered: deliveredMode,
    });
  })();

  inFlightWakes.set(wakeId, work);
  try {
    return await work;
  } finally {
    if (inFlightWakes.get(wakeId) === work) {
      inFlightWakes.delete(wakeId);
    }
  }
}

/**
 * Handles `POST /plexus/resolve-sessions`.
 * Strictly queries `sessions.queue({ id })` BEFORE `sessions.get(id)` to eliminate dequeue TOCTOU,
 * returning full `HostBridgeResolveSessionResult` with live `runtimeState`, `lastTurnOutcome`,
 * `lastTurnEndedAt`, `waitingCount`, and queue metadata using existing `sessions.control` + `sessions.summary`.
 * @param {import('@kettuai/plugin-api').ListenerRequest} req
 * @returns {Promise<import('@kettuai/plugin-api').ListenerAnswer>}
 */
async function handleResolveSessionsRequest(req) {
  if (req.method !== "POST") {
    return jsonAnswer(405, { ok: false, error: "Method not allowed" });
  }
  const bodyRes = await readRequestBodyText(req);
  if (!bodyRes.ok) {
    return jsonAnswer(bodyRes.status, { ok: false, error: bodyRes.error });
  }

  /** @type {string[]} */
  let sessionIds = [];
  try {
    const parsed = JSON.parse(bodyRes.text || "{}");
    if (Array.isArray(parsed?.sessionIds)) {
      sessionIds = parsed.sessionIds
        .filter(/** @param {unknown} s */ (s) => typeof s === "string" && s.trim().length > 0)
        .map(/** @param {string} s */ (s) => s.trim())
        .slice(0, 100);
    }
  } catch {
    return jsonAnswer(400, { ok: false, error: "Malformed JSON body" });
  }

  const sessions = [];
  for (const sid of sessionIds) {
    // Step 1: Query `sessions.queue({ id })` FIRST (prevents dequeue-between-get-and-queue TOCTOU!).
    /** @type {Record<string, unknown>} */
    let queueMeta = { queueState: "unknown" };
    try {
      const q = await kettu.call("sessions.queue", { id: sid });
      const items = Array.isArray(q?.items) ? q.items : [];
      const ownItems = items.filter((item) => item && item.own === true);
      let ownOldestAt;
      for (const item of ownItems) {
        if (typeof item.at === "number" && Number.isFinite(item.at)) {
          ownOldestAt = ownOldestAt === undefined ? item.at : Math.min(ownOldestAt, item.at);
        }
      }
      queueMeta = {
        queueState: items.length === 0 ? "empty" : "has_items",
        queuePaused: Boolean(q?.paused),
        ownQueuedCount: ownItems.length,
        ...(ownOldestAt !== undefined ? { ownQueuedOldestAt: Math.max(0, Math.floor(ownOldestAt)) } : {}),
        totalQueuedCount: items.length,
      };
    } catch (qErr) {
      if (isOfficialSessionNotFoundError(qErr, sid)) {
        // Confirmed missing session: omit cleanly.
        continue;
      }
      // On error, explicitly report `queueState: "unknown"` (NEVER forge "empty"!).
      queueMeta = { queueState: "unknown" };
    }

    // Step 2: Query `sessions.get(sid)` SECOND.
    try {
      const info = await kettu.call("sessions.get", sid);
      const base = toHostSessionDescriptor(info);
      const runtimeState = deriveKettuRuntimeState(info);
      const lastTurnOutcome = normalizeTurnOutcome(info.lastTurn?.outcome);
      const lastTurnEndedAt =
        typeof info.lastTurn?.endedAt === "number" && Number.isFinite(info.lastTurn.endedAt)
          ? Math.max(0, Math.floor(info.lastTurn.endedAt))
          : undefined;
      const waitingCount =
        typeof info.waiting === "number" && Number.isFinite(info.waiting)
          ? Math.max(0, Math.floor(info.waiting))
          : 0;

      sessions.push({
        ...base,
        runtimeState,
        ...(lastTurnOutcome ? { lastTurnOutcome } : {}),
        ...(lastTurnEndedAt !== undefined ? { lastTurnEndedAt } : {}),
        waitingCount,
        ...queueMeta,
      });
    } catch (err) {
      if (isOfficialSessionNotFoundError(err, sid)) {
        continue;
      }
      return jsonAnswer(503, {
        ok: false,
        code: "session_lookup_failed",
        error: errorMessage(err),
      });
    }
  }
  return jsonAnswer(200, { ok: true, sessions });
}

/**
 * Handles `GET /plexus/health`.
 * @param {import('@kettuai/plugin-api').ListenerRequest} req
 * @returns {import('@kettuai/plugin-api').ListenerAnswer}
 */
function handleHealthRequest(req) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return jsonAnswer(405, { ok: false, error: "Method not allowed" });
  }
  return jsonAnswer(200, {
    ok: true,
    hostKind: "kettu",
    bridgeId: regState.bridgeId,
    version: PLUGIN_VERSION,
    epoch: regState.epoch,
    catalogVersion: regState.catalogVersion,
    registered: regState.registered,
    sessionCount: regState.lastSessionCount,
    lastHeartbeatAt: regState.lastHeartbeatAt,
  });
}

// ---------------------------------------------------------------------------
// Top-level listener registrations (must remain synchronous and immediate)
// ---------------------------------------------------------------------------

kettu.on("network.request", async (req) => {
  if (req.listener !== LISTENER_NAME) {
    return jsonAnswer(404, { ok: false, error: `Unknown listener: ${req.listener}` });
  }
  if (!isAuthorizedRequest(req)) {
    return jsonAnswer(401, { ok: false, code: "unauthorized", error: "Invalid Bearer token" });
  }
  const normalizedPath = (req.path || "/").replace(/\/+$/, "") || "/";
  if (normalizedPath === "/plexus/wakeup") {
    return handleWakeupRequest(req);
  }
  if (normalizedPath === "/plexus/resolve-sessions") {
    return handleResolveSessionsRequest(req);
  }
  if (normalizedPath === "/plexus/health") {
    return handleHealthRequest(req);
  }
  return jsonAnswer(404, { ok: false, error: `Unknown bridge path: ${req.path}` });
});

kettu.on("background.wake", async () => {
  await syncWithDaemon();
});

kettu.on("settings.changed", async (evt) => {
  if (evt.key === "daemonUrl" || evt.key === "daemonToken") {
    regState.registered = false;
    await syncWithDaemon({ forceRegister: true });
  }
});

kettu.on("session.archived", (evt) => {
  if (evt?.session) {
    void pushLifecycleSessionEvent(evt.session, true);
  } else {
    scheduleSessionSync();
  }
});

kettu.on("session.unarchived", (evt) => {
  if (evt?.session) {
    void pushLifecycleSessionEvent(evt.session, false);
  } else {
    scheduleSessionSync();
  }
});

kettu.on("session.turnEnded", (evt) => {
  void forwardTurnEndedEvent(evt);
  scheduleSessionSync();
});

for (const sessionEvent of /** @type {const} */ ([
  "session.started",
  "session.created",
  "session.renamed",
])) {
  kettu.on(sessionEvent, () => {
    scheduleSessionSync();
  });
}

kettu.on("view.data", async (req) => {
  const isZh = typeof req.locale === "string" && req.locale.toLowerCase().startsWith("zh");
  return {
    title: isZh ? "Plexus 多宿主唤醒桥接" : "Plexus Wakeup Bridge",
    subtitle: regState.registered
      ? isZh
        ? "已连接到本机 Plexus 守护进程，唤醒将精准投递至归属 Kettu 会话。"
        : "Connected to your local Plexus daemon; workflow wakeups route directly to the owning Kettu session."
      : isZh
        ? "尚未连接到 Plexus 守护进程，请从本机 Plexus 数据目录中的 daemon.token 文件复制令牌并填入插件设置的 daemonToken。"
        : "Not connected to Plexus yet. Copy the token from your local Plexus daemon.token file into the plugin's daemonToken setting.",
    icon: "link",
    badges: [
      {
        text: regState.registered ? (isZh ? "在线" : "Online") : isZh ? "离线" : "Offline",
        tone: regState.registered ? "success" : "warning",
      },
      {
        text: isZh ? `${regState.lastSessionCount} 会话` : `${regState.lastSessionCount} sessions`,
        tone: "info",
      },
    ],
    fields: [
      { label: isZh ? "桥接 ID" : "Bridge ID", value: regState.bridgeId ?? "—", mono: true },
      { label: isZh ? "守护进程地址" : "Daemon URL", value: regState.daemonUrl, mono: true },
      {
        label: isZh ? "回环监听地址" : "Callback URL",
        value: maskListenerUrl(regState.callbackUrl),
        mono: true,
      },
      {
        label: isZh ? "最近心跳" : "Last Heartbeat",
        value: regState.lastHeartbeatAt ? new Date(regState.lastHeartbeatAt).toISOString() : "—",
        mono: true,
      },
      ...(regState.lastError
        ? [{ label: isZh ? "状态提示" : "Last Error", value: regState.lastError }]
        : []),
    ],
    actions: [
      {
        id: "sync-now",
        label: isZh ? "立即重新同步" : "Sync Now",
        icon: "reload",
        primary: true,
      },
    ],
  };
});

kettu.on("view.action", async (req) => {
  const isZh = typeof req.locale === "string" && req.locale.toLowerCase().startsWith("zh");
  if (req.action === "sync-now") {
    const ok = await syncWithDaemon({ forceRegister: true });
    return ok
      ? { notice: isZh ? "已同步 Plexus 桥接" : "Plexus bridge synced" }
      : { error: regState.lastError ?? (isZh ? "同步失败" : "Sync failed") };
  }
  return undefined;
});

kettu.on("action.run", async (req) => {
  const isZh = typeof req.locale === "string" && req.locale.toLowerCase().startsWith("zh");
  if (req.action === "open-status") {
    return { open: { view: "bridge-status" } };
  }
  if (req.action === "sync-now") {
    const ok = await syncWithDaemon({ forceRegister: true });
    return ok
      ? { notice: isZh ? "已同步 Plexus 桥接" : "Plexus bridge synced" }
      : { error: regState.lastError ?? (isZh ? "同步失败" : "Sync failed") };
  }
  return undefined;
});

// Exported Agent Tools (permission: "tools")
exports.status = async () => ({
  ok: true,
  hostKind: "kettu",
  version: PLUGIN_VERSION,
  bridgeId: regState.bridgeId,
  epoch: regState.epoch,
  catalogVersion: regState.catalogVersion,
  registered: regState.registered,
  daemonUrl: regState.daemonUrl,
  callbackUrl: maskListenerUrl(regState.callbackUrl),
  sessionCount: regState.lastSessionCount,
  lastHeartbeatAt: regState.lastHeartbeatAt,
  lastError: regState.lastError,
});

exports.sync_sessions = async () => {
  const ok = await syncWithDaemon({ forceRegister: true });
  return {
    ok,
    registered: regState.registered,
    bridgeId: regState.bridgeId,
    sessionCount: regState.lastSessionCount,
    lastError: regState.lastError,
  };
};

// Kick off initial self-healing registration asynchronously without blocking top-level setup.
setTimeout(() => {
  void syncWithDaemon({ forceRegister: true });
}, 1);
