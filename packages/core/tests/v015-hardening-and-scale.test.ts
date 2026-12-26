import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessAdapter,
  HarnessProfile,
  ModelTarget,
  SendTurnInput,
  SessionRecord,
  TurnOutcome,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { DaemonDiagnosticLogger, PlexusDaemon } from "../src/daemon/index.js";
import { WorkflowRunService } from "../src/modes/workflow/index.js";
import { CodexAppServerHarnessAdapter } from "../src/runtime/codex-app-server-driver.js";
import { readKimiConfigModels } from "../src/runtime/model-catalog.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function makeTempDir(prefix = "plexus-v015-hardening-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeDaemon(homeDir: string) {
  const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: homeDir });
  const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
  cleanups.push(() => daemon.stop());
  const workflows = new WorkflowRunService(daemon);
  workflows.registerRoutes(daemon);
  return { daemon, workflows, paths };
}

function makeMockAdapter(opts: {
  harnessId: string;
  ownedPrefixes?: string[];
  onTurn: (
    input: SendTurnInput,
    session: SessionRecord,
    onEvent?: Parameters<HarnessAdapter["runtime"]["sendTurn"]>[1],
  ) => Promise<TurnOutcome>;
  onResume?: (nativeSessionId: string, modelTarget: ModelTarget) => Promise<void> | void;
}): HarnessAdapter {
  const sessions = new Map<string, SessionRecord>();
  const prefixes = opts.ownedPrefixes ?? [opts.harnessId];
  return {
    capabilities: async () => ({
      harnessId: opts.harnessId,
      displayName: `Mock ${opts.harnessId}`,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: prefixes,
    }),
    runtime: {
      harnessId: opts.harnessId,
      tier: "L1",
      isAvailable: async () => true,
      ownsModel: (target: ModelTarget) =>
        target.harnessId === opts.harnessId || prefixes.includes(target.providerId),
      spawnSession: async (input) => {
        const now = Date.now();
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          nativeSessionId: `nat_${opts.harnessId}_${Math.random().toString(36).slice(2, 12)}`,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.role ? { role: input.role } : {}),
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(rec.sessionId, rec);
        return rec;
      },
      resumeSession: async (input) => {
        const target = input.modelTarget ?? {
          harnessId: opts.harnessId,
          providerId: opts.harnessId,
          modelId: "default",
        };
        await opts.onResume?.(input.nativeSessionId, target);
        const now = Date.now();
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: "L1",
          modelTarget: target,
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.role ? { role: input.role } : {}),
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(rec.sessionId, rec);
        return rec;
      },
      sendTurn: async (input, onEvent) => {
        const sess = sessions.get(input.sessionId);
        if (!sess) return { status: "failed", text: "", error: `Unknown session ${input.sessionId}` };
        return opts.onTurn(input, sess, onEvent);
      },
      cancelSession: async (sessionId) => {
        const s = sessions.get(sessionId);
        if (s) sessions.set(sessionId, { ...s, status: "cancelled" });
      },
      terminateSession: async (sessionId) => {
        sessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId) => sessions.get(sessionId),
    },
  };
}

describe("v0.1.5 hardening, scale, resilience, and cleanup regressions", () => {
  it("deduplicates dwf_event actor-created & cached replay rows across 5 resumes and serves compact lightweight status", async () => {
    const home = makeTempDir("plexus-resume-dedupe-");
    const { daemon, workflows } = makeDaemon(home);
    let step2FailCount = 5;
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "dsh",
        ownedPrefixes: ["dsh", "deepseek"],
        onTurn: async (input) => {
          if (input.prompt.includes("STEP_ONE")) {
            return { status: "completed", text: "step1-ok" };
          }
          if (step2FailCount > 0) {
            step2FailCount -= 1;
            return {
              status: "failed",
              text: "",
              error: "503 Service temporarily unavailable",
              errorClass: "transient",
            };
          }
          return { status: "completed", text: "step2-ok" };
        },
      }),
      "dsh",
    );
    await daemon.start();

    const longSystemPrompt = `Expert analyst instructions. ${"A".repeat(4_000)}`;
    const scriptText = `
      const worker = agent("Analyst", {
        model: model("dsh:deepseek/deepseek-v4.1-flash"),
        system: ${JSON.stringify(longSystemPrompt)},
      });
      const r1 = await worker.ask("STEP_ONE");
      const r2 = await worker.ask("STEP_TWO");
      return { r1, r2 };
    `;

    const launched = await workflows.launch({
      cwd: home,
      name: "Multi-Resume Dedupe",
      scriptText,
      confirmed: true,
    });
    const settled0 = await launched.settled;
    expect(settled0.status).toBe("stopped");

    // Resume 5 consecutive times (4 transient provider stops + final completion)
    for (let i = 0; i < 5; i += 1) {
      const resumed = await workflows.resume(launched.runId);
      expect(resumed.ok).toBe(true);
      if (resumed.ok) {
        const s = await resumed.handle.settled;
        if (i < 4) expect(s.status).toBe("stopped");
        else expect(s.status).toBe("completed");
      }
    }

    const allEvents = daemon.journal.listEvents(launched.runId, { types: "all", reportItems: "all" });
    const actorCreatedEvents = allEvents.filter((e) => e.event.type === "actor-created");
    expect(actorCreatedEvents).toHaveLength(1);

    const firstSettledSiteId = (
      allEvents.find((ev) => ev.event.type === "node-settled")?.event as
        | { instance?: { siteId?: string } }
        | undefined
    )?.instance?.siteId;
    expect(firstSettledSiteId).toBeTruthy();
    const settledEventsForStep1 = allEvents.filter(
      (e) =>
        e.event.type === "node-settled" &&
        (e.event as { instance?: { siteId?: string } }).instance?.siteId === firstSettledSiteId,
    );
    expect(settledEventsForStep1).toHaveLength(1);

    // Lightweight GET /api/workflows/:runId strips scriptText, graph, and actor-created.persona
    const liteRes = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(launched.runId)}?includeEvents=tail&eventsLimit=20&includeScript=0&includeGraph=0`,
      { headers: { Authorization: `Bearer ${daemon.bearerToken}` } },
    );
    expect(liteRes.status).toBe(200);
    const liteJson = (await liteRes.json()) as {
      run: { scriptText?: string };
      graph?: unknown;
      projection: { status: string };
      events: Array<{ type: string; persona?: unknown }>;
      eventsMeta?: { mode: string; totalCount: number };
    };
    expect(liteJson.run.scriptText).toBeUndefined();
    expect(liteJson.graph).toBeUndefined();
    expect(liteJson.projection.status).toBe("completed");
    expect(liteJson.eventsMeta?.mode).toBe("tail");
    for (const ev of liteJson.events) {
      expect(ev.type).not.toBe("node-progress");
      expect(ev.type).not.toBe("usage-updated");
      if (ev.type === "actor-created") {
        expect(ev.persona).toBeUndefined();
      }
    }
  }, 20_000);

  it("writes rotating daemon.log and daemon-crash.log with /api/shutdown provenance", async () => {
    const home = makeTempDir("plexus-diag-log-");
    const { daemon, paths } = makeDaemon(home);
    await daemon.start();

    expect(existsSync(join(paths.logsDir, "daemon.log"))).toBe(true);
    const startLog = readFileSync(join(paths.logsDir, "daemon.log"), "utf8");
    expect(startLog).toContain("daemon.started");

    // Denied shutdown from bridged subagent is audited
    const deniedRes = await fetch(`${daemon.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "X-Plexus-Caller": "task:bt_test_1234",
        "User-Agent": "plexus-test-audit/1.0",
      },
    });
    expect(deniedRes.status).toBe(403);
    const afterShutdownLog = readFileSync(join(paths.logsDir, "daemon.log"), "utf8");
    expect(afterShutdownLog).toContain("daemon.shutdown.denied");
    expect(afterShutdownLog).toContain("task:bt_test_1234");
    expect(afterShutdownLog).toContain("plexus-test-audit/1.0");

    // Rotation test with small maxBytes ceiling
    const smallLogger = new DaemonDiagnosticLogger({
      logsDir: join(home, "small-logs"),
      maxBytes: 4_096,
      maxBackups: 2,
    });
    for (let i = 0; i < 60; i += 1) {
      smallLogger.info("rotation.tick", { index: i, payload: "X".repeat(120) });
    }
    smallLogger.recordCrash("unhandledRejection", new Error("synthetic crash probe"), { active: 4 });
    expect(existsSync(smallLogger.daemonLogPath)).toBe(true);
    expect(existsSync(`${smallLogger.daemonLogPath}.1`)).toBe(true);
    expect(existsSync(smallLogger.crashLogPath)).toBe(true);
    expect(readFileSync(smallLogger.crashLogPath, "utf8")).toContain("synthetic crash probe");
  });

  it("runs 4x concurrent codex app-server + 1x dsh bridge workers without unhandled rejections or overlay collisions", async () => {
    const home = makeTempDir("plexus-codex-4x-");
    const fakeCodexHome = makeTempDir("plexus-codex-src-home-");
    writeFileSync(join(fakeCodexHome, "auth.json"), JSON.stringify({ token: "test-auth" }), "utf8");
    writeFileSync(join(fakeCodexHome, "config.toml"), 'model = "gpt-6.3-astra"\n', "utf8");

    // Minimal real Node child process speaking Codex app-server JSON-RPC 2.0 over stdio
    const mockCodexScript = join(home, "mock-codex-app-server.mjs");
    writeFileSync(
      mockCodexScript,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let threadSeq = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex", version: "1.0.0" } } });
  } else if (msg.method === "thread/start") {
    threadSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_" + process.pid + "_" + threadSeq } } });
  } else if (msg.method === "turn/start") {
    const turnId = "turn_" + Date.now();
    const promptText = msg.params?.input?.[0]?.text ?? "";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { item: { id: "it_1", type: "commandExecution", command: "echo ok" } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "it_1", type: "commandExecution", status: "completed", aggregatedOutput: "ok" } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "CODEX_DONE:" + promptText.slice(0, 32) } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    }, 30);
  }
});
`,
      "utf8",
    );

    const { daemon, paths } = makeDaemon(home);
    const codexProfile: HarnessProfile = {
      id: "codex",
      displayName: "Codex App Server",
      transport: "codex-app-server",
      command: process.execPath,
      args: [mockCodexScript],
      enabled: true,
      defaultForExternalModels: false,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      modelInjection: { mode: "none" },
      env: { CODEX_HOME: fakeCodexHome },
    };
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile: codexProfile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => daemon.url,
      harnessStateDir: paths.harnessStateDir,
      env: { ...process.env, CODEX_HOME: fakeCodexHome },
    });
    daemon.registerAdapter(codexAdapter, "codex");
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "dsh",
        ownedPrefixes: ["dsh", "deepseek"],
        onTurn: async (input) => ({ status: "completed", text: `DSH_DONE:${input.prompt}` }),
      }),
      "dsh",
    );
    await daemon.start();

    const caller = "codex:lead-stress";
    const spawned = await Promise.all([
      daemon.bridge.spawn({ harnessId: "codex", name: "c1", prompt: "job-1", cwd: home, caller, tier: "full" }),
      daemon.bridge.spawn({ harnessId: "codex", name: "c2", prompt: "job-2", cwd: home, caller, tier: "full" }),
      daemon.bridge.spawn({ harnessId: "codex", name: "c3", prompt: "job-3", cwd: home, caller, tier: "full" }),
      daemon.bridge.spawn({ harnessId: "codex", name: "c4", prompt: "job-4", cwd: home, caller, tier: "full" }),
      daemon.bridge.spawn({ harnessId: "dsh", name: "d1", prompt: "job-5", cwd: home, caller, tier: "full" }),
    ]);
    expect(spawned).toHaveLength(5);

    const waited = await daemon.bridge.wait({
      caller,
      taskIds: spawned.map((t) => t.taskId),
      waitAll: true,
      includeResults: true,
      consumeInbox: true,
      timeoutMs: 15_000,
    });
    expect(waited.status).toBe("ready");
    expect(waited.tasks).toHaveLength(5);
    for (const t of waited.tasks ?? []) {
      expect(t.status).toBe("idle");
      expect(t.result).toMatch(/^(?:CODEX_DONE|DSH_DONE):job-/);
    }
  }, 25_000);

  it("returns graceful status='pending' with live per-task telemetry when capped MCP wait expires", async () => {
    const home = makeTempDir("plexus-pending-wait-");
    const { daemon } = makeDaemon(home);
    let releaseTurn!: () => void;
    const gate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "dsh",
        onTurn: async (_input, _sess, onEvent) => {
          onEvent?.({
            kind: "tool_start",
            data: { toolCallId: "tc_1", toolName: "ReadFile", target: "README.md" },
          });
          await gate;
          onEvent?.({ kind: "tool_end", data: { toolCallId: "tc_1", toolName: "ReadFile", ok: true } });
          return { status: "completed", text: "finished-after-pending" };
        },
      }),
      "dsh",
    );
    await daemon.start();

    const task = await daemon.bridge.spawn({
      harnessId: "dsh",
      name: "slow-worker",
      prompt: "Take your time",
      cwd: home,
      caller: "agy:lead-1",
    });

    // Wait briefly so tool_start event lands on the active run
    await new Promise((r) => setTimeout(r, 40));

    const pendingRes = await daemon.bridge.wait({
      caller: "agy:lead-1",
      taskIds: [task.taskId],
      waitAll: true,
      timeoutMs: 120,
      requestedTimeoutMs: 240_000,
      pendingOnTimeout: true,
      includeResults: true,
    });
    expect(pendingRes.status).toBe("pending");
    expect(pendingRes.timedOut).toBe(true);
    expect(pendingRes.exitCode).toBe(3);
    expect(pendingRes.requestedTimeoutMs).toBe(240_000);
    expect(pendingRes.effectiveTimeoutMs).toBe(120);
    expect(pendingRes.tasks?.[0]).toMatchObject({
      taskId: task.taskId,
      status: "running",
      lastToolName: "ReadFile",
    });
    expect((pendingRes.tasks?.[0]?.eventCount ?? 0)).toBeGreaterThanOrEqual(1);

    releaseTurn();
    const settled = await daemon.bridge.wait({
      caller: "agy:lead-1",
      taskIds: [task.taskId],
      waitAll: true,
      timeoutMs: 5_000,
      includeResults: true,
    });
    expect(settled.status).toBe("ready");
    expect(settled.tasks?.[0]?.result).toBe("finished-after-pending");
  });

  it("fast-fails hard quota 429 as unwrapped HTTP 402, records cross-harness models.health, parses Kimi contextWindow, and serves compact filtered catalog", async () => {
    const home = makeTempDir("plexus-quota-health-");
    const fakeUserHome = makeTempDir("plexus-kimi-cfg-");
    mkdirSync(join(fakeUserHome, ".kimi-code"), { recursive: true });
    writeFileSync(
      join(fakeUserHome, ".kimi-code", "config.toml"),
      [
        '[models."kimi/k3.2-flash"]',
        'provider = "kimi"',
        'model = "k3.2-flash"',
        "max_context_size = 262144",
        "max_output_tokens = 32768",
        'support_efforts = ["low", "high"]',
      ].join("\n"),
      "utf8",
    );

    const kimiModels = readKimiConfigModels("kimi-code", { userHome: fakeUserHome });
    expect(kimiModels[0]).toMatchObject({
      providerId: "kimi",
      modelId: "k3.2-flash",
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      reasoningLevels: ["low", "high"],
    });

    // Mock upstream returning double-escaped 429 exceeded_current_quota_error
    let upstreamHits = 0;
    const upstream: Server = createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: JSON.stringify({
            error: {
              message: "Your 5-hour quota has been exhausted",
              type: "exceeded_current_quota_error",
              code: "exceeded_current_quota_error",
            },
          }),
        }),
      );
    });
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const { daemon } = makeDaemon(home);
    daemon.providers.upsert({
      id: "kimi",
      displayName: "Kimi",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      defaultModel: "k3.2-flash",
      apiKey: "sk-kimi-secret",
      models: [{ id: "k3.2-flash", enabled: true, contextWindow: 262_144, maxOutputTokens: 32_768 }],
    });
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "dsh",
        ownedPrefixes: ["dsh", "kimi"],
        onTurn: async () => ({
          status: "failed",
          text: "",
          error:
            'Internal error: turn failed: 429 {"error":"{\\"error\\":{\\"message\\":\\"5-hour limit exhausted\\",\\"type\\":\\"exceeded_current_quota_error\\"}}"}',
        }),
      }),
      "dsh",
    );
    await daemon.start();

    // 1. Gateway unwraps double-escaped 429 hard quota into HTTP 402 + clean JSON in 1 hit (fast-fail)
    const gwToken = daemon.gateway.issueSessionToken({
      sessionId: "sess_gw_quota",
      providerId: "kimi",
      modelId: "k3.2-flash",
    });
    const gwRes = await fetch(`${daemon.url}/gateway/kimi/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${gwToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "k3.2-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(gwRes.status).toBe(402);
    expect(upstreamHits).toBe(1);
    const gwBody = (await gwRes.json()) as {
      error: { message: string; type: string; upstream_status: number; retryable: boolean };
    };
    expect(gwBody.error.message).toBe("Your 5-hour quota has been exhausted");
    expect(gwBody.error.type).toBe("exceeded_current_quota_error");
    expect(gwBody.error.upstream_status).toBe(429);
    expect(gwBody.error.retryable).toBe(false);

    // 2. External harness Bridge failure writes clean error & cross-harness models.health with cooldownUntil
    const startedAt = Date.now();
    const bridgeRun = await daemon.bridge.run({
      harnessId: "dsh",
      model: "dsh:kimi/k3.2-flash",
      prompt: "test quota fail-fast",
      cwd: home,
      caller: "agy:lead-q",
      waitTimeoutMs: 5_000,
    });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(bridgeRun.status).toBe("failed");
    expect(bridgeRun.error).toContain("5-hour limit exhausted");
    expect(bridgeRun.error).not.toContain('\\"error\\"');

    // 3. Compact + harnessId-filtered /api/models/catalog surfaces external harness health & deduplicates shared providers
    const catRes = await fetch(`${daemon.url}/api/models/catalog?compact=1&harnessId=dsh`, {
      headers: { Authorization: `Bearer ${daemon.bearerToken}` },
    });
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      compact: boolean;
      runtimes: Array<{ harnessId: string; supportsSharedProviders: boolean }>;
      sharedProviderModels: Array<{ providerId: string; modelId: string; contextWindow?: number }>;
      health: Array<{ harnessId?: string; providerId: string; modelId: string; status: string; cooldownUntil?: number }>;
    };
    expect(catJson.compact).toBe(true);
    expect(catJson.runtimes.map((r) => r.harnessId)).toEqual(["dsh"]);
    expect(catJson.sharedProviderModels.some((m) => m.modelId === "k3.2-flash" && m.contextWindow === 262_144)).toBe(true);
    const dshHealth = catJson.health.find((h) => h.harnessId === "dsh" && h.modelId === "k3.2-flash");
    expect(dshHealth).toBeDefined();
    expect(dshHealth?.status).toBe("unhealthy");
    expect(typeof dshHealth?.cooldownUntil).toBe("number");
  });

  it("bounds GET /api/bridge/tasks status, truncates oversized tool_result rows, and reclaims DB/WAL space on gc", async () => {
    const home = makeTempDir("plexus-db-gc-");
    const { daemon } = makeDaemon(home);
    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((r) => {
      releaseRunning = r;
    });
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "dsh",
        onTurn: async (input) => {
          if (input.prompt === "KEEP_RUNNING") {
            await runningGate;
          }
          return { status: "completed", text: `RESULT:${"Z".repeat(1_500)}` };
        },
      }),
      "dsh",
    );
    await daemon.start();

    const caller = "codex:gc-lead";
    // Seed 24 settled tasks directly in SQLite + 1 live running task
    const now = Date.now();
    for (let i = 0; i < 24; i += 1) {
      const tid = `bt_dsh_hist_${String(i).padStart(2, "0")}`;
      daemon.db.run(
        `INSERT INTO plexus_bridge_tasks (
          task_id, session_id, caller, depth, harness_id, tier, cwd, status, stalled,
          turns_completed, queued_json, last_result, created_at, updated_at
        ) VALUES (?, ?, ?, 0, 'dsh', 'work', ?, 'idle', 0, 1, '[]', ?, ?, ?)`,
        tid,
        `sess_${tid}`,
        caller,
        home,
        "R".repeat(1_500),
        now - 200_000 + i * 100,
        now - 100_000 + i * 100,
      );
    }
    const activeTask = await daemon.bridge.spawn({
      harnessId: "dsh",
      name: "live-one",
      prompt: "KEEP_RUNNING",
      cwd: home,
      caller,
    });

    // Default GET /api/bridge/tasks caps at 20, puts active tasks first, and truncates previews
    const statusRes = await fetch(
      `${daemon.url}/api/bridge/tasks?caller=${encodeURIComponent(caller)}`,
      { headers: { Authorization: `Bearer ${daemon.bearerToken}` } },
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      tasks: Array<{ taskId: string; status: string; lastResult?: string }>;
      totalCount: number;
      returnedCount: number;
      activeCount: number;
      truncatedCount: number;
    };
    expect(statusJson.totalCount).toBe(25);
    expect(statusJson.returnedCount).toBe(20);
    expect(statusJson.activeCount).toBe(1);
    expect(statusJson.truncatedCount).toBe(5);
    expect(statusJson.tasks[0]?.taskId).toBe(activeTask.taskId);
    expect(statusJson.tasks[1]?.lastResult?.length).toBeLessThan(800);

    // activeOnly=1 filters strictly to active tasks
    const activeOnlyRes = await fetch(
      `${daemon.url}/api/bridge/tasks?caller=${encodeURIComponent(caller)}&activeOnly=1`,
      { headers: { Authorization: `Bearer ${daemon.bearerToken}` } },
    );
    const activeOnlyJson = (await activeOnlyRes.json()) as { tasks: Array<{ taskId: string }> };
    expect(activeOnlyJson.tasks.map((t) => t.taskId)).toEqual([activeTask.taskId]);

    // Configure strict retention policy & verify oversized tool_result truncation + gc pruning
    const retRes = await fetch(`${daemon.url}/api/settings/retention`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        busEventMaxRows: 100,
        busEventMaxAgeDays: 7,
        sessionEventMaxRows: 100,
        sessionEventMaxAgeDays: 30,
        maxToolResultBytes: 2_048,
        maxBusPayloadBytes: 4_096,
      }),
    });
    expect(retRes.status).toBe(200);

    const bigEntry = daemon.transcripts.append({
      sessionId: "sess_settled_bulk",
      turnIndex: 0,
      timestamp: now,
      kind: "tool_result",
      callId: "c1",
      toolName: "RunCommand",
      status: "completed",
      output: "L".repeat(20_000),
    });
    expect(bigEntry.kind).toBe("tool_result");
    if (bigEntry.kind === "tool_result") {
      expect(Buffer.byteLength(bigEntry.output ?? "", "utf8")).toBeLessThanOrEqual(2_048);
    }

    // Flood settled session events + bus events while keeping 3 rows on the running session
    for (let i = 0; i < 160; i += 1) {
      daemon.transcripts.append(
        {
          sessionId: "sess_settled_bulk",
          turnIndex: i,
          timestamp: now - 10_000 + i,
          kind: "text",
          text: `bulk-line-${i}`,
        },
        { publish: false },
      );
      daemon.bus.publish({
        scope: "global",
        type: "test.bulk",
        payload: { idx: i, pad: "B".repeat(512) },
      });
    }
    for (let i = 0; i < 3; i += 1) {
      daemon.transcripts.append(
        {
          sessionId: activeTask.sessionId,
          turnIndex: i,
          timestamp: now - 500_000 + i,
          kind: "text",
          text: `running-protected-${i}`,
        },
        { publish: false },
      );
    }

    const gcRes = await fetch(`${daemon.url}/api/bridge/gc`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ caller }),
    });
    expect(gcRes.status).toBe(200);
    const gcJson = (await gcRes.json()) as {
      removed: string[];
      prunedBusEvents: number;
      prunedSessionEvents: number;
      walSizeAfterBytes: number;
      dbSizeAfterBytes: number;
    };
    expect(gcJson.removed).toHaveLength(24);
    expect(gcJson.prunedBusEvents).toBeGreaterThanOrEqual(60);
    expect(gcJson.prunedSessionEvents).toBeGreaterThanOrEqual(60);
    expect(gcJson.walSizeAfterBytes).toBe(0);
    expect(gcJson.dbSizeAfterBytes).toBeGreaterThan(0);

    // Running session's transcript entries were protected from retention pruning
    expect(
      daemon.transcripts
        .list(activeTask.sessionId)
        .filter((e) => e.kind === "text" && e.text.startsWith("running-protected-")),
    ).toHaveLength(3);

    releaseRunning();
    await daemon.bridge.wait({ caller, taskIds: [activeTask.taskId], waitAll: true, timeoutMs: 5_000 });
  });

  it("preserves same-harness nativeSessionId on model switch, removes depth-4 Codex rollouts & runtime patches on delete, and clears drifted/settled approvals", async () => {
    const home = makeTempDir("plexus-switch-cleanup-");
    const { daemon, workflows, paths } = makeDaemon(home);
    const resumeCalls: Array<{ nativeId: string; modelId: string }> = [];
    const seenPrompts: string[] = [];
    let failNextResume = false;

    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "dsh",
        ownedPrefixes: ["dsh", "kimi", "deepseek"],
        onResume: (nativeId, target) => {
          resumeCalls.push({ nativeId, modelId: target.modelId });
          if (failNextResume) {
            failNextResume = false;
            throw new Error("Simulated native resume incompatibility");
          }
        },
        onTurn: async (input) => {
          seenPrompts.push(input.prompt);
          return { status: "completed", text: `echo:${input.prompt.slice(0, 40)}` };
        },
      }),
      "dsh",
    );
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "codex",
        ownedPrefixes: ["codex"],
        onTurn: async () => ({ status: "completed", text: "ok" }),
      }),
      "codex",
    );
    await daemon.start();

    // 1. Same-harness model switch (dsh:kimi -> dsh:deepseek) preserves nativeSessionId & native file
    const dshNativeId = "natv_same_harness_01";
    const dshNativeDir = join(paths.harnessStateDir, "dsh", "sessions");
    mkdirSync(dshNativeDir, { recursive: true });
    const dshNativeFile = join(dshNativeDir, `${dshNativeId}.jsonl`);
    writeFileSync(dshNativeFile, '{"msg":"hello"}\n', "utf8");

    const dshPatchDir = join(paths.harnessStateDir, "dsh", "runtime-patches");
    mkdirSync(dshPatchDir, { recursive: true });
    const oldPatchFile = join(dshPatchDir, "sess_same_1-a1b2c3d4.yml");
    writeFileSync(oldPatchFile, "plugins: []\n", "utf8");

    const now = Date.now();
    daemon.sessions.upsert(
      {
        sessionId: "sess_same_1",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "kimi", modelId: "k3.2-flash" },
        nativeSessionId: dshNativeId,
        cwd: home,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "session:sess_same_1", metadata: { plexusOwnedNativeSession: true } },
    );
    daemon.transcripts.append({
      sessionId: "sess_same_1",
      turnIndex: 0,
      timestamp: now,
      kind: "user_message",
      text: "Remember secret code ALPHA-42",
    });
    daemon.transcripts.append({
      sessionId: "sess_same_1",
      turnIndex: 0,
      timestamp: now + 1,
      kind: "text",
      text: "Understood, ALPHA-42 noted.",
    });

    const sw = await daemon.modelSwitch.switchSessionModel({
      sessionId: "sess_same_1",
      targetModel: "dsh:deepseek/deepseek-v4.1-flash",
    });
    expect(sw.preservedNativeSession).toBe(true);
    expect(sw.handoffPrepared).toBe(true);
    expect(sw.session.nativeSessionId).toBe(dshNativeId);
    expect(existsSync(dshNativeFile)).toBe(true);
    expect(existsSync(oldPatchFile)).toBe(false);

    // Next turn resumes natively on new model without duplicating handoff text
    const turn1 = await fetch(`${daemon.url}/api/sessions/sess_same_1/turn`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.bearerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "What was the secret code?" }),
    });
    expect(turn1.status).toBe(200);
    expect(resumeCalls).toEqual([{ nativeId: dshNativeId, modelId: "deepseek-v4.1-flash" }]);
    expect(seenPrompts[0]).toBe("What was the secret code?");

    // If native resume fails after another same-harness switch, falls back to spawn WITH handoff context
    await daemon.modelSwitch.switchSessionModel({
      sessionId: "sess_same_1",
      targetModel: "dsh:kimi/k3.2-flash",
    });
    failNextResume = true;
    const turn2 = await fetch(`${daemon.url}/api/sessions/sess_same_1/turn`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.bearerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Recall code again" }),
    });
    expect(turn2.status).toBe(200);
    expect(seenPrompts[1]).toContain("ALPHA-42");

    // 2. DELETE /api/sessions/:id removes depth-4 Codex rollout file AND DSH runtime-patches without nativeSessionId
    const codexNativeId = "019c1234-5678-7abc-8def-112233445566";
    const codexRolloutDir = join(paths.harnessStateDir, "codex", "sessions", "2026", "12", "27");
    mkdirSync(codexRolloutDir, { recursive: true });
    const codexRolloutFile = join(
      codexRolloutDir,
      `rollout-2026-12-27T01-00-00-${codexNativeId}.jsonl`,
    );
    writeFileSync(codexRolloutFile, '{"type":"session"}\n', "utf8");
    daemon.sessions.upsert(
      {
        sessionId: "sess_codex_del",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-6.3-astra" },
        nativeSessionId: codexNativeId,
        cwd: home,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "session:sess_codex_del", metadata: { plexusOwnedNativeSession: true } },
    );

    const dshOrphanPatch = join(dshPatchDir, "sess_dsh_nonative-deadbeef.yml");
    writeFileSync(dshOrphanPatch, "plugins: []\n", "utf8");
    daemon.sessions.upsert(
      {
        sessionId: "sess_dsh_nonative",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "deepseek-v4.1-flash" },
        cwd: home,
        workspaceMode: "inherit",
        status: "failed",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "session:sess_dsh_nonative", metadata: { plexusOwnedNativeSession: true } },
    );

    const delCodex = await fetch(`${daemon.url}/api/sessions/sess_codex_del`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${daemon.bearerToken}` },
    });
    expect(delCodex.status).toBe(200);
    expect(existsSync(codexRolloutFile)).toBe(false);

    const delDsh = await fetch(`${daemon.url}/api/sessions/sess_dsh_nonative`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${daemon.bearerToken}` },
    });
    expect(delDsh.status).toBe(200);
    expect(existsSync(dshOrphanPatch)).toBe(false);

    // 3. Drifted workflow draft pending approval is cleared cleanly once launched under same cwd+name
    const prepHttp = await fetch(`${daemon.url}/api/workflows/prepare`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.bearerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd: home,
        name: "Daily Pipeline",
        scriptText: "return { v: 1 };",
        parentSessionId: "host_conv_1",
        requestApproval: true,
      }),
    });
    expect(prepHttp.status).toBe(200);
    const prep = (await prepHttp.json()) as { prepared: { ok: boolean }; approvalId?: string };
    expect(prep.prepared.ok).toBe(true);
    expect(prep.approvalId).toBeTruthy();
    expect(workflows.listPendingApprovals()).toHaveLength(1);

    const launched = await workflows.launch({
      cwd: home,
      name: "Daily Pipeline",
      scriptText: "return { v: 2 };",
      parentSessionId: "host_conv_1",
      confirmed: true,
    });
    expect((await launched.settled).status).toBe("completed");
    expect(workflows.listPendingApprovals()).toHaveLength(0);

    // 4. Bridge permission approval carries hostSessionId as parentSessionId and cancels cleanly when task cancels
    const bTask = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "perm-worker",
      prompt: "run something",
      cwd: home,
      caller: "agy:host-conv-99",
    });
    const permAc = new AbortController();
    const permPromise = daemon.bridge.routePermissionRequest(
      bTask.taskId,
      {
        requestId: "r1",
        sessionId: bTask.sessionId,
        title: "Run shell command",
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      permAc.signal,
    );
    const pendingInts = daemon.interactions.list({
      scope: `bridge:${bTask.taskId}`,
      status: "pending",
    });
    expect(pendingInts).toHaveLength(1);
    expect(pendingInts[0]?.parentSessionId).toBe("host-conv-99");

    await daemon.bridge.cancel(bTask.taskId, "agy:host-conv-99");
    const permOutcome = await permPromise;
    expect(permOutcome.outcome).toBe("cancelled");
    expect(
      daemon.interactions.list({ scope: `bridge:${bTask.taskId}`, status: "pending" }),
    ).toHaveLength(0);
  });
});
