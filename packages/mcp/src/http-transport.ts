import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Default HTTP timeout for MCP -> Daemon requests (145s).
 * Safely above `MAX_MCP_WAIT_MS` (120s) so daemon-side capped waits return their
 * structured `pending` response cleanly before socket timeout, while staying
 * strictly below typical host MCP 180s tool-call deadlines.
 */
export const DEFAULT_MCP_HTTP_TIMEOUT_MS = 145_000;

/**
 * Default hard byte ceiling for a single MCP stdio JSON-RPC response payload (512 KiB).
 * Prevents oversized daemon payloads from crashing host MCP stdio line readers.
 */
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 512 * 1024;
const MIN_MCP_MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_MCP_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type DaemonTransportErrorCode =
  | "daemon_restarted"
  | "daemon_stopped"
  | "daemon_unreachable"
  | "connection_reset"
  | "request_timeout"
  | "transport_error";

export interface DaemonTransportDiagnostic {
  readonly code: DaemonTransportErrorCode;
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly reason: string;
  readonly daemonPid?: number;
  readonly daemonPort?: number;
  readonly hint: string;
}

export class DaemonTransportError extends Error {
  readonly code: DaemonTransportErrorCode;
  readonly diagnostic: DaemonTransportDiagnostic;

  constructor(diagnostic: DaemonTransportDiagnostic) {
    super(
      `Daemon ${diagnostic.method} ${diagnostic.path} failed [${diagnostic.code}]: ${diagnostic.reason} (${diagnostic.hint})`,
    );
    this.name = "DaemonTransportError";
    this.code = diagnostic.code;
    this.diagnostic = diagnostic;
  }
}

export interface DaemonHttpRequestOptions {
  readonly url: string;
  readonly token: string;
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly headers?: Record<string, string>;
  readonly env?: NodeJS.ProcessEnv;
}

export interface DaemonHttpResponse {
  readonly status: number;
  readonly text: string;
  readonly headers: http.IncomingHttpHeaders;
}

function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PLEXUS_HOME?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    return join(env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "Plexus");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Plexus");
  }
  return join(env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "plexus");
}

function inspectDaemonLockForDiagnostics(
  env: NodeJS.ProcessEnv,
): { pid?: number; host?: string; port?: number } | undefined {
  const lockPath = join(resolveHomeDir(env), "daemon.lock.json");
  if (!existsSync(lockPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
      pid?: number;
      host?: string;
      port?: number;
    };
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function diagnoseTransportFailure(
  err: NodeJS.ErrnoException,
  opts: { method: string; path: string; url: string; targetPort: number; env: NodeJS.ProcessEnv },
): DaemonTransportDiagnostic {
  const errCode = String(err.code ?? "").toUpperCase();
  const reason = err.message || errCode || "Unknown socket error";
  const lock = inspectDaemonLockForDiagnostics(opts.env);

  if (errCode === "ETIMEDOUT" || err.name === "TimeoutError" || reason.includes("timed out")) {
    return {
      code: "request_timeout",
      method: opts.method,
      path: opts.path,
      url: opts.url,
      reason,
      ...(lock?.pid !== undefined ? { daemonPid: lock.pid } : {}),
      ...(lock?.port !== undefined ? { daemonPort: lock.port } : {}),
      hint: "Request exceeded MCP HTTP timeout window; call action='status' or issue another bounded wait.",
    };
  }

  if (lock?.port !== undefined && lock.port !== opts.targetPort) {
    return {
      code: "daemon_restarted",
      method: opts.method,
      path: opts.path,
      url: opts.url,
      reason,
      ...(lock.pid !== undefined ? { daemonPid: lock.pid } : {}),
      daemonPort: lock.port,
      hint: `PlexusDaemon restarted on port ${lock.port} (pid=${lock.pid ?? "unknown"}); retry the tool call to re-attach.`,
    };
  }

  if (errCode === "ECONNREFUSED") {
    return {
      code: lock ? "daemon_unreachable" : "daemon_stopped",
      method: opts.method,
      path: opts.path,
      url: opts.url,
      reason,
      ...(lock?.pid !== undefined ? { daemonPid: lock.pid } : {}),
      ...(lock?.port !== undefined ? { daemonPort: lock.port } : {}),
      hint: lock
        ? "Daemon lockfile exists but loopback port refused connection; check logs/daemon-crash.log."
        : "PlexusDaemon is not running; retrying will auto-start a fresh daemon.",
    };
  }

  if (errCode === "ECONNRESET" || errCode === "EPIPE" || errCode === "ERR_SOCKET_CLOSED") {
    return {
      code: lock ? "connection_reset" : "daemon_stopped",
      method: opts.method,
      path: opts.path,
      url: opts.url,
      reason,
      ...(lock?.pid !== undefined ? { daemonPid: lock.pid } : {}),
      ...(lock?.port !== undefined ? { daemonPort: lock.port } : {}),
      hint: lock
        ? "Loopback connection was reset while request was in flight; check logs/daemon.log or retry."
        : "PlexusDaemon exited while request was in flight; check logs/daemon-crash.log.",
    };
  }

  return {
    code: "transport_error",
    method: opts.method,
    path: opts.path,
    url: opts.url,
    reason,
    ...(lock?.pid !== undefined ? { daemonPid: lock.pid } : {}),
    ...(lock?.port !== undefined ? { daemonPort: lock.port } : {}),
    hint: "Verify local PlexusDaemon status and retry.",
  };
}

/**
 * Sends an HTTP/HTTPS request directly via Node's `node:http`/`node:https` transport,
 * avoiding `undici`'s implicit headers/body timeout ceilings and returning rich
 * structured diagnostics when the local daemon restarts or disconnects.
 */
export function requestDaemonHttp(opts: DaemonHttpRequestOptions): Promise<DaemonHttpResponse> {
  const fullUrl = new URL(`${opts.url.replace(/\/+$/, "")}${opts.path}`);
  const isHttps = fullUrl.protocol === "https:";
  const transport = isHttps ? https : http;
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const timeoutMs = Math.max(500, Math.round(opts.timeoutMs ?? DEFAULT_MCP_HTTP_TIMEOUT_MS));
  const targetPort = Number(fullUrl.port || (isHttps ? 443 : 80));
  const env = opts.env ?? process.env;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/json",
    ...(payload !== undefined
      ? {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload, "utf8")),
        }
      : {}),
    ...(opts.headers ?? {}),
  };

  return new Promise<DaemonHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finishError = (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      rejectPromise(
        new DaemonTransportError(
          diagnoseTransportFailure(err, {
            method: opts.method,
            path: opts.path,
            url: opts.url,
            targetPort,
            env,
          }),
        ),
      );
    };

    const req = transport.request(
      {
        protocol: fullUrl.protocol,
        hostname: fullUrl.hostname,
        port: targetPort,
        path: `${fullUrl.pathname}${fullUrl.search}`,
        method: opts.method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolvePromise({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
        res.on("error", (err) => finishError(err as NodeJS.ErrnoException));
      },
    );

    req.setTimeout(timeoutMs, () => {
      const err = new Error(`HTTP request timed out after ${timeoutMs}ms`) as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });

    req.on("error", (err) => finishError(err as NodeJS.ErrnoException));

    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

export function resolveMcpMaxResponseBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PLEXUS_MCP_MAX_RESPONSE_BYTES?.trim();
  if (!raw) return DEFAULT_MCP_MAX_RESPONSE_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MCP_MAX_RESPONSE_BYTES;
  return Math.max(MIN_MCP_MAX_RESPONSE_BYTES, Math.min(MAX_MCP_MAX_RESPONSE_BYTES, Math.floor(parsed)));
}

function truncateStringForGuard(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const omitted = value.length - maxChars;
  return `${value.slice(0, maxChars)}\n... [truncated ${omitted} chars by MCP frame guard]`;
}

function sliceUtf8ToBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = Math.max(0, maxBytes);
  // Avoid splitting a multi-byte UTF-8 continuation sequence (10xxxxxx).
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function compactRecordFields(rec: Record<string, unknown>, maxStrChars: number): Record<string, unknown> {
  const next: Record<string, unknown> = { ...rec };
  for (const key of Object.keys(next)) {
    const val = next[key];
    if (typeof val === "string" && val.length > maxStrChars) {
      next[key] = truncateStringForGuard(val, maxStrChars);
    }
  }
  return next;
}

/**
 * Guarantees that any MCP tool response stays strictly within `maxBytes` UTF-8 bytes
 * so host JSON-RPC stdio line readers never disconnect on unexpectedly large payloads.
 * Uses progressive structured JSON shedding (scriptText -> heavy event tails -> long array
 * entries) before falling back to a guaranteed-bounded JSON envelope.
 */
export function guardMcpFrameText(
  raw: string,
  maxBytes = resolveMcpMaxResponseBytes(),
): string {
  const originalBytes = Buffer.byteLength(raw, "utf8");
  if (originalBytes <= maxBytes) return raw;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = { ...(parsed as Record<string, unknown>) };
      const shedActions: string[] = [];

      // Pass 1: shed inline scriptText / graph if oversized
      if (obj.run && typeof obj.run === "object" && !Array.isArray(obj.run)) {
        const runRec = { ...(obj.run as Record<string, unknown>) };
        if (typeof runRec.scriptText === "string" && runRec.scriptText.length > 2_048) {
          runRec.scriptText = truncateStringForGuard(runRec.scriptText, 1_024);
          runRec.scriptTextTruncated = true;
          obj.run = runRec;
          shedActions.push("run.scriptText");
        }
      }
      if (obj.graph !== undefined) {
        delete obj.graph;
        obj.graphOmitted = true;
        shedActions.push("graph");
      }

      // Pass 2: trim heavy events array to concise tail without persona blobs
      if (Array.isArray(obj.events)) {
        const totalEvents = obj.events.length;
        const filtered = obj.events
          .filter((ev) => {
            const t = (ev as { type?: string } | null)?.type;
            return t !== "node-progress" && t !== "usage-updated" && t !== "log";
          })
          .slice(-40)
          .map((ev) => {
            if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ev;
            const rec = { ...(ev as Record<string, unknown>) };
            if (rec.type === "actor-created" && "persona" in rec) {
              delete rec.persona;
            }
            return compactRecordFields(rec, 600);
          });
        obj.events = filtered;
        obj.eventsTruncated = true;
        obj.totalEventCount = totalEvents;
        shedActions.push("events");
      }

      const pass1Text = JSON.stringify({
        ...obj,
        _mcpFrameGuard: { truncated: true, originalBytes, maxBytes, shed: shedActions },
      });
      if (Buffer.byteLength(pass1Text, "utf8") <= maxBytes) return pass1Text;

      // Pass 3: shrink long fields inside array collections (tasks, messages, items, models, projection)
      for (const arrayKey of ["tasks", "messages", "items", "events", "entries", "sessions"]) {
        if (Array.isArray(obj[arrayKey])) {
          const arr = obj[arrayKey] as unknown[];
          const kept = arr.slice(0, 25).map((item) =>
            item && typeof item === "object" && !Array.isArray(item)
              ? compactRecordFields(item as Record<string, unknown>, 400)
              : item,
          );
          obj[arrayKey] = kept;
          if (arr.length > kept.length) {
            obj[`${arrayKey}TruncatedFrom`] = arr.length;
          }
          shedActions.push(arrayKey);
        }
      }
      if (obj.projection && typeof obj.projection === "object" && !Array.isArray(obj.projection)) {
        const proj = { ...(obj.projection as Record<string, unknown>) };
        if (Array.isArray(proj.actors)) {
          proj.actors = proj.actors.map((a) =>
            a && typeof a === "object" && !Array.isArray(a)
              ? compactRecordFields(a as Record<string, unknown>, 240)
              : a,
          );
        }
        if (Array.isArray(proj.nodes)) {
          proj.nodes = proj.nodes.slice(-60).map((n) =>
            n && typeof n === "object" && !Array.isArray(n)
              ? compactRecordFields(n as Record<string, unknown>, 240)
              : n,
          );
        }
        obj.projection = proj;
        shedActions.push("projection");
      }

      const pass2Text = JSON.stringify({
        ...obj,
        _mcpFrameGuard: { truncated: true, originalBytes, maxBytes, shed: shedActions },
      });
      if (Buffer.byteLength(pass2Text, "utf8") <= maxBytes) return pass2Text;

      // Pass 4: guaranteed-bounded JSON summary envelope
      const topKeys = Object.keys(parsed as Record<string, unknown>);
      const envelopeBase = {
        ok: true,
        truncated: true,
        originalBytes,
        maxBytes,
        topLevelKeys: topKeys,
        hint: "Response exceeded MCP single-frame byte budget; pass narrower filters (e.g. includeEvents='none', limit, taskIds, or harnessId) to inspect specific fields.",
        preview: "",
      };
      const overhead = Buffer.byteLength(JSON.stringify(envelopeBase), "utf8") + 64;
      const previewBudget = Math.max(256, maxBytes - overhead);
      envelopeBase.preview = sliceUtf8ToBytes(raw, previewBudget);
      return JSON.stringify(envelopeBase);
    }
  } catch {
    // Non-JSON payload; fall through to UTF-8 byte-safe truncation.
  }

  const notice = `\n... [truncated from ${originalBytes} bytes to fit ${maxBytes}-byte MCP frame guard]`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  return `${sliceUtf8ToBytes(raw, Math.max(0, maxBytes - noticeBytes))}${notice}`;
}
