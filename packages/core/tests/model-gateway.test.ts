import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startMockUpstream() {
  const seen: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      seen.push({ url: req.url ?? "/", headers: req.headers, body });

      if (req.url === "/v1/messages") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "from-anthropic" } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 4 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_upstream",
          object: "chat.completion",
          model: String(body.model ?? "gpt-test"),
          choices: [{ index: 0, message: { role: "assistant", content: "from-openai" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        }),
      );
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { baseUrl: `http://127.0.0.1:${port}`, seen };
}

describe("Embedded ModelGateway routing, translation & secret isolation", () => {
  it("routes OpenAI & Anthropic protocols with ephemeral tokens and cross-translates safely", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-gw-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));

    const upstream = await startMockUpstream();
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    daemon.providers.upsert({
      id: "ext-openai",
      displayName: "Ext OpenAI",
      protocol: "openai",
      baseUrl: upstream.baseUrl,
      apiKey: "sk-real-secret-openai-9999",
      defaultModel: "model-o",
      vision: false,
    });
    daemon.providers.upsert({
      id: "ext-anth",
      displayName: "Ext Anthropic",
      protocol: "anthropic",
      baseUrl: upstream.baseUrl,
      apiKey: "sk-real-secret-anth-8888",
      defaultModel: "claude-test",
      vision: false,
    });

    const conn = await daemon.start();
    const tokOpenAi = daemon.gateway.issueSessionToken({
      sessionId: "s-1",
      providerId: "ext-openai",
      modelId: "model-o",
    });

    // Reject unauthenticated or cross-provider token
    const badRes = await fetch(`${conn.url}/gateway/ext-openai/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer invalid-tok" },
      body: JSON.stringify({ model: "default", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(badRes.status).toBe(401);

    const crossRes = await fetch(`${conn.url}/gateway/ext-anth/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": tokOpenAi },
      body: JSON.stringify({ model: "default", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(crossRes.status).toBe(403);

    // 1. Direct OpenAI passthrough replaces ephemeral token with real upstream Bearer
    const oaiRes = await fetch(`${conn.url}/gateway/ext-openai/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokOpenAi}` },
      body: JSON.stringify({ model: "default", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(oaiRes.status).toBe(200);
    const oaiJson = (await oaiRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(oaiJson.choices[0]?.message.content).toBe("from-openai");
    expect(upstream.seen[0]?.headers.authorization).toBe("Bearer sk-real-secret-openai-9999");

    // 2. Client Anthropic Messages -> Upstream OpenAI translation (non-stream JSON)
    const anthViaOpenAi = await fetch(`${conn.url}/gateway/ext-openai/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": tokOpenAi },
      body: JSON.stringify({
        model: "default",
        max_tokens: 128,
        system: "Be brief",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(anthViaOpenAi.status).toBe(200);
    const anthJson = (await anthViaOpenAi.json()) as {
      type: string;
      content: Array<{ type: string; text?: string }>;
    };
    expect(anthJson.type).toBe("message");
    expect(anthJson.content[0]?.text).toBe("from-openai");

    // 3. Client OpenAI Chat -> Upstream Anthropic SSE translation
    const tokAnth = daemon.gateway.issueSessionToken({
      sessionId: "s-2",
      providerId: "ext-anth",
      modelId: "claude-test",
    });
    const oaiViaAnth = await fetch(`${conn.url}/gateway/ext-anth/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokAnth}` },
      body: JSON.stringify({ model: "default", stream: false, messages: [{ role: "user", content: "yo" }] }),
    });
    expect(oaiViaAnth.status).toBe(200);
    const oaiViaAnthJson = (await oaiViaAnth.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(oaiViaAnthJson.choices[0]?.message.content).toBe("from-anthropic");
    expect(oaiViaAnthJson.usage.prompt_tokens).toBe(10);
    expect(oaiViaAnthJson.usage.completion_tokens).toBe(4);
    expect(upstream.seen[2]?.headers["x-api-key"]).toBe("sk-real-secret-anth-8888");
  });
});
