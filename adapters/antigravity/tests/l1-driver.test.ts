import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runHarnessAdapterContract } from "@plexus/core/testing";
import {
  AntigravityHarnessAdapter,
  normalizeAntigravityModel,
  readAntigravityTranscriptTurn,
} from "../src/l1-driver.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface MockConvRequestLog {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

async function startMockAntigravityServer(csrfToken: string) {
  const requests: MockConvRequestLog[] = [];
  const convStatuses = new Map<string, string>();
  let seq = 1;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyRaw = Buffer.concat(chunks).toString("utf8");
      const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : {};
      const method = (req.url ?? "").replace("/product.v1.ConversationService/", "");

      if (
        req.headers["connect-protocol-version"] !== "1" ||
        req.headers["x-antigravity-csrf-token"] !== csrfToken
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Connect headers" }));
        return;
      }

      requests.push({ method, headers: req.headers, body });

      if (method === "CreateConversation") {
        const id = `conv-native-${seq++}`;
        convStatuses.set(id, "idle");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ conversation: { id, status: "idle" } }));
        return;
      }

      if (method === "SendMessage") {
        const cid = String(body.conversationId ?? "");
        convStatuses.set(cid, "completed");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            text: JSON.stringify({ status: "READY", ok: true }),
            usage: { inputTokens: 12, outputTokens: 8 },
          }),
        );
        return;
      }

      if (method === "GetConversation") {
        const cid = String(body.conversationId ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            conversation: { id: cid, status: convStatuses.get(cid) ?? "idle" },
          }),
        );
        return;
      }

      if (method === "CancelConversation") {
        const cid = String(body.conversationId ?? "");
        convStatuses.set(cid, "cancelled");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Unknown RPC method ${method}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;

  return {
    address: `127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

runHarnessAdapterContract("Antigravity L1 Connect Driver", async () => {
  const csrf = "csrf-test-token-123";
  const mock = await startMockAntigravityServer(csrf);
  const repoDir = mkdtempSync(join(tmpdir(), "plexus-agy-contract-"));

  const adapter = new AntigravityHarnessAdapter({
    lsAddress: mock.address,
    csrfToken: csrf,
    env: {},
  });

  return {
    adapter,
    ownedTarget: {
      harnessId: "antigravity",
      providerId: "antigravity",
      modelId: "gemini-3.5-pro",
    },
    foreignTarget: {
      harnessId: "dsh",
      providerId: "deepseek",
      modelId: "deepseek-chat",
    },
    cwd: repoDir,
    cleanup: async () => {
      await mock.close();
      rmSync(repoDir, { recursive: true, force: true });
    },
  };
});

describe("Antigravity L1 Connect JSON, CLI fallback & strict sovereignty", () => {
  it("sends Connect-Protocol-Version & CSRF headers and refuses foreign model execution", async () => {
    const csrf = "csrf-header-check";
    const mock = await startMockAntigravityServer(csrf);
    cleanups.push(() => mock.close());

    const adapter = new AntigravityHarnessAdapter({
      lsAddress: mock.address,
      csrfToken: csrf,
      env: {},
    });

    await expect(
      adapter.runtime.spawnSession({
        sessionId: "bad-1",
        cwd: ".",
        modelTarget: {
          harnessId: "dsh",
          providerId: "deepseek",
          modelId: "deepseek-chat",
        },
      }),
    ).rejects.toThrow(/Model-to-Runtime Sovereignty/i);

    const session = await adapter.runtime.spawnSession({
      sessionId: "good-1",
      cwd: ".",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-3.5-pro",
      },
      role: "architect",
    });
    expect(session.nativeSessionId).toMatch(/^conv-native-/);
    expect(session.nativeDeepLink).toBe(`conversation://${session.nativeSessionId}`);

    const outcome = await adapter.runtime.sendTurn({
      sessionId: "good-1",
      prompt: "Return READY JSON",
      outputSchema: { type: "object" },
    });
    expect(outcome.status).toBe("completed");
    expect(outcome.structuredResult).toEqual({ status: "READY", ok: true });
    expect(mock.requests.map((r) => r.method)).toEqual(["CreateConversation", "SendMessage"]);

    // Fresh adapter instance resumes persisted nativeSessionId without CreateConversation.
    const resumedAdapter = new AntigravityHarnessAdapter({
      lsAddress: mock.address,
      csrfToken: csrf,
      env: {},
    });
    const resumed = await resumedAdapter.runtime.resumeSession!({
      sessionId: "good-1",
      nativeSessionId: session.nativeSessionId!,
      cwd: ".",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-3.5-pro",
      },
      role: "architect",
    });
    expect(resumed.nativeSessionId).toBe(session.nativeSessionId);
    expect(resumed.nativeDeepLink).toBe(`conversation://${session.nativeSessionId}`);

    const turn2 = await resumedAdapter.runtime.sendTurn({
      sessionId: "good-1",
      prompt: "Follow-up turn",
    });
    expect(turn2.status).toBe("completed");
    expect(mock.requests.map((r) => r.method)).toEqual([
      "CreateConversation",
      "SendMessage",
      "SendMessage",
    ]);
    expect(mock.requests[2]!.body.conversationId).toBe(session.nativeSessionId);
  });

  it("supports official agy CLI fallback (--print / --resume / models) when Connect RPC env vars are absent", async () => {
    const calls: string[][] = [];
    const adapter = new AntigravityHarnessAdapter({
      env: {},
      cliRunner: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "--version") return { stdout: "agy 2.0.0", stderr: "" };
        if (args[0] === "models") {
          return {
            stdout:
              "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n",
            stderr: "",
          };
        }
        if (!args.includes("--resume")) {
          return { stdout: JSON.stringify({ conversationId: "agy-cli-conv-42" }), stderr: "" };
        }
        return {
          stdout: JSON.stringify({
            text: "CLI fallback response",
            usage: { inputTokens: 15, outputTokens: 9 },
          }),
          stderr: "",
        };
      },
    });

    expect(await adapter.runtime.isAvailable()).toBe(true);

    const models = await adapter.runtime.listModels({ refresh: true });
    expect(models.map((m) => m.modelId)).toEqual([
      "gemini-4-neon-high",
      "gemini-4-hydrogen-medium",
    ]);

    const session = await adapter.runtime.spawnSession({
      sessionId: "cli-s1",
      cwd: ".",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "default",
      },
    });
    expect(session.nativeSessionId).toBe("agy-cli-conv-42");

    const outcome = await adapter.runtime.sendTurn({
      sessionId: "cli-s1",
      prompt: "Ping",
    });
    expect(outcome.text).toBe("CLI fallback response");
    expect(outcome.inputTokens).toBe(15);
    expect(outcome.outputTokens).toBe(9);

    // Must use official `agy --print --output-format json` & `--resume` and NEVER pass `--model default`.
    const spawnCall = calls.find((a) => a.includes("--print") && !a.includes("--resume"));
    const turnCall = calls.find((a) => a.includes("--resume"));
    expect(spawnCall).toBeDefined();
    expect(spawnCall).not.toContain("chat");
    expect(spawnCall).not.toContain("default");
    expect(turnCall).toBeDefined();
    expect(turnCall).toContain("agy-cli-conv-42");
    expect(turnCall).not.toContain("chat");
    expect(turnCall).not.toContain("default");
  });

  it("continues bound conversations in place via Sidecar send-message --as-user, unwraps top-level GetConversation, and reads real PLANNER_RESPONSE + usage from transcript JSONL", async () => {
    const appDataDir = mkdtempSync(join(tmpdir(), "plexus-agy-brain-"));
    cleanups.push(() => rmSync(appDataDir, { recursive: true, force: true }));

    const convId = "conv-bound-live-1";
    const logsDir = join(appDataDir, "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcriptFullPath = join(logsDir, "transcript_full.jsonl");
    writeFileSync(
      transcriptFullPath,
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Older turn reply",
        input_tokens: 10,
        output_tokens: 5,
      })}\n`,
    );

    const sidecarCalls: Array<Record<string, unknown>> = [];
    let convRunState = "RUN_STATE_IDLE";
    const connectMethods: string[] = [];

    const sidecarServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        sidecarCalls.push(body);
        convRunState = "RUN_STATE_RUNNING";
        setTimeout(() => {
          appendFileSync(
            transcriptFullPath,
            `${JSON.stringify({
              step_index: 2,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              content: "你好",
            })}\n${JSON.stringify({
              step_index: 3,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              content: "你好！这是来自原会话的真实模型回复。",
              input_tokens: 120,
              output_tokens: 45,
              cache_read_tokens: 300,
            })}\n`,
          );
          convRunState = "RUN_STATE_IDLE";
        }, 30);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => sidecarServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => sidecarServer.close(() => r())));
    const sidecarPort = (sidecarServer.address() as AddressInfo).port;

    // Top-level GetConversation (no outer `{ conversation }` wrapper) returning user prompt in state.summary.
    const lsServer = createServer((req, res) => {
      const method = (req.url ?? "").replace("/product.v1.ConversationService/", "");
      connectMethods.push(method);
      if (method === "GetConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: convId,
            state: { summary: "你好", runState: convRunState },
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unimplemented" }));
    });
    await new Promise<void>((r) => lsServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => lsServer.close(() => r())));
    const lsPort = (lsServer.address() as AddressInfo).port;

    const adapter = new AntigravityHarnessAdapter({
      env: {},
      useAcp: false,
      appDataDir,
      pollIntervalMs: 15,
      pollTimeoutMs: 5_000,
      getRuntimeContext: () => ({
        sidecarUrl: `http://127.0.0.1:${sidecarPort}`,
        sidecarToken: "sc-tok",
        lsAddress: `127.0.0.1:${lsPort}`,
        csrfToken: "ls-csrf",
        projectId: "proj-42",
        updatedAt: Date.now(),
      }),
    });

    await adapter.runtime.resumeSession({
      sessionId: "grp_room_agy-1",
      nativeSessionId: convId,
      cwd: ".",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "default",
      },
    });

    const outcome = await adapter.runtime.sendTurn({
      sessionId: "grp_room_agy-1",
      prompt: "你好",
    });

    expect(outcome.status).toBe("completed");
    expect(outcome.text).toBe("你好！这是来自原会话的真实模型回复。");
    expect(outcome.inputTokens).toBe(120);
    expect(outcome.outputTokens).toBe(45);
    expect(outcome.cachedReadTokens).toBe(300);
    expect(outcome.totalTokens).toBe(465);

    // Must NOT open a new conversation via CreateConversation!
    expect(connectMethods).not.toContain("CreateConversation");
    expect(sidecarCalls).toHaveLength(1);
    expect(sidecarCalls[0]).toMatchObject({
      conversationId: convId,
      message: "你好",
      asUser: true,
      projectId: "proj-42",
    });
    expect(sidecarCalls[0]).not.toHaveProperty("model");
  });

  it("fails explicitly instead of creating and deleting throwaway conversations when no in-place continuation channel is available", async () => {
    const appDataDir = mkdtempSync(join(tmpdir(), "plexus-agy-fb-"));
    cleanups.push(() => rmSync(appDataDir, { recursive: true, force: true }));

    const methodsCalled: string[] = [];

    const lsServer = createServer((req, res) => {
      const method = (req.url ?? "").replace("/product.v1.ConversationService/", "");
      methodsCalled.push(method);
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "unimplemented" }));
    });
    await new Promise<void>((r) => lsServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => lsServer.close(() => r())));
    const lsPort = (lsServer.address() as AddressInfo).port;

    expect(normalizeAntigravityModel("default")).toBeUndefined();
    expect(normalizeAntigravityModel("antigravity/default")).toBeUndefined();
    expect(normalizeAntigravityModel("antigravity/gemini-4-neon-high")).toBe("gemini-4-neon-high");

    const adapter = new AntigravityHarnessAdapter({
      lsAddress: `127.0.0.1:${lsPort}`,
      csrfToken: "csrf-fb",
      appDataDir,
      env: {},
      cliRunner: async () => {
        throw new Error("no agy cli");
      },
      pollIntervalMs: 15,
      pollTimeoutMs: 3_000,
    });

    await adapter.runtime.resumeSession({
      sessionId: "fb-1",
      nativeSessionId: "bound-original-conv",
      cwd: ".",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "default",
      },
    });

    const outcome = await adapter.runtime.sendTurn({
      sessionId: "fb-1",
      prompt: "Continue in place",
    });

    expect(outcome.status).toBe("failed");
    expect(outcome.error).toMatch(/in-place continuation unavailable/i);
    expect(methodsCalled).toEqual(["SendMessage"]);
    expect(methodsCalled).not.toContain("CreateConversation");
    expect(methodsCalled).not.toContain("UpdateConversation");
    expect(methodsCalled).not.toContain("DeleteConversation");

    // Transcript helper still reads valid JSONL cleanly when present.
    const logsDir = join(appDataDir, "brain", "conv-tr-1", ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Direct transcript reply",
        input_tokens: 22,
        output_tokens: 11,
      })}\n`,
    );
    const parsed = readAntigravityTranscriptTurn("conv-tr-1", appDataDir);
    expect(parsed.foundResponse).toBe(true);
    expect(parsed.text).toBe("Direct transcript reply");
  });

  it("routes Plexus-owned Antigravity sessions to isolated ACP and native desktop sessions to native ACP in place", async () => {
    const isolatedCalls: string[] = [];
    const nativeCalls: string[] = [];

    const makeMockAcp = (log: string[], nativePrefix: string) => ({
      capabilities: async () => ({
        harnessId: "antigravity" as const,
        displayName: "Mock Antigravity ACP",
        tiers: ["L1" as const],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: true,
        ownedModelPrefixes: ["antigravity/"],
      }),
      runtime: {
        harnessId: "antigravity" as const,
        tier: "L1" as const,
        isAvailable: async () => true,
        ownsModel: () => true,
        spawnSession: async (input: { sessionId: string; cwd: string; modelTarget: any; role?: string }) => {
          log.push(`spawn:${input.sessionId}`);
          return {
            sessionId: input.sessionId,
            harnessId: "antigravity" as const,
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: `${nativePrefix}-conv-1`,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        resumeSession: async (input: { sessionId: string; nativeSessionId: string; cwd: string; modelTarget?: any; nativeUnrestricted?: boolean }) => {
          log.push(`resume:${input.nativeSessionId}:unrestricted=${Boolean(input.nativeUnrestricted)}`);
          return {
            sessionId: input.sessionId,
            harnessId: "antigravity" as const,
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget ?? {
              harnessId: "antigravity",
              providerId: "antigravity",
              modelId: "default",
            },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        sendTurn: async (input: { sessionId: string; prompt: string }, onEvent?: (e: any) => void) => {
          log.push(`turn:${input.sessionId}:${input.prompt}`);
          onEvent?.({ kind: "token", data: { delta: `reply:${input.prompt}` } });
          return { status: "completed" as const, text: `reply:${input.prompt}`, inputTokens: 10, outputTokens: 5, totalTokens: 15 };
        },
        cancelSession: async (sessionId: string) => {
          log.push(`cancel:${sessionId}`);
        },
        getSessionStatus: async () => undefined,
      },
      dispose: async () => {
        log.push("dispose");
      },
    });

    const adapter = new AntigravityHarnessAdapter({
      isolatedAcpAdapter: makeMockAcp(isolatedCalls, "iso"),
      nativeAcpAdapter: makeMockAcp(nativeCalls, "native"),
      env: {},
    });

    // 1) Plexus-owned session spawns on isolated ACP.
    const owned = await adapter.runtime.spawnSession({
      sessionId: "sess-owned-1",
      cwd: ".",
      modelTarget: { harnessId: "antigravity", providerId: "antigravity", modelId: "default" },
    });
    expect(owned.nativeSessionId).toBe("iso-conv-1");
    expect(owned.nativeDeepLink).toBe("conversation://iso-conv-1");
    const ownedTurn = await adapter.runtime.sendTurn({ sessionId: "sess-owned-1", prompt: "hello isolated" });
    expect(ownedTurn.status).toBe("completed");
    expect(ownedTurn.text).toBe("reply:hello isolated");

    // 2) Bound Desktop native session resumes in place on native ACP (`--app-data-dir antigravity`).
    const bound = await adapter.runtime.resumeSession({
      sessionId: "grp_room_agy-1",
      nativeSessionId: "968d6c69-eb09-4599-bba7-2e7805c28659",
      cwd: ".",
      nativeUnrestricted: true,
    });
    expect(bound.nativeSessionId).toBe("968d6c69-eb09-4599-bba7-2e7805c28659");
    const boundTurn = await adapter.runtime.sendTurn({ sessionId: "grp_room_agy-1", prompt: "上一句我说的是什么" });
    expect(boundTurn.status).toBe("completed");
    expect(boundTurn.text).toBe("reply:上一句我说的是什么");

    expect(isolatedCalls).toEqual(["spawn:sess-owned-1", "turn:sess-owned-1:hello isolated"]);
    expect(nativeCalls).toEqual([
      "resume:968d6c69-eb09-4599-bba7-2e7805c28659:unrestricted=true",
      "turn:grp_room_agy-1:上一句我说的是什么",
    ]);
  });

  it("fails explicitly when neither Connect RPC nor agy CLI is available", async () => {
    const adapter = new AntigravityHarnessAdapter({
      env: {},
      cliRunner: async () => {
        throw new Error("ENOENT agy");
      },
    });

    expect(await adapter.runtime.isAvailable()).toBe(false);
    await expect(
      adapter.runtime.spawnSession({
        sessionId: "missing-1",
        cwd: ".",
        modelTarget: {
          harnessId: "antigravity",
          providerId: "antigravity",
          modelId: "gemini-3.5-pro",
        },
      }),
    ).rejects.toThrow(/Antigravity L1 runtime unavailable/i);
  });
});
