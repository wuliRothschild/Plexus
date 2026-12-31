import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  createPlexusMcpServer,
  DaemonTransportError,
  guardMcpFrameText,
  requestDaemonHttp,
} from "../src/index.js";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
});

describe("@plexus/mcp thin MCP server contract", () => {
  it("stays strictly <= 300 lines with exact 9 tools, SEP-1865 UI resources, and forwards cleanly to Daemon", async () => {
    const srcPath = join(dirname(fileURLToPath(import.meta.url)), "../src/index.ts");
    const lines = readFileSync(srcPath, "utf8").split(/\r?\n/);
    expect(lines.length).toBeLessThanOrEqual(300);

    const seenRequests: Array<{ method?: string; url?: string; auth?: string; body: string }> = [];
    const daemonMock = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenRequests.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, forwarded: req.url }));
      });
    });
    servers.push(daemonMock);
    await new Promise<void>((r) => daemonMock.listen(0, "127.0.0.1", () => r()));
    const { port } = daemonMock.address() as AddressInfo;

    const mcpServer = createPlexusMcpServer(async () => ({
      url: `http://127.0.0.1:${port}`,
      token: "mcp-test-token",
    }));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "plexus-test-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    const listedTools = await client.listTools();
    const names = listedTools.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "plexus_artifact",
      "plexus_bridge",
      "plexus_group",
      "plexus_kanban",
      "plexus_message",
      "plexus_providers",
      "plexus_session",
      "plexus_team",
      "plexus_workflow",
    ]);

    const wfTool = listedTools.tools.find((t) => t.name === "plexus_workflow")!;
    expect((wfTool._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
      "ui://plexus/workflow-card",
    );
    const bridgeTool = listedTools.tools.find((t) => t.name === "plexus_bridge")!;
    expect(bridgeTool.description).toContain("native mode");
    expect(bridgeTool.description).not.toMatch(/^Default subagent delegation tool/i);

    const listedResources = await client.listResources();
    expect(listedResources.resources.map((r) => r.uri).sort()).toEqual([
      "ui://plexus/kanban-card",
      "ui://plexus/team-card",
      "ui://plexus/workflow-card",
    ]);

    const cardRes = await client.readResource({ uri: "ui://plexus/workflow-card" });
    expect(cardRes.contents[0]!.mimeType).toBe("text/html;profile=mcp-app");
    expect(
      (cardRes.contents[0]!._meta as { ui?: { csp?: { connectDomains?: string[] } } })?.ui?.csp
        ?.connectDomains,
    ).toEqual(["http://127.0.0.1:*", "ws://127.0.0.1:*"]);

    const callRes = await client.callTool({
      name: "plexus_kanban",
      arguments: { action: "list_boards" },
    });
    expect(callRes.isError).toBeFalsy();
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.url).toBe("/api/kanban/boards");
    expect(seenRequests[0]!.auth).toBe("Bearer mcp-test-token");

    const provList = await client.callTool({
      name: "plexus_providers",
      arguments: { action: "list" },
    });
    expect(provList.isError).toBeFalsy();
    const provAdapters = await client.callTool({
      name: "plexus_providers",
      arguments: { action: "adapters" },
    });
    expect(provAdapters.isError).toBeFalsy();
    expect(seenRequests.slice(1).map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /api/providers",
      "GET /api/adapters",
    ]);

    const waitRes = await client.callTool({
      name: "plexus_message",
      arguments: { action: "wait", scope: "run:1", target: "lead", timeoutMs: 30_000 },
    });
    expect(waitRes.isError).toBeFalsy();

    const readRes = await client.callTool({
      name: "plexus_message",
      arguments: { action: "read", scope: "run:1", afterSeq: 4, maxBytes: 30_000 },
    });
    expect(readRes.isError).toBeFalsy();

    const respondRes = await client.callTool({
      name: "plexus_message",
      arguments: {
        action: "respond_interaction",
        interactionId: "int-1",
        optionId: "allow-once",
        value: "allow",
        outcome: "selected",
        reason: "ok",
      },
    });
    expect(respondRes.isError).toBeFalsy();

    const wakeRes = await client.callTool({
      name: "plexus_session",
      arguments: { action: "wake", sessionId: "lead-1", prompt: "Resume child task" },
    });
    expect(wakeRes.isError).toBeFalsy();

    expect(seenRequests.slice(3).map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /api/messages/wait",
      "GET /api/messages/read?scope=run%3A1&afterSeq=4&maxBytes=30000",
      "POST /api/interactions/int-1/respond",
      "POST /api/sessions/lead-1/wake",
    ]);

    const provHarnesses = await client.callTool({
      name: "plexus_providers",
      arguments: { action: "harnesses" },
    });
    expect(provHarnesses.isError).toBeFalsy();
    const provMcpPreview = await client.callTool({
      name: "plexus_providers",
      arguments: { action: "mcp_preview" },
    });
    expect(provMcpPreview.isError).toBeFalsy();

    const createCardRes = await client.callTool({
      name: "plexus_kanban",
      arguments: {
        action: "create_card",
        boardId: "b1",
        title: "Worktree Task",
        workspaceMode: "share",
        dependsOn: ["c0"],
        acceptanceCriteria: ["unit tests pass"],
        model: "kimi-code/k3-256k",
      },
    });
    expect(createCardRes.isError).toBeFalsy();
    const cardReq = seenRequests.at(-1)!;
    expect(cardReq.url).toBe("/api/kanban/boards/b1/cards");
    expect(JSON.parse(cardReq.body)).toMatchObject({
      title: "Worktree Task",
      workspaceMode: "share",
      dependsOn: ["c0"],
      acceptanceCriteria: ["unit tests pass"],
      target: { harnessId: "kimi-code", providerId: "kimi-code", modelId: "k3-256k" },
    });

    const wfPrep = await client.callTool({
      name: "plexus_workflow",
      arguments: {
        action: "prepare",
        cwd: ".",
        scriptText: "return 1;",
        subagentModel: "dsh/deepseek-flash",
      },
    });
    expect(wfPrep.isError).toBeFalsy();
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      subagentModel: "dsh/deepseek-flash",
    });

    const wfStop = await client.callTool({
      name: "plexus_workflow",
      arguments: {
        action: "stop",
        runId: "dwfrun_test_1",
      },
    });
    expect(wfStop.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.method).toBe("POST");
    expect(seenRequests.at(-1)!.url).toBe("/api/workflows/dwfrun_test_1/stop");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toEqual({
      reason: "model",
      source: "mcp",
    });

    const reqDecision = await client.callTool({
      name: "plexus_message",
      arguments: {
        action: "request_decision",
        runId: "dwfrun_test_1",
        holeSiteId: "hole#abc",
        title: "选择方案",
        prompt: "## 总结\n\n推荐方案 A。",
        options: [{ value: "a", label: "采用方案 A" }],
      },
    });
    expect(reqDecision.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/interactions/decision");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      runId: "dwfrun_test_1",
      holeSiteId: "hole#abc",
      title: "选择方案",
    });

    const bridgeSpawn = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "spawn",
        harnessId: "codex",
        name: "reviewer",
        tier: "read",
        prompt: "Audit diff",
        caller: "claude:sess-9",
      },
    });
    expect(bridgeSpawn.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/spawn");
    const spawnPayload = JSON.parse(seenRequests.at(-1)!.body) as Record<string, unknown>;
    expect(spawnPayload).toMatchObject({
      harnessId: "codex",
      name: "reviewer",
      tier: "read",
      prompt: "Audit diff",
      caller: "claude:sess-9",
    });
    expect(spawnPayload.cwd).toBeUndefined();

    const bridgeWait = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "wait",
        caller: "claude:sess-9",
        timeoutMs: 500,
        waitAll: true,
        consumeInbox: true,
      },
    });
    expect(bridgeWait.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/wait");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      caller: "claude:sess-9",
      timeoutMs: 500,
      waitAll: true,
      includeResults: true,
      consumeInbox: true,
    });

    const bridgeRun = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "run",
        harnessId: "codex",
        prompt: "Audit parser",
        cwd: ".",
        workspaceMode: "worktree",
        waitTimeoutMs: 60_000,
        caller: "claude:sess-9",
      },
    });
    expect(bridgeRun.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/run");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      harnessId: "codex",
      prompt: "Audit parser",
      workspaceMode: "worktree",
      waitTimeoutMs: 60_000,
    });

    const bridgeMerge = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "merge",
        taskId: "bt_codex_1234",
        dryRun: true,
        cleanup: false,
        caller: "claude:sess-9",
      },
    });
    expect(bridgeMerge.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/tasks/bt_codex_1234/merge");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      caller: "claude:sess-9",
      dryRun: true,
      cleanup: false,
    });

    // Every parameter on all 9 MCP tools must carry a non-empty JSON Schema description.
    for (const tool of listedTools.tools) {
      const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> })
        .properties;
      expect(props).toBeDefined();
      for (const [field, schema] of Object.entries(props ?? {})) {
        expect(
          schema.description?.trim().length,
          `${tool.name}.${field} must have a non-empty .describe(...)`,
        ).toBeGreaterThan(0);
      }
    }

    const bridgeInbox = await client.callTool({
      name: "plexus_bridge",
      arguments: { action: "inbox", caller: "claude:sess-9", maxTokens: 4096 },
    });
    expect(bridgeInbox.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/inbox");

    const groupDisc = await client.callTool({
      name: "plexus_group",
      arguments: { action: "discover_native", harnessId: "codex" },
    });
    expect(groupDisc.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/groups/native-sessions?harnessId=codex");

    const groupCreate = await client.callTool({
      name: "plexus_group",
      arguments: {
        action: "create",
        name: "Multi-Runtime Room",
        cwd: ".",
        members: [{ harnessId: "codex", nativeSessionId: "thread-1", alias: "codex-1" }],
      },
    });
    expect(groupCreate.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/groups");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      name: "Multi-Runtime Room",
      members: [{ harnessId: "codex", nativeSessionId: "thread-1", alias: "codex-1" }],
    });

    const groupRenameMember = await client.callTool({
      name: "plexus_group",
      arguments: {
        action: "rename_member",
        groupId: "grp_1",
        alias: "codex-1",
        newAlias: "architect",
        role: "Lead",
      },
    });
    expect(groupRenameMember.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.method).toBe("PATCH");
    expect(seenRequests.at(-1)!.url).toBe("/api/groups/grp_1/members/codex-1");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toEqual({
      alias: "architect",
      role: "Lead",
    });

    const groupRemoveMember = await client.callTool({
      name: "plexus_group",
      arguments: {
        action: "remove_member",
        groupId: "grp_1",
        alias: "architect",
      },
    });
    expect(groupRemoveMember.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.method).toBe("DELETE");
    expect(seenRequests.at(-1)!.url).toBe("/api/groups/grp_1/members/architect");

    const groupDispatch = await client.callTool({
      name: "plexus_group",
      arguments: {
        action: "dispatch_card",
        groupId: "grp_1",
        cardId: "card_1",
        memberAlias: "codex-1",
      },
    });
    expect(groupDispatch.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/groups/grp_1/dispatch-card");

    // Lightweight workflow status defaults, capped MCP bridge wait, compact models, and bounded bridge status
    const wfStatus = await client.callTool({
      name: "plexus_workflow",
      arguments: { action: "status", runId: "dwfrun_big_1" },
    });
    expect(wfStatus.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe(
      "/api/workflows/dwfrun_big_1?includeEvents=tail&eventsLimit=80&includeScript=0&includeGraph=0",
    );

    const cappedWait = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "wait",
        caller: "claude:sess-9",
        timeoutMs: 240_000,
        waitAll: true,
      },
    });
    expect(cappedWait.isError).toBeFalsy();
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      timeoutMs: 120_000,
      requestedTimeoutMs: 240_000,
      pendingOnTimeout: true,
      waitAll: true,
    });

    const compactModels = await client.callTool({
      name: "plexus_bridge",
      arguments: { action: "models", harnessId: "dsh" },
    });
    expect(compactModels.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/models/catalog?refresh=0&harnessId=dsh&compact=1");

    const boundedStatus = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "status",
        caller: "claude:sess-9",
        taskIds: ["bt_a", "bt_b"],
        activeOnly: true,
        limit: 10,
      },
    });
    expect(boundedStatus.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe(
      "/api/bridge/tasks?caller=claude%3Asess-9&taskIds=bt_a%2Cbt_b&activeOnly=1&limit=10",
    );

    const forkRes = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "fork",
        caller: "claude:sess-9",
        taskId: "bt_a",
        name: "bt_a_alt",
        workspaceMode: "worktree",
        prompt: "Explore alt plan",
      },
    });
    expect(forkRes.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.method).toBe("POST");
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/tasks/bt_a/fork");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      caller: "claude:sess-9",
      name: "bt_a_alt",
      workspaceMode: "worktree",
      prompt: "Explore alt plan",
    });

    const wakeBridgeRes = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "wake",
        caller: "claude:sess-9",
        taskId: "bt_a_alt",
        prompt: "Continue now",
      },
    });
    expect(wakeBridgeRes.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/tasks/bt_a_alt/wake");

    const structuredReplyRes = await client.callTool({
      name: "plexus_bridge",
      arguments: {
        action: "reply",
        caller: "claude:sess-9",
        qid: "bq_1234",
        answers: { env: ["Staging"], token: ["tok_1"] },
      },
    });
    expect(structuredReplyRes.isError).toBeFalsy();
    expect(seenRequests.at(-1)!.url).toBe("/api/bridge/questions/bq_1234/reply");
    expect(JSON.parse(seenRequests.at(-1)!.body)).toMatchObject({
      caller: "claude:sess-9",
      answers: { env: ["Staging"], token: ["tok_1"] },
    });
  });

  it("enforces MCP single-frame byte guard and structured HTTP transport diagnostics", async () => {
    // 1. guardMcpFrameText sheds huge JSON responses cleanly within budget as valid JSON
    const hugePayload = JSON.stringify({
      ok: true,
      run: { runId: "dwfrun_huge", scriptText: "x".repeat(300_000) },
      graph: { steps: Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, label: "step".repeat(40) })) },
      events: Array.from({ length: 1_500 }, (_, i) => ({
        sequence: i + 1,
        type: i % 2 === 0 ? "actor-created" : "node-progress",
        persona: { system: "P".repeat(2_000) },
      })),
      projection: { runId: "dwfrun_huge", status: "running", nodes: [] },
    });
    expect(Buffer.byteLength(hugePayload, "utf8")).toBeGreaterThan(1_000_000);

    const guarded = guardMcpFrameText(hugePayload, 64 * 1024);
    expect(Buffer.byteLength(guarded, "utf8")).toBeLessThanOrEqual(64 * 1024);
    const parsedGuarded = JSON.parse(guarded) as {
      projection?: { runId?: string };
      _mcpFrameGuard?: { truncated?: boolean };
      truncated?: boolean;
    };
    expect(parsedGuarded.projection?.runId).toBe("dwfrun_huge");
    expect(parsedGuarded._mcpFrameGuard?.truncated || parsedGuarded.truncated).toBe(true);

    // 2. requestDaemonHttp produces structured DaemonTransportError instead of bare fetch failed
    const closedSrv = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", () => r()));
    const unusedPort = (closedSrv.address() as AddressInfo).port;
    await new Promise<void>((r) => closedSrv.close(() => r()));

    await expect(
      requestDaemonHttp({
        url: `http://127.0.0.1:${unusedPort}`,
        token: "tok",
        method: "GET",
        path: "/api/health",
        timeoutMs: 1_000,
        env: { PLEXUS_HOME: join(dirname(fileURLToPath(import.meta.url)), "__nonexistent_home__") },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DaemonTransportError &&
        (err.code === "daemon_stopped" || err.code === "daemon_unreachable") &&
        err.message.includes("/api/health") &&
        !err.message.includes("fetch failed")
      );
    });
  });

  it("routes v0.1.6 set_owner, Kettu host headers & anti-AGY fallback, artifact get, session complete_job terminalStatus, and group add_member guards", async () => {
    const seen: Array<{
      method?: string;
      url?: string;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const daemonMock = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    servers.push(daemonMock);
    await new Promise<void>((r) => daemonMock.listen(0, "127.0.0.1", () => r()));
    const { port } = daemonMock.address() as AddressInfo;

    // Simulate Kettu MCP environment where ANTIGRAVITY_CONVERSATION_ID is ALSO accidentally present
    const prevEnv = {
      KETTU_MCP_SESSION: process.env.KETTU_MCP_SESSION,
      KETTU_SESSION_ID: process.env.KETTU_SESSION_ID,
      ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    };
    process.env.KETTU_MCP_SESSION = "1";
    process.env.KETTU_SESSION_ID = "kettu-sess-42";
    process.env.ANTIGRAVITY_CONVERSATION_ID = "agy-should-not-leak";

    try {
      const mcpServer = createPlexusMcpServer(async () => ({
        url: `http://127.0.0.1:${port}`,
        token: "kettu-mcp-token",
      }));
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "plexus-kettu-client", version: "1.0.0" });
      await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

      // 1. workflow prepare under Kettu MUST stamp X-Plexus-Caller-Host: kettu and NEVER fall back to ANTIGRAVITY_CONVERSATION_ID
      const prepRes = await client.callTool({
        name: "plexus_workflow",
        arguments: {
          action: "prepare",
          cwd: ".",
          scriptText: "return 1;",
          ownerHost: "kettu",
          parentSessionId: "kettu-sess-42",
        },
      });
      expect(prepRes.isError).toBeFalsy();
      expect(seen.at(-1)!.headers["x-plexus-caller-host"]).toBe("kettu");
      expect(seen.at(-1)!.headers["x-plexus-caller"]).toBe("kettu:kettu-sess-42");
      expect(seen.at(-1)!.headers["x-plexus-source"]).toBe("mcp");
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({
        ownerHost: "kettu",
        parentSessionId: "kettu-sess-42",
      });

      // 2. workflow set_owner for active run
      const setRunOwner = await client.callTool({
        name: "plexus_workflow",
        arguments: {
          action: "set_owner",
          runId: "dwfrun_123",
          ownerHost: "kettu",
          ownerSessionId: "kettu-sess-99",
          ownerLabel: "Lead B",
          notifyNewOwner: true,
          replayPending: true,
          expectedOwnerVersion: 2,
        },
      });
      expect(setRunOwner.isError).toBeFalsy();
      expect(seen.at(-1)!.method).toBe("PATCH");
      expect(seen.at(-1)!.url).toBe("/api/workflows/dwfrun_123/owner");
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({
        ownerHost: "kettu",
        ownerSessionId: "kettu-sess-99",
        ownerLabel: "Lead B",
        notifyNewOwner: true,
        replayPending: true,
        expectedOwnerVersion: 2,
      });

      // 3. workflow set_owner for pending approval
      const setApprOwner = await client.callTool({
        name: "plexus_workflow",
        arguments: {
          action: "set_owner",
          approvalId: "appr_77",
          ownerHost: "kettu",
          ownerSessionId: "kettu-sess-100",
        },
      });
      expect(setApprOwner.isError).toBeFalsy();
      expect(seen.at(-1)!.method).toBe("PATCH");
      expect(seen.at(-1)!.url).toBe("/api/workflows/pending-approvals/appr_77/owner");

      // 4. artifact get with version
      const artGet = await client.callTool({
        name: "plexus_artifact",
        arguments: {
          action: "get",
          scope: "run:dwfrun_123",
          artifactId: "art_report",
          version: 2,
        },
      });
      expect(artGet.isError).toBeFalsy();
      expect(seen.at(-1)!.method).toBe("GET");
      expect(seen.at(-1)!.url).toBe(
        "/api/artifacts?scope=run%3Adwfrun_123&artifactId=art_report",
      );

      // 5. session complete_job forwards terminalStatus & structuredResult
      const completeRes = await client.callTool({
        name: "plexus_session",
        arguments: {
          action: "complete_job",
          jobId: "job_9",
          text: "done",
          terminalStatus: "completed",
          structuredResult: { ok: true },
        },
      });
      expect(completeRes.isError).toBeFalsy();
      expect(seen.at(-1)!.url).toBe("/api/workers/jobs/job_9/complete");
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({
        text: "done",
        status: "completed",
        structuredResult: { ok: true },
      });

      // 6. group add_member under Kettu must NOT inherit ANTIGRAVITY_CONVERSATION_ID
      const grpAdd = await client.callTool({
        name: "plexus_group",
        arguments: {
          action: "add_member",
          groupId: "grp_k1",
          harnessId: "antigravity",
          alias: "agy-member",
        },
      });
      expect(grpAdd.isError).toBeFalsy();
      expect(JSON.parse(seen.at(-1)!.body).nativeSessionId || "").toBe("");

      // 7. workflow reset_actor_session requires expectedStopToken & routes cleanly without affecting other actions
      const resetOk = await client.callTool({
        name: "plexus_workflow",
        arguments: {
          action: "reset_actor_session",
          runId: "dwfrun_reset_1",
          siteId: "hole#abc/actor#2",
          ordinal: 0,
          expectedStopToken: "tok-stop-123",
          expectedNativeSessionId: "nat-dead-1",
          autoResume: true,
        },
      });
      expect(resetOk.isError).toBeFalsy();
      expect(seen.at(-1)!.method).toBe("POST");
      expect(seen.at(-1)!.url).toBe(
        "/api/workflows/dwfrun_reset_1/actors/hole%23abc%2Factor%232/0/reset-session",
      );
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({
        expectedStopToken: "tok-stop-123",
        expectedNativeSessionId: "nat-dead-1",
        autoResume: true,
      });

      const resetMissingTok = await client.callTool({
        name: "plexus_workflow",
        arguments: {
          action: "reset_actor_session",
          runId: "dwfrun_reset_1",
          siteId: "actor#1",
          ordinal: 0,
        },
      });
      expect(resetMissingTok.isError).toBe(true);

      // 8. v0.1.7 async Bridge actions (`get`, `history`, `switch_agent`, `stop`, `attach`, `detach`, `send(now, report, replyDelivery, maxInlineChars)`)
      const bGet = await client.callTool({
        name: "plexus_bridge",
        arguments: {
          action: "get",
          taskId: "bt_codex_v17",
          eventSeq: 42,
          replyOffset: 100,
          replyLimit: 2000,
        },
      });
      expect(bGet.isError).toBeFalsy();
      expect(seen.at(-1)!.method).toBe("GET");
      expect(seen.at(-1)!.url).toContain("/api/bridge/tasks/bt_codex_v17?");
      expect(seen.at(-1)!.url).toContain("view=get");
      expect(seen.at(-1)!.url).toContain("eventSeq=42");
      expect(seen.at(-1)!.url).toContain("replyOffset=100");
      expect(seen.at(-1)!.url).toContain("replyLimit=2000");

      const bHist = await client.callTool({
        name: "plexus_bridge",
        arguments: { action: "history", taskId: "bt_codex_v17", beforeTurn: 5, limit: 10 },
      });
      expect(bHist.isError).toBeFalsy();
      expect(seen.at(-1)!.url).toContain("/api/bridge/tasks/bt_codex_v17/history?");
      expect(seen.at(-1)!.url).toContain("beforeTurn=5");
      expect(seen.at(-1)!.url).toContain("limit=10");

      const bSend = await client.callTool({
        name: "plexus_bridge",
        arguments: {
          action: "send",
          taskId: "bt_codex_v17",
          prompt: "follow up",
          now: true,
          report: false,
          replyDelivery: "notify_only",
          maxInlineChars: 4096,
        },
      });
      expect(bSend.isError).toBeFalsy();
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({
        prompt: "follow up",
        now: true,
        report: false,
        replyDelivery: "notify_only",
        maxInlineChars: 4096,
      });

      const bSwitch = await client.callTool({
        name: "plexus_bridge",
        arguments: {
          action: "switch_agent",
          taskId: "bt_codex_v17",
          harnessId: "claude",
          model: "claude/sonnet",
          summarize: true,
          prompt: "take over",
        },
      });
      expect(bSwitch.isError).toBeFalsy();
      expect(seen.at(-1)!.url).toBe("/api/bridge/tasks/bt_codex_v17/switch-agent");
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({
        harnessId: "claude",
        model: "claude/sonnet",
        summarize: true,
        prompt: "take over",
      });

      const bStop = await client.callTool({
        name: "plexus_bridge",
        arguments: { action: "stop", taskId: "bt_codex_v17", cascade: true },
      });
      expect(bStop.isError).toBeFalsy();
      expect(seen.at(-1)!.url).toBe("/api/bridge/tasks/bt_codex_v17/stop");
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({ cascade: true });

      const bAttach = await client.callTool({
        name: "plexus_bridge",
        arguments: {
          action: "attach",
          harnessId: "kettu",
          nativeSessionId: "ks-99",
          name: "attached-rev",
          report: true,
          replyDelivery: "inline",
        },
      });
      expect(bAttach.isError).toBeFalsy();
      expect(seen.at(-1)!.url).toBe("/api/bridge/attach");
      expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({
        harnessId: "kettu",
        nativeSessionId: "ks-99",
        name: "attached-rev",
        report: true,
        replyDelivery: "inline",
      });

      const bDetach = await client.callTool({
        name: "plexus_bridge",
        arguments: { action: "detach", taskId: "attached-rev" },
      });
      expect(bDetach.isError).toBeFalsy();
      expect(seen.at(-1)!.url).toBe("/api/bridge/tasks/attached-rev/detach");

      // 9. v0.1.7 paginated plexus_group(action: "read", seq, bodyOffset, bodyLimit)
      const gRead = await client.callTool({
        name: "plexus_group",
        arguments: {
          action: "read",
          groupId: "grp_k1",
          seq: 17,
          bodyOffset: 500,
          bodyLimit: 1000,
        },
      });
      expect(gRead.isError).toBeFalsy();
      expect(seen.at(-1)!.method).toBe("GET");
      expect(seen.at(-1)!.url).toContain("/api/groups/grp_k1/messages?");
      expect(seen.at(-1)!.url).toContain("seq=17");
      expect(seen.at(-1)!.url).toContain("bodyOffset=500");
      expect(seen.at(-1)!.url).toContain("bodyLimit=1000");
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
