#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  discoverDaemonEndpoint,
  ensureDaemonEndpoint,
  type DaemonEndpoint,
} from "./daemon-client.js";
import {
  routeKanbanAction,
  routeMessageAction,
  routeProvidersAction,
  routeSessionAction,
  routeTeamAction,
  routeWorkflowAction,
  type DaemonHttpRoute,
} from "./tool-routes.js";

export { discoverDaemonEndpoint, ensureDaemonEndpoint, type DaemonEndpoint };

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

async function forwardDaemon(
  endpoint: () => DaemonEndpoint | Promise<DaemonEndpoint>,
  [method, path, body]: DaemonHttpRoute,
): Promise<string> {
  const { url, token } = await endpoint();
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Daemon ${method} ${path} -> ${res.status}: ${text}`);
  return text || "{}";
}

export function createPlexusMcpServer(
  getEndpoint: () => DaemonEndpoint | Promise<DaemonEndpoint> = () => ensureDaemonEndpoint(),
): McpServer {
  const server = new McpServer({ name: "plexus", version: "0.1.2" });
  const textOk = (data: string) => ({ content: [{ type: "text" as const, text: data }] });
  const q = (val?: string) => (val ? encodeURIComponent(val) : "");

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
      description: "Prepare, launch, inspect, resume, amend, fill holes, stop, delete, or list Dynamic Workflows.",
      inputSchema: {
        action: z.enum(["prepare", "launch", "status", "list", "resume", "amend", "fill_hole", "stop", "delete", "hub"]),
        runId: z.string().optional(),
        cwd: z.string().optional(),
        scriptText: z.string().optional(),
        savedWorkflowId: z.string().optional(),
        name: z.string().optional(),
        confirmed: z.boolean().optional(),
        holeSiteId: z.string().optional(),
        body: z.string().optional(),
        maxConcurrency: z.number().int().positive().optional(),
        subagentModel: z.string().optional(),
        parentSessionId: z.string().optional(),
        fallbackModels: z.array(z.string()).optional(),
        permissionPolicy: z.enum(["ask", "auto-edit", "full-auto", "read-only"]).optional(),
        requestApproval: z.boolean().optional(),
        args: z.record(z.unknown()).optional(),
      },
      _meta: { ui: { resourceUri: "ui://plexus/workflow-card" } },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeWorkflowAction(input))),
  );

  server.registerTool(
    "plexus_kanban",
    {
      description: "Manage Kanban/Swarm boards, cards, atomic worker leases, and @mention dispatch.",
      inputSchema: {
        action: z.enum(["create_board", "get_board", "list_boards", "create_card", "move_card", "claim_card", "release_lease", "reclaim", "mention"]),
        boardId: z.string().optional(),
        cardId: z.string().optional(),
        name: z.string().optional(),
        cwd: z.string().optional(),
        title: z.string().optional(),
        description: z.string().optional(),
        column: z.string().optional(),
        workerSessionId: z.string().optional(),
        leaseToken: z.string().optional(),
        fromSessionId: z.string().optional(),
        message: z.string().optional(),
        workspaceMode: z.enum(["inherit", "share", "branch"]).optional(),
        dependsOn: z.array(z.string()).optional(),
        acceptanceCriteria: z.array(z.string()).optional(),
        model: z.string().optional(),
      },
      _meta: { ui: { resourceUri: "ui://plexus/kanban-card" } },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeKanbanAction(input))),
  );

  server.registerTool(
    "plexus_team",
    {
      description: "Coordinate open N-stage Teamwork pipelines, gates, loop-backs, and role rosters.",
      inputSchema: {
        action: z.enum(["create_run", "get_run", "list_runs", "assign_role", "record_gate", "advance_stage", "loop_back", "request_gate_approval", "delegate_kanban"]),
        teamRunId: z.string().optional(),
        title: z.string().optional(),
        cwd: z.string().optional(),
        specProvider: z.enum(["openspec", "markdown", "none"]).optional(),
        initialStage: z.string().optional(),
        targetStage: z.string().optional(),
        reason: z.string().optional(),
        prompt: z.string().optional(),
        stages: z.array(z.record(z.string(), z.unknown())).optional(),
        gateId: z.string().optional(),
        passed: z.boolean().optional(),
        evidence: z.string().optional(),
        name: z.string().optional(),
        role: z.string().optional(),
      },
      _meta: { ui: { resourceUri: "ui://plexus/team-card" } },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeTeamAction(input as Parameters<typeof routeTeamAction>[0]))),
  );

  server.registerTool(
    "plexus_message",
    {
      description:
        "Send messages, wait/read channels, publish human decision briefs (`request_decision`) to Needs You, manage unified interactions, and reply to escalations.",
      inputSchema: {
        action: z.enum(["send", "list", "wait", "read", "escalate", "reply", "list_escalations", "list_interactions", "respond_interaction", "escalate_interaction", "request_decision"]),
        scope: z.string().optional(),
        kind: z.enum(["mention", "peer_send", "escalate", "reply", "artifact"]).optional(),
        fromSessionId: z.string().optional(),
        toSessionId: z.string().optional(),
        body: z.string().optional(),
        qid: z.string().optional(),
        question: z.string().optional(),
        answer: z.string().optional(),
        target: z.string().optional(),
        afterSeq: z.number().int().nonnegative().optional(),
        timeoutMs: z.number().int().positive().optional(),
        maxBytes: z.number().int().positive().optional(),
        limit: z.number().int().positive().optional(),
        interactionId: z.string().optional(),
        optionId: z.string().optional(),
        value: z.string().optional(),
        reason: z.string().optional(),
        outcome: z.enum(["selected", "answered", "cancelled"]).optional(),
        status: z.string().optional(),
        title: z.string().optional(),
        prompt: z.string().optional(),
        context: z.string().optional(),
        runId: z.string().optional(),
        holeSiteId: z.string().optional(),
        parentSessionId: z.string().optional(),
        actorName: z.string().optional(),
        summaryLabel: z.string().optional(),
        options: z.array(z.object({
          value: z.string(),
          label: z.string(),
          optionId: z.string().optional(),
          kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]).optional(),
          description: z.string().optional(),
          requireReason: z.boolean().optional(),
        })).optional(),
      },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeMessageAction(input))),
  );

  server.registerTool(
    "plexus_session",
    {
      description: "Inspect unified sessions, wake sessions, and claim/complete host-pull worker jobs.",
      inputSchema: {
        action: z.enum(["list", "list_jobs", "claim_job", "complete_job", "wake"]),
        scopeId: z.string().optional(),
        harnessId: z.string().optional(),
        jobId: z.string().optional(),
        workerSessionId: z.string().optional(),
        text: z.string().optional(),
        error: z.string().optional(),
        sessionId: z.string().optional(),
        prompt: z.string().optional(),
      },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeSessionAction(input))),
  );

  server.registerTool(
    "plexus_artifact",
    {
      description: "Publish or list versioned artifacts across runs and boards.",
      inputSchema: {
        action: z.enum(["list", "publish"]),
        scope: z.string().optional(),
        artifactId: z.string().optional(),
        kind: z.enum(["file", "markdown", "json", "chart", "table", "metrics", "board"]).optional(),
        title: z.string().optional(),
        uri: z.string().optional(),
      },
    },
    async (input) =>
      textOk(
        await forwardDaemon(
          getEndpoint,
          input.action === "publish"
            ? ["POST", "/api/artifacts", input]
            : ["GET", `/api/artifacts?scope=${q(input.scope)}`],
        ),
      ),
  );

  server.registerTool(
    "plexus_providers",
    {
      description: "List configured providers/models, registered harnesses, runtime adapters, or host MCP preview.",
      inputSchema: { action: z.enum(["list", "adapters", "harnesses", "mcp_preview"]) },
    },
    async (input) => textOk(await forwardDaemon(getEndpoint, routeProvidersAction(input))),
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
