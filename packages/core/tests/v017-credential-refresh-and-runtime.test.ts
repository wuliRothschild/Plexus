import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { resolveHostHarnessConfigRoot, assertIsolatedOverlayTargetSafe, resolveHarnessSessionIsolation, syncOverlayFileIfChanged } from "../src/runtime/harness-session-isolation.js";
import { discoverNativeHarnessSessionsDetailed } from "../src/runtime/native-session-discovery.js";
import { AcpHarnessAdapter } from "../src/runtime/acp-driver.js";
import { ClaudeStreamJsonHarnessAdapter } from "../src/runtime/claude-stream-json-driver.js";
import { CodexAppServerHarnessAdapter } from "../src/runtime/codex-app-server-driver.js";
import { cleanupPlexusOwnedNativeSessionArtifacts } from "../src/runtime/model-switch-service.js";
import {
  ProcessExitUnconfirmedError,
  terminateIsolatedProcessTree,
} from "../src/runtime/process-isolation.js";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/server.js";
import { GroupService } from "../src/modes/group/group-service.js";
import { KanbanService } from "../src/modes/kanban/kanban-service.js";
import { WorkflowRunService } from "../src/modes/workflow/run-service.js";
import { PlexusDatabase } from "../src/storage/database.js";
import { runV017Migrations } from "../src/storage/migrations-v017.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTestDaemon(root: string): PlexusDaemon {
  const daemon = new PlexusDaemon({
    paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
    port: 0,
    enableLock: false,
  });
  daemons.push(daemon);
  return daemon;
}

function makeMockAdapter(opts: {
  harnessId: string;
  models?: string[];
  supportsResume?: boolean;
  supportsTerminate?: boolean;
  supportsSteer?: boolean;
  steerResult?: boolean;
  supportsRetryLastTurn?: boolean;
  statelessRuntime?: boolean;
  onSpawn?: (input: Parameters<HarnessAdapter["runtime"]["spawnSession"]>[0]) => Promise<SessionRecord>;
  onResume?: (
    input: Parameters<NonNullable<HarnessAdapter["runtime"]["resumeSession"]>>[0],
  ) => Promise<SessionRecord>;
  onSendTurn: (
    input: SendTurnInput,
    onEvent?: Parameters<HarnessAdapter["runtime"]["sendTurn"]>[1],
  ) => Promise<TurnOutcome>;
  onRetryLastTurn?: (
    input: SendTurnInput,
    onEvent?: Parameters<HarnessAdapter["runtime"]["sendTurn"]>[1],
  ) => Promise<TurnOutcome>;
  onTerminate?: (sessionId: string) => Promise<void>;
}): {
  adapter: HarnessAdapter;
  liveSessions: Map<string, SessionRecord>;
  terminateCalls: string[];
  spawnCalls: Array<{ sessionId: string; modelId: string }>;
  resumeCalls: Array<{ sessionId: string; nativeSessionId: string }>;
  retryLastTurnCalls: SendTurnInput[];
  sendTurnCalls: SendTurnInput[];
} {
  const liveSessions = new Map<string, SessionRecord>();
  const terminateCalls: string[] = [];
  const spawnCalls: Array<{ sessionId: string; modelId: string }> = [];
  const resumeCalls: Array<{ sessionId: string; nativeSessionId: string }> = [];
  const retryLastTurnCalls: SendTurnInput[] = [];
  const sendTurnCalls: SendTurnInput[] = [];
  let seq = 0;

  const ownsModel = (t: ModelTarget) =>
    t.harnessId === opts.harnessId || t.providerId === opts.harnessId;

  const adapter: HarnessAdapter = {
    capabilities: async () => ({
      harnessId: opts.harnessId,
      displayName: opts.harnessId,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [opts.harnessId],
      ...(opts.statelessRuntime ? { statelessRuntime: true } : {}),
    }),
    staticDescriptor: () => ({
      harnessId: opts.harnessId,
      displayName: opts.harnessId,
      enabled: true,
      ownedModelPrefixes: [opts.harnessId],
      ownsModel,
    }),
    runtime: {
      harnessId: opts.harnessId,
      tier: "L1",
      isAvailable: async () => true,
      ownsModel,
      spawnSession: async (input) => {
        spawnCalls.push({ sessionId: input.sessionId, modelId: input.modelTarget.modelId });
        const rec: SessionRecord = opts.onSpawn
          ? await opts.onSpawn(input)
          : {
              sessionId: input.sessionId,
              nativeSessionId: `nat_${opts.harnessId}_${++seq}`,
              harnessId: opts.harnessId,
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
              ...(input.role ? { role: input.role } : {}),
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
        liveSessions.set(rec.sessionId, rec);
        return rec;
      },
      ...(opts.supportsResume !== false
        ? {
            resumeSession: async (input) => {
              resumeCalls.push({
                sessionId: input.sessionId,
                nativeSessionId: input.nativeSessionId,
              });
              const rec: SessionRecord = opts.onResume
                ? await opts.onResume(input)
                : {
                    sessionId: input.sessionId,
                    nativeSessionId: input.nativeSessionId,
                    harnessId: opts.harnessId,
                    runtimeTier: "L1",
                    modelTarget: input.modelTarget ?? {
                      harnessId: opts.harnessId,
                      providerId: opts.harnessId,
                      modelId: "m1",
                    },
                    cwd: input.cwd,
                    workspaceMode: "inherit",
                    status: "idle",
                    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
                    ...(input.role ? { role: input.role } : {}),
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                  };
              liveSessions.set(rec.sessionId, rec);
              return rec;
            },
          }
        : {}),
      sendTurn: async (input, onEvent) => {
        sendTurnCalls.push(input);
        return await opts.onSendTurn(input, onEvent);
      },
      ...(opts.supportsRetryLastTurn
        ? {
            retryLastTurn: async (input, onEvent) => {
              retryLastTurnCalls.push(input);
              if (opts.onRetryLastTurn) return await opts.onRetryLastTurn(input, onEvent);
              return await opts.onSendTurn(input, onEvent);
            },
          }
        : {}),
      ...(opts.supportsSteer
        ? {
            steerTurn: async () => opts.steerResult ?? true,
          }
        : {}),
      cancelSession: async (sessionId) => {
        const rec = liveSessions.get(sessionId);
        if (rec) liveSessions.set(sessionId, { ...rec, status: "cancelled" });
      },
      ...(opts.supportsTerminate !== false
        ? {
            terminateSession: async (sessionId) => {
              terminateCalls.push(sessionId);
              if (opts.onTerminate) await opts.onTerminate(sessionId);
              liveSessions.delete(sessionId);
            },
          }
        : {}),
      getSessionStatus: async (sessionId) => liveSessions.get(sessionId),
    },
  };

  return {
    adapter,
    liveSessions,
    terminateCalls,
    spawnCalls,
    resumeCalls,
    retryLastTurnCalls,
    sendTurnCalls,
  };
}

describe("v0.1.7 Task 3.1 & 3.2: Credential Refresh, Runtime Instance Fencing, Handoff CAS & Switch", () => {
  it("resolves host config roots (Hermes %LOCALAPPDATA%, custom CODEX_HOME, self-alias guard), syncs byte-exact credentials, and blocks directory junctions on copy & prune", () => {
    const root = makeTempDir("plexus-v017-iso-");
    const fakeHome = join(root, "home");
    const winHermesDir = join(fakeHome, "AppData", "Local", "hermes");
    const customHermesHome = join(root, "custom-hermes");
    const customCodexHome = join(root, "custom-codex");
    const harnessStateDir = join(root, "plexus-home", "harness-state");
    mkdirSync(winHermesDir, { recursive: true });
    mkdirSync(customHermesHome, { recursive: true });
    mkdirSync(customCodexHome, { recursive: true });
    mkdirSync(harnessStateDir, { recursive: true });
    writeFileSync(join(customCodexHome, "auth.json"), JSON.stringify({ token: "tok_v1" }), "utf8");
    writeFileSync(join(winHermesDir, ".env"), "OPENAI_API_KEY=sk-1\n", "utf8");

    expect(
      resolveHostHarnessConfigRoot("hermes", fakeHome, {}, "win32"),
    ).toBe(winHermesDir);
    expect(
      resolveHostHarnessConfigRoot("hermes", fakeHome, { HERMES_HOME: customHermesHome }, "win32"),
    ).toBe(customHermesHome);
    expect(
      resolveHostHarnessConfigRoot(
        "codex",
        fakeHome,
        { CODEX_HOME: customCodexHome },
        process.platform,
      ),
    ).toBe(customCodexHome);
    // Self-alias guard: when CODEX_HOME points inside harnessStateDir, fall back to user home.
    expect(
      resolveHostHarnessConfigRoot(
        "codex",
        fakeHome,
        { CODEX_HOME: join(harnessStateDir, "codex") },
        process.platform,
        harnessStateDir,
      ),
    ).toBe(join(fakeHome, ".codex"));

    // Byte-exact sync detects same-second/same-size credential rotation without 1s mtime fuzz.
    const codexProfile: HarnessProfile = {
      id: "codex",
      displayName: "Codex",
      transport: "codex-app-server",
      command: "codex",
      args: ["app-server"],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    };
    const iso1 = resolveHarnessSessionIsolation({
      profile: codexProfile,
      harnessStateDir,
      permissionPolicy: "auto-edit",
      baseEnv: { USERPROFILE: fakeHome, HOME: fakeHome, CODEX_HOME: customCodexHome },
    });
    const isolatedAuth = join(iso1.envOverrides.CODEX_HOME!, "auth.json");
    expect(readFileSync(isolatedAuth, "utf8")).toContain("tok_v1");

    // Rotate token with exact same byte length & immediate write -> MUST sync!
    writeFileSync(join(customCodexHome, "auth.json"), JSON.stringify({ token: "tok_v2" }), "utf8");
    expect(syncOverlayFileIfChanged(join(customCodexHome, "auth.json"), isolatedAuth)).toBe(true);
    expect(readFileSync(isolatedAuth, "utf8")).toContain("tok_v2");

    // Directory-junction / symlink safety: target escaping harnessStateDir is rejected!
    const outsideVictim = join(root, "outside-victim");
    mkdirSync(outsideVictim, { recursive: true });
    writeFileSync(join(outsideVictim, "secret.txt"), "keep-me", "utf8");
    const evilLink = join(harnessStateDir, "evil-escape");
    let linkCreated = false;
    try {
      symlinkSync(outsideVictim, evilLink, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      expect(() =>
        assertIsolatedOverlayTargetSafe({
          harnessStateRoot: harnessStateDir,
          targetRoot: evilLink,
          protectedSourceDirs: [customCodexHome],
          targetPath: join(evilLink, "secret.txt"),
        }),
      ).toThrow(/symlink|junction|escapes/i);
      expect(readFileSync(join(outsideVictim, "secret.txt"), "utf8")).toBe("keep-me");
    }

    // Strict isolated-only artifact cleanup refuses user-home deletions and skips symlinks.
    const userHomeDotDir = join(fakeHome, ".codex", "sessions");
    mkdirSync(userHomeDotDir, { recursive: true });
    const userNativeFile = join(userHomeDotDir, "nat_strict_12345678.jsonl");
    writeFileSync(userNativeFile, "{}\n", "utf8");
    const isoSessDir = join(harnessStateDir, "codex", "sessions");
    mkdirSync(isoSessDir, { recursive: true });
    const isoNativeFile = join(isoSessDir, "nat_strict_12345678.jsonl");
    writeFileSync(isoNativeFile, "{}\n", "utf8");

    const removed = cleanupPlexusOwnedNativeSessionArtifacts({
      harnessId: "codex",
      nativeSessionId: "nat_strict_12345678",
      plexusOwnedNativeSession: true,
      harnessStateDir,
      userHomeDir: fakeHome,
      strictIsolatedOnly: true,
    });
    expect(removed).toContain(isoNativeFile);
    expect(existsSync(isoNativeFile)).toBe(false);
    expect(existsSync(userNativeFile)).toBe(true);
  });

  it("persists awaitingFullPromptDelivery across DB reopen, preserves late Claude N1 on system.init, and protects G2 interactions against late G1 SIGKILL close", async () => {
    const root = makeTempDir("plexus-v017-claude-");
    const daemon = createTestDaemon(root);
    const conn = await daemon.start();

    // 1) awaitingFullPromptDelivery strict schema round-trip + clear
    const sid0 = "sess_schema_rt";
    daemon.sessions.upsert(
      {
        sessionId: sid0,
        harnessId: "claude-code",
        runtimeTier: "L1",
        modelTarget: { harnessId: "claude-code", providerId: "claude-code", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sid0}` },
    );
    daemon.transcripts.append(
      {
        sessionId: sid0,
        turnIndex: 0,
        timestamp: Date.now(),
        kind: "user_message",
        text: "original full task",
      },
      { scopeId: `session:${sid0}` },
    );
    expect(daemon.transcripts.setUserMessageAwaitingFullPromptDelivery(sid0, 0, true)).toBe(true);
    const retried1 = daemon.transcripts.prepareRetryTurn(sid0, {
      scopeId: `session:${sid0}`,
      matchPredicate: () => true,
    });
    expect(retried1?.awaitingFullPromptDelivery).toBe(true);
    expect(daemon.transcripts.setUserMessageAwaitingFullPromptDelivery(sid0, 0, false)).toBe(true);
    const retried2 = daemon.transcripts.prepareRetryTurn(sid0, {
      scopeId: `session:${sid0}`,
      matchPredicate: () => true,
    });
    expect(retried2?.awaitingFullPromptDelivery).toBe(false);

    // 2) Fake Claude stream-json child emitting system.init with late session_id then usage_limit,
    // verifying immediate nativeSessionId persistence -> --resume N1 on next call, and G1 close fencing.
    const fakeClaudeScript = join(root, "fake-claude.mjs");
    const argsLog = join(root, "claude-args.log");
    writeFileSync(
      fakeClaudeScript,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const rl = createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    turn += 1;
    const isResume = process.argv.includes("--resume");
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: isResume ? "claude_nat_001" : "claude_nat_001" }) + "\\n");
    if (!isResume) {
      process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "429 rate limit exceeded: quota reached" }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "RESUMED_OK" }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    const claudeProfile: HarnessProfile = {
      id: "claude-test",
      displayName: "Claude Test",
      transport: "claude-stream-json",
      command: process.execPath,
      args: [fakeClaudeScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };
    let wrappedClaude: HarnessAdapter | undefined;
    const hooks = daemon.createRuntimeLifecycleHooks(() => wrappedClaude);
    const rawClaude = new ClaudeStreamJsonHarnessAdapter({
      profile: claudeProfile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      ...hooks,
    });
    wrappedClaude = daemon.registerAdapter(rawClaude, "claude-test");

    const sidC = "sess_claude_late_n1";
    daemon.sessions.upsert(
      {
        sessionId: sidC,
        harnessId: "claude-test",
        runtimeTier: "L1",
        modelTarget: { harnessId: "claude-test", providerId: "claude-test", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sidC}`, metadata: { plexusOwnedNativeSession: true } },
    );

    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };
    const r1 = await fetch(`${conn.url}/api/sessions/${sidC}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "do claude work" }),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { outcome: TurnOutcome };
    expect(j1.outcome.status).toBe("failed");
    // Late N1 from system.init MUST already be persisted in plexus_sessions even though turn failed & tore down!
    expect(daemon.sessions.get(sidC)?.nativeSessionId).toBe("claude_nat_001");
    const g1InstanceId = daemon.getSessionRuntimeInstanceId(sidC);
    expect(g1InstanceId).toBeUndefined(); // Torn down after usage_limit!

    // Retry turn -> MUST pass `--resume claude_nat_001` AND full prompt (not compact retry)!
    const r2 = await fetch(`${conn.url}/api/sessions/${sidC}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "do claude work" }),
    });
    expect(r2.status).toBe(200);
    const j2 = (await r2.json()) as { outcome: TurnOutcome };
    expect(j2.outcome.status).toBe("completed");
    expect(j2.outcome.text).toContain("RESUMED_OK");
    const loggedArgs = readFileSync(argsLog, "utf8").trim().split("\n");
    expect(loggedArgs.length).toBe(2);
    expect(JSON.parse(loggedArgs[1]!)).toContain("--resume");
    expect(JSON.parse(loggedArgs[1]!)).toContain("claude_nat_001");

    // 3) G1 late-close fencing: G2 is pinned and raises an interaction; firing onSessionClosed(sidC, "rt_stale_G1")
    // MUST preserve G2's pin and G2's pending interaction!
    const g2InstanceId = daemon.getSessionRuntimeInstanceId(sidC);
    expect(g2InstanceId).toBeTruthy();
    const inter = daemon.interactions.raise({
      scope: `session:${sidC}`,
      sourceKind: "acp_permission",
      sessionId: sidC,
      title: "G2 permission",
      prompt: "Allow edit?",
    });
    hooks.onSessionClosed?.(sidC, "rt_stale_G1_from_sigkill");
    expect(daemon.getSessionRuntimeInstanceId(sidC)).toBe(g2InstanceId);
    expect(daemon.interactions.get(inter.record.interactionId)?.status).toBe("pending");
    daemon.interactions.cancelBySession(sidC);
  });

  it("fences ACP transparent rebuild G1 -> G2 (empty table) -> G3/N3 (ok) and G1 -> G2 (empty) -> all fail through real Daemon proxy", async () => {
    const root = makeTempDir("plexus-v017-acp-");
    const daemon = createTestDaemon(root);
    const conn = await daemon.start();

    const stateFile = join(root, "acp-state.json");
    writeFileSync(stateFile, JSON.stringify({ spawnCount: 0, scenario: "g3_ok" }), "utf8");

    const fakeAcpScript = join(root, "fake-acp.mjs");
    writeFileSync(
      fakeAcpScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.spawnCount += 1;
const myIdx = st.spawnCount;
writeFileSync(stateFile, JSON.stringify(st), "utf8");

const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
    return;
  }
  if (req.method === "session/new") {
    const isEmpty = (st.scenario === "g3_ok" && myIdx === 2) || (st.scenario === "all_fail" && myIdx >= 2);
    const configOptions = isEmpty
      ? [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "", options: [] }]
      : [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }];
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "N" + myIdx, configOptions } });
    return;
  }
  if (req.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions: [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] } });
    return;
  }
  if (req.method === "session/prompt") {
    if (myIdx === 1) {
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn", text: "Failed to construct executor: plan model not specified" } });
    } else {
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn", text: "REBUILT_SUCCESS_" + myIdx } });
    }
    return;
  }
});
`,
      "utf8",
    );

    const profile: HarnessProfile = {
      id: "agy-acp-test",
      displayName: "AGY ACP Test",
      transport: "acp-stdio",
      command: process.execPath,
      args: [fakeAcpScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };

    const events: string[] = [];
    let wrappedAcp: HarnessAdapter | undefined;
    const baseHooks = daemon.createRuntimeLifecycleHooks(() => wrappedAcp);
    const acpAdapter = new AcpHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      coldStartRetryDelaysMs: [10, 10],
      onRuntimeInstanceBound: (sid, rtId) => {
        events.push(`bound:${sid}:${rtId}`);
        return baseHooks.onRuntimeInstanceBound!(sid, rtId);
      },
      onRuntimeInstanceReplaced: (sid, prevId, nextId) => {
        events.push(`replaced:${sid}:${prevId}->${nextId}`);
        return baseHooks.onRuntimeInstanceReplaced!(sid, prevId, nextId);
      },
      onNativeSessionIdBound: (sid, nid, rtId) => {
        events.push(`native:${sid}:${nid}:${rtId}`);
        baseHooks.onNativeSessionIdBound!(sid, nid, rtId);
      },
      onSessionClosed: (sid, rtId) => {
        events.push(`closed:${sid}:${rtId}`);
        baseHooks.onSessionClosed!(sid, rtId);
      },
    });
    wrappedAcp = daemon.registerAdapter(acpAdapter, "agy-acp-test");

    // Case 1: G1 -> G2 (empty table, NEVER bound/replaced/persisted!) -> G3/N3 (ok)
    const sid1 = "sess_acp_g3";
    daemon.sessions.upsert(
      {
        sessionId: sid1,
        harnessId: "agy-acp-test",
        runtimeTier: "L1",
        modelTarget: { harnessId: "agy-acp-test", providerId: "agy-acp-test", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sid1}`, metadata: { plexusOwnedNativeSession: true } },
    );

    await wrappedAcp.runtime.spawnSession({
      sessionId: sid1,
      cwd: root,
      modelTarget: { harnessId: "agy-acp-test", providerId: "agy-acp-test", modelId: "m1" },
    });
    const rtG1 = daemon.getSessionRuntimeInstanceId(sid1)!;
    expect(daemon.sessions.get(sid1)?.nativeSessionId).toBe("N1");

    const out1 = await wrappedAcp.runtime.sendTurn({ sessionId: sid1, prompt: "hello" });
    expect(out1.status).toBe("completed");
    expect(out1.text).toBe("REBUILT_SUCCESS_3");
    const rtG3 = daemon.getSessionRuntimeInstanceId(sid1)!;
    expect(rtG3).toBeTruthy();
    expect(rtG3).not.toBe(rtG1);
    expect(daemon.sessions.get(sid1)?.nativeSessionId).toBe("N3");
    // N2 must NEVER have been persisted or bound, and `bound` must ONLY have fired once (for G1),
    // while `replaced` fired strictly once (G1 -> G3)!
    expect(events.filter((e) => e.startsWith(`bound:${sid1}:`)).length).toBe(1);
    expect(events.filter((e) => e.startsWith(`replaced:${sid1}:${rtG1}->${rtG3}`)).length).toBe(1);
    expect(events.some((e) => e.includes(":N2:"))).toBe(false);

    // Case 2: G1 -> G2 (empty) -> all fail -> emits onSessionClosed once for G1, zero leaked pin!
    writeFileSync(stateFile, JSON.stringify({ spawnCount: 0, scenario: "all_fail" }), "utf8");
    const sid2 = "sess_acp_fail";
    daemon.sessions.upsert(
      {
        sessionId: sid2,
        harnessId: "agy-acp-test",
        runtimeTier: "L1",
        modelTarget: { harnessId: "agy-acp-test", providerId: "agy-acp-test", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sid2}`, metadata: { plexusOwnedNativeSession: true } },
    );
    await wrappedAcp.runtime.spawnSession({
      sessionId: sid2,
      cwd: root,
      modelTarget: { harnessId: "agy-acp-test", providerId: "agy-acp-test", modelId: "m1" },
    });
    const rt2G1 = daemon.getSessionRuntimeInstanceId(sid2)!;
    const out2 = await wrappedAcp.runtime.sendTurn({ sessionId: sid2, prompt: "hello" });
    expect(out2.status).toBe("failed");
    expect(daemon.getSessionRuntimeInstanceId(sid2)).toBeUndefined();
    expect(events.filter((e) => e === `closed:${sid2}:${rt2G1}`).length).toBe(1);
  });

  it("enforces Standalone deferred handoff CAS across /duplicate auth retry (with & without resume), legacy backfill, stale upsert preservation, concurrent same-digest generations, steer fallback, taint & Kanban", async () => {
    const root = makeTempDir("plexus-v017-standalone-");
    const daemon = createTestDaemon(root);

    let failNextAuth = true;
    const receivedPrompts: string[] = [];
    const mockResumable = makeMockAdapter({
      harnessId: "mock-res",
      supportsResume: true,
      supportsRetryLastTurn: true,
      supportsSteer: true,
      steerResult: false,
      onSendTurn: async (input) => {
        receivedPrompts.push(input.prompt);
        if (failNextAuth) {
          failNextAuth = false;
          return { status: "failed", text: "", error: "401 Unauthorized: token expired", errorClass: "auth" };
        }
        return { status: "completed", text: `OK:${input.prompt.slice(0, 40)}` };
      },
    });
    let failNoResAuth = true;
    const noResPrompts: string[] = [];
    const mockNoResume = makeMockAdapter({
      harnessId: "mock-nores",
      supportsResume: false,
      onSendTurn: async (input) => {
        noResPrompts.push(input.prompt);
        if (failNoResAuth) {
          failNoResAuth = false;
          return { status: "failed", text: "", error: "401 Unauthorized", errorClass: "auth" };
        }
        return { status: "completed", text: "NORES_OK" };
      },
    });
    const mockUntearable = makeMockAdapter({
      harnessId: "mock-unt",
      supportsTerminate: false,
      onSendTurn: async () => ({
        status: "failed",
        text: "",
        error: "429 quota exceeded",
        errorClass: "usage_limit",
      }),
    });

    daemon.registerAdapter(mockResumable.adapter, "mock-res");
    daemon.registerAdapter(mockNoResume.adapter, "mock-nores");
    daemon.registerAdapter(mockUntearable.adapter, "mock-unt");
    const kanban = new KanbanService(daemon);
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // 1) Duplicate with resumeSession(N1): turn-1 zero-output auth -> retry preserves HISTORY_P1 & skips retryLastTurn
    const srcId = "sess_dup_src";
    daemon.sessions.upsert(
      {
        sessionId: srcId,
        harnessId: "mock-res",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-res", providerId: "mock-res", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${srcId}`, metadata: { plexusOwnedNativeSession: true } },
    );
    daemon.transcripts.append(
      { sessionId: srcId, turnIndex: 0, timestamp: Date.now(), kind: "user_message", text: "HISTORY_P1_MARKER" },
      { scopeId: `session:${srcId}` },
    );
    daemon.transcripts.append(
      { sessionId: srcId, turnIndex: 0, timestamp: Date.now(), kind: "text", text: "HISTORY_A1_ANSWER" },
      { scopeId: `session:${srcId}` },
    );

    const dupRes = await fetch(`${conn.url}/api/sessions/${srcId}/duplicate`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ includeTranscript: true }),
    });
    expect(dupRes.status).toBe(201);
    const dupId = ((await dupRes.json()) as { session: SessionRecord }).session.sessionId;
    expect(daemon.sessions.getWithMetadata(dupId)?.metadata.pendingHandoffGeneration).toBe(1);

    // Turn 1 fails with zero-output auth -> handoff preserved & process torn down
    const t1 = await fetch(`${conn.url}/api/sessions/${dupId}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "CONTINUE_AFTER_DUP" }),
    });
    expect(t1.status).toBe(200);
    expect(daemon.sessions.getWithMetadata(dupId)?.metadata.pendingHandoffContext).toContain("HISTORY_P1_MARKER");
    expect(mockResumable.terminateCalls).toContain(dupId);

    // Retry turn -> resumes N1, MUST still inject HISTORY_P1_MARKER, MUST NOT call retryLastTurn!
    const t2 = await fetch(`${conn.url}/api/sessions/${dupId}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "CONTINUE_AFTER_DUP" }),
    });
    expect(t2.status).toBe(200);
    expect(mockResumable.resumeCalls.length).toBeGreaterThanOrEqual(1);
    expect(mockResumable.retryLastTurnCalls.length).toBe(0);
    expect(receivedPrompts[1]).toContain("HISTORY_P1_MARKER");
    expect(receivedPrompts[1]).toContain("CONTINUE_AFTER_DUP");
    // Strictly cleared after completion, while retaining monotonic pendingHandoffGeneration === 1!
    const dupMetaAfter = daemon.sessions.getWithMetadata(dupId)!.metadata;
    expect(dupMetaAfter.pendingHandoffContext).toBeUndefined();
    expect(dupMetaAfter.pendingHandoffGeneration).toBe(1);

    // 2) Duplicate WITHOUT resumeSession: turn-1 auth -> retry preserves HISTORY_P1
    const srcNoRes = "sess_nores_src";
    daemon.sessions.upsert(
      {
        sessionId: srcNoRes,
        harnessId: "mock-nores",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-nores", providerId: "mock-nores", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${srcNoRes}`, metadata: { plexusOwnedNativeSession: true } },
    );
    daemon.transcripts.append(
      { sessionId: srcNoRes, turnIndex: 0, timestamp: Date.now(), kind: "user_message", text: "HISTORY_P1_NORES" },
      { scopeId: `session:${srcNoRes}` },
    );
    const dup2Res = await fetch(`${conn.url}/api/sessions/${srcNoRes}/duplicate`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ includeTranscript: true }),
    });
    const dup2Id = ((await dup2Res.json()) as { session: SessionRecord }).session.sessionId;
    await fetch(`${conn.url}/api/sessions/${dup2Id}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "SECOND_STEP" }),
    });
    expect(daemon.sessions.getWithMetadata(dup2Id)?.metadata.pendingHandoffContext).toContain("HISTORY_P1_NORES");
    await fetch(`${conn.url}/api/sessions/${dup2Id}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "SECOND_STEP" }),
    });
    expect(noResPrompts[1]).toContain("HISTORY_P1_NORES");
    expect(daemon.sessions.getWithMetadata(dup2Id)?.metadata.pendingHandoffContext).toBeUndefined();

    // 3) Stale-snapshot sessions.upsert() after setPendingHandoffAtomic(gen=6, H) preserves gen=6 & H,
    // AND two concurrent same-digest handoffs + late G1 completion cannot clear G2's handoff!
    const staleSid = "sess_stale_upsert";
    daemon.sessions.upsert(
      {
        sessionId: staleSid,
        harnessId: "mock-res",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-res", providerId: "mock-res", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${staleSid}` },
    );
    let lastHandoff!: { digest: string; generation: number };
    for (let i = 0; i < 6; i += 1) {
      lastHandoff = daemon.sessions.setPendingHandoffAtomic(staleSid, {
        context: "PROTECTED_HANDOFF_H",
      })!;
    }
    expect(lastHandoff.generation).toBe(6);
    // Stale upsert trying to overwrite/delete protected keys MUST preserve gen 6 + H verbatim!
    daemon.sessions.upsert(daemon.sessions.get(staleSid)!, {
      mode: "session",
      scopeId: `session:${staleSid}`,
      metadata: { unrelatedFlag: true },
    });
    const afterStaleUpsert = daemon.sessions.getWithMetadata(staleSid)!.metadata;
    expect(afterStaleUpsert.pendingHandoffGeneration).toBe(6);
    expect(afterStaleUpsert.pendingHandoffContext).toBe("PROTECTED_HANDOFF_H");
    // Late G1 with same digest but old generation 5 CANNOT clear gen 6!
    expect(
      daemon.sessions.consumePendingHandoffIfMatching(staleSid, {
        expectedDigest: lastHandoff.digest,
        expectedGeneration: 5,
        verifyRuntimeInstance: () => true,
      }),
    ).toBe(false);
    // Late G1 with mismatched runtimeInstanceId CANNOT clear gen 6!
    expect(
      daemon.sessions.consumePendingHandoffIfMatching(staleSid, {
        expectedDigest: lastHandoff.digest,
        expectedGeneration: 6,
        verifyRuntimeInstance: () => false,
      }),
    ).toBe(false);
    expect(daemon.sessions.getWithMetadata(staleSid)!.metadata.pendingHandoffContext).toBe(
      "PROTECTED_HANDOFF_H",
    );

    // 4) Legacy pendingHandoffContext-only row backfill (generation=0) -> turn-1 completion clears cleanly
    const legacySid = "sess_legacy_handoff";
    const legacyCtx = "LEGACY_HANDOFF_BODY";
    daemon.db.run(
      `INSERT INTO plexus_sessions (session_id, harness_id, tier, mode, scope_id, resolved_model, status, cwd, metadata_json, created_at, updated_at)
       VALUES (?, 'mock-res', 'L1', 'session', ?, ?, 'idle', ?, ?, ?, ?)`,
      legacySid,
      `session:${legacySid}`,
      JSON.stringify({ harnessId: "mock-res", providerId: "mock-res", modelId: "m1" }),
      root,
      JSON.stringify({ pendingHandoffContext: legacyCtx }),
      Date.now(),
      Date.now(),
    );
    runV017Migrations(daemon.db);
    const backfilledMeta = daemon.sessions.getWithMetadata(legacySid)!.metadata;
    expect(backfilledMeta.pendingHandoffGeneration).toBe(0);
    expect(backfilledMeta.pendingHandoffDigest).toBe(
      createHash("sha256").update(legacyCtx, "utf8").digest("hex"),
    );
    await fetch(`${conn.url}/api/sessions/${legacySid}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "RUN_LEGACY" }),
    });
    expect(daemon.sessions.getWithMetadata(legacySid)!.metadata.pendingHandoffContext).toBeUndefined();

    // 5) Honest boolean steerTurn returning false -> wakeSession falls back cleanly to sendTurn without deadlock!
    const wakeOk = await daemon.wakeSession(legacySid, "WAKE_FALLBACK_PROMPT");
    expect(wakeOk).toBe(true);
    expect(receivedPrompts.at(-1)).toBe("WAKE_FALLBACK_PROMPT");

    // 6) Custom adapter without terminateSession -> usage_limit taints (sessionId, adapterId),
    // getSessionStatus reports "failed", and subsequent sendTurn/resumeSession/spawnSession reject!
    const untSid = "sess_unt_1";
    const wrappedUnt = daemon.getAdapter("mock-unt")!;
    await wrappedUnt.runtime.spawnSession({
      sessionId: untSid,
      cwd: root,
      modelTarget: { harnessId: "mock-unt", providerId: "mock-unt", modelId: "m1" },
    });
    const untOut = await wrappedUnt.runtime.sendTurn({ sessionId: untSid, prompt: "hi" });
    expect(untOut.status).toBe("failed");
    expect((await wrappedUnt.runtime.getSessionStatus(untSid))?.status).toBe("failed");
    await expect(
      wrappedUnt.runtime.sendTurn({ sessionId: untSid, prompt: "again" }),
    ).rejects.toThrow(/cannot rebuild stale credential runtime/i);
    await expect(
      wrappedUnt.runtime.spawnSession({
        sessionId: untSid,
        cwd: root,
        modelTarget: { harnessId: "mock-unt", providerId: "mock-unt", modelId: "m1" },
      }),
    ).rejects.toThrow(/cannot rebuild stale credential runtime/i);

    // 7) Kanban dispatchMention inspects failed TurnOutcome and never reports it in dispatchedTargets!
    const board = kanban.createBoard({ name: "Test Board", cwd: root });
    const mentionRes = await kanban.dispatchMention({
      boardId: board.id,
      fromSessionId: "coord",
      message: "please check @worker",
      targetModels: { worker: "mock-unt/m1" },
    });
    expect(mentionRes.dispatchedTargets).toEqual([]);
    expect(mentionRes.failedTargets?.length).toBe(1);
    expect(mentionRes.failedTargets?.[0]?.errorClass).toBe("usage_limit");
  });

  it("recovers Workflow P1 -> P2 zero-output auth via escalation retry without retryLastTurn, spawns target runtime on idle actor switch, fences cross-harness auto-fallback vs manual switch C, and enforces physical alias R route gateway", async () => {
    const root = makeTempDir("plexus-v017-wf-");
    const daemon = createTestDaemon(root);

    let failP2Once = true;
    const p2Prompts: string[] = [];
    const mockA = makeMockAdapter({
      harnessId: "mock-a",
      supportsResume: true,
      supportsRetryLastTurn: true,
      onSendTurn: async (input) => {
        if (input.prompt.includes("ASK:P2")) {
          p2Prompts.push(input.prompt);
          if (failP2Once) {
            failP2Once = false;
            return {
              status: "failed",
              text: "",
              error: "401 Unauthorized: expired OAuth token",
              errorClass: "auth",
            };
          }
          return { status: "completed", text: "P2_DONE" };
        }
        return { status: "completed", text: "P1_DONE" };
      },
    });
    const mockBPrompts: string[] = [];
    let p1RunCountOnA = 0;
    const mockSwitchA = makeMockAdapter({
      harnessId: "sw-a",
      supportsResume: true,
      onSendTurn: async (input) => {
        if (input.prompt.includes("STEP:ONE")) {
          p1RunCountOnA += 1;
          return { status: "completed", text: "ONE_DONE" };
        }
        return { status: "completed", text: "A_OTHER" };
      },
    });
    const mockSwitchB = makeMockAdapter({
      harnessId: "sw-b",
      supportsResume: true,
      onSendTurn: async (input) => {
        mockBPrompts.push(input.prompt);
        return { status: "completed", text: "TWO_ON_B_DONE" };
      },
    });

    daemon.registerAdapter(mockA.adapter, "mock-a");
    daemon.registerAdapter(mockSwitchA.adapter, "sw-a");
    daemon.registerAdapter(mockSwitchB.adapter, "sw-b");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // 1) Workflow P1 completed -> P2 zero-output auth -> stop + resume -> resumes N1, disables retryLastTurn & compact retry, sends full P2!
    const run1 = await workflows.launch({
      cwd: root,
      name: "P1-P2 Zero-Output Auth",
      confirmed: true,
      subagentModel: "mock-a/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("worker");
        const r1 = await a.ask("ASK:P1");
        const r2 = await a.ask("ASK:P2");
        return r1 + "+" + r2;
      `,
    });
    expect((await run1.settled).status).toBe("stopped");
    expect(mockA.terminateCalls.length).toBeGreaterThanOrEqual(1);
    const resumed1 = await workflows.resume(run1.runId);
    expect(resumed1.ok).toBe(true);
    if (!resumed1.ok) throw new Error(resumed1.message);
    const settled1 = await resumed1.handle.settled;
    expect(settled1.status).toBe("completed");
    if (settled1.status === "completed") {
      expect(settled1.artifact).toBe("P1_DONE+P2_DONE");
    }
    expect(mockA.retryLastTurnCalls.length).toBe(0);
    expect(p2Prompts.length).toBe(2);
    expect(p2Prompts[1]).toContain("ASK:P2");

    // 2) Idle Workflow actor switch sw-a -> sw-b -> P2 via real Scheduler (zero P1 re-runs, spawns sw-b immediately!)
    const run2 = await workflows.launch({
      cwd: root,
      name: "Idle Switch A to B",
      confirmed: true,
      subagentModel: "sw-a/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("switcher");
        const r1 = await a.ask("STEP:ONE");
        const gate = await hole<string>("pause_before_p2");
        const r2 = await a.ask("STEP:TWO:" + gate);
        return r1 + "|" + r2;
      `,
    });
    // Wait for hole to open (actor is now IDLE after settling STEP:ONE!)
    let holeId: string | undefined;
    for (let i = 0; i < 60; i += 1) {
      const holeInt = daemon.interactions
        .list({ runId: run2.runId, sourceKind: "workflow_hole", statuses: ["pending", "escalated"] })[0];
      if (holeInt?.holeSiteId) {
        holeId = holeInt.holeSiteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(holeId).toBeTruthy();
    const actors2 = daemon.journal.listActors(run2.runId, { withPersona: false });
    expect(actors2.length).toBe(1);

    await workflows.switchActorModel(run2.runId, actors2[0]!.siteId, actors2[0]!.ordinal, "sw-b/m2");
    expect(mockSwitchB.spawnCalls.length).toBe(1);
    expect(daemon.journal.getActor(run2.runId, actors2[0]!.siteId, actors2[0]!.ordinal)?.resolvedModel).toContain("sw-b");

    await workflows.fillHole(run2.runId, holeId!, 'return "GO";');
    const settled2 = await run2.settled;
    expect(settled2.status).toBe("completed");
    if (settled2.status === "completed") {
      expect(settled2.artifact).toBe("ONE_DONE|TWO_ON_B_DONE");
    }
    expect(p1RunCountOnA).toBe(1);
    expect(mockBPrompts[0]).toContain("STEP:TWO:GO");

    // 3) Cross-harness auto-fallback + physical alias R route gateway (/turn, /wake, PATCH, DELETE -> 409;
    // active /switch-model & /cancel delegate to Workflow authority; stale alias -> 409 stale_workflow_runtime_alias)
    const fbLogical = "sess_wf_logical";
    const fbAliasActive = "sess_wf_logical_fb_2";
    const fbAliasStale = "sess_wf_logical_fb_1";
    daemon.sessions.upsert(
      {
        sessionId: fbLogical,
        harnessId: "sw-b",
        runtimeTier: "L1",
        modelTarget: { harnessId: "sw-b", providerId: "sw-b", modelId: "m2" },
        cwd: root,
        workspaceMode: "inherit",
        status: "running",
        parentSessionId: run2.runId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        mode: "workflow",
        scopeId: `run:${run2.runId}`,
        metadata: {
          actorSiteId: actors2[0]!.siteId,
          actorOrdinal: actors2[0]!.ordinal,
          activeRuntimeSessionId: fbAliasActive,
        },
      },
    );
    for (const aliasId of [fbAliasActive, fbAliasStale]) {
      daemon.sessions.upsert(
        {
          sessionId: aliasId,
          harnessId: "sw-b",
          runtimeTier: "L1",
          modelTarget: { harnessId: "sw-b", providerId: "sw-b", modelId: "m2" },
          cwd: root,
          workspaceMode: "inherit",
          status: "running",
          parentSessionId: run2.runId,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          mode: "workflow",
          scopeId: `run:${run2.runId}`,
          metadata: { logicalSessionId: fbLogical },
        },
      );
    }

    const aliasTurnRes = await fetch(`${conn.url}/api/sessions/${fbAliasActive}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "direct" }),
    });
    expect(aliasTurnRes.status).toBe(409);
    expect(((await aliasTurnRes.json()) as { code?: string }).code).toBe(
      "workflow_runtime_alias_managed_session",
    );

    const aliasWakeRes = await fetch(`${conn.url}/api/sessions/${fbAliasActive}/wake`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "wake" }),
    });
    expect(aliasWakeRes.status).toBe(409);

    const aliasPatchRes = await fetch(`${conn.url}/api/sessions/${fbAliasActive}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ title: "renamed" }),
    });
    expect(aliasPatchRes.status).toBe(409);

    const staleSwitchRes = await fetch(`${conn.url}/api/sessions/${fbAliasStale}/switch-model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ target: "sw-a/m1" }),
    });
    expect(staleSwitchRes.status).toBe(409);
    expect(((await staleSwitchRes.json()) as { code?: string }).code).toBe(
      "stale_workflow_runtime_alias",
    );

    const staleCancelRes = await fetch(`${conn.url}/api/sessions/${fbAliasStale}/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(staleCancelRes.status).toBe(409);
    expect(((await staleCancelRes.json()) as { code?: string }).code).toBe(
      "stale_workflow_runtime_alias",
    );

    // Direct ModelSwitchService.switchSessionModel() defense-in-depth on physical alias R -> 409!
    await expect(
      daemon.modelSwitch.switchSessionModel({
        sessionId: fbAliasActive,
        targetModel: "sw-a/m1",
      }),
    ).rejects.toThrow(/Workflow physical runtime alias/i);

    // 4) Task 3.2: ModelSwitchService.switchBridgeTaskSession() commits atomically & unpins post-commit!
    const bridgeSid = "sess_bridge_sw";
    daemon.sessions.upsert(
      {
        sessionId: bridgeSid,
        nativeSessionId: "nat_br_12345678",
        harnessId: "sw-a",
        runtimeTier: "L1",
        modelTarget: { harnessId: "sw-a", providerId: "sw-a", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "bridge", scopeId: "bridge:user", metadata: { plexusOwnedNativeSession: true } },
    );
    daemon.transcripts.append(
      { sessionId: bridgeSid, turnIndex: 0, timestamp: Date.now(), kind: "user_message", text: "BRIDGE_CTX_1" },
      { scopeId: "bridge:user" },
    );
    const wrappedSwA = daemon.getAdapter("sw-a")!;
    await wrappedSwA.runtime.spawnSession({
      sessionId: bridgeSid,
      cwd: root,
      modelTarget: { harnessId: "sw-a", providerId: "sw-a", modelId: "m1" },
    });
    expect(daemon.getSessionRuntimeInstanceId(bridgeSid)).toBeTruthy();

    let committedInTx = false;
    const swRes = await daemon.modelSwitch.switchBridgeTaskSession({
      sessionId: bridgeSid,
      targetModel: "sw-b/m2",
      commitTaskUpdate: (ctx) => {
        committedInTx = true;
        expect(ctx.pendingHandoffContext).toContain("BRIDGE_CTX_1");
        expect(ctx.handoffGeneration).toBe(1);
      },
    });
    expect(committedInTx).toBe(true);
    expect(swRes.session.harnessId).toBe("sw-b");
    expect(swRes.session.nativeSessionId).toBeUndefined();
    expect(daemon.getSessionRuntimeInstanceId(bridgeSid)).toBeUndefined();
  });

  it("fences Workflow cross-harness auto-fallback ownership sync and ensures concurrent manual switch C always wins without hanging", async () => {
    const root = makeTempDir("plexus-v017-fallback-");
    const daemon = createTestDaemon(root);

    let releaseSpawnB!: () => void;
    let spawnBEntered!: () => void;
    const spawnBEnteredPromise = new Promise<void>((r) => {
      spawnBEntered = r;
    });
    const spawnBGate = new Promise<void>((r) => {
      releaseSpawnB = r;
    });

    const fbA = makeMockAdapter({
      harnessId: "fb-a",
      supportsResume: true,
      onSendTurn: async () => ({
        status: "failed",
        text: "",
        error: "429 quota exceeded",
        errorClass: "usage_limit",
      }),
    });
    const fbB = makeMockAdapter({
      harnessId: "fb-b",
      supportsResume: true,
      onSpawn: async (input) => {
        spawnBEntered();
        await spawnBGate;
        return {
          sessionId: input.sessionId,
          nativeSessionId: "nat_fb_b_1",
          harnessId: "fb-b",
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      },
      onSendTurn: async () => ({ status: "completed", text: "FROM_B" }),
    });
    const fbC = makeMockAdapter({
      harnessId: "fb-c",
      supportsResume: true,
      onSendTurn: async () => ({ status: "completed", text: "FROM_C_WINNER" }),
    });

    daemon.registerAdapter(fbA.adapter, "fb-a");
    daemon.registerAdapter(fbB.adapter, "fb-b");
    daemon.registerAdapter(fbC.adapter, "fb-c");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    await daemon.start();

    const run = await workflows.launch({
      cwd: root,
      name: "Fallback vs Manual C",
      confirmed: true,
      subagentModel: "fb-a/m1",
      fallbackModels: ["fb-b/m2"],
      enableCheckpoints: false,
      scriptText: `
        const a = agent("racer");
        return await a.ask("DO_WORK");
      `,
    });

    // Wait until auto-fallback enters fb-b.spawnSession, then issue concurrent manual switch to fb-c!
    await spawnBEnteredPromise;
    const actor = daemon.journal.listActors(run.runId, { withPersona: false })[0]!;
    const manualSwitchPromise = workflows.switchActorModel(
      run.runId,
      actor.siteId,
      actor.ordinal,
      "fb-c/m3",
    );
    await manualSwitchPromise;
    // Now release blocked spawnB -> fallback MUST detect manual switch C, terminate B, and hand off to C cleanly!
    releaseSpawnB();

    const settled = await run.settled;
    expect(settled.status).toBe("completed");
    if (settled.status === "completed") {
      expect(settled.artifact).toBe("FROM_C_WINNER");
    }
    expect(fbB.terminateCalls.length).toBeGreaterThanOrEqual(1);
    expect(fbB.sendTurnCalls.length).toBe(0);
    expect(daemon.journal.getActor(run.runId, actor.siteId, actor.ordinal)?.resolvedModel).toContain(
      "fb-c",
    );
  });

  it("closes G2-20, G2-21, G2-22, and G2-23: fences late G1 auth failure against G2, resolves real Workflow scheduler on actor /cancel (and returns 409 when inactive), preserves same-harness fallback handoff across N1 zero-output auth, and aligns Windows OpenCode + self-ref CODEX_HOME discovery roots", async () => {
    const root = makeTempDir("plexus-v017-g2-rt-");
    const daemon = createTestDaemon(root);

    // ---- 1. G2-20: Late G1 auth failure with N1_STALE cannot overwrite or terminate G2 ----
    let g1Started!: () => void;
    const g1StartedP = new Promise<void>((r) => {
      g1Started = r;
    });
    let releaseG1!: () => void;
    const g1Gate = new Promise<void>((r) => {
      releaseG1 = r;
    });
    let turnNumG20 = 0;
    const mockG20 = makeMockAdapter({
      harnessId: "mock-g20",
      supportsResume: true,
      onSendTurn: async (input) => {
        turnNumG20 += 1;
        if (input.prompt === "G1_SLOW") {
          g1Started();
          await g1Gate;
          return {
            status: "failed",
            text: "",
            error: "401 Unauthorized expired G1 token",
            errorClass: "auth",
            nativeSessionId: "N1_STALE_G1",
          };
        }
        return { status: "completed", text: `OK:${input.prompt}`, nativeSessionId: "N2_LIVE_G2" };
      },
    });
    daemon.registerAdapter(mockG20.adapter, "mock-g20");

    // ---- 2. G2-21: Real in-flight Workflow actor cancellation releases scheduler & inactive returns 409 ----
    let wfAskEntered!: () => void;
    const wfAskEnteredP = new Promise<void>((r) => {
      wfAskEntered = r;
    });
    const mockWfCancel = makeMockAdapter({
      harnessId: "mock-wf-cancel",
      supportsResume: true,
      onSendTurn: async (input) => {
        wfAskEntered();
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            resolve();
            return;
          }
          input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { status: "cancelled", text: "" };
      },
    });
    daemon.registerAdapter(mockWfCancel.adapter, "mock-wf-cancel");

    // ---- 3. G2-22: Same-harness preserved-native switch -> failed N0 resume -> fresh N1 zero-output auth -> N1 resume retry STILL injects handoff H ----
    let failN0ResumeOnce = true;
    let failN1AuthOnce = true;
    const g22Prompts: string[] = [];
    const mockG22 = makeMockAdapter({
      harnessId: "mock-g22",
      models: ["m1", "m2"],
      supportsResume: true,
      supportsRetryLastTurn: true,
      onResume: async (input) => {
        if (input.nativeSessionId.startsWith("nat_mock-g22_1") && failN0ResumeOnce) {
          failN0ResumeOnce = false;
          throw new Error(`Session not found: ${input.nativeSessionId}`);
        }
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: "mock-g22",
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        mockG22.liveSessions.set(input.sessionId, rec);
        return rec;
      },
      onSendTurn: async (input) => {
        g22Prompts.push(input.prompt);
        if (input.prompt.includes("TURN_P2_AFTER_SWITCH") && failN1AuthOnce) {
          failN1AuthOnce = false;
          return {
            status: "failed",
            text: "",
            error: "401 Unauthorized on N1",
            errorClass: "auth",
          };
        }
        return { status: "completed", text: `DONE:${input.prompt.slice(0, 24)}` };
      },
    });
    daemon.registerAdapter(mockG22.adapter, "mock-g22");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Execute G2-20 check
    const sidG20 = "sess_g20_race";
    const wrappedG20 = daemon.getAdapter("mock-g20")!;
    daemon.sessions.upsert(
      {
        sessionId: sidG20,
        harnessId: "mock-g20",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-g20", providerId: "mock-g20", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sidG20}` },
    );
    await wrappedG20.runtime.spawnSession({
      sessionId: sidG20,
      cwd: root,
      modelTarget: { harnessId: "mock-g20", providerId: "mock-g20", modelId: "m1" },
    });
    const g1Promise = wrappedG20.runtime.sendTurn({ sessionId: sidG20, prompt: "G1_SLOW" });
    await g1StartedP;

    // Preempt G1 -> spawn fresh G2 runtime instance (N2) on the same logical session!
    await wrappedG20.runtime.spawnSession({
      sessionId: sidG20,
      cwd: root,
      modelTarget: { harnessId: "mock-g20", providerId: "mock-g20", modelId: "m1" },
    });
    daemon.sessions.bindNativeSessionId(sidG20, "N2_LIVE_G2");
    const g2InstanceId = daemon.getSessionRuntimeInstanceId(sidG20);
    const terminatesBeforeG1Exit = mockG20.terminateCalls.length;

    // Release late G1 auth failure with N1_STALE_G1 -> MUST NOT overwrite N2, MUST NOT terminate or unpin G2!
    releaseG1();
    const g1Res = await g1Promise;
    expect(g1Res.status).toBe("failed");
    expect(daemon.sessions.get(sidG20)?.nativeSessionId).toBe("N2_LIVE_G2");
    expect(daemon.getSessionRuntimeInstanceId(sidG20)).toBe(g2InstanceId);
    expect(mockG20.terminateCalls.length).toBe(terminatesBeforeG1Exit);
    const g2Turn = await wrappedG20.runtime.sendTurn({ sessionId: sidG20, prompt: "G2_HEALTHY" });
    expect(g2Turn.status).toBe("completed");
    expect(turnNumG20).toBe(2);

    // Execute G2-21 check: real in-flight workflow actor cancel via logical session settles scheduler (never hangs)
    const runCancel = await workflows.launch({
      cwd: root,
      name: "Scheduler Cancel Check",
      confirmed: true,
      subagentModel: "mock-wf-cancel/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("cancellable");
        return await a.ask("LONG_LIVE_ASK");
      `,
    });
    await wfAskEnteredP;
    const cancelActor = daemon.journal.listActors(runCancel.runId, { withPersona: false })[0]!;
    const logicalWfSessionId = daemon.db
      .prepare(`SELECT session_id FROM plexus_sessions WHERE scope_id = ? LIMIT 1`)
      .get(`run:${runCancel.runId}`) as { session_id: string };
    expect(logicalWfSessionId?.session_id).toBeTruthy();

    const cancelRes = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(logicalWfSessionId.session_id)}/cancel`,
      { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
    );
    expect(cancelRes.status).toBe(200);

    // Workflow run MUST settle cleanly within 3s (scheduler liveNodes & deferred ask released!)
    const settledCancel = await Promise.race([
      runCancel.settled,
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 3_000)),
    ]);
    expect(settledCancel).not.toBe("HUNG");
    expect(cancelActor.siteId).toBeTruthy();

    // Inactive logical Workflow session /cancel MUST return 409 (NOT fall through to generic cancel!)
    const inactiveCancelRes = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(logicalWfSessionId.session_id)}/cancel`,
      { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
    );
    expect(inactiveCancelRes.status).toBe(409);
    expect(((await inactiveCancelRes.json()) as { code?: string }).code).toBe(
      "workflow_run_not_active",
    );

    // Execute G2-22 check: same-harness preserved-native switch -> failed N0 resume -> fresh N1 zero-output auth -> N1 resume retry preserves handoff H!
    const sidG22 = "sess_g22_handoff";
    daemon.sessions.upsert(
      {
        sessionId: sidG22,
        harnessId: "mock-g22",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-g22", providerId: "mock-g22", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sidG22}`, metadata: { plexusOwnedNativeSession: true } },
    );
    const p1Res = await fetch(`${conn.url}/api/sessions/${sidG22}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "G22_ORIGINAL_HISTORY_P1" }),
    });
    expect(p1Res.status).toBe(200);
    const n0Id = daemon.sessions.get(sidG22)?.nativeSessionId;
    expect(n0Id).toBe("nat_mock-g22_1");

    // Same-harness model switch preserving N0 with `handoffFallbackOnly: true`
    const swG22Res = await fetch(`${conn.url}/api/sessions/${sidG22}/switch-model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ target: "mock-g22/m2" }),
    });
    expect(swG22Res.status).toBe(200);
    const metaAfterSwitch = daemon.sessions.getWithMetadata(sidG22)!.metadata;
    expect(metaAfterSwitch.handoffFallbackOnly).toBe(true);
    expect(metaAfterSwitch.pendingHandoffContext).toContain("G22_ORIGINAL_HISTORY_P1");

    // Attempt 1 of P2: resume(N0) throws Session not found -> spawns fresh N1 (promoting handoff to required!) -> N1 fails zero-output auth
    const p2FailRes = await fetch(`${conn.url}/api/sessions/${sidG22}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "TURN_P2_AFTER_SWITCH" }),
    });
    expect(p2FailRes.status).toBe(200);
    const metaAfterN1Auth = daemon.sessions.getWithMetadata(sidG22)!.metadata;
    expect(daemon.sessions.get(sidG22)?.nativeSessionId).toBe("nat_mock-g22_2");
    expect(metaAfterN1Auth.handoffFallbackOnly).toBe(false);
    expect(metaAfterN1Auth.pendingHandoffContext).toContain("G22_ORIGINAL_HISTORY_P1");

    // Attempt 2 (retry P2): resume(N1) SUCCEEDS -> MUST STILL inject G22_ORIGINAL_HISTORY_P1, then clear handoff!
    const p2OkRes = await fetch(`${conn.url}/api/sessions/${sidG22}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "TURN_P2_AFTER_SWITCH" }),
    });
    expect(p2OkRes.status).toBe(200);
    expect(g22Prompts.at(-1)).toContain("G22_ORIGINAL_HISTORY_P1");
    expect(g22Prompts.at(-1)).toContain("TURN_P2_AFTER_SWITCH");
    expect(daemon.sessions.getWithMetadata(sidG22)!.metadata.pendingHandoffContext).toBeUndefined();

    // ---- 4. G2-23: Windows OpenCode %LOCALAPPDATA%\opencode & self-referencing CODEX_HOME discovery parity ----
    const discHome = join(root, "disc-home");
    const discLocalAppData = join(discHome, "AppData", "Local");
    const discHarnessState = join(root, "isolated-harness-state");
    const winOpenCodeSessDir = join(discLocalAppData, "opencode", "storage", "session", "proj1");
    mkdirSync(winOpenCodeSessDir, { recursive: true });
    writeFileSync(
      join(winOpenCodeSessDir, "oc_win_1.json"),
      JSON.stringify({
        id: "oc_win_1",
        title: "Windows LocalAppData OpenCode",
        directory: "C:\\Work\\Demo",
        time: { updated: Date.now() },
      }),
      "utf8",
    );
    const authenticCodexDir = join(discHome, ".codex");
    mkdirSync(authenticCodexDir, { recursive: true });
    writeFileSync(
      join(authenticCodexDir, "session_index.jsonl"),
      JSON.stringify({
        id: "codex_auth_1",
        thread_name: "Authentic Codex Session",
        updated_at: "2026-12-31T10:00:00Z",
      }) + "\n",
      "utf8",
    );
    const selfRefCodexHome = join(discHarnessState, "codex", "sess_isolated");
    mkdirSync(selfRefCodexHome, { recursive: true });

    const discEnv: NodeJS.ProcessEnv = {
      USERPROFILE: discHome,
      HOME: discHome,
      LOCALAPPDATA: discLocalAppData,
      CODEX_HOME: selfRefCodexHome,
    };
    const resolvedOcRoot = resolveHostHarnessConfigRoot(
      "opencode",
      discHome,
      discEnv,
      "win32",
      discHarnessState,
    );
    expect(resolvedOcRoot).toBe(join(discLocalAppData, "opencode"));
    const resolvedCodexRoot = resolveHostHarnessConfigRoot(
      "codex",
      discHome,
      discEnv,
      "win32",
      discHarnessState,
    );
    expect(resolvedCodexRoot).toBe(join(discHome, ".codex"));

    const ocDiscovered = discoverNativeHarnessSessionsDetailed({
      harnessId: "opencode",
      userHomeDir: discHome,
      env: discEnv,
      platform: "win32",
      harnessStateDir: discHarnessState,
    });
    expect(ocDiscovered.sessions.some((s) => s.nativeSessionId === "oc_win_1")).toBe(true);

    const codexDiscovered = discoverNativeHarnessSessionsDetailed({
      harnessId: "codex",
      userHomeDir: discHome,
      env: discEnv,
      platform: "win32",
      harnessStateDir: discHarnessState,
    });
    expect(codexDiscovered.sessions.some((s) => s.nativeSessionId === "codex_auth_1")).toBe(true);
  });

  it("closes G2-R2-12, G2-R2-15, and G2-R2-16: cancels queued Workflow ask without leaking concurrency slot, keeps G2 untainted when delayed G1 teardown rejects, and promotes fallback handoff before N1 native binding crash", async () => {
    const root = makeTempDir("plexus-v017-g2r2-rt-");
    const daemon = createTestDaemon(root);

    // ---- 1. G2-R2-15: Delayed G1 terminateSession rejection after G2 starts MUST NOT taint G2! ----
    let g1TermEntered!: () => void;
    const g1TermEnteredP = new Promise<void>((r) => {
      g1TermEntered = r;
    });
    let releaseG1Term!: () => void;
    const g1TermGate = new Promise<void>((r) => {
      releaseG1Term = r;
    });
    let g1AuthOnce = true;
    let termCount = 0;
    const mockG15 = makeMockAdapter({
      harnessId: "mock-r215",
      supportsResume: true,
      onTerminate: async () => {
        termCount += 1;
        if (termCount === 1) {
          g1TermEntered();
          await g1TermGate;
          throw new Error("delayed_g1_teardown_failure");
        }
      },
      onSendTurn: async (input) => {
        if (g1AuthOnce) {
          g1AuthOnce = false;
          return {
            status: "failed",
            text: "",
            error: "401 Unauthorized G1",
            errorClass: "auth",
          };
        }
        return { status: "completed", text: `G2_OK:${input.prompt}` };
      },
    });
    daemon.registerAdapter(mockG15.adapter, "mock-r215");

    // ---- 2. G2-R2-12: Cancelling a queued Workflow ask under maxConcurrency=1 MUST NOT leak activeAsks ----
    let aHoldEntered!: () => void;
    const aHoldEnteredP = new Promise<void>((r) => {
      aHoldEntered = r;
    });
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => {
      releaseA = r;
    });
    const mockWfQ = makeMockAdapter({
      harnessId: "mock-wf-q",
      supportsResume: true,
      onSendTurn: async (input) => {
        if (input.prompt.includes("HOLD_A")) {
          aHoldEntered();
          await aGate;
          return { status: "completed", text: "A_DONE" };
        }
        return { status: "completed", text: `OK:${input.prompt}` };
      },
    });
    daemon.registerAdapter(mockWfQ.adapter, "mock-wf-q");

    // ---- 3. G2-R2-16: Crash between synchronous onNativeSessionIdBound(N1) inside spawnSession & return ----
    const hooksR216 = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("mock-r216"));
    let failN0Resume = true;
    let crashOnN1SpawnOnce = true;
    const r216Prompts: string[] = [];
    const r216Live = new Map<string, SessionRecord>();
    let r216SpawnCount = 0;
    const ownsR216Model = (t: ModelTarget) =>
      t.harnessId === "mock-r216" || t.providerId === "mock-r216";
    const mockR216: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-r216",
        displayName: "mock-r216",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["mock-r216"],
      }),
      staticDescriptor: () => ({
        harnessId: "mock-r216",
        displayName: "mock-r216",
        enabled: true,
        ownedModelPrefixes: ["mock-r216"],
        ownsModel: ownsR216Model,
      }),
      runtime: {
        harnessId: "mock-r216",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: ownsR216Model,
        spawnSession: async (input) => {
          r216SpawnCount += 1;
          const natId = `nat_r216_${r216SpawnCount}`;
          const instId = `rt_r216_${r216SpawnCount}`;
          hooksR216.onRuntimeInstanceBound?.(input.sessionId, instId);
          hooksR216.onNativeSessionIdBound?.(input.sessionId, natId, instId);
          if (r216SpawnCount === 2 && crashOnN1SpawnOnce) {
            crashOnN1SpawnOnce = false;
            // Simulate daemon crash right after driver bound N1, BEFORE spawnSession returns!
            throw new Error("simulated_crash_after_n1_bind");
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "mock-r216",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: natId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          r216Live.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          if (input.nativeSessionId === "nat_r216_1" && failN0Resume) {
            failN0Resume = false;
            throw new Error("Session not found: nat_r216_1");
          }
          const instId = `rt_r216_res_${Date.now()}`;
          hooksR216.onRuntimeInstanceBound?.(input.sessionId, instId);
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "mock-r216",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          r216Live.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          r216Prompts.push(input.prompt);
          return { status: "completed", text: `R216:${input.prompt.slice(0, 20)}` };
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          r216Live.delete(sid);
        },
        getSessionStatus: async (sid) => r216Live.get(sid),
      },
    };
    daemon.registerAdapter(mockR216, "mock-r216");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Execute G2-R2-15
    const sid15 = "sess_r215_teardown";
    const wrapped15 = daemon.getAdapter("mock-r215")!;
    await wrapped15.runtime.spawnSession({
      sessionId: sid15,
      cwd: root,
      modelTarget: { harnessId: "mock-r215", providerId: "mock-r215", modelId: "m1" },
    });
    const g1FailTurnP = wrapped15.runtime.sendTurn({ sessionId: sid15, prompt: "G1_AUTH_FAIL" });
    await g1TermEnteredP;

    // G2 spawns and pins on the same session/adapter while G1's terminateSession is STILL pending!
    await wrapped15.runtime.spawnSession({
      sessionId: sid15,
      cwd: root,
      modelTarget: { harnessId: "mock-r215", providerId: "mock-r215", modelId: "m1" },
    });
    // Release G1's rejecting teardown -> MUST NOT taint G2!
    releaseG1Term();
    await g1FailTurnP;
    expect((await wrapped15.runtime.getSessionStatus(sid15))?.status).toBe("idle");
    const g2Ok = await wrapped15.runtime.sendTurn({ sessionId: sid15, prompt: "AFTER_STALE_TEARDOWN" });
    expect(g2Ok.status).toBe("completed");
    expect(g2Ok.text).toBe("G2_OK:AFTER_STALE_TEARDOWN");

    // Execute G2-R2-12: maxConcurrency=1, B establishes session, then A holds active slot while B2 is queued;
    // cancelling B via logical session releases B2 from liveQueue WITHOUT leaking activeAsks so C runs & completes!
    const runQ = await workflows.launch({
      cwd: root,
      name: "Queued Ask Cancel Slot Check",
      confirmed: true,
      maxConcurrency: 1,
      subagentModel: "mock-wf-q/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("actorA");
        const b = agent("actorB");
        const c = agent("actorC");
        const b1 = await b.ask("B_INIT");
        const runB2 = async () => {
          try {
            return await b.ask("B_QUEUED");
          } catch {
            return "B_CANCELLED";
          }
        };
        const [rA, rB2] = await Promise.all([a.ask("HOLD_A"), runB2()]);
        const rC = await c.ask("RUN_AFTER_A_AND_CANCELLED_B");
        return b1 + "|" + rA + "|" + rB2 + "|" + rC;
      `,
    });
    await aHoldEnteredP;
    // Give microtasks a tick so b.ask("B_QUEUED") is admitted into actorB.liveQueue
    await new Promise((r) => setTimeout(r, 40));

    const actorsQ = daemon.journal.listActors(runQ.runId, { withPersona: false });
    const actorB = actorsQ.find((x) => x.name === "actorB")!;
    expect(actorB?.sessionId).toBeTruthy();

    const cancelBRes = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(actorB.sessionId!)}/cancel`,
      { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
    );
    expect(cancelBRes.status).toBe(200);

    // Release A -> C MUST acquire the concurrency slot and finish cleanly (never hang!)
    releaseA();
    const settledQ = await Promise.race([
      runQ.settled,
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 3_000)),
    ]);
    expect(settledQ).not.toBe("HUNG");
    if (settledQ !== "HUNG" && settledQ.status === "completed") {
      expect(settledQ.artifact).toContain("A_DONE|B_CANCELLED|OK:RUN_AFTER_A_AND_CANCELLED_B");
    } else {
      throw new Error(`Expected workflow to complete cleanly; got ${JSON.stringify(settledQ)}`);
    }

    // Execute G2-R2-16: crash right after onNativeSessionIdBound(N1) inside spawnSession ->
    // DB ALREADY has handoffFallbackOnly === false alongside N1, so resume(N1) STILL injects handoff H!
    const sid16 = "sess_r216_crash";
    daemon.sessions.upsert(
      {
        sessionId: sid16,
        harnessId: "mock-r216",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-r216", providerId: "mock-r216", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${sid16}`, metadata: { plexusOwnedNativeSession: true } },
    );
    const r16P1 = await fetch(`${conn.url}/api/sessions/${sid16}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "R216_CRITICAL_HISTORY_P1" }),
    });
    expect(r16P1.status).toBe(200);
    expect(daemon.sessions.get(sid16)?.nativeSessionId).toBe("nat_r216_1");

    // Same-harness switch preserving N0 (`handoffFallbackOnly: true`)
    const r16Sw = await fetch(`${conn.url}/api/sessions/${sid16}/switch-model`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ target: "mock-r216/m2" }),
    });
    expect(r16Sw.status).toBe(200);
    expect(daemon.sessions.getWithMetadata(sid16)?.metadata.handoffFallbackOnly).toBe(true);

    // Next turn: resume(N0) fails -> promotes handoffFallbackOnly=false BEFORE spawnSession ->
    // driver binds N1 synchronously -> simulated crash throws before spawnSession returns!
    const r16Crash = await fetch(`${conn.url}/api/sessions/${sid16}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "R216_P2_INTERRUPTED" }),
    });
    expect(r16Crash.status).toBe(400);
    expect(daemon.sessions.get(sid16)?.nativeSessionId).toBe("nat_r216_2");
    expect(daemon.sessions.getWithMetadata(sid16)?.metadata.handoffFallbackOnly).toBe(false);

    // Simulate post-restart resume of N1 -> MUST STILL inject R216_CRITICAL_HISTORY_P1!
    r216Live.delete(sid16);
    const r16Resume = await fetch(`${conn.url}/api/sessions/${sid16}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "R216_P2_RETRY_AFTER_RESTART" }),
    });
    expect(r16Resume.status).toBe(200);
    expect(r216Prompts.at(-1)).toContain("R216_CRITICAL_HISTORY_P1");
    expect(r216Prompts.at(-1)).toContain("R216_P2_RETRY_AFTER_RESTART");
    expect(daemon.sessions.getWithMetadata(sid16)?.metadata.pendingHandoffContext).toBeUndefined();
  });

  it("closes G2-R4-07 (R4-T05): Codex cancellation during hung initialize RPC settles spawnSession cleanly and returns active work count to 0", async () => {
    const root = makeTempDir("plexus-r4t05-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const initMarker = join(root, "init-seen.txt");
    const hungCodexScript = join(root, "hung-codex.mjs");
    writeFileSync(
      hungCodexScript,
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    writeFileSync(${JSON.stringify(initMarker)}, "1", "utf8");
    // Intentionally hold initialize RPC forever without responding!
  }
});
setInterval(() => {}, 60_000);
`,
      "utf8",
    );

    const daemon = createTestDaemon(root);
    const conn = await daemon.start();
    const profile: HarnessProfile = {
      id: "codex-hung-r4t05",
      displayName: "Codex Hung R4T05",
      transport: "codex-app-server",
      command: process.execPath,
      args: [hungCodexScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex-hung-r4t05"));
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      ...hooks,
    });
    daemon.registerAdapter(codexAdapter, "codex-hung-r4t05");

    const spawnP = daemon.bridge.spawn({
      harnessId: "codex-hung-r4t05",
      caller: "user",
      name: "r4t05-hung-init",
      cwd: workDir,
      prompt: "never starts",
    });
    const settledP = spawnP.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    const markerDeadline = Date.now() + 3_000;
    while (Date.now() < markerDeadline && !existsSync(initMarker)) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(initMarker)).toBe(true);
    const taskRow = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r4t05-hung-init")!;
    expect(taskRow).toBeDefined();

    await daemon.bridge.stop(taskRow.taskId, { cascade: true });
    const settled = await Promise.race([
      settledP,
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 2_000)),
    ]);
    expect(settled).toBe("rejected");
    expect(daemon.getActiveWorkCount()).toBe(0);
  }, 10_000);

  it("closes G2-R4-15 (R4-T10): transparent ACP internal G1->G2 cold-start rebuild consumes pending handoff H strictly once on BOTH Bridge and Standalone sessions", async () => {
    const root = makeTempDir("plexus-r4t10-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const stateFile = join(root, "acp-r4t10-state.json");
    writeFileSync(stateFile, JSON.stringify({ spawnBySession: {}, failedOnce: {}, prompts: [] }), "utf8");

    const fakeAcpScript = join(root, "fake-acp-r4t10.mjs");
    writeFileSync(
      fakeAcpScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
let myIdx = 0;
let myKey = "";
const update = (fn) => {
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  const out = fn(st);
  writeFileSync(stateFile, JSON.stringify(st), "utf8");
  return out;
};
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (req.method === "session/new") {
    myKey = String(req.params?.cwd ?? "default");
    const wsTag = myKey.split(/[\\\\/]/).pop() || "default";
    myIdx = update((st) => {
      st.spawnBySession[myKey] = (st.spawnBySession[myKey] || 0) + 1;
      return st.spawnBySession[myKey];
    });
    const configOptions = [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }];
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "N_" + wsTag + "_" + myIdx, configOptions } });
    return;
  }
  if (req.method === "session/load") {
    myKey = String(req.params?.cwd ?? "default");
    const wsTag = myKey.split(/[\\\\/]/).pop() || "default";
    myIdx = update((st) => {
      st.spawnBySession[myKey] = (st.spawnBySession[myKey] || 0) + 1;
      return st.spawnBySession[myKey];
    });
    const configOptions = [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }];
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: req.params?.sessionId || ("N_" + wsTag + "_" + myIdx), configOptions } });
    return;
  }
  if (req.method === "session/prompt") {
    const promptText = Array.isArray(req.params?.prompt)
      ? req.params.prompt.map((b) => b.text || "").join("\\n")
      : "";
    update((st) => {
      st.prompts.push({ key: myKey, idx: myIdx, text: promptText });
    });
    const failThisPrompt =
      myIdx === 1 &&
      (promptText.includes("BRIDGE_TURN_WITH_H") || promptText.includes("STAND_TURN_WITH_H"));
    if (failThisPrompt) {
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn", text: "Failed to construct executor: plan model not specified" } });
    } else {
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn", text: "REBUILT_OK_" + myIdx } });
    }
    return;
  }
});
`,
      "utf8",
    );

    const daemon = createTestDaemon(root);
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };
    const profile: HarnessProfile = {
      id: "agy-r4t10",
      displayName: "AGY R4T10",
      transport: "acp-stdio",
      command: process.execPath,
      args: [fakeAcpScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };
    let wrappedAcp: HarnessAdapter | undefined;
    const baseHooks = daemon.createRuntimeLifecycleHooks(() => wrappedAcp);
    const acpAdapter = new AcpHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      coldStartRetryDelaysMs: [10],
      onRuntimeInstanceBound: (sid, rtId) => baseHooks.onRuntimeInstanceBound!(sid, rtId),
      onRuntimeInstanceReplaced: (sid, prevId, nextId) => baseHooks.onRuntimeInstanceReplaced!(sid, prevId, nextId),
      onNativeSessionIdBound: (sid, nid, rtId) => baseHooks.onNativeSessionIdBound!(sid, nid, rtId),
      onSessionClosed: (sid, rtId) => baseHooks.onSessionClosed!(sid, rtId),
    });
    wrappedAcp = daemon.registerAdapter(acpAdapter, "agy-r4t10");

    // (a) Bridge task with pending handoff H
    const bridgeCwd = join(root, "bridge-ws");
    mkdirSync(bridgeCwd, { recursive: true });
    const bTask = await daemon.bridge.spawn({
      harnessId: "agy-r4t10",
      caller: "user",
      name: "r4t10-bridge",
      cwd: bridgeCwd,
      prompt: "BRIDGE_TURN_INIT",
    });
    const bDeadline = Date.now() + 4_000;
    while (Date.now() < bDeadline && daemon.bridge.resolveTask(bTask.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 15));
    }
    const setBridgeH = daemon.sessions.setPendingHandoffAtomic(bTask.sessionId, {
      context: "HANDOFF_BRIDGE_H",
      fallbackOnly: false,
    });
    expect(setBridgeH).toBeDefined();
    await daemon.bridge.send(bTask.taskId, { caller: "user", prompt: "BRIDGE_TURN_WITH_H" });
    const bDeadline2 = Date.now() + 4_000;
    while (
      Date.now() < bDeadline2 &&
      (daemon.bridge.resolveTask(bTask.taskId)?.status !== "idle" ||
        daemon.bridge.resolveTask(bTask.taskId)!.turnsCompleted < 2)
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    // Wait briefly for stateFile writes
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.sessions.getWithMetadata(bTask.sessionId)?.metadata.pendingHandoffContext).toBeUndefined();
    await daemon.bridge.send(bTask.taskId, { caller: "user", prompt: "BRIDGE_FOLLOWUP_NO_H" });
    const bDeadline3 = Date.now() + 4_000;
    while (Date.now() < bDeadline3 && daemon.bridge.resolveTask(bTask.taskId)!.turnsCompleted < 3) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // (b) Standalone session with pending handoff H
    const standCwd = join(root, "stand-ws");
    mkdirSync(standCwd, { recursive: true });
    const standSid = "sess_r4t10_standalone";
    const standDigest = createHash("sha256").update("HANDOFF_STANDALONE_H", "utf8").digest("hex");
    daemon.sessions.upsert(
      {
        sessionId: standSid,
        harnessId: "agy-r4t10",
        runtimeTier: "L1",
        modelTarget: { harnessId: "agy-r4t10", providerId: "agy-r4t10", modelId: "m1" },
        cwd: standCwd,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        mode: "session",
        scopeId: `session:${standSid}`,
        metadata: {
          pendingHandoffContext: "HANDOFF_STANDALONE_H",
          pendingHandoffDigest: standDigest,
          pendingHandoffGeneration: 1,
          handoffFallbackOnly: false,
        },
      },
    );
    const sRes1 = await fetch(`${conn.url}/api/sessions/${standSid}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "STAND_TURN_WITH_H" }),
    });
    expect(sRes1.status).toBe(200);
    expect(daemon.sessions.getWithMetadata(standSid)?.metadata.pendingHandoffContext).toBeUndefined();
    const sRes2 = await fetch(`${conn.url}/api/sessions/${standSid}/turn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "STAND_FOLLOWUP_NO_H" }),
    });
    expect(sRes2.status).toBe(200);

    const recorded = JSON.parse(readFileSync(stateFile, "utf8")) as {
      prompts: Array<{ key: string; idx: number; text: string }>;
    };
    const bPrompts = recorded.prompts.filter((p) => p.key === bridgeCwd);
    expect(bPrompts.some((p) => p.idx === 2 && p.text.includes("BRIDGE_TURN_WITH_H") && p.text.includes("HANDOFF_BRIDGE_H")), JSON.stringify(bPrompts)).toBe(true);
    expect(bPrompts.find((p) => p.text.includes("BRIDGE_FOLLOWUP_NO_H"))?.text).not.toContain("HANDOFF_BRIDGE_H");
    const sPrompts = recorded.prompts.filter((p) => p.key === standCwd);
    expect(sPrompts.some((p) => p.idx === 2 && p.text.includes("STAND_TURN_WITH_H") && p.text.includes("HANDOFF_STANDALONE_H")), JSON.stringify(sPrompts)).toBe(true);
    expect(sPrompts.find((p) => p.text.includes("STAND_FOLLOWUP_NO_H"))?.text).not.toContain("HANDOFF_STANDALONE_H");

    // (c) Unrelated instance G3 cannot clear unconsumed handoff H
    const keptH = daemon.sessions.setPendingHandoffAtomic(standSid, {
      context: "HANDOFF_G3_KEEP",
      fallbackOnly: false,
    })!;
    expect(keptH).toBeDefined();
    const clearedByWrongInst = daemon.sessions.consumePendingHandoffIfMatching(standSid, {
      expectedDigest: keptH.digest,
      expectedGeneration: keptH.generation,
      verifyRuntimeInstance: () => daemon.getSessionRuntimeInstanceId(standSid) === "rt_unrelated_g3",
    });
    expect(clearedByWrongInst).toBe(false);
    expect(daemon.sessions.getWithMetadata(standSid)?.metadata.pendingHandoffContext).toBe("HANDOFF_G3_KEEP");
  }, 15_000);

  it("closes G2-R5-06 (R5-T06): real Codex adapter held inside async getMcpServers() on G1 cannot terminate, replace, or unpin active G2", async () => {
    const root = makeTempDir("plexus-r5t06-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const fakeCodexScript = join(root, "fake-codex-r5t06.mjs");
    const stateFile = join(root, "codex-r5t06-state.json");
    writeFileSync(stateFile, JSON.stringify({ spawns: 0 }), "utf8");
    writeFileSync(
      fakeCodexScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.spawns += 1;
const myThread = "thr_r5t06_" + st.spawns;
writeFileSync(stateFile, JSON.stringify(st), "utf8");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: myThread } } });
  } else if (msg.method === "turn/start") {
    const tid = "turn_" + Date.now();
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId: tid, delta: "OK:" + myThread } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: tid, status: "completed" } } });
    }, 10);
  }
});
`,
      "utf8",
    );

    const daemon = createTestDaemon(root);
    const conn = await daemon.start();
    const profile: HarnessProfile = {
      id: "codex-r5t06",
      displayName: "Codex R5T06",
      transport: "codex-app-server",
      command: process.execPath,
      args: [fakeCodexScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    };

    let mcpCallCount = 0;
    let mcpEntered!: () => void;
    const mcpEnteredP = new Promise<void>((r) => {
      mcpEntered = r;
    });
    let releaseMcp!: () => void;
    const mcpGate = new Promise<void>((r) => {
      releaseMcp = r;
    });
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex-r5t06"));
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      getMcpServers: async () => {
        mcpCallCount += 1;
        if (mcpCallCount === 1) {
          mcpEntered();
          await mcpGate;
        }
        return [];
      },
      ...hooks,
    });
    daemon.registerAdapter(codexAdapter, "codex-r5t06");

    const g1SpawnP = daemon.bridge.spawn({
      harnessId: "codex-r5t06",
      caller: "user",
      name: "r5t06-task",
      cwd: workDir,
      prompt: "G1_HELD_MCP",
    });
    const g1SettledP = g1SpawnP.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    await mcpEnteredP;
    const taskRow = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r5t06-task")!;
    await daemon.bridge.stop(taskRow.taskId, { cascade: true });

    // Start G2 on the EXACT SAME logical session while G1 is still suspended inside getMcpServers()!
    await daemon.bridge.send(taskRow.taskId, { caller: "user", prompt: "G2_FIRST_TURN" });
    const g2Deadline = Date.now() + 4_000;
    while (Date.now() < g2Deadline && daemon.bridge.resolveTask(taskRow.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 15));
    }
    const g2Inst = daemon.getSessionRuntimeInstanceId(taskRow.sessionId)!;
    const g2Status = await codexAdapter.runtime.getSessionStatus(taskRow.sessionId);
    expect(g2Inst).toBeTruthy();
    expect(g2Status?.nativeSessionId).toBe("thr_r5t06_1");

    // Release stale G1's getMcpServers() -> G1 MUST reject without terminating or unpinning G2!
    releaseMcp();
    expect(await g1SettledP).toBe("rejected");
    expect(daemon.getSessionRuntimeInstanceId(taskRow.sessionId)).toBe(g2Inst);
    expect((await codexAdapter.runtime.getSessionStatus(taskRow.sessionId))?.nativeSessionId).toBe("thr_r5t06_1");

    // Subsequent real turn on G2 MUST succeed cleanly on the original live G2 handle!
    await daemon.bridge.send(taskRow.taskId, { caller: "user", prompt: "G2_SECOND_TURN" });
    const g2Deadline2 = Date.now() + 4_000;
    while (
      Date.now() < g2Deadline2 &&
      (daemon.bridge.resolveTask(taskRow.taskId)?.status !== "idle" ||
        daemon.bridge.resolveTask(taskRow.taskId)!.turnsCompleted < 2)
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.bridge.resolveTask(taskRow.taskId)?.lastResult).toContain("OK:thr_r5t06_1");
  }, 15_000);

  it("closes G2-R6-04 (R6-T04): delayed Codex native resume for detached S1/N cannot terminate, unpin, or replace newly attached S2/N", async () => {
    const root = makeTempDir("plexus-r6t04-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const fakeCodexScript = join(root, "fake-codex-r6t04.mjs");
    const stateFile = join(root, "codex-r6t04-state.json");
    writeFileSync(stateFile, JSON.stringify({ instanceSeq: 0 }), "utf8");
    writeFileSync(
      fakeCodexScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.instanceSeq += 1;
const mySeq = st.instanceSeq;
writeFileSync(stateFile, JSON.stringify(st), "utf8");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params?.threadId || "thr_shared_N" } } });
  } else if (msg.method === "turn/start") {
    const tid = "turn_" + Date.now();
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId: tid, delta: "INST_" + mySeq } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: tid, status: "completed" } } });
    }, 10);
  }
});
`,
      "utf8",
    );

    const daemon = createTestDaemon(root);
    const conn = await daemon.start();
    const profile: HarnessProfile = {
      id: "codex-r6t04",
      displayName: "Codex R6T04",
      transport: "codex-app-server",
      command: process.execPath,
      args: [fakeCodexScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    };
    let mcpCall = 0;
    let s1McpEntered!: () => void;
    const s1McpEnteredP = new Promise<void>((r) => {
      s1McpEntered = r;
    });
    let releaseS1Mcp!: () => void;
    const s1McpGate = new Promise<void>((r) => {
      releaseS1Mcp = r;
    });
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex-r6t04"));
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      getMcpServers: async () => {
        mcpCall += 1;
        if (mcpCall === 1) {
          s1McpEntered();
          await s1McpGate;
        }
        return [];
      },
      ...hooks,
    });
    daemon.registerAdapter(codexAdapter, "codex-r6t04");

    const taskA = (
      await daemon.bridge.attach({
        harnessId: "codex-r6t04",
        nativeSessionId: "thr_shared_N",
        cwd: workDir,
        caller: "user",
      })
    ).task;
    const staleSendAP = daemon.bridge.send(taskA.taskId, { caller: "user", prompt: "S1_HELD_RESUME" });
    await s1McpEnteredP;

    // Detach S1/N while S1's resume is paused inside getMcpServers()!
    await daemon.bridge.detach(taskA.taskId, { caller: "user" });

    // Reattach the exact same native thread N as Task B (different logical session S2) & finish turn 1!
    const taskB = (
      await daemon.bridge.attach({
        harnessId: "codex-r6t04",
        nativeSessionId: "thr_shared_N",
        cwd: workDir,
        caller: "user",
      })
    ).task;
    expect(taskB.sessionId).not.toBe(taskA.sessionId);
    await daemon.bridge.send(taskB.taskId, { caller: "user", prompt: "S2_TURN_1" });
    const bDead = Date.now() + 4_000;
    while (Date.now() < bDead && daemon.bridge.resolveTask(taskB.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 15));
    }
    const bInst = daemon.getSessionRuntimeInstanceId(taskB.sessionId)!;
    expect(bInst).toBeTruthy();
    expect((await codexAdapter.runtime.getSessionStatus(taskB.sessionId))?.nativeSessionId).toBe("thr_shared_N");

    // Release S1's delayed MCP resolution -> MUST reject without terminating or unpinning S2/N!
    releaseS1Mcp();
    await expect(staleSendAP).rejects.toThrow();
    expect(daemon.getSessionRuntimeInstanceId(taskB.sessionId)).toBe(bInst);
    expect((await codexAdapter.runtime.getSessionStatus(taskB.sessionId))?.nativeSessionId).toBe("thr_shared_N");

    // S2/N remains live and executes Turn 2 cleanly on the same handle (`INST_1`)!
    await daemon.bridge.send(taskB.taskId, { caller: "user", prompt: "S2_TURN_2" });
    const bDead2 = Date.now() + 4_000;
    while (
      Date.now() < bDead2 &&
      (daemon.bridge.resolveTask(taskB.taskId)?.status !== "idle" ||
        daemon.bridge.resolveTask(taskB.taskId)!.turnsCompleted < 2)
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.bridge.resolveTask(taskB.taskId)?.lastResult).toContain("INST_1");
  }, 15_000);

  it("closes G2-R7-07 (R7-T07): captured idle Codex writer becoming active during competing MCP acquisition rejects 409 with zero second thread/resume and zero disruption, and Standalone /turn observes Bridge lock", async () => {
    const root = makeTempDir("plexus-r7t07-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const fakeCodexScript = join(root, "fake-codex-r7t07.mjs");
    const stateFile = join(root, "codex-r7t07-state.json");
    writeFileSync(stateFile, JSON.stringify({ instanceSeq: 0, resumeCalls: 0 }), "utf8");
    writeFileSync(
      fakeCodexScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.instanceSeq += 1;
const mySeq = st.instanceSeq;
writeFileSync(stateFile, JSON.stringify(st), "utf8");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
    const cur = JSON.parse(readFileSync(stateFile, "utf8"));
    if (msg.method === "thread/resume") cur.resumeCalls += 1;
    writeFileSync(stateFile, JSON.stringify(cur), "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params?.threadId || "thr_r7t07_N" } } });
  } else if (msg.method === "turn/start") {
    const tid = "turn_" + Date.now() + "_" + mySeq;
    const text = String(msg.params?.input?.[0]?.text ?? "");
    const delayMs = text.includes("HOLD_S1_ACTIVE") ? 220 : 10;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId: tid, delta: "INST_" + mySeq } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: tid, status: "completed" } } });
    }, delayMs);
  }
});
`,
      "utf8",
    );

    const daemon = createTestDaemon(root);
    const conn = await daemon.start();
    const profile: HarnessProfile = {
      id: "codex-r7t07",
      displayName: "Codex R7T07",
      transport: "codex-app-server",
      command: process.execPath,
      args: [fakeCodexScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    };
    let mcpCall = 0;
    let s2McpEntered!: () => void;
    const s2McpEnteredP = new Promise<void>((r) => {
      s2McpEntered = r;
    });
    let releaseS2Mcp!: () => void;
    const s2McpGate = new Promise<void>((r) => {
      releaseS2Mcp = r;
    });
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex-r7t07"));
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      getMcpServers: async () => {
        mcpCall += 1;
        if (mcpCall === 2) {
          s2McpEntered();
          await s2McpGate;
        }
        return [];
      },
      ...hooks,
    });
    daemon.registerAdapter(codexAdapter, "codex-r7t07");

    // 1. Standalone S1 opens idle Codex handle holding native thread N.
    const s1 = await codexAdapter.runtime.spawnSession({
      sessionId: "sess_s1_r7t07",
      cwd: workDir,
      modelTarget: { harnessId: "codex-r7t07", providerId: "codex-r7t07", modelId: "default" },
      permissionPolicy: "auto-edit",
      role: "standalone-s1",
    });
    daemon.sessions.upsert(s1, { mode: "session", scopeId: "session:sess_s1_r7t07", metadata: {} });
    expect(s1.nativeSessionId).toBe("thr_r7t07_N");
    const s1Inst = daemon.getSessionRuntimeInstanceId("sess_s1_r7t07")!;

    // 2. Attach N as Bridge task S2 (allowed because S1 is idle).
    const taskS2 = (
      await daemon.bridge.attach({
        harnessId: "codex-r7t07",
        nativeSessionId: "thr_r7t07_N",
        cwd: workDir,
        caller: "user",
      })
    ).task;

    // 3. Standalone direct-turn admission MUST now reject 409 observing Bridge's normalized writer lock!
    const blockedTurnRes = await fetch(`${conn.url}/api/sessions/sess_s1_r7t07/turn`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "SHOULD_BE_BLOCKED_409" }),
    });
    expect(blockedTurnRes.status).toBe(409);

    // 4. Begin S2 resume (captures S1 as idle predecessor) and pause inside getMcpServers().
    const s2SendP = daemon.bridge.send(taskS2.taskId, { caller: "user", prompt: "S2_COMPETING" });
    await s2McpEnteredP;

    // 5. Captured S1 becomes active before S2 exits getMcpServers()!
    const s1TurnP = codexAdapter.runtime.sendTurn({
      sessionId: "sess_s1_r7t07",
      prompt: "HOLD_S1_ACTIVE",
      timeoutMs: 5_000,
    });
    await new Promise((r) => setTimeout(r, 25));

    // 6. Release S2's MCP acquisition -> MUST reject 409 with ZERO second thread/resume & zero S1 disruption!
    releaseS2Mcp();
    await expect(s2SendP).rejects.toMatchObject({ status: 409, code: "native_session_already_bound" });
    const s1Outcome = await s1TurnP;
    expect(s1Outcome.status).toBe("completed");
    expect(s1Outcome.text).toContain("INST_1");
    expect(daemon.getSessionRuntimeInstanceId("sess_s1_r7t07")).toBe(s1Inst);
    const stAfter = JSON.parse(readFileSync(stateFile, "utf8")) as { resumeCalls: number };
    expect(stAfter.resumeCalls).toBe(0);

    // ---- R8-T06: Standalone /wake and GroupService.addMember() observe normalized native writer lock ----
    // 1. Standalone /wake against S1 while Bridge S2 owns N -> 409 with zero transcript mutation!
    const s1TxBefore = daemon.transcripts.list("sess_s1_r7t07").length;
    const wakeBlocked = await fetch(`${conn.url}/api/sessions/sess_s1_r7t07/wake`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "MUST_BE_BLOCKED_WAKE" }),
    });
    expect(wakeBlocked.status).toBe(409);
    expect(daemon.transcripts.list("sess_s1_r7t07").length).toBe(s1TxBefore);

    // 2. Detach S2 so only Standalone S1 remains, mark S1 active (`running`), then GroupService.addMember() MUST reject 409!
    await daemon.bridge.detach(taskS2.taskId, { caller: "user" });
    daemon.sessions.updateStatus("sess_s1_r7t07", "running", Date.now());
    const { GroupService } = await import("../src/modes/group/group-service.js");
    const { KanbanService } = await import("../src/modes/kanban/kanban-service.js");
    const groups = new GroupService(daemon, new KanbanService(daemon));
    const grp = groups.createGroup({ name: "r8t06-grp", cwd: workDir });
    expect(() =>
      groups.addMember(grp.id, {
        harnessId: "codex-r7t07",
        nativeSessionId: "thr_r7t07_N",
        alias: "s1dup",
      }),
    ).toThrow(/already|owned|active/i);
    expect(groups.getGroup(grp.id)?.members).toHaveLength(0);
    daemon.sessions.updateStatus("sess_s1_r7t07", "idle", Date.now());

    // ---- R9-T05: In-flight Standalone /wake on idle-recorded S1 holds writer lease against Bridge attach & Group addMember ----
    const inFlightWakeP = daemon.wakeSessionInLane("sess_s1_r7t07", "HOLD_S1_ACTIVE");
    await new Promise((r) => setTimeout(r, 40));
    expect(daemon.sessions.get("sess_s1_r7t07")?.status).toBe("idle");
    await expect(
      daemon.bridge.attach({ harnessId: "codex-r7t07", nativeSessionId: "thr_r7t07_N", cwd: workDir, caller: "user" }),
    ).rejects.toMatchObject({ status: 409, code: "native_session_already_bound" });
    expect(() =>
      groups.addMember(grp.id, { harnessId: "codex-r7t07", nativeSessionId: "thr_r7t07_N", alias: "inFlightDup" }),
    ).toThrow(/active|in-flight|bound/i);
    expect(await inFlightWakeP).toBe(true);
  }, 15_000);

  it("closes G2-R15-02 (R15-T02): DELETE during paused Codex getMcpServers() prevents late S1 spawn/thread/resume while S2 initializes", async () => {
    const root = makeTempDir("plexus-r15t02-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const fakeCodexScript = join(root, "fake-codex-r15t02.mjs");
    const stateFile = join(root, "codex-r15t02-state.json");
    const s2ResumeEnteredFile = join(root, "s2-resume-entered");
    const releaseS2ResumeFile = join(root, "release-s2-resume");
    writeFileSync(stateFile, JSON.stringify({ spawnCount: 0, resumeCalls: 0 }), "utf8");
    writeFileSync(
      fakeCodexScript,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const s2ResumeEnteredFile = ${JSON.stringify(s2ResumeEnteredFile)};
const releaseS2ResumeFile = ${JSON.stringify(releaseS2ResumeFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.spawnCount += 1;
const mySeq = st.spawnCount;
writeFileSync(stateFile, JSON.stringify(st), "utf8");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
    const cur = JSON.parse(readFileSync(stateFile, "utf8"));
    if (msg.method === "thread/resume") cur.resumeCalls += 1;
    writeFileSync(stateFile, JSON.stringify(cur), "utf8");
    const respond = () => send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params?.threadId || "thr_r15_t02_N" } } });
    if (msg.method === "thread/resume" && mySeq === 1) {
      writeFileSync(s2ResumeEnteredFile, "1", "utf8");
      const timer = setInterval(() => {
        if (existsSync(releaseS2ResumeFile)) {
          clearInterval(timer);
          respond();
        }
      }, 15);
    } else {
      respond();
    }
  } else if (msg.method === "turn/start") {
    const tid = "turn_" + Date.now() + "_" + mySeq;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId: tid, delta: "INST_" + mySeq } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: tid, status: "completed" } } });
    }, 10);
  }
});
`,
      "utf8",
    );

    const daemon = createTestDaemon(root);
    const conn = await daemon.start();
    const profile: HarnessProfile = {
      id: "codex-r15t02",
      displayName: "Codex R15T02",
      transport: "codex-app-server",
      command: process.execPath,
      args: [fakeCodexScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    };
    let mcpCall = 0;
    let s1McpEntered!: () => void;
    const s1McpEnteredP = new Promise<void>((r) => { s1McpEntered = r; });
    let releaseS1Mcp!: () => void;
    const s1McpGate = new Promise<void>((r) => { releaseS1Mcp = r; });
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex-r15t02"));
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => conn.url,
      harnessStateDir: daemon.paths.harnessStateDir,
      getMcpServers: async () => {
        mcpCall += 1;
        if (mcpCall === 1) {
          s1McpEntered();
          await s1McpGate;
        }
        return [];
      },
      ...hooks,
    });
    daemon.registerAdapter(codexAdapter, "codex-r15t02");

    // 1. S1 attaches to N and pauses inside getMcpServers().
    const taskS1 = (
      await daemon.bridge.attach({ harnessId: "codex-r15t02", nativeSessionId: "thr_r15_t02_N", cwd: workDir, caller: "user" })
    ).task;
    const s1SendP = daemon.bridge.send(taskS1.taskId, { caller: "user", prompt: "S1_STALE_RESUME" });
    await s1McpEnteredP;

    // 2. HTTP DELETE removes S1 cleanly while S1 is still inside getMcpServers().
    const delRes = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(taskS1.sessionId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(delRes.status).toBe(200);

    // 3. S2 attaches to the same thread N and pauses mid-thread/resume (not yet bound in this.sessions!).
    const taskS2 = (
      await daemon.bridge.attach({ harnessId: "codex-r15t02", nativeSessionId: "thr_r15_t02_N", cwd: workDir, caller: "user" })
    ).task;
    const s2SendP = daemon.bridge.send(taskS2.taskId, { caller: "user", prompt: "S2_TURN_1" });
    const enterDead = Date.now() + 5_000;
    while (Date.now() < enterDead && !existsSync(s2ResumeEnteredFile)) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(s2ResumeEnteredFile)).toBe(true);
    expect(await codexAdapter.runtime.getSessionStatus(taskS2.sessionId)).toBeUndefined();

    // 4. Release S1's MCP barrier -> S1 MUST abort with ZERO spawns & ZERO thread/resume RPCs!
    releaseS1Mcp();
    await expect(s1SendP).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 60));
    const stMid = JSON.parse(readFileSync(stateFile, "utf8")) as { spawnCount: number; resumeCalls: number };
    expect(stMid.spawnCount).toBe(1);
    expect(stMid.resumeCalls).toBe(1);

    // 5. Release S2's thread/resume -> S2 completes Turn 1 cleanly on INST_1!
    writeFileSync(releaseS2ResumeFile, "1", "utf8");
    await s2SendP;
    const doneDead = Date.now() + 5_000;
    while (Date.now() < doneDead && daemon.bridge.resolveTask(taskS2.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.bridge.resolveTask(taskS2.taskId)?.status).toBe("idle");
    expect(daemon.bridge.resolveTask(taskS2.taskId)?.lastResult).toContain("INST_1");
  }, 15_000);

  it("closes G2-R16-05 (R16-T05a/b): DELETE reaps ACP child hung in initialize, and invalidated session/resume failure never falls back to session/load", async () => {
    // ---- R16-T05a: Hung initialize RPC reaped on HTTP DELETE ----
    const rootA = makeTempDir("plexus-r16t05a-");
    const workDirA = join(rootA, "workspace");
    mkdirSync(workDirA, { recursive: true });
    const pidFile = join(rootA, "acp-child.pid");
    const fakeAcpHang = join(rootA, "fake-acp-hang.mjs");
    writeFileSync(
      fakeAcpHang,
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
    // Intentionally never reply to initialize.
  }
});
`,
      "utf8",
    );

    const daemonA = createTestDaemon(rootA);
    const connA = await daemonA.start();
    const profileA: HarnessProfile = {
      id: "acp-r16t05a",
      displayName: "ACP R16T05a",
      transport: "acp-stdio",
      command: process.execPath,
      args: [fakeAcpHang],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };
    const hooksA = daemonA.createRuntimeLifecycleHooks(() => daemonA.getAdapter("acp-r16t05a"));
    const acpA = new AcpHarnessAdapter({
      profile: profileA,
      providers: daemonA.providers,
      gateway: daemonA.gateway,
      getGatewayBaseUrl: () => connA.url,
      harnessStateDir: daemonA.paths.harnessStateDir,
      coldStartRetryDelaysMs: [],
      ...hooksA,
    });
    daemonA.registerAdapter(acpA, "acp-r16t05a");

    const tA = (
      await daemonA.bridge.attach({ harnessId: "acp-r16t05a", nativeSessionId: "acp_nat_hang", cwd: workDirA, caller: "user" })
    ).task;
    const sendAP = daemonA.bridge.send(tA.taskId, { caller: "user", prompt: "HANG_INIT" });
    const sendASettled = sendAP.then(
      () => ({ ok: true as const }),
      (err) => ({ ok: false as const, err }),
    );
    const pidDead = Date.now() + 5_000;
    while (Date.now() < pidDead && !existsSync(pidFile)) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
          return false;
        }
        throw err;
      }
    };
    expect(isPidAlive(childPid)).toBe(true);

    const delRes = await fetch(`${connA.url}/api/sessions/${encodeURIComponent(tA.sessionId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${connA.token}` },
    });
    expect(delRes.status).toBe(200);
    expect((await sendASettled).ok).toBe(false);
    const reapDead = Date.now() + 2_500;
    while (Date.now() < reapDead && isPidAlive(childPid)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isPidAlive(childPid)).toBe(false);

    // ---- R16-T05b: session/resume failure after acquisition invalidation NEVER sends session/load ----
    const rootB = makeTempDir("plexus-r16t05b-");
    const workDirB = join(rootB, "workspace");
    mkdirSync(workDirB, { recursive: true });
    const stateFileB = join(rootB, "acp-r16t05b-state.json");
    const resumeEnteredFile = join(rootB, "resume-entered");
    const failResumeFile = join(rootB, "fail-resume");
    writeFileSync(stateFileB, JSON.stringify({ resumeCalls: 0, loadCalls: 0 }), "utf8");
    const fakeAcpFallback = join(rootB, "fake-acp-fallback.mjs");
    writeFileSync(
      fakeAcpFallback,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const stateFile = ${JSON.stringify(stateFileB)};
const resumeEnteredFile = ${JSON.stringify(resumeEnteredFile)};
const failResumeFile = ${JSON.stringify(failResumeFile)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} }, loadSession: true },
      },
    });
  } else if (msg.method === "session/resume") {
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    st.resumeCalls += 1;
    writeFileSync(stateFile, JSON.stringify(st), "utf8");
    writeFileSync(resumeEnteredFile, "1", "utf8");
    const timer = setInterval(() => {
      if (existsSync(failResumeFile)) {
        clearInterval(timer);
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "resume_failed" } });
      }
    }, 15);
  } else if (msg.method === "session/load") {
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    st.loadCalls += 1;
    writeFileSync(stateFile, JSON.stringify(st), "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId } });
  }
});
`,
      "utf8",
    );

    const daemonB = createTestDaemon(rootB);
    const connB = await daemonB.start();
    const profileB: HarnessProfile = {
      id: "acp-r16t05b",
      displayName: "ACP R16T05b",
      transport: "acp-stdio",
      command: process.execPath,
      args: [fakeAcpFallback],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };
    const hooksB = daemonB.createRuntimeLifecycleHooks(() => daemonB.getAdapter("acp-r16t05b"));
    const acpB = new AcpHarnessAdapter({
      profile: profileB,
      providers: daemonB.providers,
      gateway: daemonB.gateway,
      getGatewayBaseUrl: () => connB.url,
      harnessStateDir: daemonB.paths.harnessStateDir,
      coldStartRetryDelaysMs: [],
      ...hooksB,
    });
    daemonB.registerAdapter(acpB, "acp-r16t05b");

    const tB = (
      await daemonB.bridge.attach({ harnessId: "acp-r16t05b", nativeSessionId: "acp_nat_fb", cwd: workDirB, caller: "user" })
    ).task;
    const sendBP = daemonB.bridge.send(tB.taskId, { caller: "user", prompt: "RESUME_THEN_FAIL" });
    const sendBSettled = sendBP.then(
      () => ({ ok: true as const }),
      (err) => ({ ok: false as const, err }),
    );
    const resDead = Date.now() + 5_000;
    while (Date.now() < resDead && !existsSync(resumeEnteredFile)) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(resumeEnteredFile)).toBe(true);

    // Invalidate acquisition and trigger session/resume error (before child exit completes) — MUST NOT send session/load!
    daemonB.invalidateSessionAcquisitions(tB.sessionId);
    writeFileSync(failResumeFile, "1", "utf8");
    expect((await sendBSettled).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    const stB = JSON.parse(readFileSync(stateFileB, "utf8")) as { resumeCalls: number; loadCalls: number };
    expect(stB.resumeCalls).toBe(1);
    expect(stB.loadCalls).toBe(0);
  }, 15_000);

  it("R17-T04a/b: concurrent ACP stop() + detach() / DELETE waits for pending session/close before releasing teardown leases", async () => {
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
          return false;
        }
        throw err;
      }
    };

    for (const mode of ["detach", "delete"] as const) {
      const root = makeTempDir(`plexus-r17t04-${mode}-`);
      const workDir = join(root, "workspace");
      mkdirSync(workDir, { recursive: true });
      const pidFile = join(root, "child.pid");
      const closeEnteredFile = join(root, "close-entered");
      const releaseCloseFile = join(root, "release-close");
      const fakeAcpClose = join(root, "fake-acp-close-barrier.mjs");
      writeFileSync(
        fakeAcpClose,
        `import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const closeEnteredFile = ${JSON.stringify(closeEnteredFile)};
const releaseCloseFile = ${JSON.stringify(releaseCloseFile)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      },
    });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TURN_OK" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    writeFileSync(closeEnteredFile, "1", "utf8");
    const timer = setInterval(() => {
      if (existsSync(releaseCloseFile)) {
        clearInterval(timer);
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }, 10);
  }
});
`,
        "utf8",
      );

      const daemon = createTestDaemon(root);
      const conn = await daemon.start();
      const harnessId = `acp-r17t04-${mode}`;
      const profile: HarnessProfile = {
        id: harnessId,
        displayName: `ACP R17T04 ${mode}`,
        transport: "acp-stdio",
        command: process.execPath,
        args: [fakeAcpClose],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      };
      const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter(harnessId));
      const acp = new AcpHarnessAdapter({
        profile,
        providers: daemon.providers,
        gateway: daemon.gateway,
        getGatewayBaseUrl: () => conn.url,
        harnessStateDir: daemon.paths.harnessStateDir,
        coldStartRetryDelaysMs: [],
        ...hooks,
      });
      daemon.registerAdapter(acp, harnessId);
      const groups = new GroupService(daemon, new KanbanService(daemon));
      const grp = groups.createGroup({ name: `R17T04-${mode}`, cwd: workDir });

      const nativeId = `acp_nat_r17t04_${mode}`;
      const task = (
        await daemon.bridge.attach({ harnessId, nativeSessionId: nativeId, cwd: workDir, caller: "user" })
      ).task;
      await daemon.bridge.send(task.taskId, { caller: "user", prompt: "TURN_1" });
      const idleDead = Date.now() + 5_000;
      while (Date.now() < idleDead && daemon.bridge.resolveTask(task.taskId)?.status !== "idle") {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(daemon.bridge.resolveTask(task.taskId)?.status).toBe("idle");
      expect(existsSync(pidFile)).toBe(true);
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(isPidAlive(childPid)).toBe(true);

      // Start stop(), wait until real ACP child is held inside session/close.
      const stopP = daemon.bridge.stop(task.taskId, { caller: "user" });
      const closeDead = Date.now() + 5_000;
      while (Date.now() < closeDead && !existsSync(closeEnteredFile)) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(existsSync(closeEnteredFile)).toBe(true);

      // Concurrently launch detach() or HTTP DELETE while session/close is still pending.
      let exitSettled = false;
      const exitP = (
        mode === "detach"
          ? daemon.bridge.detach(task.taskId, { caller: "user" })
          : fetch(`${conn.url}/api/sessions/${encodeURIComponent(task.sessionId)}`, {
              method: "DELETE",
              headers: { Authorization: `Bearer ${conn.token}` },
            })
      ).finally(() => {
        exitSettled = true;
      });

      await new Promise((r) => setTimeout(r, 120));
      expect(exitSettled).toBe(false);
      expect(isPidAlive(childPid)).toBe(true);
      await expect(
        daemon.bridge.attach({ harnessId, nativeSessionId: nativeId, cwd: workDir, caller: "user" }),
      ).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId, nativeSessionId: nativeId, alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);

      // Release session/close barrier; both stop() and detach()/DELETE complete, child exits (ESRCH), re-bind succeeds.
      writeFileSync(releaseCloseFile, "1", "utf8");
      await stopP;
      const exitRes = await exitP;
      if (mode === "delete") {
        expect((exitRes as Response).status).toBe(200);
      }
      const reapDead = Date.now() + 2_500;
      while (Date.now() < reapDead && isPidAlive(childPid)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(isPidAlive(childPid)).toBe(false);
      const rebound = (
        await daemon.bridge.attach({ harnessId, nativeSessionId: nativeId, cwd: workDir, caller: "user" })
      ).task;
      expect(rebound.nativeSessionId).toBe(nativeId);
    }
  }, 20_000);

  it("R18-T03a/b: Codex wake cancel bounds unanswered turn/interrupt and preserves successor turn on delayed interrupt", async () => {
    const makeFakeCodexScript = (dir: string, files: { interruptEntered: string; releaseInterrupt: string; completeTurn1: string }) => {
      const scriptPath = join(dir, "fake-codex-interrupt.mjs");
      writeFileSync(
        scriptPath,
        `import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const interruptEntered = ${JSON.stringify(files.interruptEntered)};
const releaseInterrupt = ${JSON.stringify(files.releaseInterrupt)};
const completeTurn1 = ${JSON.stringify(files.completeTurn1)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let turnSeq = 0;
let activeThreadId = "thr_r18_t03";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    activeThreadId = msg.params?.threadId ?? activeThreadId;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: activeThreadId } } });
  } else if (msg.method === "turn/start") {
    turnSeq += 1;
    const tid = "turn_" + turnSeq;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
    if (!existsSync(completeTurn1) && turnSeq === 1) {
      const timer = setInterval(() => {
        if (existsSync(completeTurn1)) {
          clearInterval(timer);
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: activeThreadId, turn: { id: tid, status: "completed" } } });
        }
      }, 15);
    } else {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: tid, delta: "TURN2_OK" } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: activeThreadId, turn: { id: tid, status: "completed" } } });
    }
  } else if (msg.method === "turn/interrupt") {
    writeFileSync(interruptEntered, String(msg.params?.turnId ?? ""), "utf8");
    const timer = setInterval(() => {
      if (existsSync(releaseInterrupt)) {
        clearInterval(timer);
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }, 15);
  }
});
`,
        "utf8",
      );
      return scriptPath;
    };

    const makeCodexDaemon = async (prefix: string) => {
      const root = makeTempDir(prefix);
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const files = {
        interruptEntered: join(root, "interrupt-entered"),
        releaseInterrupt: join(root, "release-interrupt"),
        completeTurn1: join(root, "complete-turn1"),
      };
      const scriptPath = makeFakeCodexScript(root, files);
      const daemon = createTestDaemon(root);
      const conn = await daemon.start();
      const harnessId = `codex-${prefix}`;
      const profile: HarnessProfile = {
        id: harnessId,
        displayName: `Codex ${prefix}`,
        transport: "codex-app-server",
        command: process.execPath,
        args: [scriptPath],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      };
      const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter(harnessId));
      const adapter = new CodexAppServerHarnessAdapter({
        profile,
        providers: daemon.providers,
        gateway: daemon.gateway,
        getGatewayBaseUrl: () => conn.url,
        harnessStateDir: daemon.paths.harnessStateDir,
        ...hooks,
      });
      daemon.registerAdapter(adapter, harnessId);
      const sid = `sess_${prefix}`;
      const spawned = await adapter.runtime.spawnSession({
        sessionId: sid,
        cwd: workDir,
        modelTarget: { harnessId, providerId: harnessId, modelId: "default" },
        permission: "write",
        permissionPolicy: "auto-edit",
      });
      daemon.sessions.upsert(spawned, {
        mode: "session",
        scopeId: `session:${sid}`,
        metadata: { effectivePermissionPolicy: "auto-edit" },
      });
      return { root, workDir, files, daemon, conn, harnessId, sid };
    };

    // (a) Unanswered turn/interrupt on Standalone /wake completes cleanly & frees lane for DELETE.
    {
      const env = await makeCodexDaemon("r18t03a");
      const wakeP = fetch(`${env.conn.url}/api/sessions/${env.sid}/wake`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "WAKE_HANG" }),
      });
      await new Promise((r) => setTimeout(r, 120));
      const cancelRes = await fetch(`${env.conn.url}/api/sessions/${env.sid}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.conn.token}` },
      });
      expect(cancelRes.status).toBe(200);
      const wakeRes = await wakeP;
      expect(wakeRes.status).toBe(404);
      const delRes = await fetch(`${env.conn.url}/api/sessions/${env.sid}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${env.conn.token}` },
      });
      expect(delRes.status).toBe(200);
    }

    // (b) Delayed turn/interrupt response after turn 1 completes & successor turn 2 starts preserves turn 2!
    {
      const env = await makeCodexDaemon("r18t03b");
      const wake1P = fetch(`${env.conn.url}/api/sessions/${env.sid}/wake`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "WAKE_1" }),
      });
      await new Promise((r) => setTimeout(r, 120));
      const cancelP = fetch(`${env.conn.url}/api/sessions/${env.sid}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.conn.token}` },
      });
      const intDead = Date.now() + 3_000;
      while (Date.now() < intDead && !existsSync(env.files.interruptEntered)) {
        await new Promise((r) => setTimeout(r, 15));
      }
      // Complete turn 1 while interrupt is held, start successor turn 2, then release delayed interrupt!
      writeFileSync(env.files.completeTurn1, "1", "utf8");
      expect((await cancelP).status).toBe(200);
      await wake1P;
      const turn2Res = await fetch(`${env.conn.url}/api/sessions/${env.sid}/turn`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "TURN_2" }),
      });
      expect(turn2Res.status).toBe(200);
      const turn2Body = (await turn2Res.json()) as { ok?: boolean; outcome?: { status?: string; text?: string } };
      expect(turn2Body.ok).toBe(true);
      expect(turn2Body.outcome?.text ?? "").toContain("TURN2_OK");
      writeFileSync(env.files.releaseInterrupt, "1", "utf8");
      await new Promise((r) => setTimeout(r, 60));
      expect(env.daemon.sessions.get(env.sid)?.status).toBe("idle");
    }
  }, 25_000);

  it("R18-T04: unconfirmed child process exit rejects hard deadline and keeps DELETE / detach teardown leases quarantined", async () => {
    const makeUnkillableChild = (): ChildProcessWithoutNullStreams => {
      const ee = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      (ee as unknown as Record<string, unknown>).exitCode = null;
      (ee as unknown as Record<string, unknown>).signalCode = null;
      (ee as unknown as Record<string, unknown>).pid = undefined;
      (ee as unknown as Record<string, unknown>).stdin = new PassThrough();
      (ee as unknown as Record<string, unknown>).stdout = new PassThrough();
      (ee as unknown as Record<string, unknown>).stderr = new PassThrough();
      (ee as unknown as Record<string, unknown>).kill = () => false;
      return ee;
    };

    // Direct primitive verification.
    await expect(terminateIsolatedProcessTree(makeUnkillableChild(), 100)).rejects.toBeInstanceOf(
      ProcessExitUnconfirmedError,
    );
    await expect(terminateIsolatedProcessTree(makeUnkillableChild(), 100)).rejects.toMatchObject({
      code: "process_exit_unconfirmed",
    });

    // Daemon integration across BOTH HTTP DELETE and bridge.detach().
    for (const exitMode of ["delete", "detach"] as const) {
      const root = makeTempDir(`plexus-r18t04-${exitMode}-`);
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const daemon = createTestDaemon(root);
      const sessions = new Map<string, SessionRecord>();
      const unkillable = makeUnkillableChild();
      const adapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "claude",
          displayName: "Claude R18T04",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["claude/"],
        }),
        runtime: {
          harnessId: "claude",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "claude", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "claude", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "completed", text: "ok" }),
          cancelSession: async () => {
            await terminateIsolatedProcessTree(unkillable, 100);
          },
          terminateSession: async () => {
            await terminateIsolatedProcessTree(unkillable, 100);
          },
        },
      };
      daemon.registerAdapter(adapter, "claude");
      const conn = await daemon.start();
      const groups = new GroupService(daemon, new KanbanService(daemon));
      const grp = groups.createGroup({ name: `R18T04-${exitMode}`, cwd: workDir });

      const nativeId = `nat_r18_t04_${exitMode}`;
      const t = (
        await daemon.bridge.attach({ harnessId: "claude", nativeSessionId: nativeId, cwd: workDir, caller: "user" })
      ).task;
      await daemon.bridge.send(t.taskId, { caller: "user", prompt: "TURN_1" });
      const dead = Date.now() + 3_000;
      while (Date.now() < dead && daemon.bridge.resolveTask(t.taskId)?.status !== "idle") {
        await new Promise((r) => setTimeout(r, 15));
      }

      if (exitMode === "delete") {
        const res = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(t.sessionId)}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${conn.token}` },
        });
        expect(res.status).toBe(200);
      } else {
        await daemon.bridge.detach(t.taskId, { caller: "user" });
      }

      await expect(
        daemon.bridge.attach({ harnessId: "claude", nativeSessionId: nativeId, cwd: workDir, caller: "user" }),
      ).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId: "claude", nativeSessionId: nativeId, alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);
    }
  }, 15_000);
});
