import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { resolveOwningAdapterAndTarget } from "../src/modes/workflow/driver.js";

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

  it("propagates per-model contextWindow, maxOutputTokens, modalities, ordered reasoningLevels, and reasoningParamMapping end-to-end", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-gw-modelcfg-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));

    const upstream = await startMockUpstream();
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    daemon.providers.upsert({
      id: "custom-anth",
      displayName: "Custom Anthropic",
      protocol: "anthropic",
      baseUrl: upstream.baseUrl,
      apiKey: "sk-modelcfg-secret",
      defaultModel: "m-custom",
      vision: false,
      models: [
        {
          id: "m-custom",
          enabled: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 131_072,
          vision: true,
          inputModalities: ["text", "image", "video", "pdf"],
          capabilities: {
            structuredOutput: true,
            nativeWebSearch: true,
            midConversationSystem: false,
          },
          reasoningLevels: ["low", "high", "max", "deep"],
          reasoningParamMapping: {
            output_config: {
              effort: "{{reasoningLevel}}",
            },
          },
        },
      ],
    });
    daemon.harnesses.upsert({
      id: "ext-runner",
      displayName: "Ext Runner",
      transport: "acp-stdio",
      command: "echo",
      args: [],
      modelInjection: { mode: "anthropic-env" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const conn = await daemon.start();

    // 1. Catalog preserves exact user reasoningLevels order and per-model metadata
    const catalog = await daemon.modelCatalog.getCatalog({ refresh: true });
    const runnerEntry = catalog.runtimes.find((r) => r.harnessId === "ext-runner");
    const catModel = runnerEntry?.models.find((m) => m.modelId === "m-custom");
    expect(catModel?.reasoningLevels).toEqual(["low", "high", "max", "deep"]);
    expect(catModel?.contextWindow).toBe(1_048_576);
    expect(catModel?.maxOutputTokens).toBe(131_072);
    expect(catModel?.inputModalities).toEqual(["text", "image", "video", "pdf"]);
    expect(catModel?.capabilities).toEqual({
      structuredOutput: true,
      nativeWebSearch: true,
      midConversationSystem: false,
    });

    // 2. Workflow target resolution inherits per-model contextWindow/maxOutputTokens/modalities/custom effort
    const fakeAdapter = {
      capabilities: async () => ({
        harnessId: "ext-runner",
        displayName: "Ext Runner",
        tiers: ["L1"] as const,
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["custom-anth"],
      }),
      runtime: {
        harnessId: "ext-runner",
        tier: "L1" as const,
        isAvailable: async () => true,
        ownsModel: () => true,
        spawnSession: async () => {
          throw new Error("unused");
        },
        sendTurn: async () => ({ status: "completed" as const, text: "" }),
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    const resolved = await resolveOwningAdapterAndTarget({
      candidateModel: "ext-runner:custom-anth/m-custom$deep",
      adapters: [fakeAdapter],
      providers: daemon.providers,
    });
    expect(resolved.target.contextWindow).toBe(1_048_576);
    expect(resolved.target.maxOutputTokens).toBe(131_072);
    expect(resolved.target.vision).toBe(true);
    expect(resolved.target.inputModalities).toEqual(["text", "image", "video", "pdf"]);
    expect(resolved.target.thinking).toEqual({ mode: "effort", effort: "deep" });

    // 3. Gateway /v1/models advertises metadata and /v1/messages injects max_tokens + reasoningParamMapping
    const tok = daemon.gateway.issueSessionToken({
      sessionId: "s-custom",
      providerId: "custom-anth",
      modelId: "m-custom",
      reasoningEffort: "deep",
    });

    const modelsRes = await fetch(`${conn.url}/gateway/custom-anth/v1/models`, {
      headers: { "x-api-key": tok },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{
        id: string;
        context_window?: number;
        max_output_tokens?: number;
        input_modalities?: string[];
        reasoning_levels?: string[];
      }>;
    };
    expect(modelsJson.data[0]).toMatchObject({
      id: "m-custom",
      context_window: 1_048_576,
      max_output_tokens: 131_072,
      input_modalities: ["text", "image", "video", "pdf"],
      reasoning_levels: ["low", "high", "max", "deep"],
    });

    const msgRes = await fetch(`${conn.url}/gateway/custom-anth/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": tok },
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "reason deeply" }],
      }),
    });
    expect(msgRes.status).toBe(200);
    expect(upstream.seen[0]?.body).toMatchObject({
      model: "m-custom",
      max_tokens: 131_072,
      output_config: { effort: "deep" },
    });
  });
});
