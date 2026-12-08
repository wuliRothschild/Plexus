import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventBus,
  InteractionReactor,
  InteractionStore,
  MessageBroker,
  OutboxStore,
  PlexusDaemon,
  PlexusDatabase,
  SessionLaneRegistry,
  WorkflowRunService,
  resolvePlexusMcpEntry,
  resolvePlexusPaths,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function writeMockAskAndMcpAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-ask-mcp-acp.mjs");
  writeFileSync(
    scriptPath,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let injectedMcp = [];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "mock-ask-mcp", version: "1.0.0" } }
    });
    return;
  }
  if (msg.method === "session/new") {
    injectedMcp = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-ask-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const reqId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 950,
      method: "session/request_permission",
      params: {
        sessionId: "acp-ask-1",
        toolCall: { toolCallId: "tc-exec-1", kind: "execute", title: "Run script" },
        options: [
          { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject-once", kind: "reject_once", name: "Decline" }
        ]
      }
    });
    const onReply = (replyLine) => {
      const r = JSON.parse(replyLine);
      if (r.id === 950) {
        rl.off("line", onReply);
        const plexusServer = injectedMcp.find((s) => s.name === "plexus");
        const envList = Array.isArray(plexusServer?.env) ? plexusServer.env : [];
        const tokenEntry = envList.find((e) => e.name === "PLEXUS_TOKEN");
        const out = {
          outcome: r.result?.outcome,
          mcpName: plexusServer?.name,
          mcpUrl: envList.find((e) => e.name === "PLEXUS_URL")?.value,
          mcpToken: tokenEntry?.value,
        };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-ask-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: JSON.stringify(out) }
            }
          }
        });
        send({
          jsonrpc: "2.0",
          id: reqId,
          result: { stopReason: "end_turn" }
        });
      }
    };
    rl.on("line", onReply);
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

describe("4-in-1 InteractionStore, InteractionReactor, Bounded Wait/Read & Scoped MCP Injection", () => {
  it("wakes parent via SessionLane, cancels stale wakes when human responds first, handles session close, and auto-escalates unreachable parents", async () => {
    const db = new PlexusDatabase({ dbPath: ":memory:" });
    cleanups.push(() => db.close());
    const bus = new EventBus(db);
    const outbox = new OutboxStore(db);
    const lanes = new SessionLaneRegistry();
    cleanups.push(() => lanes.dispose());
    const store = new InteractionStore(db, bus, outbox);

    const deliverWake = vi.fn(async (parentId: string, prompt: string) => {
      if (parentId === "lead-offline") return false;
      expect(prompt).toContain("Child session");
      return true;
    });

    const reactor = new InteractionReactor({
      store,
      outbox,
      lanes,
      bus,
      deliverWake,
    });
    cleanups.push(() => reactor.dispose());

    // 1. Child raises interaction -> reactor wakes live Lead
    const r1 = store.raise({
      scope: "run:r1",
      sourceKind: "acp_permission",
      sessionId: "child-1",
      parentSessionId: "lead-live",
      actorName: "Worker A",
      title: "Run R stats",
      prompt: "Allow executing stats.R?",
      options: [
        { value: "allow", label: "Allow", optionId: "allow-once" },
        { value: "deny", label: "Deny", optionId: "reject-once", requireReason: true },
      ],
    });
    await reactor.drainOnce();
    expect(deliverWake).toHaveBeenCalledTimes(1);

    // requireReason enforcement
    expect(() =>
      store.respond(r1.record.interactionId, { outcome: "selected", value: "deny" }, "lead-live"),
    ).toThrow(/requires a reason/i);
    store.respond(
      r1.record.interactionId,
      { outcome: "selected", value: "deny", optionId: "reject-once", reason: "Use read-only preview" },
      "lead-live",
    );
    expect(await r1.waitForDecision()).toMatchObject({ outcome: "selected", value: "deny" });

    // 2. Human responds BEFORE reactor drains -> stale wake is cancelled cleanly (deliverWake NOT called again)
    const deliverBefore = deliverWake.mock.calls.length;
    const r2 = store.raise({
      scope: "run:r1",
      sourceKind: "workflow_ask",
      sessionId: "child-2",
      parentSessionId: "lead-live",
      title: "Stage 5 gate",
      prompt: "Proceed with clinical cohort?",
    });
    store.respond(r2.record.interactionId, { outcome: "answered", text: "Proceed" }, "human");
    await reactor.drainOnce();
    expect(deliverWake).toHaveBeenCalledTimes(deliverBefore);

    // 3. Unreachable parent auto-escalates to 'escalated'
    const r3 = store.raise({
      scope: "run:r1",
      sourceKind: "teamwork_gate",
      sessionId: "child-3",
      parentSessionId: "lead-offline",
      title: "Verify primary endpoint",
      prompt: "Confirm endpoint definition",
    });
    await reactor.drainOnce();
    expect(store.get(r3.record.interactionId)?.status).toBe("escalated");

    // 4. Child session close cancels open interactions + queued outbox wakes
    const r4 = store.raise({
      scope: "run:r1",
      sourceKind: "acp_permission",
      sessionId: "child-4",
      parentSessionId: "lead-live",
      title: "Closing session",
      prompt: "Should cancel cleanly",
    });
    const wait4 = r4.waitForDecision();
    store.cancelBySession("child-4", "process exited");
    expect((await wait4).outcome).toBe("cancelled");
    expect(outbox.listPending()).toHaveLength(0);
  });

  it("supports waitRecoverable (immediate, timeout cursor, live delivery) and UTF-8 bounded readBounded", async () => {
    const db = new PlexusDatabase({ dbPath: ":memory:" });
    cleanups.push(() => db.close());
    const bus = new EventBus(db);
    const outbox = new OutboxStore(db);
    const interactions = new InteractionStore(db, bus, outbox);
    const broker = new MessageBroker(db, bus, interactions);

    const m1 = broker.send({
      scope: "room:1",
      kind: "peer_send",
      fromSessionId: "s-a",
      toSessionId: "s-b",
      body: "临床病例基线表已完成统计，",
    });
    const m2 = broker.send({
      scope: "room:1",
      kind: "peer_send",
      fromSessionId: "s-a",
      toSessionId: "s-b",
      body: "请核对回归模型显著性结果！",
    });

    // Immediate wait match
    const imm = await broker.waitRecoverable({ scope: "room:1", target: "s-b", afterSeq: 0 });
    expect(imm.timedOut).toBe(false);
    expect(imm.message?.id).toBe(m1.id);

    // Timed-out recoverable wait never throws
    const timed = await broker.waitRecoverable({
      scope: "room:1",
      target: "s-b",
      afterSeq: m2.sequence,
      timeoutMs: 25,
    });
    expect(timed.timedOut).toBe(true);
    expect(timed.cursorSeq).toBeGreaterThanOrEqual(m2.sequence);

    // Live wake mid-wait
    const waitLive = broker.waitRecoverable({
      scope: "room:1",
      target: "s-b",
      afterSeq: m2.sequence,
      timeoutMs: 2_000,
    });
    const m3 = broker.send({
      scope: "room:1",
      kind: "mention",
      fromSessionId: "s-a",
      body: "@s-b 补充敏度分析完成",
    });
    const liveRes = await waitLive;
    expect(liveRes.timedOut).toBe(false);
    expect(liveRes.message?.id).toBe(m3.id);

    // UTF-8 byte-bounded paginated read
    const body1Bytes = Buffer.byteLength(m1.body, "utf8");
    const page1 = broker.readBounded({ scope: "room:1", afterSeq: 0, maxBytes: Math.max(128, body1Bytes + 5) });
    // min clamp is 128 bytes; verify small page splits cleanly when message exceeds budget
    const big1 = broker.send({ scope: "room:big", kind: "peer_send", fromSessionId: "s-a", body: "骨".repeat(60) }); // 180 bytes
    const big2 = broker.send({ scope: "room:big", kind: "peer_send", fromSessionId: "s-a", body: "科".repeat(30) }); // 90 bytes
    const bounded = broker.readBounded({ scope: "room:big", afterSeq: 0, maxBytes: 128 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.messages).toHaveLength(1);
    expect(Buffer.byteLength(bounded.messages[0]!.body, "utf8")).toBeLessThanOrEqual(128);
    expect(page1.returnedBytes).toBeGreaterThan(0);

    // Broker escalation mirrors to InteractionStore and resolves via interactions.respond
    const esc = broker.raiseEscalation({
      scope: "run:x",
      actorId: "worker-1",
      question: "Use Wilcoxon test?",
    });
    const pendingInt = interactions.list({ status: "escalated" }).find((i) => i.interactionId === esc.qid);
    expect(pendingInt).toBeDefined();
    interactions.respond(esc.qid, { outcome: "answered", text: "Yes, non-normal distribution" }, "human");
    expect(await esc.waitForAnswer(500)).toBe("Yes, non-normal distribution");
    expect(big1.id).not.toBe(big2.id);
  });

  it("injects scoped psess_* MCP into ACP sessions, routes ask permissions to /api/interactions, and revokes token on exit", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-int-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-int-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    mkdirSync(repoDir, { recursive: true });
    const mockScript = writeMockAskAndMcpAcpScript(repoDir);

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    expect(resolvePlexusMcpEntry()).toBeTruthy();

    daemon.harnesses.upsert({
      id: "ask-acp",
      displayName: "Ask ACP",
      transport: "acp-stdio",
      command: process.execPath,
      args: [mockScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "ask",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    daemon.providers.upsert({
      id: "ext-p",
      displayName: "Ext P",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9999/v1",
      defaultModel: "m1",
      vision: false,
    });

    const launched = await workflows.launch({
      cwd: repoDir,
      name: "Ask Gate Flow",
      confirmed: true,
      subagentModel: "ext-p/m1",
      scriptText: `
        const a = agent("acp-ask");
        return await a.ask("Trigger permission gate");
      `,
    });
    cleanups.push(async () => {
      await workflows.stop(launched.runId, "Test teardown").catch(() => {});
      await launched.settled.catch(() => {});
    });

    // Wait for pending/auto-escalated ACP permission interaction in daemon REST API
    let pendingId = "";
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !pendingId) {
      const res = await fetch(`${conn.url}/api/interactions?status=pending,escalated`, {
        headers: { Authorization: `Bearer ${conn.token}` },
      });
      const data = (await res.json()) as {
        interactions: Array<{ interactionId: string; sourceKind: string; status: string }>;
      };
      const match = data.interactions.find((i) => i.sourceKind === "acp_permission");
      if (match) {
        expect(["pending", "escalated"]).toContain(match.status);
        pendingId = match.interactionId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(pendingId).toBeTruthy();

    // Approve via HTTP REST API
    const approveRes = await fetch(
      `${conn.url}/api/interactions/${encodeURIComponent(pendingId)}/respond`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          decision: { outcome: "selected", optionId: "allow-once" },
          responderId: "human",
        }),
      },
    );
    expect(approveRes.status).toBe(200);

    const settlement = await launched.settled;
    expect(settlement.status).toBe("completed");
    if (settlement.status !== "completed") {
      throw new Error(`Expected completed settlement, got ${settlement.status}`);
    }

    const parsed = JSON.parse(String(settlement.artifact)) as {
      outcome?: { outcome: string; optionId?: string };
      mcpName?: string;
      mcpUrl?: string;
      mcpToken?: string;
    };
    expect(parsed.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
    expect(parsed.mcpName).toBe("plexus");
    expect(parsed.mcpUrl).toBe(conn.url);
    expect(parsed.mcpToken).toMatch(/^psess_/);
    expect(parsed.mcpToken).not.toBe(conn.token);

    // After workflow settlement terminated ACP child, scoped session token must be revoked (401)
    const afterRes = await fetch(`${conn.url}/api/health`, {
      headers: { Authorization: `Bearer ${parsed.mcpToken}` },
    });
    expect(afterRes.status).toBe(401);
  }, 15_000);
});
