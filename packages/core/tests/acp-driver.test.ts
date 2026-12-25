import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { HarnessRegistryStore } from "../src/config/harnesses.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { AcpHarnessAdapter, probeAcpHarness } from "../src/runtime/acp-driver.js";
import { WorkflowRunService } from "../src/modes/workflow/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function writeMockAcpServerScript(dir: string): string {
  const scriptPath = join(dir, "mock-acp-agent.mjs");
  writeFileSync(
    scriptPath,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let initCapsSeen = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    initCapsSeen = msg.params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" } }
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const reqId = msg.id;
    // Ask client for fs read + permission before responding using strict ACP v1 RequestPermissionRequest
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: "acp-sess-1",
        toolCall: { toolCallId: "tc-read-1", kind: "read", title: "Read note" },
        options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }]
      }
    });
    send({
      jsonrpc: "2.0",
      id: 902,
      method: "fs/read_text_file",
      params: { sessionId: "acp-sess-1", path: "note.txt" }
    });
    // Wait briefly for client replies then stream updates and finish prompt
    const pendingReplies = {};
    const onReply = (replyLine) => {
      const r = JSON.parse(replyLine);
      if (r.id === 901 || r.id === 902) {
        pendingReplies[r.id] = r.result;
        if (pendingReplies[901] && pendingReplies[902]) {
          rl.off("line", onReply);
          const payload = {
            envUrl: process.env.OPENAI_BASE_URL || "",
            envHasSecretKey: process.env.OPENAI_API_KEY === "sk-upstream-secret-keep-out",
            permOutcome: pendingReplies[901]?.outcome?.optionId,
            fileText: pendingReplies[902]?.content?.trim(),
            fsWriteAdvertised: initCapsSeen?.fs?.writeTextFile
          };
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp-sess-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: JSON.stringify(payload) }
              }
            }
          });
          send({
            jsonrpc: "2.0",
            id: reqId,
            result: { stopReason: "end_turn", _meta: { usage: { inputTokens: 15, outputTokens: 6 } } }
          });
        }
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

describe("HarnessRegistryStore, AcpHarnessAdapter & HostPullBridge", () => {
  it("enforces single defaultForExternalModels invariant and probes + runs native ACP workflows with gateway injection", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-acp-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-acp-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "note.txt"), "hello-workspace\n", "utf8");
    const mockScript = writeMockAcpServerScript(repoDir);

    const store = new HarnessRegistryStore(join(homeDir, "harnesses.json"));
    store.upsert({
      id: "acp-one",
      displayName: "ACP One",
      transport: "acp-stdio",
      command: process.execPath,
      args: [mockScript],
      modelInjection: { mode: "openai-env" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: true,
    });
    store.upsert({
      id: "acp-two",
      displayName: "ACP Two",
      transport: "acp-stdio",
      command: process.execPath,
      args: [mockScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: true,
    });
    expect(store.get("acp-one")?.defaultForExternalModels).toBe(false);
    expect(store.get("acp-two")?.defaultForExternalModels).toBe(true);

    // Probe real ACP initialize handshake
    const probe = await probeAcpHarness(store.get("acp-one")!);
    expect(probe.ok).toBe(true);
    expect(probe.agentInfo?.name).toBe("mock-acp");

    // End-to-end daemon + Workflow routing external provider through default ACP harness
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    daemon.providers.upsert({
      id: "ext-provider",
      displayName: "External Provider",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "sk-upstream-secret-keep-out",
      defaultModel: "ext-model",
      vision: false,
    });
    daemon.harnesses.upsert({
      id: "mock-acp",
      displayName: "Mock ACP Harness",
      transport: "acp-stdio",
      command: process.execPath,
      args: [mockScript],
      modelInjection: { mode: "openai-env" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();

    const launched = await workflows.launch({
      cwd: repoDir,
      name: "ACP Native Route",
      confirmed: true,
      subagentModel: "ext-provider/ext-model",
      scriptText: `
        const a = agent("acp-worker");
        return await a.ask("Inspect workspace note");
      `,
    });
    const settlement = await launched.settled;
    expect(settlement.status).toBe("completed");
    if (settlement.status !== "completed") {
      throw new Error(`Expected completed settlement, got ${settlement.status}`);
    }
    const parsedOut = JSON.parse(String(settlement.artifact)) as {
      envUrl: string;
      envHasSecretKey: boolean;
      permOutcome: string;
      fileText: string;
      fsWriteAdvertised: boolean;
    };
    expect(parsedOut.envUrl).toBe(`${conn.url}/gateway/ext-provider/v1`);
    expect(parsedOut.envHasSecretKey).toBe(false);
    expect(parsedOut.permOutcome).toBe("allow-once");
    expect(parsedOut.fileText).toBe("hello-workspace");
    expect(parsedOut.fsWriteAdvertised).toBe(false);

    // Also confirm HostPullBridge enqueue / claim / complete workflow
    daemon.harnesses.upsert({
      id: "host-bridge",
      displayName: "Host Pull",
      transport: "host-mcp-pull",
      command: "",
      args: [],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();

    const pullLaunch = await workflows.launch({
      cwd: repoDir,
      name: "Host Pull Native",
      confirmed: true,
      subagentModel: "host-bridge/default",
      scriptText: `
        const h = agent("native-subagent");
        return await h.ask("Execute in host subagent");
      `,
    });

    let queuedJobId = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !queuedJobId) {
      const jobs = daemon.hostPull.listJobs({ harnessId: "host-bridge", status: "pending" });
      if (jobs[0]) queuedJobId = jobs[0].jobId;
      else await new Promise((r) => setTimeout(r, 25));
    }
    expect(queuedJobId).toBeTruthy();
    daemon.hostPull.claimJob(queuedJobId, "agy-sub-1");
    daemon.hostPull.completeJob(queuedJobId, { text: "done-inside-host" });
    const pullSettlement = await pullLaunch.settled;
    expect(pullSettlement.status).toBe("completed");
    if (pullSettlement.status === "completed") {
      expect(pullSettlement.artifact).toBe("done-inside-host");
    }
  });

  it("injects _meta.antigravity.systemPrompt.append natively when advertised and skips prepending to first prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-agy-meta-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const scriptPath = join(dir, "mock-agy-acp.mjs");
    writeFileSync(
      scriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let capturedMeta = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } }
      }
    });
    return;
  }
  if (msg.method === "session/new") {
    capturedMeta = msg.params?._meta ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-meta-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "agy-meta-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ capturedMeta, firstPrompt: text }) }
        }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(dir, "home"), cwd: dir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Google Antigravity",
      transport: "acp-stdio",
      command: process.execPath,
      args: [scriptPath],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();

    const adapter = daemon.getAdapter("antigravity")!;
    await adapter.runtime.spawnSession({
      sessionId: "s-agy-meta",
      cwd: dir,
      modelTarget: { harnessId: "antigravity", providerId: "antigravity", modelId: "default" },
      systemPrompt: "NATIVE SYSTEM RULE",
    });
    const out = await adapter.runtime.sendTurn({
      sessionId: "s-agy-meta",
      prompt: "USER TASK",
    });
    expect(out.status).toBe("completed");
    const parsed = JSON.parse(out.text) as {
      capturedMeta: { antigravity?: { systemPrompt?: { append?: string } } };
      firstPrompt: string;
    };
    expect(parsed.capturedMeta).toEqual({
      antigravity: { systemPrompt: { append: "NATIVE SYSTEM RULE" } },
    });
    expect(parsed.firstPrompt).toBe("USER TASK");
  });

  it("proactively resyncs model on metadata-less session/load and promotes persistent executor error banners to failed turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-acp-resync-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const scriptPath = join(dir, "mock-resync-acp.mjs");
    writeFileSync(
      scriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activeModel = "MODEL_PLACEHOLDER_M535";
const setConfigCalls = [];
let promptCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock Antigravity ACP", version: "1.0.0" },
        agentCapabilities: { loadSession: true }
      }
    });
    return;
  }
  if (msg.method === "session/load") {
    // Deliberately omit configOptions and models (mimicking Antigravity session/load).
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    setConfigCalls.push(msg.params);
    if (msg.params?.configId === "model" && typeof msg.params?.value === "string") {
      activeModel = msg.params.value;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    promptCount += 1;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    const outText = text.includes("FORCE_BANNER")
      ? "\\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\\n"
      : JSON.stringify({ activeModel, setConfigCalls, promptCount });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: outText }
        }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(dir, "home"), cwd: dir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Google Antigravity",
      transport: "acp-stdio",
      command: process.execPath,
      args: [scriptPath],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();

    const adapter = daemon.getAdapter("antigravity")!;
    await adapter.runtime.resumeSession!({
      sessionId: "s-resync",
      nativeSessionId: "nat-stale-535",
      cwd: dir,
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-4-neon-xhigh",
      },
    });

    // 1. Resume proactively sent session/set_config_option("model", "gemini-4-neon-xhigh") despite empty session/load response
    const okTurn = await adapter.runtime.sendTurn({
      sessionId: "s-resync",
      prompt: "CHECK_RESYNC",
    });
    expect(okTurn.status).toBe("completed");
    const okParsed = JSON.parse(okTurn.text) as {
      activeModel: string;
      setConfigCalls: Array<{ configId: string; value: string }>;
    };
    expect(okParsed.activeModel).toBe("gemini-4-neon-xhigh");
    expect(okParsed.setConfigCalls).toContainEqual({
      sessionId: "nat-stale-535",
      configId: "model",
      value: "gemini-4-neon-xhigh",
    });

    // 2. Persistent plain-text executor banner is promoted at the ACP runtime boundary to a structured failed outcome
    const bannerTurn = await adapter.runtime.sendTurn({
      sessionId: "s-resync",
      prompt: "FORCE_BANNER",
    });
    expect(bannerTurn.status).toBe("failed");
    expect(bannerTurn.errorClass).toBe("unavailable");
    expect(bannerTurn.runtimeError?.kind).toBe("unavailable");
    expect(bannerTurn.error).toContain("MODEL_PLACEHOLDER_M535");
  }, 15_000);

  it("auto-terminates and rebuilds Antigravity ACP child processes on cold-start empty model tables and turn-time executor init banners", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-acp-coldstart-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Cold-start empty model table on boot #1 -> automatic backoff rebuild -> boot #2 succeeds
    const emptyBootCounter = join(dir, "empty-boots.txt");
    const emptyModelScript = join(dir, "mock-empty-model-acp.mjs");
    writeFileSync(
      emptyModelScript,
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const counterFile = ${JSON.stringify(emptyBootCounter)};
const boot = (existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0) + 1;
writeFileSync(counterFile, String(boot), "utf8");
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "session/new") {
    if (boot === 1) {
      process.stderr.write("v1internal:loadCodeAssist: EOF\\n");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "nat-empty-1",
          configOptions: [{ id: "model", category: "model", type: "select", currentValue: "", options: [] }]
        }
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "nat-healthy-2",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon-xhigh",
            options: [{ value: "gemini-4-neon-xhigh", name: "Gemini Neon" }]
          }
        ]
      }
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HEALTHY_BOOT_" + boot } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const closedEvents: string[] = [];
    const emptyAdapter = new AcpHarnessAdapter({
      profile: {
        id: "antigravity",
        displayName: "Google Antigravity",
        transport: "acp-stdio",
        command: process.execPath,
        args: [emptyModelScript],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      coldStartRetryDelaysMs: [10, 10],
      onSessionClosed: (sid) => closedEvents.push(sid),
    });
    cleanups.push(() => emptyAdapter.dispose());

    const rec = await emptyAdapter.runtime.spawnSession({
      sessionId: "sess-empty-recover",
      cwd: dir,
      modelTarget: { harnessId: "antigravity", providerId: "antigravity", modelId: "gemini-4-neon-xhigh" },
    });
    expect(rec.nativeSessionId).toBe("nat-healthy-2");
    expect(Number(readFileSync(emptyBootCounter, "utf8"))).toBe(2);
    expect(closedEvents).toEqual([]);
    const turn1 = await emptyAdapter.runtime.sendTurn({ sessionId: "sess-empty-recover", prompt: "hi" });
    expect(turn1.status).toBe("completed");
    expect(turn1.text).toBe("HEALTHY_BOOT_2");

    // 2. Turn-time `failed to construct executor: plan model not specified` -> kills crippled process, rebuilds, completes seamlessly
    const turnBootCounter = join(dir, "turn-boots.txt");
    const turnBannerScript = join(dir, "mock-turn-banner-acp.mjs");
    writeFileSync(
      turnBannerScript,
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const counterFile = ${JSON.stringify(turnBootCounter)};
const boot = (existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0) + 1;
writeFileSync(counterFile, String(boot), "utf8");
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "nat-turn-boot-" + boot } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "empty registry" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const outText =
      boot === 1
        ? "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n"
        : "RECOVERED_ON_FRESH_PROCESS_" + boot;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: outText } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const closedEvents2: string[] = [];
    const turnAdapter = new AcpHarnessAdapter({
      profile: {
        id: "antigravity",
        displayName: "Google Antigravity",
        transport: "acp-stdio",
        command: process.execPath,
        args: [turnBannerScript],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      coldStartRetryDelaysMs: [10, 10],
      onSessionClosed: (sid) => closedEvents2.push(sid),
    });
    cleanups.push(() => turnAdapter.dispose());

    await turnAdapter.runtime.spawnSession({
      sessionId: "sess-turn-recover",
      cwd: dir,
      modelTarget: { harnessId: "antigravity", providerId: "antigravity", modelId: "gemini-4-neon-xhigh" },
    });
    const turn2 = await turnAdapter.runtime.sendTurn({
      sessionId: "sess-turn-recover",
      prompt: "run task",
    });
    expect(turn2.status).toBe("completed");
    expect(turn2.text).toBe("RECOVERED_ON_FRESH_PROCESS_2");
    expect(Number(readFileSync(turnBootCounter, "utf8"))).toBe(2);
    expect(closedEvents2).toEqual([]);
    const statusAfter = await turnAdapter.runtime.getSessionStatus!("sess-turn-recover");
    expect(statusAfter?.nativeSessionId).toBe("nat-turn-boot-2");
  }, 15_000);
});
