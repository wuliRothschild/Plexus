import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const RETRYABLE_HTTP_STATUSES = new Set([408, 502, 503, 504, 520, 521, 522, 523, 524]);

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]?.trim();
  if (direct) return direct;
  const lower = env[name.toLowerCase()]?.trim();
  if (lower) return lower;
  const upper = env[name.toUpperCase()]?.trim();
  return upper || undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.startsWith("127.");
}

function matchesNoProxy(targetUrl: URL, noProxyRaw?: string): boolean {
  const host = targetUrl.hostname.toLowerCase();
  if (isLoopbackHost(host)) return true;
  if (!noProxyRaw) return false;
  const targetPort = targetUrl.port || (targetUrl.protocol === "https:" ? "443" : "80");

  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let patternHost = entry;
    let patternPort: string | undefined;
    const colonIdx = entry.lastIndexOf(":");
    if (colonIdx > 0 && !entry.includes("]")) {
      patternHost = entry.slice(0, colonIdx);
      patternPort = entry.slice(colonIdx + 1);
    }
    if (patternPort && patternPort !== targetPort) continue;

    const normalizedPattern = patternHost.startsWith(".") ? patternHost.slice(1) : patternHost;
    if (host === normalizedPattern || host.endsWith(`.${normalizedPattern}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrlForTarget(
  targetUrl: URL,
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  const noProxy = getEnvCaseInsensitive(env, "NO_PROXY");
  if (matchesNoProxy(targetUrl, noProxy)) return undefined;

  const rawProxy =
    targetUrl.protocol === "https:"
      ? getEnvCaseInsensitive(env, "HTTPS_PROXY") ?? getEnvCaseInsensitive(env, "HTTP_PROXY")
      : getEnvCaseInsensitive(env, "HTTP_PROXY");
  if (!rawProxy) return undefined;

  try {
    const parsed = new URL(/^[a-z]+:\/\//i.test(rawProxy) ? rawProxy : `http://${rawProxy}`);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function openConnectTunnel(
  proxyUrl: URL,
  targetUrl: URL,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolveSocket, rejectSocket) => {
    if (signal?.aborted) {
      rejectSocket(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }

    const targetPort = Number(targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80));
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80));
    const headers: Record<string, string> = { Host: authority };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      ).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${creds}`;
    }

    const proxyTransport = proxyUrl.protocol === "https:" ? https : http;
    const req = proxyTransport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
    });
    req.setTimeout(0);

    const onAbort = () => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("connect", (res, socket) => {
      signal?.removeEventListener("abort", onAbort);
      if (res.statusCode !== 200) {
        socket.destroy();
        rejectSocket(
          new Error(`Proxy CONNECT to ${authority} failed with status ${res.statusCode ?? 0}`),
        );
        return;
      }
      socket.setTimeout(0);
      socket.setKeepAlive(true, 30_000);
      resolveSocket(socket);
    });
    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectSocket(err);
    });
    req.end();
  });
}

function toNodeHeaders(input?: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((val, key) => {
      out[key] = val;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [k, v] of input) out[k] = v;
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

function incomingMessageToResponse(res: http.IncomingMessage, signal?: AbortSignal): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (closed) return;
        closed = true;
        cleanup();
        res.destroy();
        controller.error(
          signal?.reason instanceof Error ? signal.reason : new Error("Stream aborted"),
        );
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      res.on("data", (chunk: Buffer) => {
        if (closed) return;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          res.pause();
        }
      });
      res.once("end", () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      });
      res.once("error", (err) => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.error(err);
      });
    },
    pull() {
      res.resume();
    },
    cancel() {
      res.destroy();
    },
  });

  // Statuses 204/205/304 cannot carry a response body in standard Web Response.
  const body = status === 204 || status === 205 || status === 304 ? null : stream;
  return new Response(body, {
    status,
    statusText: res.statusMessage ?? "",
    headers,
  });
}

/**
 * Stdlib HTTP/HTTPS upstream transport that enforces ZERO hidden undici `headersTimeout`/`bodyTimeout`
 * walls while respecting `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` and `AbortSignal`.
 * Timeouts are owned exclusively by Plexus's explicit `ModelGateway` watchdog policy (`0` = unlimited).
 */
export async function requestUpstreamHttp(
  input: string | URL | Request,
  init: RequestInit = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const urlStr =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const targetUrl = new URL(urlStr);
  const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers = toNodeHeaders(
    init.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;

  let bodyBuf: Buffer | undefined;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === "string") {
      bodyBuf = Buffer.from(init.body, "utf8");
    } else if (Buffer.isBuffer(init.body)) {
      bodyBuf = init.body;
    } else if (init.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body);
    } else {
      bodyBuf = Buffer.from(String(init.body), "utf8");
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(bodyBuf.byteLength);
    }
  }

  const proxyUrl = resolveProxyUrlForTarget(targetUrl, env);
  let tunnelSocket: net.Socket | undefined;
  if (proxyUrl && targetUrl.protocol === "https:") {
    tunnelSocket = await openConnectTunnel(proxyUrl, targetUrl, signal);
  }

  return new Promise<Response>((resolveRes, rejectRes) => {
    if (signal?.aborted) {
      tunnelSocket?.destroy();
      rejectRes(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }

    let req: http.ClientRequest;
    if (proxyUrl && targetUrl.protocol === "http:") {
      const proxyHeaders: Record<string, string> = {
        ...headers,
        Host: targetUrl.host,
      };
      if (proxyUrl.username || proxyUrl.password) {
        const creds = Buffer.from(
          `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
        ).toString("base64");
        proxyHeaders["Proxy-Authorization"] = `Basic ${creds}`;
      }
      const transport = proxyUrl.protocol === "https:" ? https : http;
      req = transport.request({
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80)),
        method,
        path: targetUrl.toString(),
        headers: proxyHeaders,
      });
    } else if (targetUrl.protocol === "https:") {
      req = https.request({
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port || 443),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers,
        ...(tunnelSocket
          ? {
              createConnection: () =>
                tls.connect({
                  socket: tunnelSocket,
                  servername: targetUrl.hostname,
                }),
            }
          : {}),
      });
    } else {
      req = http.request({
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port || 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers,
      });
    }

    // Explicitly disable Node's built-in socket timeout so unlimited (0ms) policy is honored strictly.
    req.setTimeout(0);
    req.once("socket", (sock) => {
      sock.setTimeout(0);
      sock.setKeepAlive(true, 30_000);
    });

    let settled = false;
    const onAbort = () => {
      const abortErr = signal?.reason instanceof Error ? signal.reason : new Error("Request aborted");
      req.destroy(abortErr);
      if (!settled) {
        settled = true;
        rejectRes(abortErr);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("response", (res) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      res.socket?.setTimeout(0);
      resolveRes(incomingMessageToResponse(res, signal));
    });

    req.once("error", (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      tunnelSocket?.destroy();
      rejectRes(err);
    });

    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

export function isRetryableUpstreamStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

export function isRetryableUpstreamTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    const text = String(err ?? "").toLowerCase();
    return (
      text.includes("econnreset") ||
      text.includes("etimedout") ||
      text.includes("socket hang up") ||
      text.includes("fetch failed")
    );
  }
  const e = err as { name?: string; code?: string; message?: string; cause?: unknown };
  if (e.name === "AbortError" || e.name === "UpstreamWatchdogError") return false;
  if (typeof e.code === "string" && RETRYABLE_ERROR_CODES.has(e.code)) return true;
  if (e.cause && e.cause !== err && isRetryableUpstreamTransportError(e.cause)) return true;
  const msg = String(e.message ?? "").toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("econnrefused") ||
    msg.includes("epipe") ||
    msg.includes("econnaborted") ||
    msg.includes("socket hang up") ||
    msg.includes("connection reset") ||
    msg.includes("tls socket disconnected") ||
    msg.includes("client network socket disconnected") ||
    msg.includes("fetch failed") ||
    msg.includes("other side closed")
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Retries transient pre-first-byte transport failures and 502/503/504/408 responses with bounded
 * exponential backoff BEFORE any bytes are flushed downstream.
 */
export async function fetchWithPreFirstByteRetry(
  exec: () => Promise<Response>,
  opts: {
    maxAttempts?: number;
    baseDelayMs?: number;
    signal?: AbortSignal;
    onRetry?: (info: { attempt: number; reason: string; delayMs: number }) => void;
  } = {},
): Promise<Response> {
  const maxAttempts = Math.max(1, Math.min(5, Math.round(opts.maxAttempts ?? 3)));
  const baseDelayMs = Math.max(0, Math.round(opts.baseDelayMs ?? 750));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await exec();
      if (
        !res.ok &&
        isRetryableUpstreamStatus(res.status) &&
        attempt < maxAttempts &&
        !opts.signal?.aborted
      ) {
        try {
          await res.body?.cancel();
        } catch {
          // Ignore body drain error.
        }
        const delayMs = baseDelayMs > 0 ? Math.round(baseDelayMs * Math.pow(2.2, attempt - 1)) : 0;
        opts.onRetry?.({ attempt, reason: `HTTP ${res.status}`, delayMs });
        await sleepAbortable(delayMs, opts.signal);
        if (opts.signal?.aborted) {
          throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Request aborted");
        }
        continue;
      }
      return res;
    } catch (err) {
      if (
        attempt >= maxAttempts ||
        opts.signal?.aborted ||
        !isRetryableUpstreamTransportError(err)
      ) {
        throw err;
      }
      const delayMs = baseDelayMs > 0 ? Math.round(baseDelayMs * Math.pow(2.2, attempt - 1)) : 0;
      const reason = err instanceof Error ? err.message : String(err);
      opts.onRetry?.({ attempt, reason, delayMs });
      await sleepAbortable(delayMs, opts.signal);
      if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Request aborted");
      }
    }
  }

  // Unreachable because loop returns or throws on attempt === maxAttempts.
  throw new Error("Exhausted upstream retry attempts");
}
