import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runHarnessAdapterContract } from "@plexus/core/testing";
import { AntigravityHarnessAdapter } from "../src/l1-driver.js";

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

  it("supports official agy CLI fallback when Connect RPC env vars are absent", async () => {
    const calls: string[][] = [];
    const adapter = new AntigravityHarnessAdapter({
      env: {},
      cliRunner: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "--version") return { stdout: "agy 2.0.0", stderr: "" };
        if (args.includes("--new")) {
          return { stdout: JSON.stringify({ conversationId: "agy-cli-conv-42" }), stderr: "" };
        }
        return { stdout: JSON.stringify({ text: "CLI fallback response" }), stderr: "" };
      },
    });

    expect(await adapter.runtime.isAvailable()).toBe(true);
    const session = await adapter.runtime.spawnSession({
      sessionId: "cli-s1",
      cwd: ".",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-3.5-pro",
      },
    });
    expect(session.nativeSessionId).toBe("agy-cli-conv-42");

    const outcome = await adapter.runtime.sendTurn({
      sessionId: "cli-s1",
      prompt: "Ping",
    });
    expect(outcome.text).toBe("CLI fallback response");
    expect(calls.length).toBeGreaterThanOrEqual(3);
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
