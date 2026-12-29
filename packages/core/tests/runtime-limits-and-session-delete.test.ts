import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
  DSH_MAX_TIMER_DELAY_MS,
  type AdapterCapabilities,
  type HarnessAdapter,
  type ModelTarget,
  type RuntimeDriver,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import {
  PlexusDaemon,
  createDshRuntimeProviderPatch,
  resolveDshStreamIdleTimeoutMs,
  resolveExecutableCommand,
  resolvePlexusPaths,
} from "../src/index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createControlledMockAdapter(harnessId = "mock-harness") {
  const gates = new Map<string, { resolve: (text: string) => void }>();
  const startedOrder: string[] = [];
  const cancelledSessions: string[] = [];
  const sessions = new Map<string, SessionRecord>();
  let holdTurns = false;

  const runtime: RuntimeDriver = {
    harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: () => true,
    spawnSession: async (input: SpawnSessionInput) => {
      const now = Date.now();
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: `native_${input.sessionId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(input.sessionId, rec);
      return rec;
    },
    sendTurn: async (input: SendTurnInput): Promise<TurnOutcome> => {
      startedOrder.push(input.sessionId);
      if (!holdTurns) {
        return { status: "completed", text: `ok:${input.prompt}` };
      }
      return new Promise<TurnOutcome>((resolveTurn) => {
        const onAbort = () => {
          gates.delete(input.sessionId);
          resolveTurn({ status: "cancelled", text: "" });
        };
        input.signal?.addEventListener("abort", onAbort, { once: true });
        gates.set(input.sessionId, {
          resolve: (text: string) => {
            input.signal?.removeEventListener("abort", onAbort);
            gates.delete(input.sessionId);
            resolveTurn({ status: "completed", text });
          },
        });
      });
    },
    cancelSession: async (sessionId: string) => {
      cancelledSessions.push(sessionId);
      const rec = sessions.get(sessionId);
      if (rec) sessions.set(sessionId, { ...rec, status: "cancelled", updatedAt: Date.now() });
    },
    getSessionStatus: async (sessionId: string) => sessions.get(sessionId),
  };

  const adapter: HarnessAdapter = {
    runtime,
    capabilities: async (): Promise<AdapterCapabilities> => ({
      harnessId,
      displayName: "Mock Harness",
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [`${harnessId}/`],
    }),
  };

  return {
    adapter,
    startedOrder,
    cancelledSessions,
    gates,
    setHoldTurns: (v: boolean) => {
      holdTurns = v;
    },
    releaseTurn: (sessionId: string, text = "done") => {
      gates.get(sessionId)?.resolve(text);
    },
  };
}

async function createTestDaemon() {
  const dir = mkdtempSync(join(tmpdir(), "plexus-limits-del-"));
  tempDirs.push(dir);
  const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: dir } });
  const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
  const info = await daemon.start();
  cleanups.push(() => daemon.stop());
  return { dir, paths, daemon, url: info.url, token: info.token };
}

describe("Bridge concurrency limits, Gateway/DSH timeout SSOT, Windows CLI discovery & session deletion", () => {
  it("defaults bridge concurrency to 65535, supports >8 concurrent spawns without 429, queues excess active slots FIFO, and hot-reloads via API", async () => {
    const { dir, daemon, token } = await createTestDaemon();
    const mock = createControlledMockAdapter("mock-bridge");
    daemon.registerAdapter(mock.adapter, "mock-bridge");

    const getRes = await fetch(`${daemon.url}/api/settings/bridge`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as {
      bridge: { maxConcurrentPerCaller: number; maxActivePerCaller: number };
    };
    expect(initial.bridge.maxConcurrentPerCaller).toBe(DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER);
    expect(initial.bridge.maxConcurrentPerCaller).toBe(65535);
    expect(initial.bridge.maxActivePerCaller).toBe(0);

    // Spawn 12 concurrent tasks under default limits (must NOT hit legacy 8-task 429 wall).
    mock.setHoldTurns(true);
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        daemon.bridge.spawn({
          harnessId: "mock-bridge",
          prompt: `burst-${idx}`,
          cwd: dir,
          caller: "user",
        }),
      ),
    );
    expect(burst).toHaveLength(12);
    const gateDeadline = Date.now() + 4_000;
    while (Date.now() < gateDeadline && mock.gates.size < 12) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(mock.gates.size).toBe(12);
    for (const t of burst) {
      mock.releaseTurn(t.sessionId, `done-${t.taskId}`);
    }
    const deadline1 = Date.now() + 4_000;
    while (
      Date.now() < deadline1 &&
      burst.some((t) => daemon.bridge.resolveTask(t.taskId)?.status !== "idle")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(burst.every((t) => daemon.bridge.resolveTask(t.taskId)?.status === "idle")).toBe(true);

    // Bridged subagents cannot mutate bridge or gateway settings.
    const forbiddenRes = await fetch(`${daemon.url}/api/settings/bridge`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Plexus-Caller": "task:bt_sub_1",
      },
      body: JSON.stringify({ maxConcurrentPerCaller: 99, maxActivePerCaller: 0 }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Hot-reload active execution slot limit = 2, submission cap = 10 (no daemon restart).
    const putRes = await fetch(`${daemon.url}/api/settings/bridge`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ maxConcurrentPerCaller: 10, maxActivePerCaller: 2 }),
    });
    expect(putRes.status).toBe(200);

    mock.startedOrder.length = 0;
    const t1 = await daemon.bridge.spawn({ harnessId: "mock-bridge", prompt: "slot-1", cwd: dir });
    const t2 = await daemon.bridge.spawn({ harnessId: "mock-bridge", prompt: "slot-2", cwd: dir });
    const t3 = await daemon.bridge.spawn({ harnessId: "mock-bridge", prompt: "slot-3", cwd: dir });
    const t4 = await daemon.bridge.spawn({ harnessId: "mock-bridge", prompt: "slot-4", cwd: dir });

    const slotDeadline = Date.now() + 4_000;
    while (Date.now() < slotDeadline && mock.startedOrder.length < 2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 50));
    expect([...mock.startedOrder].sort()).toEqual([t1.sessionId, t2.sessionId].sort());
    expect(daemon.bridge.resolveTask(t3.taskId)?.status).toBe("queued");
    expect(daemon.bridge.resolveTask(t4.taskId)?.status).toBe("queued");

    // Completing t1 drains t3 FIFO automatically.
    mock.releaseTurn(t1.sessionId, "slot-1-ok");
    const deadline2 = Date.now() + 3_000;
    while (Date.now() < deadline2 && !mock.startedOrder.includes(t3.sessionId)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(mock.startedOrder).toContain(t3.sessionId);
    expect(mock.startedOrder).not.toContain(t4.sessionId);

    // Hot-raising maxActivePerCaller to 4 drains t4 immediately without waiting for t2/t3.
    const raiseRes = await fetch(`${daemon.url}/api/settings/bridge`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ maxConcurrentPerCaller: 10, maxActivePerCaller: 4 }),
    });
    expect(raiseRes.status).toBe(200);
    const deadline3 = Date.now() + 3_000;
    while (Date.now() < deadline3 && !mock.startedOrder.includes(t4.sessionId)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(mock.startedOrder).toContain(t4.sessionId);

    mock.releaseTurn(t2.sessionId, "ok");
    mock.releaseTurn(t3.sessionId, "ok");
    mock.releaseTurn(t4.sessionId, "ok");
  });

  it("shares a single unlimited-by-default timeout source across ModelGateway and DSH runtime patches, supporting long prefill delays and hot-reload", async () => {
    const { dir, daemon, token } = await createTestDaemon();

    // Default gateway timeouts are 0 (unlimited) -> DSH patch projects to MAX_TIMER_DELAY_MS (2147483647).
    const gwRes = await fetch(`${daemon.url}/api/settings/gateway`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(gwRes.status).toBe(200);
    const gwData = (await gwRes.json()) as {
      gateway: { firstByteTimeoutMs: number; streamIdleTimeoutMs: number; nonStreamTimeoutMs: number };
    };
    expect(gwData.gateway).toEqual({
      firstByteTimeoutMs: 0,
      streamIdleTimeoutMs: 0,
      nonStreamTimeoutMs: 0,
    });
    expect(resolveDshStreamIdleTimeoutMs(daemon.gateway.getEffectiveTimeouts())).toBe(
      DSH_MAX_TIMER_DELAY_MS,
    );

    const patchDefault = createDshRuntimeProviderPatch({
      harnessStateDir: join(dir, "state"),
      sessionId: "sess_dsh_unlimited",
      provider: {
        id: "ds-test",
        displayName: "DeepSeek Test",
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
        defaultModel: "deepseek-v4.1-flash",
        vision: true,
      },
      targetModelId: "deepseek-v4.1-flash",
      gatewayBaseUrl: daemon.url,
      streamIdleTimeoutMs: resolveDshStreamIdleTimeoutMs(daemon.gateway.getEffectiveTimeouts()),
    });
    cleanups.push(() => patchDefault.cleanup());
    const patchYaml = readFileSync(patchDefault.patchPath, "utf8");
    expect(patchYaml).toContain(`streamIdleTimeoutMs: ${DSH_MAX_TIMER_DELAY_MS}`);
    expect(patchYaml).not.toContain("streamIdleTimeoutMs: 90000");

    // Start a slow upstream SSE server that pauses 120ms before first byte AND 120ms mid-stream.
    const slowUpstream = createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "deep " } }],
          })}\n\n`,
        );
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_1",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { content: "thought" }, finish_reason: "stop" }],
            })}\n\ndata: [DONE]\n\n`,
          );
          res.end();
        }, 120);
      }, 120);
    });
    await new Promise<void>((r) => slowUpstream.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => slowUpstream.close(() => r())));
    const upPort = (slowUpstream.address() as AddressInfo).port;

    daemon.providers.upsert({
      id: "slow-ds",
      displayName: "Slow DS",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      defaultModel: "deepseek-v4.1-flash",
      vision: false,
    });
    const sessToken = daemon.gateway.issueSessionToken({
      sessionId: "sess_slow",
      providerId: "slow-ds",
      modelId: "deepseek-v4.1-flash",
    });

    // Under default unlimited timeout (0), slow prefill + mid-stream pause succeeds cleanly.
    const okRes = await fetch(`${daemon.url}/gateway/slow-ds/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, messages: [] }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.text();
    expect(okBody).toContain("deep ");
    expect(okBody).toContain("thought");

    // Hot-updating gateway firstByteTimeoutMs to 40ms immediately enforces TTFB cutoff without restart.
    const putGw = await fetch(`${daemon.url}/api/settings/gateway`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        firstByteTimeoutMs: 40,
        streamIdleTimeoutMs: 400_000,
        nonStreamTimeoutMs: 0,
      }),
    });
    expect(putGw.status).toBe(200);
    expect(resolveDshStreamIdleTimeoutMs(daemon.gateway.getEffectiveTimeouts())).toBe(400_000);

    const timeoutRes = await fetch(`${daemon.url}/gateway/slow-ds/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, messages: [] }),
    });
    expect(timeoutRes.status).toBe(504);
  });

  it("preserves built-in Antigravity adapter across syncConfiguredHarnesses, keeps Sidecar credentials in memory only, and distinguishes Web UI SSE from Sidecar SSE", async () => {
    const { daemon, token } = await createTestDaemon();
    const builtin = createControlledMockAdapter("antigravity");
    daemon.registerBuiltinAdapter(builtin.adapter, "antigravity");
    const registeredBuiltin = daemon.getAdapter("antigravity");

    await daemon.syncConfiguredHarnesses();
    expect(daemon.getAdapter("antigravity")).toBe(registeredBuiltin);

    // Enabling an explicit harnesses.json profile overrides the built-in adapter.
    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Custom Antigravity ACP",
      transport: "host-mcp-pull",
      command: "agy",
      args: [],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();
    expect(daemon.getAdapter("antigravity")).not.toBe(registeredBuiltin);

    // Removing the custom override restores the built-in adapter automatically.
    daemon.harnesses.remove("antigravity");
    await daemon.syncConfiguredHarnesses();
    expect(daemon.getAdapter("antigravity")).toBe(registeredBuiltin);

    // Web UI SSE connection (?client=web-ui) must NOT report Antigravity Sidecar connected.
    expect(daemon.isAntigravitySidecarConnected()).toBe(false);
    const webUiAc = new AbortController();
    const webUiSse = await fetch(`${daemon.url}/events?client=web-ui`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: webUiAc.signal,
    });
    expect(webUiSse.status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    expect(daemon.activeSseClientCount).toBe(1);
    expect(daemon.isAntigravitySidecarConnected()).toBe(false);
    webUiAc.abort();

    // Sidecar pushing live context stores tokens in memory only and NEVER leaks them via GET /api/host/context.
    const postCtx = await fetch(`${daemon.url}/api/host/context`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harnessId: "antigravity",
        conversationId: "conv-live-1",
        projectId: "proj-1",
        cwd: ".",
        sidecarUrl: "http://127.0.0.1:43210",
        sidecarToken: "secret-sidecar-tok",
        lsAddress: "127.0.0.1:49999",
        csrfToken: "secret-csrf-tok",
        agentApiExe: "C:\\Tools\\language_server.exe",
      }),
    });
    expect(postCtx.status).toBe(200);
    const postJson = await postCtx.text();
    expect(postJson).not.toContain("secret-sidecar-tok");
    expect(postJson).not.toContain("secret-csrf-tok");

    const getCtx = await fetch(`${daemon.url}/api/host/context`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const getText = await getCtx.text();
    expect(getText).not.toContain("secret-sidecar-tok");
    expect(getText).not.toContain("secret-csrf-tok");

    expect(daemon.getAntigravityRuntimeContext()?.sidecarUrl).toBe("http://127.0.0.1:43210");
    expect(daemon.getAntigravityRuntimeContext()?.csrfToken).toBe("secret-csrf-tok");
    expect(daemon.isAntigravitySidecarConnected()).toBe(true);
  });

  it("auto-discovers Windows Store OpenAI.Codex (highest version), %APPDATA%\\npm shims, and %LOCALAPPDATA%\\agy\\bin off PATH", () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-win-cli-"));
    tempDirs.push(root);

    const winApps = join(root, "WindowsApps");
    const olderCodex = join(winApps, "OpenAI.Codex_25.1000.1.0_x64__abc", "app", "resources");
    const newerCodex = join(winApps, "OpenAI.Codex_26.1212.4238.0_x64__abc", "app", "resources");
    mkdirSync(olderCodex, { recursive: true });
    mkdirSync(newerCodex, { recursive: true });
    writeFileSync(join(olderCodex, "codex.exe"), "old");
    writeFileSync(join(newerCodex, "codex.exe"), "new");

    const appData = join(root, "Roaming");
    const npmDir = join(appData, "npm");
    mkdirSync(npmDir, { recursive: true });
    writeFileSync(join(npmDir, "claude.cmd"), "@echo off\n");

    const localAppData = join(root, "Local");
    const agyDir = join(localAppData, "agy", "bin");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, "agy.exe"), "agy");

    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: "",
      PATHEXT: ".EXE;.CMD;.BAT",
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      USERPROFILE: root,
      PLEXUS_WINDOWS_APPS_DIR: winApps,
    };

    expect(resolveExecutableCommand("codex", fakeEnv, "win32")?.toLowerCase()).toBe(
      join(newerCodex, "codex.exe").toLowerCase(),
    );
    expect(resolveExecutableCommand("claude", fakeEnv, "win32")?.toLowerCase()).toBe(
      join(npmDir, "claude.cmd").toLowerCase(),
    );
    expect(resolveExecutableCommand("agy", fakeEnv, "win32")?.toLowerCase()).toBe(
      join(agyDir, "agy.exe").toLowerCase(),
    );
  });

  it("deletes sessions via DELETE /api/sessions/:id, cleans Plexus-owned artifacts & attachments, preserves user native sessions, and emits session.deleted", async () => {
    const { dir, paths, daemon, token } = await createTestDaemon();
    const mock = createControlledMockAdapter("dsh");
    daemon.registerAdapter(mock.adapter, "dsh");

    const receivedDeleted: string[] = [];
    const unsub = daemon.bus.subscribe((env) => {
      if (env.type === "session.deleted" && typeof env.payload.sessionId === "string") {
        receivedDeleted.push(env.payload.sessionId);
      }
    });
    cleanups.push(unsub);

    const modelTarget: ModelTarget = {
      harnessId: "dsh",
      providerId: "dsh",
      modelId: "deepseek-v4.1-flash",
    };

    // 1. Plexus-owned session with isolated native session file + staged attachment.
    const ownedNativeId = "owned_session_123456";
    const isolatedSessionsDir = join(paths.harnessStateDir, "dsh", "sessions");
    mkdirSync(isolatedSessionsDir, { recursive: true });
    const ownedFile = join(isolatedSessionsDir, `${ownedNativeId}.json`);
    writeFileSync(ownedFile, "{}");

    const stagedDir = join(paths.sessionAttachmentsDir, "sess_owned_1", "msg1");
    mkdirSync(stagedDir, { recursive: true });
    const stagedFile = join(stagedDir, "note.txt");
    writeFileSync(stagedFile, "temp");

    daemon.sessions.upsert(
      {
        sessionId: "sess_owned_1",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget,
        nativeSessionId: ownedNativeId,
        cwd: dir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: "session:sess_owned_1", metadata: { plexusOwnedNativeSession: true } },
    );
    daemon.transcripts.append({
      sessionId: "sess_owned_1",
      turnIndex: 1,
      timestamp: Date.now(),
      kind: "user_message",
      text: "hello",
    });

    const delOwned = await fetch(`${daemon.url}/api/sessions/sess_owned_1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delOwned.status).toBe(200);
    expect(await delOwned.json()).toEqual({
      ok: true,
      deleted: true,
      sessionId: "sess_owned_1",
    });
    expect(daemon.sessions.get("sess_owned_1")).toBeUndefined();
    expect(daemon.transcripts.list("sess_owned_1")).toEqual([]);
    expect(existsSync(ownedFile)).toBe(false);
    expect(existsSync(stagedFile)).toBe(false);
    expect(mock.cancelledSessions).toContain("sess_owned_1");
    expect(receivedDeleted).toContain("sess_owned_1");

    // 2. User-owned native Group mirror session MUST NOT delete native harness files.
    const userNativeId = "user_native_987654";
    const userNativeFile = join(isolatedSessionsDir, `${userNativeId}.json`);
    writeFileSync(userNativeFile, '{"keep":true}');
    daemon.sessions.upsert(
      {
        sessionId: "grp_room1_dsh-1",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget,
        nativeSessionId: userNativeId,
        cwd: dir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "group", scopeId: "group:room1", metadata: { plexusOwnedNativeSession: false } },
    );

    const delGroupMirror = await fetch(`${daemon.url}/api/sessions/grp_room1_dsh-1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delGroupMirror.status).toBe(200);
    expect(daemon.sessions.get("grp_room1_dsh-1")).toBeUndefined();
    expect(existsSync(userNativeFile)).toBe(true);

    // 3. Deleting an unknown session returns 404 cleanly.
    const delMissing = await fetch(`${daemon.url}/api/sessions/does_not_exist`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delMissing.status).toBe(404);
  });
});
