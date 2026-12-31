#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PLEXUS_VERSION } from "@plexus/protocol";
import {
  discoverDaemonEndpoint,
  ensureDaemonEndpoint,
  type DaemonEndpoint,
} from "./daemon-client.js";
import {
  DEFAULT_MCP_HTTP_TIMEOUT_MS,
  DEFAULT_MCP_MAX_RESPONSE_BYTES,
  DaemonTransportError,
  guardMcpFrameText,
  requestDaemonHttp,
} from "./http-transport.js";
import {
  routeArtifactAction,
  routeBridgeAction,
  routeGroupAction,
  routeKanbanAction,
  routeMessageAction,
  routeProvidersAction,
  routeSessionAction,
  routeTeamAction,
  routeWorkflowAction,
  type DaemonHttpRoute,
} from "./tool-routes.js";
import {
  ARTIFACT_TOOL_SCHEMA,
  BRIDGE_TOOL_SCHEMA,
  GROUP_TOOL_SCHEMA,
  KANBAN_TOOL_SCHEMA,
  MESSAGE_TOOL_SCHEMA,
  PROVIDERS_TOOL_SCHEMA,
  SESSION_TOOL_SCHEMA,
  TEAM_TOOL_SCHEMA,
  WORKFLOW_TOOL_SCHEMA,
} from "./tool-schemas.js";

export {
  DEFAULT_MCP_HTTP_TIMEOUT_MS,
  DEFAULT_MCP_MAX_RESPONSE_BYTES,
  DaemonTransportError,
  discoverDaemonEndpoint,
  ensureDaemonEndpoint,
  guardMcpFrameText,
  requestDaemonHttp,
  type DaemonEndpoint,
};

const UI_CARDS = [
  { uri: "ui://plexus/workflow-card", file: "workflow-card.html", title: "Plexus Dynamic Workflow" },
  { uri: "ui://plexus/kanban-card", file: "kanban-card.html", title: "Plexus Kanban Swarm" },
  { uri: "ui://plexus/team-card", file: "team-card.html", title: "Plexus Teamwork Pipeline" },
] as const;

function loadCardHtml(fileName: string, title: string, daemonUrl?: string): string {
  const customCardsDir = process.env.PLEXUS_CARDS_DIR?.trim();
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const candidates = [
    customCardsDir ? join(customCardsDir, fileName) : undefined,
    join(pkgRoot, "apps", "web", "dist-cards", fileName),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><div id="app" data-card="${fileName}" data-daemon="${daemonUrl ?? ""}"><h3>${title}</h3><script>window.parent.postMessage({jsonrpc:"2.0",id:1,method:"ui/initialize",params:{protocolVersion:"2025-11-21"}},"*");</script></div></body></html>`;
}

function resolveNativeRuntimeHint(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of [
    "ANTIGRAVITY_CONVERSATION_ID",
    "CODEX_THREAD_ID",
    "CLAUDE_CODE_SESSION_ID",
    "ZCODE_SESSION_ID",
    "DSH_SESSION_ID",
    "KIMI_SESSION_ID",
    "OPENCODE_SESSION_ID",
  ]) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

function buildMcpCallerHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Plexus-Source": "mcp",
  };
  const bridgeTaskId = env.PLEXUS_BRIDGE_TASK_ID?.trim();
  if (bridgeTaskId) {
    headers["X-Plexus-Caller"] = `task:${bridgeTaskId}`;
    return headers;
  }
  const nativeHint = resolveNativeRuntimeHint(env);
  if (nativeHint) {
    headers["X-Plexus-Native-Session-Id"] = nativeHint;
  }
  if (env.KETTU_MCP_SESSION === "1") {
    headers["X-Plexus-Caller-Host"] = "kettu";
    const kettuSessionId = env.KETTU_SESSION_ID?.trim();
    if (kettuSessionId) {
      headers["X-Plexus-Caller"] = `kettu:${kettuSessionId}`;
    }
    return headers;
  }
  const explicitHost = env.PLEXUS_HOST?.trim().toLowerCase();
  if (explicitHost) {
    headers["X-Plexus-Caller-Host"] = explicitHost;
    return headers;
  }
  if (env.ANTIGRAVITY_CONVERSATION_ID?.trim() || env.ANTIGRAVITY_LS_ADDRESS?.trim()) {
    headers["X-Plexus-Caller-Host"] = "antigravity";
  }
  return headers;
}

async function forwardDaemon(
  endpoint: () => DaemonEndpoint | Promise<DaemonEndpoint>,
  [method, path, body]: DaemonHttpRoute,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const { url, token } = await endpoint();
  const res = await requestDaemonHttp({
    url,
    token,
    method,
    path,
    ...(body !== undefined ? { body } : {}),
    headers: buildMcpCallerHeaders(env),
    timeoutMs: DEFAULT_MCP_HTTP_TIMEOUT_MS,
    env,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Daemon ${method} ${path} -> ${res.status}: ${res.text}`);
  }
  return res.text || "{}";
}

export function createPlexusMcpServer(
  getEndpoint: () => DaemonEndpoint | Promise<DaemonEndpoint> = () => ensureDaemonEndpoint(),
): McpServer {
  const server = new McpServer({ name: "plexus", version: PLEXUS_VERSION });
  const textOk = (data: string) => ({ content: [{ type: "text" as const, text: guardMcpFrameText(data) }] });

  for (const card of UI_CARDS) {
    server.registerResource(
      card.file.replace(".html", ""),
      card.uri,
      {
        title: card.title,
        mimeType: "text/html;profile=mcp-app",
        _meta: { ui: { csp: { connectDomains: ["http://127.0.0.1:*", "ws://127.0.0.1:*"] } } },
      },
      async () => ({
        contents: [
          {
            uri: card.uri,
            mimeType: "text/html;profile=mcp-app",
            text: loadCardHtml(card.file, card.title),
            _meta: { ui: { csp: { connectDomains: ["http://127.0.0.1:*", "ws://127.0.0.1:*"] } } },
          },
        ],
      }),
    );
  }

  server.registerTool(
    "plexus_workflow",
    {
      description:
        "Prepare, launch, inspect, resume, amend, fill holes, rebind lead owner (set_owner), stop, delete, or list Dynamic Workflows. Pass ownerHost and parentSessionId so holes, escalations, and completion wake the authoritative lead session.",
      inputSchema: WORKFLOW_TOOL_SCHEMA,
      _meta: { ui: { resourceUri: "ui://plexus/workflow-card" } },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeWorkflowAction(input))),
  );

  server.registerTool(
    "plexus_kanban",
    {
      description: "Manage Kanban/Swarm boards, cards, atomic worker leases, and @mention dispatch.",
      inputSchema: KANBAN_TOOL_SCHEMA,
      _meta: { ui: { resourceUri: "ui://plexus/kanban-card" } },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeKanbanAction(input))),
  );

  server.registerTool(
    "plexus_team",
    {
      description: "Coordinate open N-stage Teamwork pipelines, gates, loop-backs, and role rosters.",
      inputSchema: TEAM_TOOL_SCHEMA,
      _meta: { ui: { resourceUri: "ui://plexus/team-card" } },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeTeamAction(input as Parameters<typeof routeTeamAction>[0]))),
  );

  server.registerTool(
    "plexus_message",
    {
      description:
        "Send messages, wait/read channels, publish human decision briefs (`request_decision`) to Needs You, manage unified interactions, and reply to escalations.",
      inputSchema: MESSAGE_TOOL_SCHEMA,
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeMessageAction(input))),
  );

  server.registerTool(
    "plexus_session",
    {
      description: "Inspect unified sessions, wake sessions, and claim/complete host-pull worker jobs.",
      inputSchema: SESSION_TOOL_SCHEMA,
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeSessionAction(input))),
  );

  server.registerTool(
    "plexus_artifact",
    {
      description: "Publish, fetch, or list versioned artifacts across runs and boards.",
      inputSchema: ARTIFACT_TOOL_SCHEMA,
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeArtifactAction(input))),
  );

  server.registerTool(
    "plexus_providers",
    {
      description: "List configured providers/models, registered harnesses, runtime adapters, or host MCP preview.",
      inputSchema: PROVIDERS_TOOL_SCHEMA,
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeProvidersAction(input))),
  );

  server.registerTool(
    "plexus_bridge",
    {
      description:
        "Event-driven async subagent delegation & control over the local Plexus daemon honoring active subagentRouting.mode (in native mode pass explicit harnessId or model; in plexus_default or plexus_only mode omitting them routes to the configured default target). Start or control subagents with action='spawn', 'send' (queues while busy by default; now=true steers/preempts; report=true automatically pushes settled replies to your host session without polling), 'get' (non-destructive task state + immutable eventSeq reply continuation), 'history' (paginated turns), 'switch_agent' (in-place harness/model switch with handoff), 'stop' (recursive stop; 'cancel' compat alias), 'attach'/'detach' (non-destructively bind/release existing Plexus or native host sessions), 'run' (one-shot), 'fork', 'wake', 'wait', 'inbox', 'merge' (detached Git worktrees), 'reply', 'tell', 'approve'/'deny', 'models', and 'gc'.",
      inputSchema: BRIDGE_TOOL_SCHEMA,
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeBridgeAction(input))),
  );

  server.registerTool(
    "plexus_group",
    {
      description:
        "Multi-runtime native-session group chat & shared Kanban coordination (`plexus-group`). Discover existing native harness sessions, create/manage groups, add/rename/remove native sessions without imposing permission restrictions, post @alias/@prefix/@all/@全体/@#channel messages, wait/read channels, pause/resume rooms, dispatch shared Kanban cards to members, and tune BotLoopGuard.",
      inputSchema: GROUP_TOOL_SCHEMA,
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeGroupAction(input))),
  );

  return server;
}

export async function startPlexusMcpStdio(
  getEndpoint?: () => DaemonEndpoint | Promise<DaemonEndpoint>,
): Promise<McpServer> {
  const server = createPlexusMcpServer(getEndpoint);
  await server.connect(new StdioServerTransport());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void startPlexusMcpStdio();
}
