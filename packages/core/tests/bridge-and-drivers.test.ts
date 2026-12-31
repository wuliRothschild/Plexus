import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  HarnessProfile,
  RuntimeDriver,
  RuntimeEvent,
  RuntimePermissionDecision,
  RuntimePermissionRequest,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
  TurnOutcome,
} from "@plexus/protocol";
import {
  BridgeError,
  ClaudeStreamJsonHarnessAdapter,
  CodexAppServerHarnessAdapter,
  ModelGateway,
  PlexusDaemon,
  ProviderRegistryStore,
  buildIsolatedChildEnv,
  consolidateCanonicalSkills,
  disableHostIntegrations,
  evaluateRoutingHookPayload,
  inspectHostIntegrations,
  resolvePlexusPaths,
  syncHostIntegrations,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function createFakeAdapter(opts: {
  harnessId: string;
  supportsSteer?: boolean;
  delayMs?: number;
  handler?: (
    input: SendTurnInput,
    onEvent?: (evt: RuntimeEvent) => void,
    state?: { steered: string[]; spawnInputs: SpawnSessionInput[]; resumeCount: number },
  ) => Promise<TurnOutcome>;
}): {
  adapter: HarnessAdapter;
  steered: string[];
  spawnInputs: SpawnSessionInput[];
  resumeCount: () => number;
} {
  const sessions = new Map<string, SessionRecord>();
  const steered: string[] = [];
  const spawnInputs: SpawnSessionInput[] = [];
  let resumeCalls = 0;

  const runtime: RuntimeDriver = {
    harnessId: opts.harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: () => true,
    spawnSession: async (input) => {
      spawnInputs.push(input);
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: `native_${input.sessionId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.role ? { role: input.role } : {}),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      sessions.set(input.sessionId, rec);
      return rec;
    },
    resumeSession: async (input) => {
      resumeCalls += 1;
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget ?? {
          harnessId: opts.harnessId,
          providerId: opts.harnessId,
          modelId: "default",
        },
        nativeSessionId: input.nativeSessionId,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      sessions.set(input.sessionId, rec);
      return rec;
    },
    sendTurn: async (input, onEvent) => {
      if (opts.handler) {
        return opts.handler(input, onEvent, { steered, spawnInputs, resumeCount: resumeCalls });
      }
      if (opts.delayMs) {
        await new Promise<void>((resolveDelay) => {
          const t = setTimeout(resolveDelay, opts.delayMs);
          input.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolveDelay();
            },
            { once: true },
          );
        });
      }
      if (input.signal?.aborted) {
        return { status: "cancelled", text: "" };
      }
      const reply = `echo:${input.prompt}${steered.length ? `|steered:${steered.join(",")}` : ""}`;
      onEvent?.({ kind: "token", data: { delta: reply } });
      return { status: "completed", text: reply };
    },
    ...(opts.supportsSteer
      ? {
          steerTurn: async (_sessionId: string, prompt: string) => {
            steered.push(prompt);
          },
        }
      : {}),
    cancelSession: async (sessionId) => {
      const rec = sessions.get(sessionId);
      if (rec) sessions.set(sessionId, { ...rec, status: "cancelled", updatedAt: Date.now() });
    },
    terminateSession: async (sessionId) => {
      sessions.delete(sessionId);
    },
    getSessionStatus: async (sessionId) => sessions.get(sessionId),
  };

  const adapter: HarnessAdapter = {
    capabilities: async (): Promise<AdapterCapabilities> => ({
      harnessId: opts.harnessId,
      displayName: opts.harnessId,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [`${opts.harnessId}/`],
    }),
    runtime,
  };

  return { adapter, steered, spawnInputs, resumeCount: () => resumeCalls };
}

describe("Shared process isolation & native Claude / Codex L1 drivers", () => {
  it("strips inherited host session env vars without mutating process.env", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      CLAUDE_CODE_SESSION_ID: "parent-claude",
      CODEX_THREAD_ID: "parent-codex",
      PLEXUS_BRIDGE_TASK_ID: "bt_parent",
      SAFE_KEEP: "yes",
    };
    const isolated = buildIsolatedChildEnv({
      baseEnv,
      overrides: { PLEXUS_SESSION_ID: "sess_child" },
    });
    expect(isolated.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(isolated.CODEX_THREAD_ID).toBeUndefined();
    expect(isolated.PLEXUS_BRIDGE_TASK_ID).toBeUndefined();
    expect(isolated.SAFE_KEEP).toBe("yes");
    expect(isolated.PLEXUS_SESSION_ID).toBe("sess_child");
    expect(baseEnv.CLAUDE_CODE_SESSION_ID).toBe("parent-claude");
  });

  it("drives ClaudeStreamJsonHarnessAdapter with live steer, single-use can_use_tool (no updatedPermissions), cancel withdrawal, and read-only write denial", async () => {
    const dir = makeTempDir("plexus-claude-driver-");
    const scriptPath = join(dir, "mock-claude.mjs");
    writeFileSync(
      scriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let turnCount = 0;
let pendingControl = new Map();
let steeredTexts = [];
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_response") {
    const resp = msg.response || {};
    const cb = pendingControl.get(resp.request_id);
    if (cb) {
      pendingControl.delete(resp.request_id);
      cb(resp);
    }
    return;
  }
  if (msg.type === "user") {
    const content = msg.message?.content;
    const text = typeof content === "string" ? content : (content?.[0]?.text || "");
    if (turnCount === 1 && text.startsWith("STEER:")) {
      steeredTexts.push(text);
      return;
    }
    turnCount += 1;
    write({ type: "system", subtype: "init", session_id: "claude-native-1" });
    if (text.includes("ASK_PERM")) {
      const reqId = "ctrl_1";
      pendingControl.set(reqId, (resp) => {
        const hasUpdated = Boolean(resp.response?.updatedPermissions);
        const behavior = resp.response?.behavior;
        write({ type: "assistant", message: { content: [{ type: "text", text: "perm=" + behavior + ",updated=" + hasUpdated }] } });
        write({ type: "result", subtype: "success", result: "perm=" + behavior + ",updated=" + hasUpdated, session_id: "claude-native-1" });
      });
      write({
        type: "control_request",
        request_id: reqId,
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } },
      });
      return;
    }
    if (text.includes("TRY_EDIT_RO")) {
      const reqId = "ctrl_ro";
      pendingControl.set(reqId, (resp) => {
        write({ type: "result", subtype: "success", result: "ro=" + resp.response?.behavior, session_id: "claude-native-1" });
      });
      write({
        type: "control_request",
        request_id: reqId,
        request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: "a.ts" } },
      });
      return;
    }
    if (text.includes("WITHDRAW_PERM")) {
      write({
        type: "control_request",
        request_id: "ctrl_w",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "sleep 1" } },
      });
      setTimeout(() => {
        write({ type: "control_cancel_request", request_id: "ctrl_w" });
        write({ type: "result", subtype: "success", result: "withdrawn-ok", session_id: "claude-native-1" });
      }, 40);
      return;
    }
    setTimeout(() => {
      const out = "reply:" + text + (steeredTexts.length ? "|" + steeredTexts.join(",") : "");
      write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: out } } });
      write({ type: "result", subtype: "success", result: out, session_id: "claude-native-1", usage: { input_tokens: 10, output_tokens: 5 } });
    }, 80);
  }
});
`,
      "utf8",
    );

    const providers = new ProviderRegistryStore(join(dir, "providers.json"));
    const gateway = new ModelGateway({ providers, validateDaemonToken: () => true });
    let permAborted = false;
    let permCalls = 0;

    const profile: HarnessProfile = {
      id: "claude",
      displayName: "Claude",
      transport: "claude-stream-json",
      command: process.execPath,
      args: [scriptPath],
      modelInjection: { mode: "none" },
      permissionPolicy: "ask",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };

    const adapter = new ClaudeStreamJsonHarnessAdapter({
      profile,
      providers,
      gateway,
      getGatewayBaseUrl: () => undefined,
      onPermissionRequest: async (_req: RuntimePermissionRequest, signal: AbortSignal): Promise<RuntimePermissionDecision> => {
        permCalls += 1;
        if (permCalls === 2) {
          return new Promise((resolvePerm) => {
            signal.addEventListener(
              "abort",
              () => {
                permAborted = true;
                resolvePerm({ outcome: "cancelled" });
              },
              { once: true },
            );
          });
        }
        return { outcome: "selected", optionId: "allow_once" };
      },
    });
    cleanups.push(() => adapter.dispose());

    const rec = await adapter.runtime.spawnSession({
      sessionId: "sess_c1",
      cwd: dir,
      modelTarget: { harnessId: "claude", providerId: "claude", modelId: "claude-sonnet" },
      permission: "workspace-write",
      permissionPolicy: "ask",
    });
    expect(rec.sessionId).toBe("sess_c1");

    // 1) Live steer during active turn
    const turnPromise = adapter.runtime.sendTurn({ sessionId: "sess_c1", prompt: "hello" });
    await new Promise((r) => setTimeout(r, 20));
    await adapter.runtime.steerTurn!("sess_c1", "STEER:focus");
    const t1 = await turnPromise;
    expect(t1.status).toBe("completed");
    expect(t1.text).toContain("reply:hello|STEER:focus");
    expect((await adapter.runtime.getSessionStatus("sess_c1"))?.nativeSessionId).toBe("claude-native-1");

    // 2) Single-use permission approval (never emits updatedPermissions)
    const t2 = await adapter.runtime.sendTurn({ sessionId: "sess_c1", prompt: "ASK_PERM" });
    expect(t2.status).toBe("completed");
    expect(t2.text).toBe("perm=allow,updated=false");

    // 3) Upstream control_cancel_request withdraws pending approval cleanly
    const t3 = await adapter.runtime.sendTurn({ sessionId: "sess_c1", prompt: "WITHDRAW_PERM" });
    expect(t3.status).toBe("completed");
    expect(t3.text).toBe("withdrawn-ok");
    expect(permAborted).toBe(true);

    // 4) Read-only session denies Edit directly without hitting onPermissionRequest
    const beforeCalls = permCalls;
    await adapter.runtime.spawnSession({
      sessionId: "sess_ro",
      cwd: dir,
      modelTarget: { harnessId: "claude", providerId: "claude", modelId: "claude-sonnet" },
      permission: "read-only",
      permissionPolicy: "read-only",
    });
    const tRo = await adapter.runtime.sendTurn({ sessionId: "sess_ro", prompt: "TRY_EDIT_RO" });
    expect(tRo.status).toBe("completed");
    expect(tRo.text).toBe("ro=deny");
    expect(permCalls).toBe(beforeCalls);
  });

  it("drives CodexAppServerHarnessAdapter with JSON-RPC handshake, live turn/steer, single-use approvals, and paginated model/list", async () => {
    const dir = makeTempDir("plexus-codex-driver-");
    const scriptPath = join(dir, "mock-codex.mjs");
    writeFileSync(
      scriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let steeredClientIds = [];
let pendingApprovals = new Map();
let turnSeq = 0;

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && ("result" in msg || "error" in msg)) {
    const cb = pendingApprovals.get(String(msg.id));
    if (cb) {
      pendingApprovals.delete(String(msg.id));
      cb(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    return;
  }
  if (msg.method === "model/list") {
    if (!msg.params?.cursor) {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          data: [{ id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", supportedReasoningEfforts: ["medium", "high"] }],
          nextCursor: "page2",
        },
      });
    } else {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { data: [{ id: "o4-mini", displayName: "o4-mini" }] },
      });
    }
    return;
  }
  if (msg.method === "thread/start") {
    write({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_codex_1" } } });
    return;
  }
  if (msg.method === "turn/steer") {
    steeredClientIds.push(msg.params?.clientUserMessageId || "missing");
    write({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "turn/start") {
    const text = msg.params?.input?.[0]?.text || "";
    const turnId = "turn_" + (++turnSeq);
    write({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    if (text.includes("NEED_APPROVAL")) {
      pendingApprovals.set("901", (res) => {
        write({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId, delta: "dec=" + res.decision } });
        write({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      });
      write({
        jsonrpc: "2.0",
        id: 901,
        method: "item/commandExecution/requestApproval",
        params: { command: "npm test" },
      });
      return;
    }
    setTimeout(() => {
      write({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { turnId, delta: "codex:" + text + "|steered=" + steeredClientIds.length },
      });
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: turnId, status: "completed" } },
      });
    }, 80);
  }
});
`,
      "utf8",
    );

    const providers = new ProviderRegistryStore(join(dir, "providers.json"));
    const gateway = new ModelGateway({ providers, validateDaemonToken: () => true });
    const profile: HarnessProfile = {
      id: "codex",
      displayName: "Codex",
      transport: "codex-app-server",
      command: process.execPath,
      args: [scriptPath],
      modelInjection: { mode: "none" },
      permissionPolicy: "ask",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };

    const adapter = new CodexAppServerHarnessAdapter({
      profile,
      providers,
      gateway,
      getGatewayBaseUrl: () => undefined,
      onPermissionRequest: async () => ({ outcome: "selected", optionId: "allow_once" }),
    });
    cleanups.push(() => adapter.dispose());

    const models = await adapter.runtime.listModels!({ refresh: true });
    expect(models.map((m) => m.modelId)).toEqual(["gpt-5.3-codex", "o4-mini"]);
    expect(models[0]!.reasoningLevels).toEqual(["medium", "high"]);

    const rec = await adapter.runtime.spawnSession({
      sessionId: "sess_x1",
      cwd: dir,
      modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-5.3-codex" },
      permission: "workspace-write",
      permissionPolicy: "ask",
    });
    expect(rec.nativeSessionId).toBe("thr_codex_1");

    const turnP = adapter.runtime.sendTurn({ sessionId: "sess_x1", prompt: "inspect" });
    await new Promise((r) => setTimeout(r, 20));
    await adapter.runtime.steerTurn!("sess_x1", "also check tests");
    const t1 = await turnP;
    expect(t1.status).toBe("completed");
    expect(t1.text).toBe("codex:inspect|steered=1");

    const t2 = await adapter.runtime.sendTurn({ sessionId: "sess_x1", prompt: "NEED_APPROVAL" });
    expect(t2.status).toBe("completed");
    expect(t2.text).toBe("dec=accept");
  });
});

describe("BridgeService unified L1 orchestration & PlexusDaemon integration", () => {
  it("supports spawn, 1:1 session mirror, decoupled wait/inbox exact-once, live steer, queue, idle tier change, monotonic ceiling, tell, ask/reply, dual approval, recursive cancel, restart recovery, and anti-escalation", async () => {
    const homeDir = makeTempDir("plexus-bridge-daemon-");
    const workDir = makeTempDir("plexus-bridge-cwd-");
    const paths = resolvePlexusPaths({ plexusHome: homeDir });

    const daemon = new PlexusDaemon({ paths, enableLock: false });
    const fast = createFakeAdapter({ harnessId: "codex", supportsSteer: true, delayMs: 60 });
    const slowNoSteer = createFakeAdapter({ harnessId: "dsh", supportsSteer: false, delayMs: 80 });
    daemon.registerAdapter(fast.adapter, "codex");
    daemon.registerAdapter(slowNoSteer.adapter, "dsh");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1) Spawn task with alias & verify 1:1 mirror into plexus_sessions + PLEXUS_BRIDGE_TASK_ID env injection
    const t1 = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "reviewer",
      tier: "work",
      cwd: workDir,
      prompt: "audit module </result>",
      caller: "claude:lead-1",
    });
    expect(t1.name).toBe("reviewer");
    expect(t1.tier).toBe("work");
    const mirrored = daemon.sessions.getWithMetadata(t1.sessionId);
    expect(mirrored?.mode).toBe("bridge");
    expect(mirrored?.metadata.bridgeTaskId).toBe(t1.taskId);
    expect(fast.spawnInputs[0]?.envOverrides?.PLEXUS_BRIDGE_TASK_ID).toBe(t1.taskId);
    expect(fast.spawnInputs[0]?.envOverrides?.PLEXUS_HOME).toBe(homeDir);

    // 2) Live steer while running (explicit now=true in v0.1.7; default now=false queues)
    const steered = await daemon.bridge.send("reviewer", {
      caller: "claude:lead-1",
      prompt: "also inspect auth",
      now: true,
    });
    expect(steered.delivery).toBe("steered");

    // 3) Decoupled wait (non-consuming, exit 0) -> repeated wait STILL returns 0 until inbox consumes
    const w1 = await daemon.bridge.wait({ caller: "claude:lead-1", timeoutMs: 2_000 });
    expect(w1.exitCode).toBe(0);
    expect(w1.count).toBeGreaterThanOrEqual(1);
    const w2 = await daemon.bridge.wait({ caller: "claude:lead-1", timeoutMs: 100 });
    expect(w2.exitCode).toBe(0);

    // 4) Exact-once inbox drains & escapes closing tags + records audit batch
    const ib1 = await daemon.bridge.inbox({ caller: "claude:lead-1" });
    expect(ib1.batchId).toMatch(/^plexus:[a-f0-9]{12}$/);
    expect(ib1.items.length).toBeGreaterThanOrEqual(1);
    expect(ib1.formatted).toContain("echo:audit module");
    expect(ib1.formatted).toContain("also inspect auth");
    // Escaped closing tag inside payload must not break outer envelope
    expect(ib1.formatted.match(/<\/result>/g)?.length).toBe(ib1.items.length);

    // Second inbox is empty; wait now returns exitCode 4 (idle_empty)
    const ib2 = await daemon.bridge.inbox({ caller: "claude:lead-1" });
    expect(ib2.items).toHaveLength(0);
    const w3 = await daemon.bridge.wait({ caller: "claude:lead-1", timeoutMs: 50 });
    expect(w3.exitCode).toBe(4);

    // 5) Monotonic permission ceiling: work task CANNOT spawn full child
    await expect(
      daemon.bridge.spawn({
        harnessId: "codex",
        tier: "full",
        cwd: workDir,
        prompt: "escalate",
        caller: `task:${t1.taskId}`,
      }),
    ).rejects.toThrow(BridgeError);

    // Work task CAN spawn read child
    const child = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "sub-read",
      tier: "read",
      cwd: workDir,
      prompt: "read-only check",
      caller: `task:${t1.taskId}`,
    });
    expect(child.depth).toBe(1);
    expect(child.parentTaskId).toBe(t1.taskId);
    await daemon.bridge.wait({ caller: `task:${t1.taskId}`, timeoutMs: 2_000 });
    await daemon.bridge.inbox({ caller: `task:${t1.taskId}` });

    // Idle tier change succeeds within bounds
    const tierChanged = await daemon.bridge.send(child.taskId, {
      caller: `task:${t1.taskId}`,
      tier: "work",
    });
    expect(tierChanged.delivery).toBe("tier_updated");
    expect(tierChanged.task.tier).toBe("work");

    // 6) Queue fallback on adapter without steerTurn
    const tNoSteer = await daemon.bridge.spawn({
      harnessId: "dsh",
      name: "worker-b",
      tier: "work",
      cwd: workDir,
      prompt: "turn-one",
      caller: "claude:lead-1",
    });
    const queuedRes = await daemon.bridge.send("worker-b", {
      caller: "claude:lead-1",
      prompt: "turn-two",
    });
    expect(queuedRes.delivery).toBe("queued");
    // Wait until both turns finish
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const st = daemon.bridge.resolveTask(tNoSteer.taskId);
      if (st && st.turnsCompleted >= 2 && st.status === "idle") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.bridge.resolveTask(tNoSteer.taskId)?.turnsCompleted).toBe(2);
    await daemon.bridge.inbox({ caller: "claude:lead-1" });

    // 7) Sibling tell -> quiet parent CC (does NOT wake wait, appears on inbox)
    const tellRes = await daemon.bridge.tell({
      caller: `task:${t1.taskId}`,
      targetTask: "worker-b",
      message: "API schema updated",
    });
    expect(tellRes.ok).toBe(true);
    expect(tellRes.ccRecipient).toBe("claude:lead-1");
    // Wait for worker-b's note turn to complete & verify note is delivered in inbox
    await daemon.bridge.wait({ caller: "claude:lead-1", timeoutMs: 2_000 });
    const ibAfterTell = await daemon.bridge.inbox({ caller: "claude:lead-1" });
    expect(ibAfterTell.items.some((i) => i.event.kind === "note" && i.event.body === "API schema updated")).toBe(
      true,
    );

    // 8) Subagent ask -> Needs You + parent question event -> reply resolves Needs You & sends answer
    const asked = daemon.bridge.ask({
      caller: `task:${t1.taskId}`,
      question: "Use PostgreSQL or SQLite?",
    });
    expect(daemon.interactions.get(asked.qid)?.status).toBe("pending");
    const wAsk = await daemon.bridge.wait({ caller: "claude:lead-1", timeoutMs: 500 });
    expect(wAsk.exitCode).toBe(0);
    await daemon.bridge.inbox({ caller: "claude:lead-1" });
    const replied = await daemon.bridge.reply(asked.qid, "Use SQLite WAL", "claude:lead-1");
    expect(replied.ok).toBe(true);
    expect(daemon.interactions.get(asked.qid)?.status).toBe("answered");
    await daemon.bridge.wait({ caller: "claude:lead-1", timeoutMs: 2_000 });
    await daemon.bridge.inbox({ caller: "claude:lead-1" });

    // 9) Dual-channel approval: routePermissionRequest -> CLI approve settles once & updates Needs You
    const ac = new AbortController();
    const permPromise = daemon.bridge.routePermissionRequest(
      t1.taskId,
      {
        requestId: "raw-perm-1",
        sessionId: t1.sessionId,
        title: "Run migration script",
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
      ac.signal,
    );
    const ibPerm = await daemon.bridge.inbox({ caller: "claude:lead-1" });
    const approvalItem = ibPerm.items.find((i) => i.event.kind === "approval_request");
    expect(approvalItem?.event.refId).toBeTruthy();
    daemon.bridge.resolveApproval(approvalItem!.event.refId!, true, { caller: "claude:lead-1" });
    const decision = await permPromise;
    expect(decision).toEqual({ outcome: "selected", optionId: "allow_once" });
    expect(daemon.interactions.get(approvalItem!.event.refId!)?.status).toBe("answered");

    // 10) Anti-escalation: subagent cannot run gc or POST /api/shutdown
    expect(() => daemon.bridge.gc({ caller: `task:${t1.taskId}` })).toThrow(BridgeError);
    const shutdownRes = await fetch(`${daemon.url}/api/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "X-Plexus-Caller": `task:${t1.taskId}`,
      },
    });
    expect(shutdownRes.status).toBe(403);

    // 11) Recursive subtree cancel cancels child + parent
    const cancelled = await daemon.bridge.cancel(t1.taskId, "claude:lead-1");
    expect(cancelled.cancelled).toContain(child.taskId);
    expect(cancelled.cancelled).toContain(t1.taskId);
    expect(daemon.bridge.resolveTask(child.taskId)?.status).toBe("cancelled");
    expect(daemon.bridge.resolveTask(t1.taskId)?.status).toBe("cancelled");

    // 12) Daemon restart recovery: simulate persisted 'running' task -> new daemon marks 'interrupted' -> send resumes natively
    daemon.db.run(`UPDATE plexus_bridge_tasks SET status = 'running' WHERE task_id = ?`, tNoSteer.taskId);
    await daemon.stop();

    const daemon2 = new PlexusDaemon({ paths, enableLock: false });
    const revivedAdapter = createFakeAdapter({ harnessId: "dsh", supportsSteer: false, delayMs: 10 });
    daemon2.registerAdapter(revivedAdapter.adapter, "dsh");
    await daemon2.start();
    cleanups.push(() => daemon2.stop());

    const recovered = daemon2.bridge.resolveTask(tNoSteer.taskId);
    expect(recovered?.status).toBe("interrupted");
    const ibInterrupted = await daemon2.bridge.inbox({ caller: "claude:lead-1" });
    expect(ibInterrupted.items.some((i) => i.event.kind === "interrupted" && i.event.taskId === tNoSteer.taskId)).toBe(
      true,
    );
    const resumed = await daemon2.bridge.send(tNoSteer.taskId, {
      caller: "claude:lead-1",
      prompt: "continue after restart",
    });
    expect(resumed.delivery).toBe("resumed");
    expect(revivedAdapter.resumeCount()).toBe(1);
    await daemon2.bridge.wait({ caller: "claude:lead-1", timeoutMs: 2_000 });
    const ibRecovered = await daemon2.bridge.inbox({ caller: "claude:lead-1" });
    expect(ibRecovered.formatted).toContain("echo:continue after restart");
  });

  it("enforces single-source-of-truth subagentRouting across native/plexus_default/plexus_only, anti-recursion, quota attribution, hooks-only host sync (zero AGENTS.md edits), and skill consolidation", async () => {
    const homeDir = makeTempDir("plexus-routing-daemon-");
    const workDir = makeTempDir("plexus-routing-cwd-");
    const paths = resolvePlexusPaths({ plexusHome: homeDir });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    const dshFake = createFakeAdapter({ harnessId: "dsh", delayMs: 10 });
    const codexFake = createFakeAdapter({ harnessId: "codex", delayMs: 10 });
    daemon.registerAdapter(dshFake.adapter, "dsh");
    daemon.registerAdapter(codexFake.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Invalid PUT (plexus_default without defaultTarget) -> HTTP 400
    const badRes = await fetch(`${daemon.url}/api/settings/subagent-routing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "plexus_default", defaultTier: "work" }),
    });
    expect(badRes.status).toBe(400);

    // Bridged subagent callers cannot mutate routing settings or host integrations -> HTTP 403
    const subagentMutateRes = await fetch(`${daemon.url}/api/settings/subagent-routing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
        "X-Plexus-Caller": "task:bt_sub_99",
      },
      body: JSON.stringify({
        mode: "plexus_only",
        defaultTarget: "dsh:dsh/qwen4-35b$xhigh",
        defaultTier: "full",
        strictIntercept: true,
        exemptBuiltins: [],
      }),
    });
    expect(subagentMutateRes.status).toBe(403);

    const subagentSyncRes = await fetch(`${daemon.url}/api/settings/host-integrations/sync`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
        "X-Plexus-Caller": "task:bt_sub_99",
      },
      body: JSON.stringify({ target: "all" }),
    });
    expect(subagentSyncRes.status).toBe(403);

    // Mode `native` with saved presets -> MUST preserve defaultTarget/defaultTier/exemptBuiltins,
    // reject omitted target on BridgeService.spawn, and honor explicit target/model attribution!
    const nativeSaveRes = await fetch(`${daemon.url}/api/settings/subagent-routing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "native",
        defaultTarget: "dsh:dsh/qwen4-35b$xhigh",
        defaultTier: "full",
        strictIntercept: true,
        exemptBuiltins: ["browser", "image-generator"],
      }),
    });
    expect(nativeSaveRes.status).toBe(200);
    await expect(
      daemon.bridge.spawn({
        prompt: "omitted target must fail in native mode",
        cwd: workDir,
        caller: "agy:conv-native",
      }),
    ).rejects.toThrow(/mode is "native"/i);

    const explicitNativeTask = await daemon.bridge.spawn({
      prompt: "explicit model target in native mode",
      model: "codex:codex/gpt-5.3-codex$high",
      cwd: workDir,
      caller: "agy:conv-native",
    });
    expect(explicitNativeTask.harnessId).toBe("codex");
    expect(explicitNativeTask.modelRef).toBe("codex:codex/gpt-5.3-codex");
    expect(explicitNativeTask.effort).toBe("high");
    expect(codexFake.spawnInputs[0]?.modelTarget).toMatchObject({
      harnessId: "codex",
      providerId: "codex",
      modelId: "gpt-5.3-codex",
      thinking: { mode: "effort", effort: "high" },
    });
    await daemon.bridge.wait({ caller: "agy:conv-native", timeoutMs: 2_000 });
    await daemon.bridge.inbox({ caller: "agy:conv-native" });

    // Hooks in `native` mode abstain on both SessionStart and PreToolUse
    expect(
      evaluateRoutingHookPayload(
        {
          hookEventName: "PreToolUse",
          lastUserInput: "帮我查一下并发问题",
          toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "inspect" } },
        },
        { hostId: "antigravity", paths },
      ),
    ).toEqual({ decision: "allow" });
    expect(
      evaluateRoutingHookPayload({ hookEventName: "SessionStart" }, { hostId: "antigravity", paths }),
    ).toEqual({});

    // Valid PUT -> switch to `plexus_default` keeping saved target on dsh
    const okRes = await fetch(`${daemon.url}/api/settings/subagent-routing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "plexus_default",
        defaultTarget: "dsh:dsh/qwen4-35b$xhigh",
        defaultTier: "work",
        strictIntercept: true,
        exemptBuiltins: ["browser", "image-generator"],
      }),
    });
    expect(okRes.status).toBe(200);

    // Spawn omitting harnessId/model/tier -> resolves dsh:dsh/qwen4-35b$xhigh automatically
    const defTask = await daemon.bridge.spawn({
      prompt: "inspect default target",
      cwd: workDir,
      role: "Codebase Researcher",
      caller: "agy:conv-1",
    });
    expect(defTask.harnessId).toBe("dsh");
    expect(defTask.effort).toBe("xhigh");
    expect(defTask.tier).toBe("work");
    expect(dshFake.spawnInputs[0]?.modelTarget.modelId).toBe("qwen4-35b");
    expect(dshFake.spawnInputs[0]?.role).toBe("Codebase Researcher");
    await daemon.bridge.wait({ caller: "agy:conv-1", timeoutMs: 2_000 });
    await daemon.bridge.inbox({ caller: "agy:conv-1" });

    // Live switch to `plexus_only` + new defaultTarget -> next omitted spawn immediately routes to codex
    await fetch(`${daemon.url}/api/settings/subagent-routing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "plexus_only",
        defaultTarget: "codex:codex/gpt-5.3-codex$high",
        defaultTier: "read",
        strictIntercept: true,
        exemptBuiltins: ["browser", "image-generator"],
      }),
    });
    const switchedTask = await daemon.bridge.spawn({
      prompt: "second default check",
      cwd: workDir,
      caller: "agy:conv-1",
    });
    expect(switchedTask.harnessId).toBe("codex");
    expect(switchedTask.tier).toBe("read");
    await daemon.bridge.wait({ caller: "agy:conv-1", timeoutMs: 2_000 });
    await daemon.bridge.inbox({ caller: "agy:conv-1" });

    // In `plexus_only`, even explicit host-native requests are denied (only exemptBuiltins pass)
    const denyNativeInOnly = evaluateRoutingHookPayload(
      {
        hookEventName: "PreToolUse",
        lastUserInput: "调用 antigravity 的 gemini4hydrogenxhigh 来审一下代码",
        toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "review" } },
      },
      { hostId: "antigravity", paths },
    );
    expect(denyNativeInOnly.decision).toBe("deny");

    // Anti-recursion: hooks abstain inside bridged subagent even in `plexus_only`
    expect(
      evaluateRoutingHookPayload(
        {
          hookEventName: "PreToolUse",
          lastUserInput: "帮我查一下认证模块",
          toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "inspect" } },
        },
        { hostId: "antigravity", paths, env: { PLEXUS_BRIDGE_TASK_ID: switchedTask.taskId } },
      ),
    ).toEqual({ decision: "allow" });
    expect(
      evaluateRoutingHookPayload(
        { hookEventName: "SessionStart" },
        { hostId: "antigravity", paths, env: { PLEXUS_BRIDGE_TASK_ID: switchedTask.taskId } },
      ),
    ).toEqual({});

    // Switch back to `plexus_default` and check PreToolUse & SessionStart hooks
    await fetch(`${daemon.url}/api/settings/subagent-routing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "plexus_default",
        defaultTarget: "codex:codex/gpt-5.3-codex$high",
        defaultTier: "read",
        strictIntercept: true,
        exemptBuiltins: ["browser", "image-generator"],
      }),
    });

    const denyNormal = evaluateRoutingHookPayload(
      {
        hookEventName: "PreToolUse",
        lastUserInput: "帮我查一下认证模块有没有并发问题",
        toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "inspect" } },
      },
      { hostId: "antigravity", paths },
    );
    expect(denyNormal.decision).toBe("deny");

    const allowBrowser = evaluateRoutingHookPayload(
      {
        hookEventName: "PreToolUse",
        lastUserInput: "打开网页看看",
        toolCall: { name: "invoke_subagent", args: { TypeName: "browser", Prompt: "open" } },
      },
      { hostId: "antigravity", paths },
    );
    expect(allowBrowser.decision).toBe("allow");

    const allowExplicitNative = evaluateRoutingHookPayload(
      {
        hookEventName: "PreToolUse",
        lastUserInput: "调用 antigravity 的 gemini4hydrogenxhigh 来审一下代码",
        toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "review" } },
      },
      { hostId: "antigravity", paths },
    );
    expect(allowExplicitNative.decision).toBe("allow");

    const denyExplicitPlexus = evaluateRoutingHookPayload(
      {
        hookEventName: "PreToolUse",
        lastUserInput: "用 plexus 调 antigravity 的 gemini4hydrogenxhigh",
        toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "review" } },
      },
      { hostId: "antigravity", paths },
    );
    expect(denyExplicitPlexus.decision).toBe("deny");

    const sessionNotice = evaluateRoutingHookPayload(
      { hookEventName: "SessionStart" },
      { hostId: "antigravity", paths },
    );
    expect(Array.isArray(sessionNotice.injectSteps)).toBe(true);

    // Cross-harness hooks-only sync & clean revert — ZERO AGENTS.md or CLAUDE.md modifications!
    const fakeUserHome = makeTempDir("plexus-host-home-");
    for (const rel of [".gemini/config", ".zcode", ".codex", ".kimi-code", ".dsh", ".hermes", ".claude"]) {
      mkdirSync(join(fakeUserHome, rel), { recursive: true });
    }
    const zcodeAgents = join(fakeUserHome, ".zcode", "AGENTS.md");
    const claudeMd = join(fakeUserHome, ".claude", "CLAUDE.md");
    const originalUserRule = "## My Custom Rule\n\n* Keep exact formatting.\n";
    writeFileSync(zcodeAgents, originalUserRule, "utf8");
    writeFileSync(claudeMd, originalUserRule, "utf8");

    syncHostIntegrations("all", { homeDir: fakeUserHome, env: {} });
    // User AGENTS.md / CLAUDE.md MUST remain byte-for-byte untouched!
    expect(readFileSync(zcodeAgents, "utf8")).toBe(originalUserRule);
    expect(readFileSync(claudeMd, "utf8")).toBe(originalUserRule);
    expect(existsSync(join(fakeUserHome, ".codex", "AGENTS.md"))).toBe(false);
    expect(existsSync(join(fakeUserHome, ".dsh", "AGENTS.md"))).toBe(false);
    expect(existsSync(join(fakeUserHome, ".zcode", "cli", "config.json"))).toBe(true);
    expect(existsSync(join(fakeUserHome, ".dsh", "cordis.patch.yml"))).toBe(true);
    expect(existsSync(join(fakeUserHome, ".kimi-code", "config.toml"))).toBe(true);
    expect(existsSync(join(fakeUserHome, ".hermes", "config.yaml"))).toBe(true);
    expect(existsSync(join(fakeUserHome, ".hermes", "hooks.json"))).toBe(false);
    expect(existsSync(join(fakeUserHome, ".claude", "settings.json"))).toBe(true);

    const claudeSettings = JSON.parse(readFileSync(join(fakeUserHome, ".claude", "settings.json"), "utf8")) as {
      hooks?: { SessionStart?: unknown[]; PreToolUse?: unknown[] };
    };
    expect(claudeSettings.hooks?.SessionStart).toHaveLength(1);
    expect(claudeSettings.hooks?.PreToolUse).toHaveLength(1);

    const statusBeforeDisable = inspectHostIntegrations({ homeDir: fakeUserHome });
    expect(statusBeforeDisable.filter((h) => h.detected).every((h) => h.hooksSynced)).toBe(true);

    disableHostIntegrations("all", { homeDir: fakeUserHome, env: {} });
    expect(readFileSync(zcodeAgents, "utf8")).toBe(originalUserRule);
    expect(readFileSync(claudeMd, "utf8")).toBe(originalUserRule);
    expect(existsSync(join(fakeUserHome, ".zcode", "hooks.json"))).toBe(false);
    const statusAfterDisable = inspectHostIntegrations({ homeDir: fakeUserHome });
    expect(statusAfterDisable.filter((h) => h.detected).every((h) => !h.hooksSynced)).toBe(true);

    // Canonical skill consolidation: merges unique legacy skill, deletes verified duplicates, preserves conflicts
    const skillHome = makeTempDir("plexus-consolidate-");
    const aSkill = join(skillHome, ".agents", "skills", "common");
    const gSkill = join(skillHome, ".gemini", "config", "skills", "common");
    const zOnly = join(skillHome, ".zcode", "skills", "z-only");
    const gConflict = join(skillHome, ".gemini", "config", "skills", "conflict");
    const aConflict = join(skillHome, ".agents", "skills", "conflict");
    for (const d of [aSkill, gSkill, zOnly, gConflict, aConflict]) mkdirSync(d, { recursive: true });
    writeFileSync(join(aSkill, "SKILL.md"), "same", "utf8");
    writeFileSync(join(gSkill, "SKILL.md"), "same", "utf8");
    writeFileSync(join(zOnly, "SKILL.md"), "from-zcode", "utf8");
    writeFileSync(join(aConflict, "SKILL.md"), "agents-v2", "utf8");
    writeFileSync(join(gConflict, "SKILL.md"), "gemini-v1", "utf8");

    const consolidated = consolidateCanonicalSkills({ homeDir: skillHome, env: {} });
    expect(existsSync(gSkill)).toBe(false);
    expect(existsSync(zOnly)).toBe(false);
    expect(readFileSync(join(skillHome, ".agents", "skills", "z-only", "SKILL.md"), "utf8")).toBe("from-zcode");
    expect(consolidated.skippedConflicts).toHaveLength(1);
    expect(existsSync(gConflict)).toBe(true);
  });
});
