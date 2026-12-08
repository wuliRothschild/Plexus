import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowRunNodeResultSchema,
  WorkflowRunWorkspaceResultSchema,
  type AdapterCapabilities,
  type HarnessAdapter,
  type HarnessId,
  type ModelTarget,
  type RuntimeEvent,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { WorkflowRunService } from "../src/modes/workflow/index.js";
import { AcpHarnessAdapter } from "../src/runtime/acp-driver.js";
import { normalizeTokenUsage, resolveOutcomeTotalTokens } from "../src/runtime/usage.js";
import { truncateUtf8Prefix } from "../src/storage/workspace-journal.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Token normalization & UTF-8 boundary slicing", () => {
  it("normalizes OpenAI, Anthropic, Gemini, and ACP/ZCode usage without double-counting cache tokens", () => {
    // OpenAI Chat / Responses: cached_tokens is a subset of prompt_tokens
    expect(
      normalizeTokenUsage(
        {
          prompt_tokens: 1000,
          completion_tokens: 250,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens_details: { reasoning_tokens: 90 },
        },
        { cacheIncludedInInput: true },
      ),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 250,
      cachedReadTokens: 800,
      thoughtTokens: 90,
      totalTokens: 1250,
    });

    // Anthropic: input_tokens excludes cache_read_input_tokens and cache_creation_input_tokens
    expect(
      normalizeTokenUsage({
        input_tokens: 120,
        output_tokens: 80,
        cache_read_input_tokens: 2000,
        cache_creation_input_tokens: 300,
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 80,
      cachedReadTokens: 2000,
      cachedWriteTokens: 300,
      totalTokens: 2500,
    });

    // Gemini generateContent usageMetadata
    expect(
      normalizeTokenUsage(
        {
          promptTokenCount: 400,
          candidatesTokenCount: 100,
          cachedContentTokenCount: 250,
          thoughtsTokenCount: 60,
          totalTokenCount: 560,
        },
        { cacheIncludedInInput: true },
      ),
    ).toEqual({
      inputTokens: 400,
      outputTokens: 100,
      cachedReadTokens: 250,
      thoughtTokens: 60,
      totalTokens: 560,
    });

    // Empty objects return undefined; zero-valued metrics remain valid integers
    expect(normalizeTokenUsage({})).toBeUndefined();
    expect(normalizeTokenUsage({ inputTokens: 0, outputTokens: 0 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });

    expect(
      resolveOutcomeTotalTokens({
        inputTokens: 10,
        outputTokens: 5,
        cachedReadTokens: 40,
        cachedWriteTokens: 5,
      }),
    ).toBe(60);
    expect(
      resolveOutcomeTotalTokens({
        inputTokens: 10,
        outputTokens: 5,
        cachedReadTokens: 40,
        totalTokens: 99,
      }),
    ).toBe(99);
  });

  it("truncates multi-byte CJK and emoji UTF-8 strings cleanly on code-point boundaries", () => {
    const sample = "你好世界🚀测试文本";
    const totalBytes = Buffer.byteLength(sample, "utf8");
    for (let budget = 0; budget <= totalBytes + 2; budget++) {
      const sliced = truncateUtf8Prefix(sample, budget);
      expect(Buffer.byteLength(sliced.text, "utf8")).toBeLessThanOrEqual(budget);
      expect(sliced.text.includes("\uFFFD")).toBe(false);
      expect(sample.startsWith(sliced.text)).toBe(true);
      expect(sliced.truncated).toBe(budget < totalBytes);
    }
  });
});

function writeMultiStepAcpMock(dir: string): string {
  const scriptPath = join(dir, "mock-acp-multistep.mjs");
  writeFileSync(
    scriptPath,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeCancelId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-multi-acp", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-multi-1" },
    });
    return;
  }
  if (msg.method === "session/load") {
    // Replayed history updates during session/load MUST NOT count as live prompt usage.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId ?? "acp-multi-1",
        update: { sessionUpdate: "usage_update", used: 999999, size: 1000000 },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel") {
    if (activeCancelId !== null) {
      const id = activeCancelId;
      activeCancelId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    const sessionId = msg.params?.sessionId ?? "acp-multi-1";

    if (promptText.includes("CASE_MULTI_NO_FINAL_USAGE")) {
      // Step 1: two in-step updates (1000 -> 1200 replace within same step) + parallel tool calls
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 1000, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 1200, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "grep_a", kind: "search" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-2", title: "grep_b", kind: "search" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "completed" },
        },
      });
      // Step 2: silent tool-only LLM step (usage_update followed directly by tool_call, no text)
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 2500, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-3", title: "read_c", kind: "read" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-3", status: "completed" },
        },
      });
      // Step 3: final answer step without PromptResponse.usage (like dsh-acp)
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "multi-done" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 3100, size: 200000 } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (promptText.includes("CASE_ZERO_FINAL_USAGE")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 500, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-z1", title: "read", kind: "read" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-z1", status: "completed" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 700, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "zero-guard-ok" } },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        },
      });
      return;
    }

    if (promptText.includes("CASE_RECONCILE_SINGLE_STEP")) {
      // usage_update reports full context occupancy (2000), while PromptResponse.usage reports exact turn billing (1850)
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 2000, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reconciled" } },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 1700,
            outputTokens: 150,
            totalTokens: 1850,
          },
        },
      });
      return;
    }

    if (promptText.includes("CASE_CANCEL_MID_TURN")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 4500, size: 200000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-cancel", title: "slow", kind: "other" },
        },
      });
      activeCancelId = msg.id;
      return;
    }
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

describe("AcpHarnessAdapter multi-step usage_update accounting", () => {
  it("sums multi-step usage_update (incl. silent tool steps & parallel tools), ignores load replays, guards zero placeholders, reconciles final usage, and keeps partial cancelled tokens", async () => {
    const home = createTempDir("plexus-acp-usage-home-");
    const dir = createTempDir("plexus-acp-usage-");
    const mockScript = writeMultiStepAcpMock(dir);
    const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: home } });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const adapter = new AcpHarnessAdapter({
      profile: {
        id: "dsh",
        displayName: "Mock Multi ACP",
        transport: "acp-stdio",
        command: process.execPath,
        args: [mockScript],
        modelInjection: { mode: "none" },
        permissionPolicy: "full-auto",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: true,
      },
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => undefined,
    });
    cleanups.push(() => adapter[Symbol.asyncDispose]());

    const session = await adapter.runtime.spawnSession({
      sessionId: "sess-acp-multi",
      modelTarget: {
        raw: "dsh:ext/model",
        harnessId: "dsh",
        providerId: "ext",
        modelId: "model",
      },
      cwd: dir,
    });
    expect(session.sessionId).toBe("sess-acp-multi");

    // Terminate active handle and re-attach via session/load replay before first live turn
    await adapter.runtime.terminateSession?.(session.sessionId);
    await adapter.runtime.resumeSession?.({
      sessionId: session.sessionId,
      nativeSessionId: session.nativeSessionId ?? "acp-multi-1",
      cwd: dir,
      modelTarget: session.modelTarget,
    });

    // Case 1: Multi-step usage_update without PromptResponse.usage
    const liveFrames1: RuntimeEvent[] = [];
    const out1 = await adapter.runtime.sendTurn(
      { sessionId: session.sessionId, prompt: "CASE_MULTI_NO_FINAL_USAGE" },
      (frame) => liveFrames1.push(frame),
    );
    expect(out1.status).toBe("completed");
    expect(out1.text).toBe("multi-done");
    expect(out1.totalTokens).toBe(1200 + 2500 + 3100);
    expect(out1.inputTokens).toBe(6800);
    expect(out1.outputTokens).toBe(0);
    expect(out1.modelRequestCount).toBe(3);
    expect(out1.usageSource).toBe("context_estimate");
    const usageFrames1 = liveFrames1.filter((f) => f.kind === "usage");
    expect(usageFrames1.length).toBeGreaterThanOrEqual(3);
    expect(usageFrames1.at(-1)?.data).toMatchObject({ totalTokens: 6800 });

    // Case 2: All-zero PromptResponse.usage must NOT zero out streamed multi-step totals
    const out2 = await adapter.runtime.sendTurn({
      sessionId: session.sessionId,
      prompt: "CASE_ZERO_FINAL_USAGE",
    });
    expect(out2.status).toBe("completed");
    expect(out2.totalTokens).toBe(500 + 700);
    expect(out2.modelRequestCount).toBe(2);
    expect(out2.usageSource).toBe("context_estimate");

    // Case 3: Real PromptResponse.usage reconciles cleanly without exceeding or double-counting
    const out3 = await adapter.runtime.sendTurn({
      sessionId: session.sessionId,
      prompt: "CASE_RECONCILE_SINGLE_STEP",
    });
    expect(out3.status).toBe("completed");
    expect(out3.inputTokens).toBe(1700);
    expect(out3.outputTokens).toBe(150);
    expect(out3.totalTokens).toBe(1850);
    expect(out3.modelRequestCount).toBe(1);
    expect(out3.usageSource).toBe("provider");

    // Case 4: Mid-turn AbortSignal cancellation retains partial usage streamed before abort
    const cancelFrames: RuntimeEvent[] = [];
    const ac = new AbortController();
    const turnPromise = adapter.runtime.sendTurn(
      { sessionId: session.sessionId, prompt: "CASE_CANCEL_MID_TURN", signal: ac.signal },
      (frame) => cancelFrames.push(frame),
    );
    const deadline = Date.now() + 3000;
    while (
      !cancelFrames.some((f) => f.kind === "tool_start") &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    ac.abort();
    const out4 = await turnPromise;
    expect(out4.status).toBe("cancelled");
    expect(out4.totalTokens).toBe(4500);
    expect(out4.modelRequestCount).toBe(1);
  });
});

class StubTokenHarnessAdapter implements HarnessAdapter {
  readonly harnessId: HarnessId = "dsh";
  readonly runtime: HarnessAdapter["runtime"];
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly turnCounts = new Map<string, number>();

  constructor(
    private readonly handler: (
      ctx: { session: SessionRecord; prompt: string; turnIndex: number },
      onEvent?: (frame: RuntimeEvent) => void,
    ) => Promise<TurnOutcome>,
    private readonly onCancel?: (sessionId: string) => void,
  ) {
    this.runtime = {
      harnessId: this.harnessId,
      tier: "L1",
      isAvailable: async () => true,
      ownsModel: (target: ModelTarget) =>
        target.harnessId === "dsh" && target.providerId === "openai",
      spawnSession: async (input: SpawnSessionInput): Promise<SessionRecord> => {
        const now = Date.now();
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: this.harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "running",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: now,
          updatedAt: now,
        };
        this.sessions.set(input.sessionId, record);
        return record;
      },
      sendTurn: async (
        input: SendTurnInput,
        onEvent?: (frame: RuntimeEvent) => void,
      ): Promise<TurnOutcome> => {
        const session = this.sessions.get(input.sessionId);
        if (!session) throw new Error(`Unknown session ${input.sessionId}`);
        const turnIndex = (this.turnCounts.get(input.sessionId) ?? 0) + 1;
        this.turnCounts.set(input.sessionId, turnIndex);
        return this.handler({ session, prompt: input.prompt, turnIndex }, onEvent);
      },
      cancelSession: async (sessionId: string): Promise<void> => {
        const s = this.sessions.get(sessionId);
        if (s) s.status = "cancelled";
        this.onCancel?.(sessionId);
      },
      getSessionStatus: async (sessionId: string) => this.sessions.get(sessionId),
    };
  }

  async capabilities(): Promise<AdapterCapabilities> {
    return {
      harnessId: this.harnessId,
      displayName: "dsh",
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: true,
      supportsNativeDeepLink: true,
      ownedModelPrefixes: ["openai"],
    };
  }
}

describe("Workflow token accuracy & Workspace REST API", () => {
  it("avoids multi-turn ask double-counting, records world-read/world-run with legacy timestamp fallback, serves bounded REST payloads, and retains cancelled ask tokens", async () => {
    const home = createTempDir("plexus-ws-home-");
    const project = createTempDir("plexus-ws-proj-");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "alpha.txt"), "hello workspace\nline two\n", "utf8");
    writeFileSync(join(project, "beta.txt"), "second file\n", "utf8");
    const longScript = join(project, "emit.mjs");
    writeFileSync(
      longScript,
      `
const cmd = process.argv[2];
if (cmd === "large") {
  process.stdout.write("头部输出:" + "甲".repeat(300) + "\\n结尾");
  process.stderr.write("警告详情:" + "乙".repeat(120));
  process.exit(0);
}
if (cmd === "fail") {
  process.stdout.write("partial-out");
  process.stderr.write("boom-stderr");
  process.exit(2);
}
process.stdout.write("ok");
`,
      "utf8",
    );

    const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: home } });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();
    const service = new WorkflowRunService(daemon);
    service.registerRoutes(daemon);

    // Multi-turn typed ask: turn 1 streams live increment (+250) and returns invalid non-JSON (1000 total -> delta +750),
    // turn 2 submits valid structured result with disjoint cacheRead (500 + 50 + 2000 = 2550).
    // Expected total tokens = 1000 + 2550 = 3550 (NO quadratic double counting of 1000 + 3550 = 4550).
    const multiTurnAdapter = new StubTokenHarnessAdapter(async (ctx, onEvent) => {
      if (ctx.turnIndex === 1) {
        onEvent?.({
          kind: "usage",
          data: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
        });
        return {
          status: "completed",
          text: "plain-text-requiring-nudge",
          inputTokens: 900,
          outputTokens: 100,
          totalTokens: 1000,
          modelRequestCount: 2,
          usageSource: "context_estimate",
        };
      }
      return {
        status: "completed",
        text: "",
        structuredResult: { ok: true },
        inputTokens: 500,
        outputTokens: 50,
        cachedReadTokens: 2000,
        totalTokens: 2550,
        modelRequestCount: 1,
        usageSource: "provider",
      };
    });
    daemon.registerAdapter(multiTurnAdapter, "dsh");

    const script = `
      phase("Collect");
      const list = await files.glob("*.txt");
      const content = await files.read("alpha.txt");
      const okRun = await world.run(${JSON.stringify(process.execPath)}, [${JSON.stringify(longScript)}, "large"]);
      const failRun = await world.run(${JSON.stringify(process.execPath)}, [${JSON.stringify(longScript)}, "fail"]);

      phase("Plan");
      const planner = agent("planner", { model: model("openai/gpt-5") });
      const res = await planner.ask<{ ok: boolean }>("Confirm " + list.length + ":" + okRun.exitCode + ":" + failRun.exitCode + ":" + content.trim().length);
      return { res, listLen: list.length, okCode: okRun.exitCode, failCode: failRun.exitCode };
    `;

    const launched = await service.launch({
      scriptText: script,
      cwd: project,
      name: "Workspace & Token Check",
      confirmed: true,
    });
    const settled = await launched.settled;
    expect(settled.status).toBe("completed");

    // 1) Token sum exact check across live projection, cold projection, and SQLite dwf_node/dwf_run
    const liveProj = service.getLiveRunState(launched.runId)!;
    const coldProj = service.projectColdRunState(launched.runId)!;
    expect(liveProj.usage.spentTokens).toBe(3550);
    expect(coldProj.usage.spentTokens).toBe(3550);
    const dbRun = daemon.journal.getRun(launched.runId)!;
    expect(dbRun.spentTokens).toBe(3550);
    // First-class kind preservation: world-read & world-run both project accurately in RunState
    const wsReadNodes = liveProj.nodes.filter((n) => n.kind === "world-read");
    const wsRunNodes = liveProj.nodes.filter((n) => n.kind === "world-run");
    expect(wsReadNodes.length).toBeGreaterThanOrEqual(2);
    expect(wsRunNodes.length).toBeGreaterThanOrEqual(2);
    expect(wsReadNodes.length + wsRunNodes.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(liveProj)).toEqual(JSON.stringify(coldProj));

    const authHeaders = { Authorization: `Bearer ${conn.token}` };

    // 2) GET /api/workflows/:id/workspace ordered list + summaries + timestamps
    const wsRes = await fetch(`${conn.url}/api/workflows/${launched.runId}/workspace`, {
      headers: authHeaders,
    });
    expect(wsRes.status).toBe(200);
    const wsJson = WorkflowRunWorkspaceResultSchema.parse(await wsRes.json());
    expect(wsJson.nodes).toHaveLength(4);
    expect(wsJson.nodes.map((n) => [n.kind, n.op, n.status])).toEqual([
      ["world-read", "glob", "completed"],
      ["world-read", "read", "completed"],
      ["world-run", "run", "completed"],
      ["world-run", "run", "completed"],
    ]);
    expect(wsJson.nodes[0]!.summary?.resultCount).toBe(2); // alpha.txt + emit.mjs
    expect(wsJson.nodes[2]!.summary?.exitCode).toBe(0);
    expect(wsJson.nodes[2]!.summary?.stdoutBytes).toBeGreaterThan(900);
    expect(wsJson.nodes[2]!.summary?.stderrBytes).toBeGreaterThan(360);
    expect(wsJson.nodes[3]!.summary?.exitCode).toBe(2);
    for (const node of wsJson.nodes) {
      expect(node.createdAt).toBeGreaterThan(0);
      expect(node.updatedAt).toBeGreaterThanOrEqual(node.createdAt);
    }

    // 3) Legacy dwf_node NULL timestamp fallback (read from dwf_event.time_created)
    const dbDirect = new DatabaseSync(paths.dbPath);
    dbDirect
      .prepare(`UPDATE dwf_node SET created_at = NULL, updated_at = NULL WHERE run_id = ?`)
      .run(launched.runId);
    dbDirect.close();
    const legacyWsRes = await fetch(`${conn.url}/api/workflows/${launched.runId}/workspace`, {
      headers: authHeaders,
    });
    expect(legacyWsRes.status).toBe(200);
    const legacyWsJson = WorkflowRunWorkspaceResultSchema.parse(await legacyWsRes.json());
    for (const node of legacyWsJson.nodes) {
      expect(node.createdAt).toBeGreaterThan(0);
      expect(node.updatedAt).toBeGreaterThanOrEqual(node.createdAt);
    }

    // 4) GET /api/workflows/:id/nodes/:siteId/:ordinal/result (bounded truncation preserving shape + 400/404)
    const largeNode = wsJson.nodes[2]!;
    const fullNodeRes = await fetch(
      `${conn.url}/api/workflows/${launched.runId}/nodes/${encodeURIComponent(largeNode.siteId)}/${largeNode.ordinal}/result`,
      { headers: authHeaders },
    );
    expect(fullNodeRes.status).toBe(200);
    const fullNodeJson = WorkflowRunNodeResultSchema.parse(await fullNodeRes.json());
    expect(fullNodeJson.truncated).toBe(false);
    expect(fullNodeJson.result).toMatchObject({ exitCode: 0 });

    const boundedNodeRes = await fetch(
      `${conn.url}/api/workflows/${launched.runId}/nodes/${encodeURIComponent(largeNode.siteId)}/${largeNode.ordinal}/result?maxBytes=512`,
      { headers: authHeaders },
    );
    expect(boundedNodeRes.status).toBe(200);
    const boundedNodeJson = WorkflowRunNodeResultSchema.parse(await boundedNodeRes.json());
    expect(boundedNodeJson.truncated).toBe(true);
    expect(boundedNodeJson.totalBytes).toBe(fullNodeJson.totalBytes);
    const boundedCmd = boundedNodeJson.result as { exitCode: number; stdout: string; stderr: string };
    expect(boundedCmd.exitCode).toBe(0);
    expect(boundedCmd.stdout.includes("\uFFFD")).toBe(false);
    expect(boundedCmd.stderr.includes("\uFFFD")).toBe(false);
    expect(Buffer.byteLength(boundedCmd.stdout + boundedCmd.stderr, "utf8")).toBeLessThanOrEqual(512);

    const globNode = wsJson.nodes[0]!;
    const globBoundedRes = await fetch(
      `${conn.url}/api/workflows/${launched.runId}/nodes/${encodeURIComponent(globNode.siteId)}/${globNode.ordinal}/result?maxBytes=18`,
      { headers: authHeaders },
    );
    const globBounded = WorkflowRunNodeResultSchema.parse(await globBoundedRes.json());
    expect(Array.isArray(globBounded.result)).toBe(true);
    expect(globBounded.truncated).toBe(true);

    expect((await fetch(`${conn.url}/api/workflows/missing-run/workspace`, { headers: authHeaders })).status).toBe(404);
    expect(
      (
        await fetch(
          `${conn.url}/api/workflows/${launched.runId}/nodes/${encodeURIComponent(largeNode.siteId)}/abc/result`,
          { headers: authHeaders },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${conn.url}/api/workflows/${launched.runId}/nodes/${encodeURIComponent(largeNode.siteId)}/999/result`,
          { headers: authHeaders },
        )
      ).status,
    ).toBe(404);

    // 5) Interrupted / cancelled mid-ask retains partial usage streamed before abort
    const pendingResolvers = new Map<string, (outcome: TurnOutcome) => void>();
    let turnStarted = false;
    const cancelDaemonHome = createTempDir("plexus-ws-cancel-home-");
    const cancelPaths = resolvePlexusPaths({ env: { PLEXUS_HOME: cancelDaemonHome } });
    const cancelDaemon = new PlexusDaemon({ paths: cancelPaths, port: 0, enableLock: false });
    cleanups.push(() => cancelDaemon.stop());
    await cancelDaemon.start();
    const cancelSvc = new WorkflowRunService(cancelDaemon);
    const cancelAdapter = new StubTokenHarnessAdapter(
      async (ctx, onEvent) => {
        onEvent?.({
          kind: "usage",
          data: { inputTokens: 700, outputTokens: 77, totalTokens: 777 },
        });
        turnStarted = true;
        return new Promise<TurnOutcome>((resolve) => {
          pendingResolvers.set(ctx.session.sessionId, resolve);
        });
      },
      (sid) => {
        const resolve = pendingResolvers.get(sid);
        if (resolve) {
          pendingResolvers.delete(sid);
          resolve({
            status: "cancelled",
            text: "",
            inputTokens: 700,
            outputTokens: 77,
            totalTokens: 777,
            modelRequestCount: 1,
          });
        }
      },
    );
    cancelDaemon.registerAdapter(cancelAdapter, "dsh");

    const cancelHandle = await cancelSvc.launch({
      scriptText: `
        const a = agent("slow-worker", { model: model("openai/gpt-5") });
        return await a.ask("Long step");
      `,
      cwd: project,
      name: "Cancel Token Retention",
      confirmed: true,
    });
    const waitDeadline = Date.now() + 3000;
    while (!turnStarted && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(turnStarted).toBe(true);
    await cancelSvc.stop(cancelHandle.runId, "user");
    const cancelSettled = await cancelHandle.settled;
    expect(cancelSettled.status).toBe("stopped");
    expect(cancelDaemon.journal.getRun(cancelHandle.runId)?.spentTokens).toBe(777);
  });
});
