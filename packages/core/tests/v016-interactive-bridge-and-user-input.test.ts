import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatUserInputAnswersSummary,
  isInteractionActionableForHuman,
  normalizeUserInputAnswers,
  type AdapterCapabilities,
  type ForkSessionInput,
  type HarnessAdapter,
  type HarnessProfile,
  type RuntimeDriver,
  type RuntimeEvent,
  type RuntimeUserInputRequest,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import {
  AcpHarnessAdapter,
  ClaudeStreamJsonHarnessAdapter,
  CodexAppServerHarnessAdapter,
  ModelGateway,
  PlexusDaemon,
  ProviderRegistryStore,
  ZCodeAppServerHarnessAdapter,
  resolvePlexusPaths,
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

function makeFakeHarness(opts: {
  harnessId: string;
  supportsNativeFork?: boolean;
  onSendTurn?: (
    input: SendTurnInput,
    onEvent?: (evt: RuntimeEvent) => void,
    nativeSessionId?: string,
  ) => Promise<TurnOutcome>;
}) {
  const sessions = new Map<string, SessionRecord>();
  const forkedInputs: ForkSessionInput[] = [];
  const sentPrompts: Array<{ sessionId: string; prompt: string }> = [];

  const runtime: RuntimeDriver = {
    harnessId: opts.harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: () => true,
    spawnSession: async (input: SpawnSessionInput) => {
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
    ...(opts.supportsNativeFork
      ? {
          forkSession: async (input: ForkSessionInput) => {
            forkedInputs.push(input);
            const rec: SessionRecord = {
              sessionId: input.newSessionId,
              harnessId: opts.harnessId,
              runtimeTier: "L1",
              modelTarget: input.modelTarget ?? {
                harnessId: opts.harnessId,
                providerId: opts.harnessId,
                modelId: "default",
              },
              nativeSessionId: `forked_from_${input.sourceNativeSessionId}`,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
              ...(input.role ? { role: input.role } : {}),
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.newSessionId, rec);
            return rec;
          },
        }
      : {}),
    sendTurn: async (input, onEvent) => {
      sentPrompts.push({ sessionId: input.sessionId, prompt: input.prompt });
      const nativeId = sessions.get(input.sessionId)?.nativeSessionId;
      if (opts.onSendTurn) {
        return opts.onSendTurn(input, onEvent, nativeId);
      }
      const reply = `ok(${nativeId ?? "none"}): ${input.prompt}`;
      onEvent?.({ kind: "token", data: { delta: reply } });
      return { status: "completed", text: reply };
    },
    cancelSession: async (sessionId) => {
      const rec = sessions.get(sessionId);
      if (rec) sessions.set(sessionId, { ...rec, status: "cancelled", updatedAt: Date.now() });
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

  return { adapter, forkedInputs, sentPrompts };
}

describe("v0.1.6 Cross-harness structured user input, native fork, wake, and dual-settlement", () => {
  it("normalizes structured, numeric, JSON-string, and multi-line answers through one SSOT helper", () => {
    const questions = [
      {
        id: "db",
        header: "Database",
        question: "Pick a storage engine",
        options: [
          { label: "SQLite WAL", description: "Embedded single-node" },
          { label: "PostgreSQL", description: "Client-server" },
        ],
      },
      {
        id: "api_key",
        header: "API Key",
        question: "Enter token",
        isSecret: true,
      },
    ];

    expect(
      normalizeUserInputAnswers(questions, {
        answers: { db: ["2"], api_key: ["tok_123"] },
      }),
    ).toEqual({
      db: { answers: ["PostgreSQL"] },
      api_key: { answers: ["tok_123"] },
    });

    expect(
      normalizeUserInputAnswers(questions, {
        text: JSON.stringify({ db: "SQLite WAL", api_key: "tok_abc" }),
      }),
    ).toEqual({
      db: { answers: ["SQLite WAL"] },
      api_key: { answers: ["tok_abc"] },
    });

    const multiLine = normalizeUserInputAnswers(questions, {
      text: "db: 1\napi_key: secret-val",
    });
    expect(multiLine).toEqual({
      db: { answers: ["SQLite WAL"] },
      api_key: { answers: ["secret-val"] },
    });
    expect(formatUserInputAnswersSummary(questions, multiLine)).toContain("Database: SQLite WAL");

    expect(
      isInteractionActionableForHuman({
        status: "pending",
        sourceKind: "user_input",
        parentSessionId: "codex:thread-1",
      }),
    ).toBe(true);
  });

  it("bridges Codex item/tool/requestUserInput blocking RPC to parent reply & Needs You with exact wire response and thread/fork", async () => {
    const homeDir = makeTempDir("plexus-v016-codex-home-");
    const workDir = makeTempDir("plexus-v016-codex-work-");
    const mockScript = join(workDir, "mock-codex-app-server.mjs");

    writeFileSync(
      mockScript,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let mode = process.env.MOCK_CODEX_MODE || "blocking_question";
let currentThreadId = "thr_codex_001";
let turnSeq = 0;
let activeTurnId = "turn_1";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
    return;
  }
  if (msg.method === "thread/start") {
    currentThreadId = "thr_codex_001";
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: currentThreadId } } });
    return;
  }
  if (msg.method === "thread/fork") {
    currentThreadId = "thr_forked_from_" + (msg.params?.threadId || "none");
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: currentThreadId } } });
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = "turn_" + (++turnSeq);
    activeTurnId = turnId;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    const promptText = msg.params?.input?.[0]?.text || "";
    if (promptText.includes("ASK_BLOCKING")) {
      send({
        jsonrpc: "2.0",
        id: "srv_req_u1",
        method: "item/tool/requestUserInput",
        params: {
          threadId: currentThreadId,
          turnId,
          itemId: "item_q1",
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            {
              id: "env",
              header: "Target Env",
              question: "Deploy to which environment?",
              isOther: true,
              isSecret: false,
              options: [
                { label: "Staging", description: "Pre-prod cluster" },
                { label: "Production", description: "Live users" },
              ],
            },
            {
              id: "token",
              header: "Deploy Token",
              question: "Provide deploy token",
              isOther: true,
              isSecret: true,
              options: null,
            },
          ],
        },
      });
      return;
    }
    if (promptText.includes("ASK_CANCELLED")) {
      send({
        jsonrpc: "2.0",
        id: "srv_req_cancel",
        method: "item/tool/requestUserInput",
        params: {
          threadId: currentThreadId,
          turnId,
          itemId: "item_cancel",
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            { id: "q1", header: "Wait", question: "Will be cancelled", isOther: true, isSecret: false, options: null },
          ],
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "serverRequest/resolved",
          params: { threadId: currentThreadId, requestId: "srv_req_cancel" },
        });
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Auto-continued after server cancel." } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      }, 120);
      return;
    }
    if (promptText.includes("ASK_ASYNC")) {
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "msg_async_1",
            text: "Please pick an option before I proceed.",
            questions: [{ title: "Choose migration mode", options: ["Online", "Offline"] }],
          },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }
    const out = "REPLY(" + currentThreadId + "): " + promptText;
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: out } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    return;
  }
  // Client response to our ServerRequest (item/tool/requestUserInput)
  if (msg.id === "srv_req_u1" && msg.result) {
    const out = "RECEIVED_ANSWERS:" + JSON.stringify(msg.result);
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId: activeTurnId, delta: out } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: activeTurnId, status: "completed" } } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    const codexProfile: HarnessProfile = {
      id: "codex",
      displayName: "Codex Mock",
      transport: "codex-app-server",
      command: process.execPath,
      args: [mockScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };
    const codexAdapter = new CodexAppServerHarnessAdapter({
      profile: codexProfile,
      providers: daemon.providers,
      gateway: daemon.gateway,
      getGatewayBaseUrl: () => daemon.url,
      onPermissionRequest: (req, signal) => daemon.routeRuntimePermissionRequest(req, signal),
      onUserInputRequest: (req, signal) => daemon.routeRuntimeUserInputRequest(req, signal),
    });
    daemon.registerAdapter(codexAdapter, "codex");
    await daemon.start();

    // 1. Blocking item/tool/requestUserInput settled via parent bridge.reply(qid, { answers })
    const task1 = await daemon.bridge.spawn({
      harnessId: "codex",
      prompt: "ASK_BLOCKING now",
      cwd: workDir,
      caller: "agy:lead-1",
      name: "codex-q1",
    });

    const woken = await daemon.bridge.wait({
      caller: "agy:lead-1",
      taskIds: [task1.taskId],
      waitAll: true,
      timeoutMs: 5_000,
    });
    expect(woken.status).toBe("ready");
    const inbox1 = await daemon.bridge.inbox({ caller: "agy:lead-1", taskIds: [task1.taskId] });
    const qEvent = inbox1.items.find((i) => i.event.kind === "question");
    expect(qEvent?.event.refId).toBeTruthy();
    const qid = qEvent!.event.refId!;

    // Verify Needs You interaction has full structured questions AND is actionable for human.
    const interaction = daemon.interactions.get(qid);
    expect(interaction?.sourceKind).toBe("user_input");
    expect(interaction?.questions).toHaveLength(2);
    expect(interaction?.questions?.[1]?.isSecret).toBe(true);
    expect(isInteractionActionableForHuman(interaction!)).toBe(true);
    expect(daemon.bridge.resolveTask(task1.taskId)?.status).toBe("waiting");

    // Reply with structured answers (using option index "1" -> "Staging")
    const replyRes = await daemon.bridge.reply(
      qid,
      { answers: { env: ["1"], token: ["deploy-secret-99"] } },
      "agy:lead-1",
    );
    expect(replyRes.delivery).toBe("answered_blocking");

    // Wait for turn completion and assert exact Codex wire ToolRequestUserInputResponse payload!
    const done1 = await daemon.bridge.wait({
      caller: "agy:lead-1",
      taskIds: [task1.taskId],
      waitAll: true,
      includeResults: true,
      consumeInbox: true,
      timeoutMs: 5_000,
    });
    expect(done1.status).toBe("ready");
    const settled1 = daemon.bridge.resolveTask(task1.taskId);
    expect(settled1?.status).toBe("idle");
    expect(settled1?.lastResult).toBe(
      `RECEIVED_ANSWERS:${JSON.stringify({
        answers: {
          env: { answers: ["Staging"] },
          token: { answers: ["deploy-secret-99"] },
        },
      })}`,
    );

    // 2. Blocking item/tool/requestUserInput settled directly via human Needs You HTTP API
    const task2 = await daemon.bridge.spawn({
      harnessId: "codex",
      prompt: "ASK_BLOCKING via needs-you",
      cwd: workDir,
      caller: "agy:lead-2",
    });
    await daemon.bridge.wait({ caller: "agy:lead-2", taskIds: [task2.taskId], waitAll: true, timeoutMs: 5_000 });
    const openInts = daemon.interactions.list({
      scope: `bridge:${task2.taskId}`,
      statuses: ["pending", "escalated"],
    });
    expect(openInts).toHaveLength(1);
    const httpRes = await fetch(
      `${daemon.url}/api/interactions/${encodeURIComponent(openInts[0]!.interactionId)}/respond`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.bearerToken}`,
        },
        body: JSON.stringify({
          decision: {
            outcome: "answered",
            answers: { env: ["Production"], token: ["human-tok"] },
          },
          responderId: "human",
        }),
      },
    );
    expect(httpRes.status).toBe(200);
    await daemon.bridge.inbox({ caller: "agy:lead-2", taskIds: [task2.taskId] });
    await daemon.bridge.wait({
      caller: "agy:lead-2",
      taskIds: [task2.taskId],
      waitAll: true,
      consumeInbox: true,
      timeoutMs: 5_000,
    });
    expect(daemon.bridge.resolveTask(task2.taskId)?.lastResult).toContain('"Production"');
    expect(daemon.bridge.resolveTask(task2.taskId)?.lastResult).toContain('"human-tok"');

    // 3. Codex serverRequest/resolved cancels pending Needs You interaction cleanly
    const task3 = await daemon.bridge.spawn({
      harnessId: "codex",
      prompt: "ASK_CANCELLED",
      cwd: workDir,
      caller: "agy:lead-3",
    });
    await daemon.bridge.wait({ caller: "agy:lead-3", taskIds: [task3.taskId], timeoutMs: 5_000 });
    // Wait until turn finishes after serverRequest/resolved
    for (let i = 0; i < 40; i += 1) {
      if (daemon.bridge.resolveTask(task3.taskId)?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(daemon.bridge.resolveTask(task3.taskId)?.lastResult).toContain("Auto-continued after server cancel");
    const task3Ints = daemon.interactions.list({ scope: `bridge:${task3.taskId}` });
    expect(task3Ints).toHaveLength(1);
    expect(task3Ints[0]?.status).toBe("cancelled");

    // 4. Codex non-blocking agentMessage.questions keeps task in "waiting" and delivers human Needs You answer via send()
    const task4 = await daemon.bridge.spawn({
      harnessId: "codex",
      prompt: "ASK_ASYNC",
      cwd: workDir,
      caller: "agy:lead-4",
    });
    for (let i = 0; i < 40; i += 1) {
      if (daemon.bridge.resolveTask(task4.taskId)?.status === "waiting") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(daemon.bridge.resolveTask(task4.taskId)?.status).toBe("waiting");
    const asyncInts = daemon.interactions.list({
      scope: `bridge:${task4.taskId}`,
      statuses: ["pending", "escalated"],
    });
    expect(asyncInts).toHaveLength(1);
    expect(asyncInts[0]?.questions?.[0]?.question).toBe("Choose migration mode");

    // Human answers async question directly in Needs You -> auto-delivers turn 2 to subagent!
    daemon.interactions.respond(
      asyncInts[0]!.interactionId,
      { outcome: "answered", answers: { q1: ["Online"] }, text: "Online" },
      "human",
    );
    for (let i = 0; i < 50; i += 1) {
      if ((daemon.bridge.resolveTask(task4.taskId)?.turnsCompleted ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const settled4 = daemon.bridge.resolveTask(task4.taskId);
    expect(settled4?.turnsCompleted).toBe(2);
    expect(settled4?.lastResult).toContain("Online");

    // 5. Native Codex thread/fork through BridgeService.fork()
    const forked = await daemon.bridge.fork(task1.taskId, {
      caller: "agy:lead-1",
      name: "codex-branch-1",
      prompt: "Continue on forked branch",
    });
    expect(forked.forkMode).toBe("native");
    await daemon.bridge.wait({
      caller: "agy:lead-1",
      taskIds: [forked.task.taskId],
      waitAll: true,
      consumeInbox: true,
      timeoutMs: 5_000,
    });
    const forkedFinal = daemon.bridge.resolveTask(forked.task.taskId);
    expect(forkedFinal?.lastResult).toContain("REPLY(thr_forked_from_thr_codex_001)");
  });

  it("bridges Claude AskUserQuestion via onUserInputRequest and forks natively with --fork-session", async () => {
    const workDir = makeTempDir("plexus-v016-claude-");
    const mockClaude = join(workDir, "mock-claude.mjs");
    writeFileSync(
      mockClaude,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const hasFork = process.argv.includes("--fork-session");
const resumeIdx = process.argv.indexOf("--resume");
const resumedFrom = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

send({ type: "system", subtype: "init", session_id: hasFork ? "claude_fork_" + resumedFrom : "claude_sess_1" });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    const content = msg.message?.content || "";
    if (content.includes("ASK_CLAUDE")) {
      send({
        type: "control_request",
        request_id: "ctl_ask_1",
        request: {
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          input: {
            questions: [
              {
                header: "Auth",
                question: "Which auth flow?",
                options: [
                  { label: "OAuth2", description: "PKCE" },
                  { label: "API Key", description: "Static header" },
                ],
                multiSelect: false,
              },
            ],
          },
        },
      });
      return;
    }
    send({ type: "result", result: "CLAUDE_DONE(fork=" + hasFork + ",from=" + resumedFrom + "):" + content, is_error: false });
  } else if (msg.type === "control_response") {
    send({
      type: "result",
      result: "CLAUDE_ANSWERED:" + JSON.stringify(msg.response?.response?.updatedInput?.answers || {}),
      is_error: false,
    });
  }
});
`,
      "utf8",
    );

    const providers = new ProviderRegistryStore(join(workDir, "providers.json"));
    const gateway = new ModelGateway(providers);
    let capturedReq: RuntimeUserInputRequest | undefined;
    let permCalled = false;

    const adapter = new ClaudeStreamJsonHarnessAdapter({
      profile: {
        id: "claude",
        displayName: "Claude Mock",
        transport: "claude-stream-json",
        command: process.execPath,
        args: [mockClaude],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      providers,
      gateway,
      getGatewayBaseUrl: () => undefined,
      onPermissionRequest: async () => {
        permCalled = true;
        return { outcome: "cancelled" };
      },
      onUserInputRequest: async (req) => {
        capturedReq = req;
        return { outcome: "answered", answers: { q1: { answers: ["OAuth2"] } } };
      },
    });
    cleanups.push(() => adapter.dispose());

    await adapter.runtime.spawnSession({
      sessionId: "cl_1",
      cwd: workDir,
      modelTarget: { harnessId: "claude", providerId: "claude", modelId: "default" },
    });
    const out = await adapter.runtime.sendTurn({ sessionId: "cl_1", prompt: "ASK_CLAUDE" });
    expect(permCalled).toBe(false);
    expect(capturedReq?.questions[0]?.question).toBe("Which auth flow?");
    expect(out.status).toBe("completed");
    expect(out.text).toBe('CLAUDE_ANSWERED:{"Which auth flow?":"OAuth2"}');

    const forkedRec = await adapter.runtime.forkSession!({
      sourceSessionId: "cl_1",
      sourceNativeSessionId: "claude_sess_1",
      newSessionId: "cl_fork_1",
      cwd: workDir,
    });
    expect(forkedRec.sessionId).toBe("cl_fork_1");
    const forkOut = await adapter.runtime.sendTurn({ sessionId: "cl_fork_1", prompt: "hi fork" });
    expect(forkOut.text).toBe("CLAUDE_DONE(fork=true,from=claude_sess_1):hi fork");
  });

  it("bridges ACP elicitation/create (form schema coercion) and native session/fork", async () => {
    const workDir = makeTempDir("plexus-v016-acp-");
    const mockAcp = join(workDir, "mock-acp.mjs");
    writeFileSync(
      mockAcp,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let advertisedElicitation = false;
let pendingPromptRpcId = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    advertisedElicitation = Boolean(msg.params?.clientCapabilities?.elicitation?.form);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } },
        agentInfo: { name: "mock-acp", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_s1" } });
    return;
  }
  if (msg.method === "session/fork") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_fork_" + msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text || "";
    if (promptText.includes("ELICIT")) {
      pendingPromptRpcId = msg.id;
      send({
        jsonrpc: "2.0",
        id: "elicit_1",
        method: "elicitation/create",
        params: {
          mode: "form",
          sessionId: msg.params.sessionId,
          message: "Configure release parameters",
          requestedSchema: {
            type: "object",
            properties: {
              env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
              retries: { type: "integer", title: "Retries" },
              dryRun: { type: "boolean", title: "Dry Run" },
              targets: { type: "array", title: "Targets", items: { type: "string", enum: ["win", "mac", "linux"] } },
            },
          },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", text: "ACP_OK(" + msg.params.sessionId + ",elicit=" + advertisedElicitation + ")" },
    });
    return;
  }
  if (msg.id === "elicit_1" && pendingPromptRpcId !== null) {
    const promptId = pendingPromptRpcId;
    pendingPromptRpcId = null;
    send({
      jsonrpc: "2.0",
      id: promptId,
      result: { stopReason: "end_turn", text: "ELICITED:" + JSON.stringify(msg.result) },
    });
  }
});
`,
      "utf8",
    );

    const adapter = new AcpHarnessAdapter({
      profile: {
        id: "dsh",
        displayName: "DSH ACP Mock",
        transport: "acp-stdio",
        command: process.execPath,
        args: [mockAcp],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      onUserInputRequest: async (req) => {
        expect(req.questions.map((q) => q.id)).toEqual(["env", "retries", "dryRun", "targets"]);
        return {
          outcome: "answered",
          answers: {
            env: { answers: ["prod"] },
            retries: { answers: ["3"] },
            dryRun: { answers: ["true"] },
            targets: { answers: ["win", "linux"] },
          },
        };
      },
    });
    cleanups.push(() => adapter.dispose());

    await adapter.runtime.spawnSession({
      sessionId: "acp_1",
      cwd: workDir,
      modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
    });
    const out = await adapter.runtime.sendTurn({ sessionId: "acp_1", prompt: "ELICIT" });
    expect(out.status).toBe("completed");
    expect(out.text).toBe(
      `ELICITED:${JSON.stringify({
        action: "accept",
        content: { env: "prod", retries: 3, dryRun: true, targets: ["win", "linux"] },
      })}`,
    );

    const forked = await adapter.runtime.forkSession!({
      sourceSessionId: "acp_1",
      sourceNativeSessionId: "acp_s1",
      newSessionId: "acp_2",
      cwd: workDir,
    });
    expect(forked.nativeSessionId).toBe("acp_fork_acp_s1");
    const forkTurn = await adapter.runtime.sendTurn({ sessionId: "acp_2", prompt: "check" });
    expect(forkTurn.text).toBe("ACP_OK(acp_fork_acp_s1,elicit=true)");
  });

  it("bridges ZCode interaction/requestUserInput and native session/fork", async () => {
    const workDir = makeTempDir("plexus-v016-zcode-");
    const mockZcode = join(workDir, "mock-zcode.mjs");
    writeFileSync(
      mockZcode,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let activeSessionId = "zc_s1";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "session/create") {
    activeSessionId = "zc_s1";
    send({ id: msg.id, result: { session: { sessionId: activeSessionId } } });
    return;
  }
  if (msg.method === "session/fork") {
    activeSessionId = "zc_fork_" + msg.params.sessionId;
    send({ id: msg.id, result: { session: { sessionId: activeSessionId } } });
    return;
  }
  if (msg.method === "session/subscribe") {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/send") {
    send({ id: msg.id, result: { ok: true } });
    const content = msg.params?.content || "";
    if (content.includes("ASK_ZCODE")) {
      send({
        id: "zc_srv_ui_1",
        method: "interaction/requestUserInput",
        params: {
          sessionId: activeSessionId,
          requestId: "ui_req_1",
          prompt: "Choose build profile",
          inputType: "choice",
          choices: ["Debug", "Release"],
        },
      });
      return;
    }
    send({
      method: "session/event",
      params: { sessionId: activeSessionId, type: "turn.completed", payload: { response: "ZCODE_OK(" + activeSessionId + ")" } },
    });
    return;
  }
  if (msg.id === "zc_srv_ui_1") {
    send({
      method: "session/event",
      params: {
        sessionId: activeSessionId,
        type: "turn.completed",
        payload: { response: "ZCODE_INPUT:" + JSON.stringify(msg.result) },
      },
    });
  }
});
`,
      "utf8",
    );

    const providers = new ProviderRegistryStore(join(workDir, "providers.json"));
    const gateway = new ModelGateway(providers);
    const adapter = new ZCodeAppServerHarnessAdapter({
      profile: {
        id: "zcode",
        displayName: "ZCode Mock",
        transport: "zcode-app-server",
        command: process.execPath,
        args: [mockZcode],
        modelInjection: { mode: "none" },
        permissionPolicy: "auto-edit",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      providers,
      gateway,
      getGatewayBaseUrl: () => undefined,
      onUserInputRequest: async (req) => {
        expect(req.questions[0]?.question).toBe("Choose build profile");
        return { outcome: "answered", answers: { response: { answers: ["Release"] } } };
      },
    });
    cleanups.push(() => adapter.dispose());

    await adapter.runtime.spawnSession({
      sessionId: "zc_1",
      cwd: workDir,
      modelTarget: { harnessId: "zcode", providerId: "zcode", modelId: "default" },
    });
    const out = await adapter.runtime.sendTurn({ sessionId: "zc_1", prompt: "ASK_ZCODE" });
    expect(out.status).toBe("completed");
    expect(out.text).toBe('ZCODE_INPUT:{"value":"Release","cancelled":false}');

    const forked = await adapter.runtime.forkSession!({
      sourceSessionId: "zc_1",
      sourceNativeSessionId: "zc_s1",
      newSessionId: "zc_2",
      cwd: workDir,
    });
    expect(forked.nativeSessionId).toBe("zc_fork_zc_s1");
    const forkOut = await adapter.runtime.sendTurn({ sessionId: "zc_2", prompt: "ping" });
    expect(forkOut.text).toBe("ZCODE_OK(zc_fork_zc_s1)");
  });

  it("supports cross-harness lossless handoff fork, wake, and native /api/sessions/:id/branch fast-path", async () => {
    const homeDir = makeTempDir("plexus-v016-bridge-home-");
    const workDir = makeTempDir("plexus-v016-bridge-work-");

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    const codexMock = makeFakeHarness({ harnessId: "codex", supportsNativeFork: true });
    const dshMock = makeFakeHarness({ harnessId: "dsh", supportsNativeFork: false });
    daemon.registerAdapter(codexMock.adapter, "codex");
    daemon.registerAdapter(dshMock.adapter, "dsh");
    await daemon.start();

    const base = await daemon.bridge.spawn({
      harnessId: "codex",
      prompt: "Analyze auth flow",
      cwd: workDir,
      caller: "user",
      name: "base-auth",
    });
    await daemon.bridge.wait({ caller: "user", taskIds: [base.taskId], waitAll: true, consumeInbox: true, timeoutMs: 5_000 });

    // 1. Same-harness fork -> native fast-path
    const sameFork = await daemon.bridge.fork("base-auth", {
      caller: "user",
      name: "codex-alt",
      prompt: "Try OAuth2 variant",
    });
    expect(sameFork.forkMode).toBe("native");
    expect(codexMock.forkedInputs).toHaveLength(1);
    await daemon.bridge.wait({ caller: "user", taskIds: [sameFork.task.taskId], waitAll: true, consumeInbox: true, timeoutMs: 5_000 });

    // 2. Cross-harness fork (codex -> dsh) -> lossless ContextHandoff injected on first turn
    const crossFork = await daemon.bridge.fork("base-auth", {
      caller: "user",
      harnessId: "dsh",
      name: "dsh-second-opinion",
    });
    expect(crossFork.forkMode).toBe("handoff");
    expect(crossFork.task.status).toBe("idle");

    // 3. Proactively wake the idle forked task
    const woke = await daemon.bridge.wake("dsh-second-opinion", {
      caller: "user",
      prompt: "Give second opinion",
    });
    expect(woke.woke).toBe(true);
    expect(woke.delivery).toBe("resumed");
    await daemon.bridge.wait({ caller: "user", taskIds: [crossFork.task.taskId], waitAll: true, consumeInbox: true, timeoutMs: 5_000 });
    const dshPrompt = dshMock.sentPrompts.find((p) => p.sessionId === crossFork.task.sessionId)?.prompt ?? "";
    expect(dshPrompt).toContain("Analyze auth flow");
    expect(dshPrompt).toContain("Give second opinion");

    // 4. Standalone /api/sessions/:id/branch leverages native forkSession fast-path too
    const branchRes = await fetch(
      `${daemon.url}/api/sessions/${encodeURIComponent(base.sessionId)}/branch`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.bearerToken}`,
        },
        body: JSON.stringify({ title: "Native Branched Chat" }),
      },
    );
    expect(branchRes.status).toBe(201);
    const branchJson = (await branchRes.json()) as { session: SessionRecord };
    expect(branchJson.session.nativeSessionId).toBe(`forked_from_native_${base.sessionId}`);
    expect(codexMock.forkedInputs).toHaveLength(2);
  });
});
