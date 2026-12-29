import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatWorkflowWakeupMessage } from "@plexus/core";
import type { HostSessionDescriptor, UiSurfacePlugin } from "@plexus/protocol";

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
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  cursorFilePath?: string;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  dbPath?: string;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  wakeRetryBaseMs?: number;
  /** @deprecated Unused after Core Outbox single-authority wakeup consolidation. */
  maxWakeAttempts?: number;
}

function logSidecar(message: string): void {
  process.stderr.write(`[plexus-sidecar] ${message}\n`);
}

function isConversationNotFoundError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("not found") ||
    msg.includes("unknown conversation") ||
    msg.includes("does not exist") ||
    msg.includes("session_not_found") ||
    msg.includes("archived")
  );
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
  const deliveredWakeIds = new Set<string>();
  const knownSessions = new Map<string, HostSessionDescriptor>();
  let activeCwd = env.ANTIGRAVITY_WORKSPACE_CWD?.trim() || "";
  const rememberSession = (convId: string, cwd?: string, title?: string) => {
    const id = convId.trim();
    if (!id) return;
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
        const body = await readJsonRequestBody(req);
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
        const wakeIdHeader = req.headers["x-plexus-wake-id"];
        const wakeId =
          (Array.isArray(wakeIdHeader) ? wakeIdHeader[0] : wakeIdHeader)?.trim() ||
          (typeof body.wakeId === "string" ? body.wakeId.trim() : "");
        if (wakeId && deliveredWakeIds.has(wakeId)) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, duplicate: true, wakeId }));
          return;
        }
        const metaObj =
          body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
            ? (body.metadata as Record<string, unknown>)
            : undefined;
        const explicitProjectId =
          typeof metaObj?.projectId === "string" && metaObj.projectId.trim()
            ? metaObj.projectId.trim()
            : undefined;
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
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, wakeId: wakeId || null, sessionId }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isConversationNotFoundError(err)) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, code: "session_not_found", error: msg }));
          return;
        }
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, code: "delivery_failed", error: msg }));
      }
      return;
    }

    // Callback Endpoint 2: Loopback Bearer-authenticated health check for HostBridgeRegistry.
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
  const heartbeatIntervalMs = Math.max(5_000, Math.trunc(options.heartbeatIntervalMs ?? 60_000));
  const shouldEnableWakeup =
    options.enableDaemonWakeup ?? Boolean(options.onWakeConversation || env.ANTIGRAVITY_AGENTAPI_EXE?.trim());

  let stopped = false;
  let registered = false;
  let bridgeEpoch = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let retryRegisterTimer: ReturnType<typeof setTimeout> | undefined;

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

  const registerWithCore = async (daemon: SidecarDaemonEndpoint): Promise<boolean> => {
    try {
      const res = await postDaemonJson(daemon, "/api/host/bridges/register", {
        bridgeId,
        hostKind: "antigravity",
        callbackUrl: `http://127.0.0.1:${boundPort}/plexus/wakeup`,
        callbackToken,
        pid: process.pid,
        heartbeatIntervalMs,
        sessions: [...knownSessions.values()],
      });
      if (res.status >= 200 && res.status < 300) {
        const bridgeObj = res.data.bridge as { epoch?: unknown } | undefined;
        if (typeof bridgeObj?.epoch === "number") bridgeEpoch = bridgeObj.epoch;
        registered = true;
        await pushHostRuntimeContext(daemon);
        return true;
      }
    } catch {
      // Retry on next cycle.
    }
    registered = false;
    return false;
  };

  async function syncBridgeSessionsToCore(daemon: SidecarDaemonEndpoint): Promise<void> {
    if (!shouldEnableWakeup || stopped) return;
    if (!registered) {
      await registerWithCore(daemon);
      return;
    }
    try {
      const res = await postDaemonJson(
        daemon,
        `/api/host/bridges/${encodeURIComponent(bridgeId)}/sessions`,
        {
          epoch: bridgeEpoch,
          replace: true,
          sessions: [...knownSessions.values()],
        },
      );
      if (res.status === 404) {
        registered = false;
        await registerWithCore(daemon);
      }
    } catch {
      registered = false;
    }
  }

  const runHeartbeatTick = async () => {
    if (stopped || !shouldEnableWakeup) return;
    const daemon = options.getDaemonEndpoint?.();
    if (!daemon) {
      registered = false;
      return;
    }
    if (!registered) {
      await registerWithCore(daemon);
      return;
    }
    try {
      const res = await postDaemonJson(
        daemon,
        `/api/host/bridges/${encodeURIComponent(bridgeId)}/heartbeat`,
        {
          epoch: bridgeEpoch,
          sessions: [...knownSessions.values()],
        },
      );
      if (res.status === 404) {
        registered = false;
        await registerWithCore(daemon);
      }
    } catch {
      registered = false;
    }
  };

  logSidecar(
    `Started pid=${process.pid} port=${boundPort} wakeup=${shouldEnableWakeup ? "callback" : "off"} agentapi=${env.ANTIGRAVITY_AGENTAPI_EXE?.trim() ? "env" : "none"}`,
  );

  if (shouldEnableWakeup) {
    const initialDaemon = options.getDaemonEndpoint?.();
    if (initialDaemon) {
      const ok = await registerWithCore(initialDaemon);
      if (!ok && !stopped) {
        retryRegisterTimer = setTimeout(() => {
          void runHeartbeatTick();
        }, 2_000);
        retryRegisterTimer.unref?.();
      }
    }
    heartbeatTimer = setInterval(() => {
      void runHeartbeatTick();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    stop: async () => {
      stopped = true;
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
