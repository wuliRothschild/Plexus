import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { formatWorkflowWakeupMessage } from "@plexus/core";
import {
  PLEXUS_VERSION,
  isSessionNotFoundError,
  measureWin32QuotedArgvChars,
  type HostBridgeCapabilities,
  type HostBridgeResolveSessionResult,
  type HostSessionDescriptor,
  type UiSurfacePlugin,
} from "@plexus/protocol";

export { formatWorkflowWakeupMessage };

export interface SidecarDaemonEndpoint {
  url: string;
  token: string;
}

export interface SidecarWakeTarget {
  conversationId: string;
  message: string;
  projectId?: string;
}

export interface PlexusSidecarServerOptions {
  port?: number;
  uiToken?: string;
  env?: NodeJS.ProcessEnv;
  getDaemonEndpoint?: () => SidecarDaemonEndpoint | undefined;
  /** Invoked whenever Core Outbox delivers a verified Antigravity wakeup callback. */
  onWakeConversation?: (target: SidecarWakeTarget) => Promise<void> | void;
  /** Defaults to true when `onWakeConversation` or `ANTIGRAVITY_AGENTAPI_EXE` is present. */
  enableDaemonWakeup?: boolean;
  /** Heartbeat interval (ms) for refreshing Antigravity HostBridge registration (default 60s). */
  heartbeatIntervalMs?: number;
  /** Optional explicit path to Antigravity `conversation_summaries.db` (defaults to appDataDir). */
  conversationSummariesDbPath?: string;
  /** Optional platform override for deterministic cross-platform argv capability tests. */
  platform?: NodeJS.Platform;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  cursorFilePath?: string;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  dbPath?: string;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  wakeRetryBaseMs?: number;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  maxWakeAttempts?: number;
}

const WIN32_CREATEPROCESS_LIMIT = 32_767;
const POSIX_MAX_ARG_STRLEN = 131_072;
const SIDECAR_MAX_BODY_BYTES = 1024 * 1024;
const SIDECAR_BATCH_LIMIT = 500;
const RECONNECT_BACKOFF_MS = [2_000, 4_000, 8_000, 10_000] as const;

export function resolvePlexusHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.PLEXUS_HOME?.trim() ||
    (process.platform === "win32"
      ? join(env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "Plexus")
      : process.platform === "darwin"
        ? join(env.HOME?.trim() || homedir(), "Library", "Application Support", "Plexus")
        : join(env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "plexus"))
  );
}

export function readDaemonConnectionSafe(
  env: NodeJS.ProcessEnv = process.env,
): SidecarDaemonEndpoint | undefined {
  if (env.PLEXUS_URL && env.PLEXUS_TOKEN) {
    return { url: env.PLEXUS_URL.replace(/\/+$/, ""), token: env.PLEXUS_TOKEN };
  }
  const home = resolvePlexusHomeDir(env);
  const lockPath = join(home, "daemon.lock.json");
  const tokenPath = join(home, "daemon.token");
  if (!existsSync(lockPath) || !existsSync(tokenPath)) return undefined;
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { host?: string; port?: number };
    const token = readFileSync(tokenPath, "utf8").trim();
    if (!lock?.host || !lock?.port || !token) return undefined;
    return { url: `http://${lock.host}:${lock.port}`, token };
  } catch {
    return undefined;
  }
}

function computeSidecarTransportCapabilities(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): HostBridgeCapabilities {
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || "agentapi";
  if (platform === "win32") {
    // Exact command-line prefix: `"<exe>" agentapi send-message <convId(<=256)> ` + NUL + safety margin
    const prefixChars = measureWin32QuotedArgvChars(exe) + 256 + 128;
    const maxArgvChars = Math.max(2_048, WIN32_CREATEPROCESS_LIMIT - prefixChars);
    return {
      resolveSessions: true,
      argvEncoding: "win32_createprocess",
      maxArgvChars,
      maxBodyBytes: SIDECAR_MAX_BODY_BYTES,
    };
  }
  return {
    resolveSessions: true,
    argvEncoding: "posix_utf8_arg",
    maxArgvBytes: POSIX_MAX_ARG_STRLEN - 1_024,
    maxBodyBytes: SIDECAR_MAX_BODY_BYTES,
  };
}

function checkPreExecArgvBudget(opts: {
  message: string;
  sessionId: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  capabilities: HostBridgeCapabilities;
}): { ok: true } | { ok: false; maxContentChars?: number; maxContentBytes?: number } {
  const exe = opts.env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || "agentapi";
  if (opts.platform === "win32") {
    const fixedPrefixChars =
      measureWin32QuotedArgvChars(exe) +
      (opts.env.ANTIGRAVITY_AGENTAPI_EXE?.trim() ? " agentapi".length : 0) +
      " send-message ".length +
      measureWin32QuotedArgvChars(opts.sessionId) +
      1;
    const msgQuotedChars = measureWin32QuotedArgvChars(opts.message);
    const maxAllowed = opts.capabilities.maxArgvChars ?? WIN32_CREATEPROCESS_LIMIT - fixedPrefixChars - 64;
    if (fixedPrefixChars + msgQuotedChars + 1 > WIN32_CREATEPROCESS_LIMIT || msgQuotedChars > maxAllowed) {
      const safeChars = Math.max(1_024, Math.min(maxAllowed, WIN32_CREATEPROCESS_LIMIT - fixedPrefixChars - 64));
      return { ok: false, maxContentChars: safeChars };
    }
    return { ok: true };
  }
  const msgBytes = Buffer.byteLength(opts.message, "utf8") + 1;
  const maxBytes = opts.capabilities.maxArgvBytes ?? POSIX_MAX_ARG_STRLEN - 1_024;
  if (msgBytes > maxBytes) {
    return { ok: false, maxContentBytes: Math.max(1_024, maxBytes - 1) };
  }
  return { ok: true };
}

function parseAntigravityWorkspaceUri(rawUris: string | null | undefined): string | undefined {
  if (!rawUris) return undefined;
  try {
    const parsed = JSON.parse(rawUris) as unknown;
    const first = Array.isArray(parsed) ? parsed[0] : undefined;
    if (typeof first !== "string" || !first.trim()) return undefined;
    if (first.startsWith("file://")) {
      const decoded = decodeURIComponent(first.replace(/^file:\/\/\/?/, ""));
      return process.platform === "win32" && /^[a-zA-Z]:/.test(decoded)
        ? decoded.replace(/\//g, "\\")
        : first.startsWith("file:///") && process.platform !== "win32"
          ? `/${decoded}`
          : decoded;
    }
    return first;
  } catch {
    return undefined;
  }
}

function readConversationSummariesReadOnly(
  dbPath: string,
  bridgeId: string,
  filterIds?: readonly string[],
): {
  ok: boolean;
  error?: string;
  sessions: HostSessionDescriptor[];
  statusById: Map<string, { status: string; killed: boolean; updatedAt: number }>;
} {
  const sessions: HostSessionDescriptor[] = [];
  const statusById = new Map<string, { status: string; killed: boolean; updatedAt: number }>();
  if (!dbPath) {
    return { ok: true, sessions, statusById };
  }
  if (!existsSync(dbPath)) {
    return { ok: false, error: "summaries_db_not_found", sessions, statusById };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows =
      filterIds && filterIds.length > 0
        ? (db
            .prepare(
              `SELECT conversation_id, title, last_modified_time, workspace_uris, status, project_id, parent_conversation_id, killed
               FROM conversation_summaries
               WHERE conversation_id IN (${filterIds.map(() => "?").join(",")})`,
            )
            .all(...filterIds) as Array<Record<string, unknown>>)
        : (db
            .prepare(
              `SELECT conversation_id, title, last_modified_time, workspace_uris, status, project_id, parent_conversation_id, killed
               FROM conversation_summaries
               WHERE COALESCE(killed, 0) = 0
               ORDER BY last_modified_time DESC
               LIMIT 2000`,
            )
            .all() as Array<Record<string, unknown>>);

    for (const row of rows) {
      const sid = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!sid) continue;
      const killed = Number(row.killed ?? 0) === 1;
      const rawStatus = typeof row.status === "string" ? row.status.trim() : "";
      const rawTime = row.last_modified_time;
      const updatedAt =
        typeof rawTime === "number" && Number.isFinite(rawTime)
          ? rawTime > 1e12
            ? Math.floor(rawTime)
            : Math.floor(rawTime * 1000)
          : typeof rawTime === "string" && rawTime.trim()
            ? Number.isFinite(Date.parse(rawTime))
              ? Date.parse(rawTime)
              : Date.now()
            : Date.now();
      statusById.set(sid, { status: rawStatus, killed, updatedAt });
      if (killed) continue;
      const cwd = parseAntigravityWorkspaceUri(
        typeof row.workspace_uris === "string" ? row.workspace_uris : undefined,
      );
      const title =
        typeof row.title === "string" && row.title.trim() ? row.title.trim().slice(0, 512) : undefined;
      const projectId =
        typeof row.project_id === "string" && row.project_id.trim() ? row.project_id.trim() : undefined;
      const parentId =
        typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : undefined;
      sessions.push({
        sessionId: sid,
        hostKind: "antigravity",
        bridgeId,
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(projectId ? { projectId } : {}),
        origin: parentId ? "subagent" : "native",
        ...(parentId ? { parentSessionId: parentId } : {}),
        updatedAt,
      });
    }
    return { ok: true, sessions, statusById };
  } catch (err) {
    // Propagate read/lock/schema failures explicitly so `/plexus/resolve-sessions` never reports
    // an unreadable summaries DB as authoritative session absence.
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      sessions,
      statusById,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

function logSidecar(message: string): void {
  process.stderr.write(`[plexus-sidecar] ${message}\n`);
}

function isConversationNotFoundError(err: unknown): boolean {
  if (isSessionNotFoundError(err)) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("archived") && !msg.includes("model");
}

export interface PlexusSidecarServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

function tokensEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonRequestBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectBody(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

export function runAntigravityAgentApi(
  args: string[],
  opts: { env: NodeJS.ProcessEnv; projectId?: string; signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  const execEnv: NodeJS.ProcessEnv = { ...opts.env };
  if (opts.projectId) {
    execEnv.ANTIGRAVITY_PROJECT_ID = opts.projectId;
  }
  const exe = opts.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  const file = exe || "agentapi";
  const execArgs = exe ? ["agentapi", ...args] : args;

  return new Promise((resolveExec, rejectExec) => {
    execFile(
      file,
      execArgs,
      {
        encoding: "utf8",
        env: execEnv,
        signal: opts.signal,
        windowsHide: true,
        timeout: 20_000,
      },
      (err, stdout, stderr) => {
        if (err) {
          const stderrText = stderr?.trim();
          const detail = stderrText ? `${err.message} (stderr: ${stderrText})` : err.message;
          rejectExec(new Error(detail));
          return;
        }
        const trimmed = stdout?.trim() ?? "";
        if (!trimmed) {
          resolveExec({});
          return;
        }
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed && typeof parsed.error === "string" && parsed.error.trim().length > 0) {
            rejectExec(new Error(`agentapi error: ${parsed.error.trim()}`));
            return;
          }
          if (
            parsed &&
            typeof parsed.error === "object" &&
            parsed.error !== null &&
            typeof (parsed.error as Record<string, unknown>).message === "string"
          ) {
            rejectExec(
              new Error(
                `agentapi error: ${String((parsed.error as Record<string, unknown>).message).trim()}`,
              ),
            );
            return;
          }
          resolveExec(parsed);
        } catch {
          resolveExec({});
        }
      },
    );
  });
}

/**
 * Resolves Antigravity's official `sidecar_sdk/preload.js` from app data dir without
 * mutating host installation binaries or launching browsers.
 */
export function findSidecarPreloadJs(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR &&
      join(env.ANTIGRAVITY_APP_DATA_DIR, "lib", "node_modules", "sidecar_sdk", "preload.js"),
    join(homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, "utf8");
      } catch {
        return "";
      }
    }
  }
  return "";
}

/**
 * Renders the flat matte Antigravity `SIDECAR_UI_ENTRYPOINT_AUX_PANE` web surface wired to
 * `window.sidecar.ui.toggleConversation`, `window.sidecar.onWorkspaceChange`,
 * `window.sidecar.agent.sendMessage`, `/api/snapshot`, and Plexus live SSE updates.
 */
export function renderSidecarAuxPaneHtml(daemonUrl?: string): string {
  const safeDaemon = JSON.stringify(daemonUrl ?? "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Plexus</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: dark;
      --bg: #2e333d;
      --stage: #242830;
      --card: #323742;
      --card-2: #393f4c;
      --border: rgba(242, 244, 248, 0.08);
      --border-strong: rgba(138, 148, 166, 0.24);
      --text: #f2f4f8;
      --muted: #7e8799;
      --accent: #e8913a;
      --green: #7aae66;
      --red: #e06c75;
      --mono: "Google Sans Code", "JetBrains Mono", ui-monospace, monospace;
      --sans: "Google Sans Flex", "Inter", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 10px;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      font-size: 12px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      background: var(--stage);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      margin-bottom: 8px;
    }
    details.card > summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    details.card > summary::-webkit-details-marker { display: none; }
    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--card);
      border: 1px solid var(--border);
      font-size: 11px;
      color: #b4bccb;
      font-variant-numeric: tabular-nums;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      display: inline-block;
      background: var(--accent);
    }
    .dot[data-live="true"] { background: var(--green); }
    .btn {
      background: var(--accent);
      color: #1a1d24;
      border: none;
      border-radius: 6px;
      padding: 4px 10px;
      font-weight: 600;
      cursor: pointer;
      font-size: 11px;
      transition: background-color 140ms ease, transform 110ms ease;
    }
    .btn:hover { background: #f09e4c; }
    .btn:active { transform: scale(0.98); }
    .btn-ghost {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      padding: 3px 8px;
      cursor: pointer;
      font-size: 11px;
    }
    .list { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; }
    .item {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 8px;
    }
    .input {
      width: 100%;
      background: var(--stage);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      padding: 4px 7px;
      font-size: 11px;
      font-family: var(--sans);
    }
    .section-title {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--muted);
    }
    code { font-family: var(--mono); font-size: 11px; color: #f5b971; }
  </style>
</head>
<body>
  <div class="card">
    <div class="row">
      <div class="row" style="gap:7px;">
        <svg width="16" height="16" viewBox="24 20 80 88" fill="none" aria-hidden="true">
          <path d="M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z" fill="#f2f4f8" />
          <path d="M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z" fill="#8a94a6" transform="rotate(120 64 64)" />
          <path d="M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z" fill="#e8913a" transform="rotate(240 64 64)" />
        </svg>
        <span id="conn-dot" class="dot"></span>
        <strong>Plexus</strong>
      </div>
      <span id="conn-badge" class="badge">连接中</span>
    </div>
    <div id="ws-label" style="margin-top:6px; color:var(--muted); font-size:11px;">工作区：默认</div>
  </div>

  <details id="approvals-card" class="card" open style="display:none;">
    <summary>
      <span class="section-title">待审批工作流</span>
    </summary>
    <div id="approvals-list" class="list"></div>
  </details>

  <details class="card" open>
    <summary>
      <span class="section-title">工作流</span>
      <button id="refresh-btn" class="btn-ghost" type="button">刷新</button>
    </summary>
    <div id="workflows-list" class="list">
      <div class="item" style="color:var(--muted);">暂无工作流</div>
    </div>
  </details>

  <details class="card" open>
    <summary>
      <span class="section-title">会话</span>
      <button id="prompt-btn" class="btn" type="button">检查状态</button>
    </summary>
    <div id="sessions-list" class="list">
      <div class="item" style="color:var(--muted);">暂无会话</div>
    </div>
  </details>

  <details class="card" open>
    <summary>
      <span class="section-title">事件</span>
    </summary>
    <div id="events-list" class="list"></div>
  </details>

  <script>
    (function () {
      const daemonUrl = ${safeDaemon};
      const params = new URLSearchParams(window.location.search);
      const token = params.get("token") || "";
      const connDot = document.getElementById("conn-dot");
      const connBadge = document.getElementById("conn-badge");
      const wsLabel = document.getElementById("ws-label");
      const approvalsCard = document.getElementById("approvals-card");
      const approvalsEl = document.getElementById("approvals-list");
      const workflowsEl = document.getElementById("workflows-list");
      const sessionsEl = document.getElementById("sessions-list");
      const eventsEl = document.getElementById("events-list");
      const sessions = new Map();
      let activeCwd = "";

      function sidecarPost(path, body) {
        return fetch(path + "?token=" + encodeURIComponent(token), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
          body: JSON.stringify(body || {}),
        });
      }

      function registerActiveConversation() {
        const convId = window.sidecar && window.sidecar.conversationId;
        if (!convId && !activeCwd) return;
        void sidecarPost("/api/register-conversation", {
          conversationId: convId || undefined,
          cwd: activeCwd || undefined,
        }).catch(function () {});
      }

      function toggleNativeConversation(nativeId) {
        if (!nativeId) return;
        window.sidecar?.ui?.toggleConversation?.(nativeId);
      }

      if (window.sidecar?.onWorkspaceChange) {
        window.sidecar.onWorkspaceChange(function (ws) {
          const first = Array.isArray(ws) ? ws[0] : ws;
          const rawLabel = first?.path || first?.name || String(first || "");
          activeCwd = rawLabel.startsWith("file://") ? decodeURIComponent(rawLabel.replace(/^file:\/\/\/?/, "")) : rawLabel;
          wsLabel.textContent = "工作区：" + (activeCwd || "默认");
          registerActiveConversation();
        });
      }
      registerActiveConversation();

      document.getElementById("prompt-btn").addEventListener("click", function () {
        window.sidecar?.agent?.sendMessage?.("请使用 plexus_workflow / plexus_kanban / plexus_team 检查并汇报当前 Plexus 任务状态。");
      });

      function renderApprovals(list) {
        approvalsEl.innerHTML = "";
        if (!list || list.length === 0) {
          approvalsCard.style.display = "none";
          return;
        }
        approvalsCard.style.display = "";
        for (const appr of list.slice(0, 4)) {
          const card = document.createElement("div");
          card.className = "item";
          const header = document.createElement("div");
          header.className = "row";
          const title = document.createElement("strong");
          title.textContent = appr.name || appr.approvalId;
          const actions = document.createElement("div");
          actions.className = "row";
          actions.style.gap = "4px";
          const okBtn = document.createElement("button");
          okBtn.className = "btn";
          okBtn.type = "button";
          okBtn.textContent = "批准运行";
          okBtn.addEventListener("click", function () {
            void sidecarPost("/api/approvals/" + encodeURIComponent(appr.approvalId) + "/approve", {}).then(loadSnapshot);
          });
          const noBtn = document.createElement("button");
          noBtn.className = "btn-ghost";
          noBtn.type = "button";
          noBtn.textContent = "拒绝";
          noBtn.addEventListener("click", function () {
            void sidecarPost("/api/approvals/" + encodeURIComponent(appr.approvalId) + "/reject", {}).then(loadSnapshot);
          });
          actions.appendChild(okBtn);
          actions.appendChild(noBtn);
          header.appendChild(title);
          header.appendChild(actions);
          card.appendChild(header);
          approvalsEl.appendChild(card);
        }
      }

      function renderWorkflows(list) {
        workflowsEl.innerHTML = "";
        if (!list || list.length === 0) {
          const empty = document.createElement("div");
          empty.className = "item";
          empty.style.color = "var(--muted)";
          empty.textContent = "暂无工作流";
          workflowsEl.appendChild(empty);
          return;
        }
        for (const wf of list.slice(0, 6)) {
          const row = document.createElement("div");
          row.className = "item row";
          const title = document.createElement("span");
          title.textContent = wf.name || wf.runId;
          const right = document.createElement("div");
          right.className = "row";
          right.style.gap = "5px";
          const status = document.createElement("span");
          status.className = "badge";
          status.textContent = wf.status || "pending";
          right.appendChild(status);
          if (wf.status === "stopped" && wf.stopReason !== "superseded") {
            const resumeBtn = document.createElement("button");
            resumeBtn.className = "btn";
            resumeBtn.type = "button";
            resumeBtn.textContent = "恢复重试";
            resumeBtn.addEventListener("click", function () {
              void sidecarPost("/api/workflows/" + encodeURIComponent(wf.runId) + "/resume", {}).then(loadSnapshot);
            });
            right.appendChild(resumeBtn);
          }
          row.appendChild(title);
          row.appendChild(right);
          workflowsEl.appendChild(row);
        }
      }

      function renderSessions() {
        sessionsEl.innerHTML = "";
        if (sessions.size === 0) {
          const empty = document.createElement("div");
          empty.className = "item";
          empty.style.color = "var(--muted)";
          empty.textContent = "暂无会话";
          sessionsEl.appendChild(empty);
          return;
        }
        for (const s of sessions.values()) {
          const row = document.createElement("div");
          row.className = "item row";
          const info = document.createElement("span");
          const modelStr = s.modelTarget ? (s.modelTarget.providerId + "/" + s.modelTarget.modelId) : "";
          info.textContent = (s.runtimeTier || "L1") + " · " + (s.harnessId || "") + (modelStr ? " · " + modelStr : "") + " · " + (s.status || "");
          row.appendChild(info);
          if (s.nativeSessionId) {
            const btn = document.createElement("button");
            btn.className = "btn";
            btn.type = "button";
            btn.textContent = "打开原生窗口";
            btn.addEventListener("click", function () { toggleNativeConversation(s.nativeSessionId); });
            row.appendChild(btn);
          }
          sessionsEl.appendChild(row);
        }
      }

      async function loadSnapshot() {
        try {
          const res = await fetch("/api/snapshot?token=" + encodeURIComponent(token));
          if (!res.ok) return;
          const snap = await res.json();
          if (snap.connected) {
            connDot.dataset.live = "true";
            connBadge.textContent = "已连接";
          }
          if (Array.isArray(snap.pendingApprovals)) renderApprovals(snap.pendingApprovals);
          if (Array.isArray(snap.workflows)) renderWorkflows(snap.workflows);
          if (Array.isArray(snap.sessions)) {
            sessions.clear();
            for (const s of snap.sessions) sessions.set(s.sessionId, s);
            renderSessions();
          }
        } catch {}
      }

      document.getElementById("refresh-btn").addEventListener("click", function () {
        void loadSnapshot();
      });

      void loadSnapshot();
      const es = new EventSource("/api/events?token=" + encodeURIComponent(token));
      es.onopen = function () {
        connDot.dataset.live = "true";
        connBadge.textContent = daemonUrl ? "已连接 · " + daemonUrl : "已连接";
        void loadSnapshot();
      };
      es.addEventListener("bus", function (evt) {
        const msg = JSON.parse(evt.data);
        if (msg.type === "session.updated" && msg.payload && msg.payload.session) {
          sessions.set(msg.payload.session.sessionId, msg.payload.session);
          renderSessions();
        }
        if (msg.type === "session.open_native" && msg.payload && msg.payload.nativeSessionId) {
          toggleNativeConversation(msg.payload.nativeSessionId);
        }
        if (
          msg.type === "workflow.progress" ||
          msg.type === "workflow.notification" ||
          msg.type === "workflow.approval_pending" ||
          msg.type === "workflow.approval_resolved"
        ) {
          void loadSnapshot();
        }
        const item = document.createElement("div");
        item.className = "item";
        const code = document.createElement("code");
        code.textContent = "#" + msg.sequence + " " + msg.type;
        item.appendChild(code);
        eventsEl.prepend(item);
        while (eventsEl.children.length > 20) eventsEl.removeChild(eventsEl.lastChild);
      });
    })();
  </script>
</body>
</html>`;
}

async function fetchDaemonJson(
  daemon: SidecarDaemonEndpoint,
  path: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetch(`${daemon.url.replace(/\/+$/, "")}${path}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function postDaemonJson(
  daemon: SidecarDaemonEndpoint,
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${daemon.url.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, data: parsed };
}

/**
 * Starts the local loopback Sidecar web server adhering to Antigravity's official
 * `has_web_ui: true` + `ANTIGRAVITY_SIDECAR_WEB_PORT` + `ANTIGRAVITY_SIDECAR_UI_TOKEN` contract,
 * plus bidirectional workflow wakeup via `agentapi send-message`.
 */
export async function startPlexusSidecarServer(
  options: PlexusSidecarServerOptions = {},
): Promise<PlexusSidecarServerHandle> {
  const env = options.env ?? process.env;
  const requestedPort =
    options.port !== undefined ? options.port : Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const uiToken = (options.uiToken ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? "").trim();
  const preloadJs = findSidecarPreloadJs(env);
  const upstreamControllers = new Set<AbortController>();
  const activeResponses = new Set<ServerResponse>();

  let activeConversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim() || "";
  let activeProjectId = env.ANTIGRAVITY_PROJECT_ID?.trim() || "";
  const projectCache = new Map<string, string>();
  if (activeConversationId && activeProjectId) {
    projectCache.set(activeConversationId, activeProjectId);
  }

  const resolveProjectId = async (convId: string, explicitProjectId?: string): Promise<string | undefined> => {
    if (explicitProjectId?.trim()) return explicitProjectId.trim();
    if (projectCache.has(convId)) return projectCache.get(convId);
    if (!env.ANTIGRAVITY_AGENTAPI_EXE?.trim()) return activeProjectId || undefined;
    try {
      const metaData = await runAntigravityAgentApi(["get-conversation-metadata", convId], { env });
      const resp = metaData?.response as Record<string, unknown> | undefined;
      const metaEvt = (resp?.conversationMetadata ?? resp?.conversation_metadata) as
        | Record<string, unknown>
        | undefined;
      const meta = metaEvt?.metadata as Record<string, unknown> | undefined;
      const pid =
        (typeof meta?.projectId === "string" ? meta.projectId : undefined) ??
        (typeof meta?.project_id === "string" ? meta.project_id : undefined);
      if (pid) {
        projectCache.set(convId, pid);
        return pid;
      }
    } catch {
      // Fall back cleanly if metadata lookup is unavailable.
    }
    return activeProjectId || undefined;
  };

  const wakeHandler: (target: SidecarWakeTarget) => Promise<void> | void =
    options.onWakeConversation ??
    (async (target) => {
      if (!env.ANTIGRAVITY_AGENTAPI_EXE?.trim()) return;
      const projectId = await resolveProjectId(target.conversationId, target.projectId);
      await runAntigravityAgentApi(["send-message", target.conversationId, target.message], {
        env,
        projectId,
      });
    });

  const isAuthorized = (req: IncomingMessage, url: URL): boolean => {
    if (!uiToken) return true;
    const rawHeader = req.headers["x-sidecar-token"];
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const provided = (headerToken ?? url.searchParams.get("token") ?? "").trim();
    return Boolean(provided && tokensEqual(uiToken, provided));
  };

  const callbackToken = randomBytes(24).toString("hex");
  const platform = options.platform ?? process.platform;
  const transportCapabilities = computeSidecarTransportCapabilities(env, platform);
  const summariesDbPath =
    options.conversationSummariesDbPath ??
    (env.ANTIGRAVITY_APP_DATA_DIR?.trim()
      ? join(env.ANTIGRAVITY_APP_DATA_DIR.trim(), "conversation_summaries.db")
      : !options.onWakeConversation
        ? join(homedir(), ".gemini", "antigravity", "conversation_summaries.db")
        : "");

  const deliveredWakeIds = new Set<string>();
  const inFlightWakes = new Map<
    string,
    Promise<{ status: number; payload: Record<string, unknown> }>
  >();
  const knownSessions = new Map<string, HostSessionDescriptor>();
  const localEvictionSeqs = new Map<string, number>();
  let localCatalogSeq = 0;
  let catalogVersion = 0;
  let syncBatchSeq = 0;
  let activeCwd = env.ANTIGRAVITY_WORKSPACE_CWD?.trim() || "";
  const rememberSession = (convId: string, cwd?: string, title?: string) => {
    const id = convId.trim();
    if (!id) return;
    localEvictionSeqs.delete(id);
    const prev = knownSessions.get(id);
    knownSessions.set(id, {
      sessionId: id,
      hostKind: "antigravity",
      ...(title?.trim() ? { title: title.trim() } : prev?.title ? { title: prev.title } : {}),
      ...(cwd?.trim() ? { cwd: cwd.trim() } : prev?.cwd ? { cwd: prev.cwd } : activeCwd ? { cwd: activeCwd } : {}),
      origin: "native",
      updatedAt: Date.now(),
    });
  };
  if (activeConversationId) {
    rememberSession(activeConversationId, activeCwd || undefined);
  }

  const isCallbackAuthorized = (req: IncomingMessage): boolean => {
    const rawAuth = req.headers.authorization;
    const header = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (!header || !header.startsWith("Bearer ")) return false;
    const candidate = header.slice("Bearer ".length).trim();
    return Boolean(candidate && tokensEqual(callbackToken, candidate));
  };

  let bridgeIdRef = "";

  const server = createServer(async (req, res) => {
    const portNum = (server.address() as AddressInfo | null)?.port ?? requestedPort;
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${portNum}`);
    const daemon = options.getDaemonEndpoint?.();

    // Callback Endpoint 1: Loopback Bearer-authenticated wakeup receiver driven exclusively by Core Outbox.
    if (req.method === "POST" && url.pathname === "/plexus/wakeup") {
      if (!isCallbackAuthorized(req)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized callback token" }));
        return;
      }
      try {
        const body = await readJsonRequestBody(req, SIDECAR_MAX_BODY_BYTES);
        const ownerHost = typeof body.ownerHost === "string" ? body.ownerHost.trim().toLowerCase() : "";
        if (ownerHost !== "antigravity") {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              code: "owner_host_mismatch",
              error: `Antigravity sidecar refuses wakeups for non-antigravity host "${ownerHost || "missing"}"`,
            }),
          );
          return;
        }
        // Strictly require explicit sessionId — NEVER fall back to activeConversationId or ANTIGRAVITY_CONVERSATION_ID.
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const message = typeof body.message === "string" ? body.message : "";
        if (!sessionId || !message.trim()) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              code: "invalid_wakeup_payload",
              error: "Both explicit sessionId and non-empty message are required",
            }),
          );
          return;
        }

        // Pre-exec exact argv length check returning deterministic HTTP 413 so Core shrinks cleanly!
        const argvCheck = checkPreExecArgvBudget({
          message,
          sessionId,
          env,
          platform,
          capabilities: transportCapabilities,
        });
        if (!argvCheck.ok) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              code: "argv_too_long",
              ...(argvCheck.maxContentChars !== undefined
                ? { maxContentChars: argvCheck.maxContentChars }
                : {}),
              ...(argvCheck.maxContentBytes !== undefined
                ? { maxContentBytes: argvCheck.maxContentBytes }
                : {}),
              error: "Message exceeds OS subprocess argv ceiling",
            }),
          );
          return;
        }

        // `body.wakeId` is strictly authoritative (UTF-8 safe for Unicode session IDs); header is legacy fallback.
        const wakeIdHeader = req.headers["x-plexus-wake-id"];
        const wakeId =
          (typeof body.wakeId === "string" ? body.wakeId.trim() : "") ||
          (Array.isArray(wakeIdHeader) ? wakeIdHeader[0] : wakeIdHeader)?.trim() ||
          "";

        if (wakeId && deliveredWakeIds.has(wakeId)) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, duplicate: true, deduplicated: true, wakeId, delivered: "sent" }));
          return;
        }

        // Synchronous in-flight `wakeId` coalescing BEFORE any `await` (mirrors Kettu's inFlightWakes).
        if (wakeId) {
          const existingInFlight = inFlightWakes.get(wakeId);
          if (existingInFlight) {
            const firstResult = await existingInFlight;
            if (firstResult.status >= 200 && firstResult.status < 300) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(
                JSON.stringify({
                  ok: true,
                  duplicate: true,
                  deduplicated: true,
                  wakeId,
                  sessionId,
                  delivered: "sent",
                }),
              );
              return;
            }
            res.writeHead(firstResult.status, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(firstResult.payload));
            return;
          }
        }

        const metaObj =
          body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
            ? (body.metadata as Record<string, unknown>)
            : undefined;
        const explicitProjectId =
          typeof metaObj?.projectId === "string" && metaObj.projectId.trim()
            ? metaObj.projectId.trim()
            : undefined;

        const work = (async (): Promise<{ status: number; payload: Record<string, unknown> }> => {
          try {
            await wakeHandler({
              conversationId: sessionId,
              message,
              ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
            });
            if (wakeId) {
              deliveredWakeIds.add(wakeId);
              if (deliveredWakeIds.size > 512) {
                const oldest = deliveredWakeIds.values().next().value;
                if (oldest !== undefined) deliveredWakeIds.delete(oldest);
              }
            }
            logSidecar(`Delivered Core wakeup wakeId=${wakeId || "none"} target=${sessionId}`);
            return {
              status: 200,
              payload: { ok: true, wakeId: wakeId || null, sessionId, delivered: "sent" },
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (isConversationNotFoundError(err)) {
              const sourceSeq = ++localCatalogSeq;
              knownSessions.delete(sessionId);
              localEvictionSeqs.set(sessionId, sourceSeq);
              return {
                status: 410,
                payload: { ok: false, code: "session_not_found", sourceSeq, error: msg },
              };
            }
            return {
              status: 502,
              payload: { ok: false, code: "delivery_failed", error: msg },
            };
          }
        })();

        if (wakeId) {
          inFlightWakes.set(wakeId, work);
        }
        try {
          const result = await work;
          res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result.payload));
        } finally {
          if (wakeId && inFlightWakes.get(wakeId) === work) {
            inFlightWakes.delete(wakeId);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "Request body too large") {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              code: "payload_too_large",
              maxBodyBytes: SIDECAR_MAX_BODY_BYTES,
              error: msg,
            }),
          );
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, code: "invalid_request", error: msg }));
      }
      return;
    }

    // Callback Endpoint 2: Loopback Bearer-authenticated session resolution (`HostBridgeResolveSessionResult`).
    if (req.method === "POST" && url.pathname === "/plexus/resolve-sessions") {
      if (!isCallbackAuthorized(req)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized callback token" }));
        return;
      }
      try {
        const body = await readJsonRequestBody(req);
        const sessionIds = Array.isArray(body.sessionIds)
          ? body.sessionIds
              .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
              .map((s) => s.trim())
              .slice(0, 100)
          : [];
        const dbSnap = summariesDbPath
          ? readConversationSummariesReadOnly(summariesDbPath, bridgeIdRef, sessionIds)
          : {
              ok: true,
              sessions: [],
              statusById: new Map<string, { status: string; killed: boolean; updatedAt: number }>(),
            };
        const dbById = new Map(dbSnap.sessions.map((s) => [s.sessionId, s]));
        const resolved: HostBridgeResolveSessionResult[] = [];
        let anyUnresolvedInMemory = false;
        for (const sid of sessionIds) {
          const dbRow = dbById.get(sid);
          const dbStat = dbSnap.statusById.get(sid);
          if (dbStat?.killed) continue;
          const memRow = knownSessions.get(sid);
          if (!dbRow && !memRow) {
            anyUnresolvedInMemory = true;
            continue;
          }
          const base = dbRow ?? memRow!;
          // Derive runtimeState strictly from verifiable live status; explicitly "unknown" when unverifiable!
          let runtimeState: "busy" | "idle" | "unknown" = "unknown";
          const stUpper = (dbStat?.status ?? "").toUpperCase();
          if (stUpper.includes("RUNNING") || stUpper.includes("ACTIVE") || stUpper.includes("BUSY")) {
            runtimeState = "busy";
          } else if (stUpper === "CASCADE_RUN_STATUS_IDLE" || stUpper === "IDLE") {
            // DB summary may lag real-time execution; treat as "unknown" unless verifiable live,
            // never forging "idle" solely from a potentially stale disk summary!
            runtimeState = "unknown";
          }
          resolved.push({
            ...base,
            bridgeId: bridgeIdRef || base.bridgeId,
            runtimeState,
          });
        }
        // Never report an unreadable/locked/missing summaries DB as authoritative absence!
        if (anyUnresolvedInMemory && summariesDbPath && !dbSnap.ok) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              code: "summaries_db_unavailable",
              error: dbSnap.error ?? "Conversation summaries DB unavailable",
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, sessions: resolved }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // Callback Endpoint 3: Loopback Bearer-authenticated health check for HostBridgeRegistry.
    if (req.method === "GET" && url.pathname === "/plexus/health") {
      if (!isCallbackAuthorized(req)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized callback token" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          hostKind: "antigravity",
          catalogVersion,
          sessionCount: knownSessions.size,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(preloadJs);
      return;
    }

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderSidecarAuxPaneHtml(daemon?.url));
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/_sidecar/")) {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      try {
        const data = await readJsonRequestBody(req);
        if (url.pathname === "/_sidecar/send-message") {
          const convId = String(data.conversationId || activeConversationId || "").trim();
          const msg = String(data.message || "");
          if (!convId || !msg) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "conversationId and message are required" }));
            return;
          }
          activeConversationId = convId;
          const args = ["send-message"];
          if (typeof data.title === "string" && data.title) args.push("--title", data.title);
          if (data.asUser === true) {
            args.push("--as-user");
            const rawModel = typeof data.model === "string" ? data.model.trim() : "";
            if (rawModel && rawModel.toLowerCase() !== "default") {
              args.push(`--model=${rawModel}`);
            }
          }
          args.push(convId, msg);
          const resolvedProjectId = await resolveProjectId(
            convId,
            typeof data.projectId === "string" ? data.projectId : undefined,
          );
          const result = await runAntigravityAgentApi(args, {
            env,
            projectId: resolvedProjectId,
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
          return;
        }
        if (url.pathname === "/_sidecar/new-conversation") {
          const args = ["new-conversation"];
          if (typeof data.model === "string" && data.model) args.push("--model", data.model);
          args.push(String(data.message || ""));
          const result = await runAntigravityAgentApi(args, {
            env,
            projectId: typeof data.projectId === "string" ? data.projectId : undefined,
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
          return;
        }
        if (url.pathname === "/_sidecar/get-conversation-metadata") {
          const convId = String(data.conversationId || activeConversationId || "").trim();
          const result = await runAntigravityAgentApi(["get-conversation-metadata", convId], { env });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
          return;
        }
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/register-conversation") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      const data = await readJsonRequestBody(req);
      if (typeof data.conversationId === "string" && data.conversationId.trim()) {
        activeConversationId = data.conversationId.trim();
      }
      if (typeof data.projectId === "string" && data.projectId.trim()) {
        activeProjectId = data.projectId.trim();
        if (activeConversationId) projectCache.set(activeConversationId, activeProjectId);
      }
      if (typeof data.cwd === "string" && data.cwd.trim()) {
        activeCwd = data.cwd.trim();
      }
      if (activeConversationId) {
        rememberSession(
          activeConversationId,
          typeof data.cwd === "string" ? data.cwd : undefined,
          typeof data.title === "string" ? data.title : undefined,
        );
      }
      if (daemon && (activeConversationId || typeof data.cwd === "string")) {
        void postDaemonJson(daemon, "/api/host/context", {
          harnessId: "antigravity",
          ...(activeConversationId ? { conversationId: activeConversationId } : {}),
          ...(activeProjectId ? { projectId: activeProjectId } : {}),
          ...(typeof data.cwd === "string" && data.cwd.trim() ? { cwd: data.cwd.trim() } : {}),
          sidecarUrl: `http://127.0.0.1:${portNum}`,
          ...(uiToken ? { sidecarToken: uiToken } : {}),
          ...(env.ANTIGRAVITY_LS_ADDRESS?.trim()
            ? { lsAddress: env.ANTIGRAVITY_LS_ADDRESS.trim() }
            : {}),
          ...(env.ANTIGRAVITY_CSRF_TOKEN?.trim()
            ? { csrfToken: env.ANTIGRAVITY_CSRF_TOKEN.trim() }
            : {}),
          ...(env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
            ? { agentApiExe: env.ANTIGRAVITY_AGENTAPI_EXE.trim() }
            : {}),
          ...(env.ANTIGRAVITY_APP_DATA_DIR?.trim()
            ? { appDataDir: env.ANTIGRAVITY_APP_DATA_DIR.trim() }
            : {}),
        }).catch(() => {});
        void syncBridgeSessionsToCore(daemon).catch(() => {});
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, conversationId: activeConversationId || null }));
      return;
    }

    if (req.method === "POST" && daemon) {
      const apprMatch = /^\/api\/approvals\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
      if (apprMatch) {
        if (!isAuthorized(req, url)) {
          res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
          return;
        }
        const data = await readJsonRequestBody(req);
        const forwarded = await postDaemonJson(
          daemon,
          `/api/workflows/pending-approvals/${encodeURIComponent(decodeURIComponent(apprMatch[1]!))}/${apprMatch[2]}`,
          data,
        );
        res.writeHead(forwarded.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(forwarded.data));
        return;
      }

      const resumeMatch = /^\/api\/workflows\/([^/]+)\/resume$/.exec(url.pathname);
      if (resumeMatch) {
        if (!isAuthorized(req, url)) {
          res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
          return;
        }
        const data = await readJsonRequestBody(req);
        const forwarded = await postDaemonJson(
          daemon,
          `/api/workflows/${encodeURIComponent(decodeURIComponent(resumeMatch[1]!))}/resume`,
          data,
        );
        res.writeHead(forwarded.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(forwarded.data));
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          daemonUrl: daemon?.url ?? null,
          connected: Boolean(daemon),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/snapshot") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      if (!daemon) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ connected: false, workflows: [], sessions: [], pendingApprovals: [] }));
        return;
      }
      const [wf, sess, appr] = await Promise.all([
        fetchDaemonJson(daemon, "/api/workflows"),
        fetchDaemonJson(daemon, "/api/sessions"),
        fetchDaemonJson(daemon, "/api/workflows/pending-approvals"),
      ]);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          connected: true,
          workflows: Array.isArray(wf?.runs) ? wf.runs : [],
          sessions: Array.isArray(sess?.sessions) ? sess.sessions : [],
          pendingApprovals: Array.isArray(appr?.approvals) ? appr.approvals : [],
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      if (!daemon) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Plexus daemon not connected" }));
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": sidecar-connected\n\n");
      activeResponses.add(res);

      const controller = new AbortController();
      upstreamControllers.add(controller);

      const cleanup = () => {
        controller.abort();
        upstreamControllers.delete(controller);
        activeResponses.delete(res);
        if (!res.writableEnded) res.end();
      };
      req.on("close", cleanup);

      try {
        const afterSeq = url.searchParams.get("afterSeq") ?? "0";
        const upstream = await fetch(
          `${daemon.url.replace(/\/+$/, "")}/events?afterSeq=${encodeURIComponent(afterSeq)}`,
          {
            headers: { Authorization: `Bearer ${daemon.token}` },
            signal: controller.signal,
          },
        );
        const reader = upstream.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done || controller.signal.aborted || res.writableEnded) break;
            res.write(decoder.decode(value, { stream: true }));
          }
        }
      } catch {
        // Ignore abort on stream close.
      } finally {
        cleanup();
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;
  const bridgeId = `antigravity-sidecar-${process.pid}-${boundPort}`;
  bridgeIdRef = bridgeId;
  const heartbeatIntervalMs = Math.max(250, Math.trunc(options.heartbeatIntervalMs ?? 60_000));
  const shouldEnableWakeup =
    options.enableDaemonWakeup ?? Boolean(options.onWakeConversation || env.ANTIGRAVITY_AGENTAPI_EXE?.trim());

  let stopped = false;
  let registered = false;
  let bridgeEpoch = 0;
  let backoffIdx = 0;
  let syncInFlight: Promise<boolean> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let retryRegisterTimer: ReturnType<typeof setTimeout> | undefined;
  let watchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let plexusHomeWatcher: FSWatcher | undefined;

  const adoptCoreMeta = (data: Record<string, unknown>) => {
    const bridgeObj = data.bridge as { epoch?: unknown; catalogVersion?: unknown } | undefined;
    if (typeof bridgeObj?.epoch === "number") bridgeEpoch = bridgeObj.epoch;
    const nextVer =
      typeof data.catalogVersion === "number"
        ? data.catalogVersion
        : typeof bridgeObj?.catalogVersion === "number"
          ? bridgeObj.catalogVersion
          : undefined;
    if (typeof nextVer === "number" && Number.isInteger(nextVer) && nextVer >= 0) {
      catalogVersion = Math.max(catalogVersion, nextVer);
    }
  };

  const collectMergedSessionSnapshot = (): {
    sessions: HostSessionDescriptor[];
    baseCatalogVersion: number;
    sourceSeq: number;
  } => {
    const baseCatalogVersion = catalogVersion;
    const sourceSeq = ++localCatalogSeq;
    const merged = new Map<string, HostSessionDescriptor>();
    if (summariesDbPath) {
      const dbSnap = readConversationSummariesReadOnly(summariesDbPath, bridgeId);
      for (const s of dbSnap.sessions) {
        merged.set(s.sessionId, s);
      }
    }
    for (const [sid, s] of knownSessions.entries()) {
      const prev = merged.get(sid);
      merged.set(sid, {
        ...(prev ?? {}),
        ...s,
        bridgeId,
        updatedAt: Math.max(prev?.updatedAt ?? 0, s.updatedAt),
      });
    }
    const sessions = [...merged.values()]
      .filter((s) => {
        const evSeq = localEvictionSeqs.get(s.sessionId);
        return evSeq === undefined || evSeq <= sourceSeq;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return { sessions, baseCatalogVersion, sourceSeq };
  };

  const pushHostRuntimeContext = async (daemon: SidecarDaemonEndpoint) => {
    await postDaemonJson(daemon, "/api/host/context", {
      harnessId: "antigravity",
      ...(activeConversationId ? { conversationId: activeConversationId } : {}),
      ...(activeProjectId ? { projectId: activeProjectId } : {}),
      ...(activeCwd ? { cwd: activeCwd } : {}),
      sidecarUrl: `http://127.0.0.1:${boundPort}`,
      ...(uiToken ? { sidecarToken: uiToken } : {}),
      ...(env.ANTIGRAVITY_LS_ADDRESS?.trim()
        ? { lsAddress: env.ANTIGRAVITY_LS_ADDRESS.trim() }
        : {}),
      ...(env.ANTIGRAVITY_CSRF_TOKEN?.trim()
        ? { csrfToken: env.ANTIGRAVITY_CSRF_TOKEN.trim() }
        : {}),
      ...(env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
        ? { agentApiExe: env.ANTIGRAVITY_AGENTAPI_EXE.trim() }
        : {}),
      ...(env.ANTIGRAVITY_APP_DATA_DIR?.trim()
        ? { appDataDir: env.ANTIGRAVITY_APP_DATA_DIR.trim() }
        : {}),
    }).catch(() => {});
  };

  const postStagedCatalog = async (
    daemon: SidecarDaemonEndpoint,
    snap: { sessions: HostSessionDescriptor[]; baseCatalogVersion: number; sourceSeq: number },
  ): Promise<{ ok: boolean; status?: number }> => {
    const syncBatchId = `agy_sync_${bridgeEpoch}_${++syncBatchSeq}`;
    const total = snap.sessions.length;
    if (total === 0) {
      const res = await postDaemonJson(
        daemon,
        `/api/host/bridges/${encodeURIComponent(bridgeId)}/sessions`,
        {
          epoch: bridgeEpoch,
          syncBatchId,
          replace: true,
          final: true,
          updateKind: "catalog_batch",
          baseCatalogVersion: snap.baseCatalogVersion,
          sourceSeq: snap.sourceSeq,
          sessions: [],
        },
      );
      if (res.status >= 200 && res.status < 300) {
        adoptCoreMeta(res.data);
        return { ok: true, status: res.status };
      }
      return { ok: false, status: res.status };
    }
    for (let offset = 0; offset < total; offset += SIDECAR_BATCH_LIMIT) {
      const slice = snap.sessions.slice(offset, offset + SIDECAR_BATCH_LIMIT);
      const isFirst = offset === 0;
      const isFinal = offset + SIDECAR_BATCH_LIMIT >= total;
      const res = await postDaemonJson(
        daemon,
        `/api/host/bridges/${encodeURIComponent(bridgeId)}/sessions`,
        {
          epoch: bridgeEpoch,
          syncBatchId,
          replace: isFirst,
          final: isFinal,
          updateKind: "catalog_batch",
          baseCatalogVersion: snap.baseCatalogVersion,
          sourceSeq: snap.sourceSeq,
          sessions: slice,
        },
      );
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, status: res.status };
      }
      adoptCoreMeta(res.data);
    }
    return { ok: true, status: 200 };
  };

  const scheduleReconnectBackoff = () => {
    if (stopped || !shouldEnableWakeup || retryRegisterTimer) return;
    const delayMs = RECONNECT_BACKOFF_MS[Math.min(backoffIdx, RECONNECT_BACKOFF_MS.length - 1)]!;
    backoffIdx = Math.min(backoffIdx + 1, RECONNECT_BACKOFF_MS.length - 1);
    retryRegisterTimer = setTimeout(() => {
      retryRegisterTimer = undefined;
      void runSingleFlightSync({ syncCatalog: true });
    }, delayMs);
    retryRegisterTimer.unref?.();
  };

  const registerWithCore = async (daemon: SidecarDaemonEndpoint): Promise<boolean> => {
    try {
      const snap = collectMergedSessionSnapshot();
      const res = await postDaemonJson(daemon, "/api/host/bridges/register", {
        bridgeId,
        hostKind: "antigravity",
        callbackUrl: `http://127.0.0.1:${boundPort}/plexus/wakeup`,
        callbackToken,
        pid: process.pid,
        version: PLEXUS_VERSION,
        heartbeatIntervalMs: Math.max(5_000, heartbeatIntervalMs),
        capabilities: transportCapabilities,
        sessions: snap.sessions.slice(0, SIDECAR_BATCH_LIMIT),
      });
      if (res.status >= 200 && res.status < 300) {
        adoptCoreMeta(res.data);
        if (snap.sessions.length > SIDECAR_BATCH_LIMIT) {
          const staged = await postStagedCatalog(daemon, {
            ...snap,
            baseCatalogVersion: catalogVersion,
          });
          if (!staged.ok) {
            registered = false;
            scheduleReconnectBackoff();
            return false;
          }
        }
        registered = true;
        backoffIdx = 0;
        if (retryRegisterTimer) {
          clearTimeout(retryRegisterTimer);
          retryRegisterTimer = undefined;
        }
        await pushHostRuntimeContext(daemon);
        return true;
      }
    } catch {
      // Retry via backoff below.
    }
    registered = false;
    scheduleReconnectBackoff();
    return false;
  };

  const runSingleFlightSync = (opts: {
    daemonOverride?: SidecarDaemonEndpoint;
    syncCatalog?: boolean;
  } = {}): Promise<boolean> => {
    if (stopped || !shouldEnableWakeup) return Promise.resolve(false);
    if (syncInFlight) return syncInFlight;
    const work = (async () => {
      const daemon = opts.daemonOverride ?? options.getDaemonEndpoint?.();
      if (!daemon) {
        registered = false;
        scheduleReconnectBackoff();
        return false;
      }
      if (!registered) {
        return registerWithCore(daemon);
      }
      try {
        // Pure lease-only heartbeat (NEVER sends `sessions` inside `/heartbeat`!)
        const hbRes = await postDaemonJson(
          daemon,
          `/api/host/bridges/${encodeURIComponent(bridgeId)}/heartbeat`,
          { epoch: bridgeEpoch },
        );
        if (hbRes.status === 404) {
          registered = false;
          return registerWithCore(daemon);
        }
        if (hbRes.status < 200 || hbRes.status >= 300) {
          registered = false;
          scheduleReconnectBackoff();
          return false;
        }
        adoptCoreMeta(hbRes.data);
        if (opts.syncCatalog) {
          const snap = collectMergedSessionSnapshot();
          const staged = await postStagedCatalog(daemon, snap);
          if (!staged.ok) {
            registered = false;
            if (staged.status === 404) {
              return registerWithCore(daemon);
            }
            scheduleReconnectBackoff();
            return false;
          }
        }
        backoffIdx = 0;
        return true;
      } catch {
        registered = false;
        scheduleReconnectBackoff();
        return false;
      }
    })().finally(() => {
      syncInFlight = null;
    });
    syncInFlight = work;
    return work;
  };

  async function syncBridgeSessionsToCore(daemon: SidecarDaemonEndpoint): Promise<void> {
    await runSingleFlightSync({ daemonOverride: daemon, syncCatalog: true });
  }

  logSidecar(
    `Started pid=${process.pid} port=${boundPort} wakeup=${shouldEnableWakeup ? "callback" : "off"} agentapi=${env.ANTIGRAVITY_AGENTAPI_EXE?.trim() ? "env" : "none"}`,
  );

  if (shouldEnableWakeup) {
    await runSingleFlightSync({ syncCatalog: true });
    heartbeatTimer = setInterval(() => {
      void runSingleFlightSync({ syncCatalog: false });
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    // Watch `PLEXUS_HOME` for daemon lock/token creation or restart to trigger sub-second single-flight reconnect.
    const watchDir = resolvePlexusHomeDir(env);
    try {
      if (existsSync(watchDir)) {
        plexusHomeWatcher = watch(watchDir, (_eventType, filename) => {
          if (stopped) return;
          if (
            filename &&
            filename !== "daemon.lock.json" &&
            filename !== "daemon.token"
          ) {
            return;
          }
          if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
          watchDebounceTimer = setTimeout(() => {
            watchDebounceTimer = undefined;
            if (stopped) return;
            backoffIdx = 0;
            void runSingleFlightSync({ syncCatalog: true });
          }, 300);
          watchDebounceTimer.unref?.();
        });
        plexusHomeWatcher.on("error", () => {
          // Tolerate missing/deleted directory errors cleanly.
        });
      }
    } catch {
      // Tolerate platforms/tests where watchDir cannot be watched.
    }
  }

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    stop: async () => {
      stopped = true;
      if (plexusHomeWatcher) {
        try {
          plexusHomeWatcher.close();
        } catch {
          // Ignore close errors.
        }
        plexusHomeWatcher = undefined;
      }
      if (watchDebounceTimer) {
        clearTimeout(watchDebounceTimer);
        watchDebounceTimer = undefined;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (retryRegisterTimer) {
        clearTimeout(retryRegisterTimer);
        retryRegisterTimer = undefined;
      }
      if (registered) {
        const daemon = options.getDaemonEndpoint?.();
        if (daemon) {
          try {
            await fetch(
              `${daemon.url.replace(/\/+$/, "")}/api/host/bridges/${encodeURIComponent(bridgeId)}?epoch=${bridgeEpoch}`,
              {
                method: "DELETE",
                headers: { Authorization: `Bearer ${daemon.token}` },
                signal: AbortSignal.timeout(2_000),
              },
            );
          } catch {
            // Best-effort graceful unregister.
          }
        }
        registered = false;
      }
      for (const ctrl of [...upstreamControllers]) ctrl.abort();
      for (const r of [...activeResponses]) {
        if (!r.writableEnded) r.end();
      }
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export function resolvePluginBundleDir(): string {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  return join(pkgRoot, "plugin");
}

export function loadAntigravityPluginManifest(pluginDir = resolvePluginBundleDir()) {
  return {
    plugin: JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")) as Record<
      string,
      unknown
    >,
    mcpConfig: JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as Record<
      string,
      unknown
    >,
    sidecar: JSON.parse(
      readFileSync(join(pluginDir, "sidecars", "plexus", "sidecar.json"), "utf8"),
    ) as Record<string, unknown>,
  };
}

export class AntigravityUiSurfacePlugin implements UiSurfacePlugin {
  readonly harnessId = "antigravity" as const;
  readonly surfaceType = "sidecar" as const;

  constructor(private readonly pluginDir = resolvePluginBundleDir()) {}

  describeManifest(): Record<string, unknown> {
    return loadAntigravityPluginManifest(this.pluginDir);
  }
}
