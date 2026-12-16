import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  ProviderProfile,
  RuntimeEvent,
  SendTurnInput,
  SessionRecord,
  TurnOutcome,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { ProviderRegistryStore } from "../src/config/providers.js";
import { PlexusDaemon } from "../src/daemon/server.js";
import {
  ModelGateway,
  type GatewaySessionActivityEvent,
  type GatewaySessionUsageEvent,
} from "../src/gateway/model-gateway.js";
import { BridgeService } from "../src/modes/bridge/bridge-service.js";
import {
  createDshRuntimeProviderPatch,
  ensureDshSessionIsolationPatch,
} from "../src/runtime/harness-session-isolation.js";
import { readDshConfigModels } from "../src/runtime/model-catalog.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("DSH runtime provider patch projection & native catalog parsing", () => {
  it("projects Plexus provider capabilities via official @deepseek-ai/dsh-llm-pi-ai/provider patch, preserves native compat, and cleans up", () => {
    const root = makeTempDir("plexus-dsh-patch-");
    const stateDir = join(root, "harness-state");
    const fakeHome = join(root, "home");

    mkdirSync(join(fakeHome, ".dsh", "profiles", "acp"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".dsh", "profiles", "acp", "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      local-anth:",
        "        api: anthropic-messages",
        "        compat:",
        "          forceAdaptiveThinking: true",
        "        models:",
        "          - id: m-vision",
        "            contextWindow: 524288",
        "            maxTokens: 65536",
        "            input:",
        "              - text",
        "              - image",
        "            reasoningEfforts:",
        "              off: null",
        "              low: low",
        "              max: max",
        "      inline-prov:",
        "        api: openai-completions",
        "        models:",
        "          - id: m-inline",
        "            input: [text, image]",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. Catalog parser extracts contextWindow, maxOutputTokens, and both block & inline inputModalities.
    const catalog = readDshConfigModels("dsh", { args: ["--profile", "acp"], userHome: fakeHome });
    const mVision = catalog.find((m) => m.providerId === "local-anth" && m.modelId === "m-vision");
    expect(mVision?.contextWindow).toBe(524288);
    expect(mVision?.maxOutputTokens).toBe(65536);
    expect(mVision?.inputModalities).toEqual(["text", "image"]);
    expect(mVision?.reasoningLevels).toEqual(["low", "max"]);
    const mInline = catalog.find((m) => m.providerId === "inline-prov" && m.modelId === "m-inline");
    expect(mInline?.inputModalities).toEqual(["text", "image"]);

    // 2. OpenAI provider projection filters unsupported modalities (video/pdf -> [text, image]) and sets acp boot target.
    const openaiProvider: ProviderProfile = {
      id: "custom-oai",
      displayName: "Custom OAI",
      protocol: "openai",
      baseUrl: "https://api.example.invalid/v1",
      defaultModel: "vendor/vision-v4",
      vision: true,
      models: [
        {
          id: "vendor/vision-v4",
          enabled: true,
          contextWindow: 1_000_000,
          maxOutputTokens: 65_536,
          vision: true,
          inputModalities: ["text", "image", "video", "pdf"],
          reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
        },
      ],
    };
    const oaiPatch = createDshRuntimeProviderPatch({
      harnessStateDir: stateDir,
      harnessId: "dsh",
      sessionId: "sess_oai_1",
      provider: openaiProvider,
      targetModelId: "vendor/vision-v4",
      gatewayBaseUrl: "http://127.0.0.1:41234",
      userHomeDir: fakeHome,
    });
    expect(existsSync(oaiPatch.patchPath)).toBe(true);
    const oaiYaml = readFileSync(oaiPatch.patchPath, "utf8");
    expect(oaiYaml).toContain("- id: acp");
    expect(oaiYaml).toContain('provider: "custom-oai"');
    expect(oaiYaml).toContain('model: "vendor/vision-v4"');
    expect(oaiYaml).toContain('name: "@deepseek-ai/dsh-llm-pi-ai/provider"');
    expect(oaiYaml).toContain('api: "openai-completions"');
    expect(oaiYaml).toContain('baseURL: "http://127.0.0.1:41234/gateway/custom-oai/v1"');
    expect(oaiYaml).toContain("contextWindow: 1000000");
    expect(oaiYaml).toContain("maxTokens: 65536");
    expect(oaiYaml).toContain("- text\n              - image");
    expect(oaiYaml).not.toContain("- video");
    expect(oaiYaml).not.toContain("- pdf");
    expect(oaiYaml).toContain("off: null");
    expect(oaiYaml).toContain("max: max");
    oaiPatch.cleanup();
    expect(existsSync(oaiPatch.patchPath)).toBe(false);

    // 3. Anthropic provider preserves native compat block for matching provider + protocol.
    const anthProvider: ProviderProfile = {
      id: "local-anth",
      displayName: "Local Anth",
      protocol: "anthropic",
      baseUrl: "http://127.0.0.1:8848",
      defaultModel: "m-vision",
      vision: true,
    };
    const anthPatch = createDshRuntimeProviderPatch({
      harnessStateDir: stateDir,
      harnessId: "dsh",
      sessionId: "sess_anth_1",
      provider: anthProvider,
      targetModelId: "m-vision",
      gatewayBaseUrl: "http://127.0.0.1:41234",
      profileArgs: ["--profile", "acp"],
      userHomeDir: fakeHome,
    });
    const anthYaml = readFileSync(anthPatch.patchPath, "utf8");
    expect(anthYaml).toContain('api: "anthropic-messages"');
    expect(anthYaml).toContain('baseURL: "http://127.0.0.1:41234/gateway/local-anth"');
    expect(anthYaml).toContain("compat:\n          forceAdaptiveThinking: true");
    anthPatch.cleanup();

    // 4. Gemini provider restricts reasoningEfforts to Gemini's valid domain (no off / no max) and uses /v1beta.
    const geminiProvider: ProviderProfile = {
      id: "gem-prov",
      displayName: "Gemini",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      defaultModel: "gemini-pro",
      vision: true,
      models: [
        {
          id: "gemini-pro",
          enabled: true,
          vision: true,
          inputModalities: ["text", "image"],
          reasoningLevels: ["off", "low", "high", "xhigh", "max"],
        },
      ],
    };
    const gemPatch = createDshRuntimeProviderPatch({
      harnessStateDir: stateDir,
      harnessId: "dsh",
      sessionId: "sess_gem_1",
      provider: geminiProvider,
      targetModelId: "gemini-pro",
      gatewayBaseUrl: "http://127.0.0.1:41234",
      userHomeDir: fakeHome,
    });
    const gemYaml = readFileSync(gemPatch.patchPath, "utf8");
    expect(gemYaml).toContain('api: "google-generative-ai"');
    expect(gemYaml).toContain('baseURL: "http://127.0.0.1:41234/gateway/gem-prov/v1beta"');
    expect(gemYaml).toContain("xhigh: xhigh");
    expect(gemYaml).not.toContain("off: null");
    expect(gemYaml).not.toContain("max: max");
    gemPatch.cleanup();

    // 5. Concurrent isolation + runtime patch writes do not collide on temp paths.
    const patches = Array.from({ length: 12 }, (_, idx) => {
      ensureDshSessionIsolationPatch({ harnessStateDir: stateDir, harnessId: "dsh" });
      return createDshRuntimeProviderPatch({
        harnessStateDir: stateDir,
        harnessId: "dsh",
        sessionId: `sess_concurrent_${idx}`,
        provider: openaiProvider,
        targetModelId: "vendor/vision-v4",
        gatewayBaseUrl: "http://127.0.0.1:41234",
        userHomeDir: fakeHome,
      });
    });
    expect(new Set(patches.map((p) => p.patchPath)).size).toBe(12);
    for (const p of patches) p.cleanup();
  });
});

describe("ModelGateway watchdog, streaming telemetry, all-protocol passthrough & multimodal translation", () => {
  async function startGatewayServer(gateway: ModelGateway): Promise<string> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      void gateway
        .handleHttpRequest(req, res, url, url.pathname, req.method ?? "GET")
        .then((handled) => {
          if (!handled && !res.writableEnded) {
            res.writeHead(404);
            res.end();
          }
        });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return `http://127.0.0.1:${port}`;
  }

  it("returns retryable 504 on 0-byte upstream TTFB hang and emits live activity + usage telemetry on OpenAI/Responses/Gemini streams", async () => {
    const dir = makeTempDir("plexus-gw-telemetry-");
    const store = new ProviderRegistryStore(join(dir, "providers.json"));

    // Mock upstream server supporting hung SSE, normal OpenAI SSE, Responses SSE, and Gemini SSE.
    const seenBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        seenBodies.push({ path: req.url ?? "", body });

        if (req.url === "/hang/chat/completions") {
          // Flush 200 SSE headers then hang with 0 body bytes (exact command-code-goat failure mode).
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.flushHeaders();
          return;
        }

        if (req.url === "/oai/chat/completions") {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_1",
              choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
            })}\n\n`,
          );
          setTimeout(() => {
            res.write(
              `data: ${JSON.stringify({
                id: "cmpl_1",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: {
                  prompt_tokens: 1200,
                  completion_tokens: 345,
                  total_tokens: 1545,
                  prompt_tokens_details: { cached_tokens: 800 },
                  completion_tokens_details: { reasoning_tokens: 200 },
                },
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
          }, 25);
          return;
        }

        if (req.url === "/resp/responses") {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(
            `data: ${JSON.stringify({
              type: "response.completed",
              response: { usage: { input_tokens: 500, output_tokens: 123, total_tokens: 623 } },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (req.url?.startsWith("/gem/models/gemini-pro:streamGenerateContent")) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "ok" }] } }],
              usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 88, totalTokenCount: 488 },
            })}\n\n`,
          );
          res.end();
          return;
        }

        if (req.url === "/anth/v1/messages") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "msg_1",
              model: "claude-vision",
              content: [{ type: "text", text: "saw-image" }],
              usage: { input_tokens: 50, output_tokens: 12 },
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const upPort = (upstream.address() as { port: number }).port;

    store.upsert({
      id: "hang-oai",
      displayName: "Hang",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${upPort}/hang`,
      apiKey: "sk-test",
      defaultModel: "m1",
      vision: true,
    });
    store.upsert({
      id: "live-oai",
      displayName: "Live OAI",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${upPort}/oai`,
      apiKey: "sk-test",
      defaultModel: "m1",
      vision: true,
    });
    store.upsert({
      id: "live-resp",
      displayName: "Live Resp",
      protocol: "openai-responses",
      baseUrl: `http://127.0.0.1:${upPort}/resp`,
      apiKey: "sk-test",
      defaultModel: "r1",
      vision: true,
    });
    store.upsert({
      id: "live-gem",
      displayName: "Live Gem",
      protocol: "gemini",
      baseUrl: `http://127.0.0.1:${upPort}/gem`,
      apiKey: "sk-test",
      defaultModel: "gemini-pro",
      vision: true,
    });
    store.upsert({
      id: "xlat-anth",
      displayName: "Translate Anth",
      protocol: "anthropic",
      baseUrl: `http://127.0.0.1:${upPort}/anth`,
      apiKey: "sk-test",
      defaultModel: "claude-vision",
      vision: true,
    });

    const gateway = new ModelGateway({
      providers: store,
      firstByteTimeoutMs: 120,
      streamIdleTimeoutMs: 300,
      activityThrottleMs: 10,
    });
    const gwUrl = await startGatewayServer(gateway);

    // 1. 0-byte TTFB hang returns retryable 504 within ~120ms and emits retryable_error activity.
    const hangActivities: GatewaySessionActivityEvent[] = [];
    const unsubHang = gateway.subscribeSessionTelemetry("s-hang", {
      onActivity: (e) => hangActivities.push(e),
    });
    const hangTok = gateway.issueSessionToken({ sessionId: "s-hang", providerId: "hang-oai", modelId: "m1" });
    const t0 = Date.now();
    const hangRes = await fetch(`${gwUrl}/gateway/hang-oai/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${hangTok}` },
      body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    unsubHang();
    expect(hangRes.status).toBe(504);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(hangActivities.some((a) => a.phase === "retryable_error")).toBe(true);

    // 2. Live OpenAI stream emits first_byte + streaming + completed + exact outputTokens/cachedReadTokens/thoughtTokens.
    const oaiActivities: GatewaySessionActivityEvent[] = [];
    const oaiUsages: GatewaySessionUsageEvent[] = [];
    const unsubOai = gateway.subscribeSessionTelemetry("s-oai", {
      onActivity: (e) => oaiActivities.push(e),
      onUsage: (e) => oaiUsages.push(e),
    });
    const oaiTok = gateway.issueSessionToken({ sessionId: "s-oai", providerId: "live-oai", modelId: "m1" });
    const oaiRes = await fetch(`${gwUrl}/gateway/live-oai/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${oaiTok}` },
      body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(oaiRes.status).toBe(200);
    await oaiRes.text();
    unsubOai();
    expect(oaiActivities.map((a) => a.phase)).toContain("first_byte");
    expect(oaiActivities.map((a) => a.phase)).toContain("completed");
    expect(oaiUsages[0]?.usage).toMatchObject({
      inputTokens: 1200,
      outputTokens: 345,
      cachedReadTokens: 800,
      thoughtTokens: 200,
      totalTokens: 1545,
    });

    // 3. Responses & Gemini native passthrough extract usage cleanly.
    const respUsages: GatewaySessionUsageEvent[] = [];
    gateway.subscribeSessionTelemetry("s-resp", { onUsage: (e) => respUsages.push(e) });
    const respTok = gateway.issueSessionToken({ sessionId: "s-resp", providerId: "live-resp", modelId: "r1" });
    const respRes = await fetch(`${gwUrl}/gateway/live-resp/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${respTok}` },
      body: JSON.stringify({ model: "r1", stream: true, input: [{ role: "user", content: "hi" }] }),
    });
    expect(respRes.status).toBe(200);
    await respRes.text();
    expect(respUsages[0]?.usage.outputTokens).toBe(123);

    const gemUsages: GatewaySessionUsageEvent[] = [];
    gateway.subscribeSessionTelemetry("s-gem", { onUsage: (e) => gemUsages.push(e) });
    const gemTok = gateway.issueSessionToken({ sessionId: "s-gem", providerId: "live-gem", modelId: "gemini-pro" });
    const gemRes = await fetch(`${gwUrl}/gateway/live-gem/v1beta/models/gemini-pro:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": gemTok },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(gemRes.status).toBe(200);
    await gemRes.text();
    expect(gemUsages[0]?.usage.outputTokens).toBe(88);

    // 4. Cross-protocol translation (OpenAI image_url -> Anthropic image base64 block) preserves images.
    const anthTok = gateway.issueSessionToken({ sessionId: "s-xlat", providerId: "xlat-anth", modelId: "claude-vision" });
    const xlatRes = await fetch(`${gwUrl}/gateway/xlat-anth/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${anthTok}` },
      body: JSON.stringify({
        model: "claude-vision",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe cover" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
      }),
    });
    expect(xlatRes.status).toBe(200);
    const anthSeen = seenBodies.find((s) => s.path === "/anth/v1/messages");
    expect(anthSeen?.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "describe cover" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
          },
        ],
      },
    ]);
  });
});

describe("AcpHarnessAdapter DSH patch lifecycle & Gateway provider usage precedence", () => {
  it("passes session-scoped DSH --patch, prefers Gateway provider outputTokens over context_estimate, surfaces lastReasoning, and deletes patch on terminate", async () => {
    const dir = makeTempDir("plexus-acp-dsh-gw-");
    const upstream = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_dsh",
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_dsh",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 164_000, completion_tokens: 938, total_tokens: 164_938 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const upPort = (upstream.address() as { port: number }).port;

    const mockDshScript = join(dir, "mock-dsh-acp.mjs");
    writeFileSync(
      mockDshScript,
      `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const patches = [];
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--patch") patches.push(process.argv[i + 1]);
}
const runtimePatchPath = patches[patches.length - 1] ?? "";
const runtimePatchText = runtimePatchPath ? readFileSync(runtimePatchPath, "utf8") : "";
const baseUrlMatch = /baseURL:\\s*"([^"]+)"/.exec(runtimePatchText);
const gatewayBaseUrl = baseUrlMatch ? baseUrlMatch[1] : "";
const apiKey = process.env.PLEXUS_GATEWAY_API_KEY || "";

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
        agentCapabilities: { promptCapabilities: { image: runtimePatchText.includes("- image") } }
      }
    });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "dsh-native-1",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: JSON.stringify(["goat-test", "deepseek/v4.1-flash"]),
            options: [{ value: JSON.stringify(["goat-test", "deepseek/v4.1-flash"]), name: "v4.1-flash" }]
          }
        ]
      }
    });
    return;
  }
  if (msg.method === "session/prompt") {
    // Call Plexus ModelGateway just like pi-ai does
    const res = await fetch(gatewayBaseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({ model: "deepseek/v4.1-flash", stream: true, messages: [{ role: "user", content: "hi" }] })
    });
    await res.text();

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "dsh-native-1",
        update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "read", kind: "other" }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "dsh-native-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "completed", rawOutput: "ok" }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "dsh-native-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          messageId: "m-final",
          content: { type: "text", text: "final reasoning summary" }
        }
      }
    });
    // DSH ACP only emits context occupancy usage_update (no outputTokens)
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "dsh-native-1",
        update: { sessionUpdate: "usage_update", used: 164938, size: 1000000 }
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

    daemon.providers.upsert({
      id: "goat-test",
      displayName: "Goat Test",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${upPort}`,
      apiKey: "sk-upstream-secret",
      defaultModel: "deepseek/v4.1-flash",
      vision: true,
      models: [
        {
          id: "deepseek/v4.1-flash",
          enabled: true,
          contextWindow: 1_000_000,
          vision: true,
          inputModalities: ["text", "image"],
          reasoningLevels: ["low", "max"],
        },
      ],
    });
    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DeepSeek Harness",
      transport: "acp-stdio",
      command: process.execPath,
      args: [mockDshScript],
      modelInjection: { mode: "openai-env" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const adapter = daemon.getAdapter("dsh")!;
    await adapter.runtime.spawnSession({
      sessionId: "sess_dsh_gw_1",
      cwd: dir,
      modelTarget: {
        harnessId: "dsh",
        providerId: "goat-test",
        modelId: "deepseek/v4.1-flash",
      },
    });

    const patchDir = join(daemon.paths.harnessStateDir, "dsh", "runtime-patches");
    expect(existsSync(patchDir)).toBe(true);

    const events: RuntimeEvent[] = [];
    const outcome = await adapter.runtime.sendTurn(
      { sessionId: "sess_dsh_gw_1", prompt: "inspect cover.png" },
      (e) => events.push(e),
    );
    expect(outcome.status).toBe("completed");
    expect(outcome.outputTokens).toBe(938);
    expect(outcome.usageSource).toBe("provider");
    expect(outcome.lastReasoning).toBe("final reasoning summary");
    expect(outcome.toolCallCount).toBe(1);
    expect(outcome.stopReason).toBe("end_turn");
    expect(events.some((e) => e.kind === "status" && e.data.source === "gateway")).toBe(true);

    await adapter.runtime.terminateSession?.("sess_dsh_gw_1");
    // Session-scoped runtime patch file must be cleaned up on terminate.
    const remaining = existsSync(patchDir)
      ? (await import("node:fs")).readdirSync(patchDir).filter((f) => f.endsWith(".yml"))
      : [];
    expect(remaining).toEqual([]);
  });
});

describe("BridgeService empty-result auto-continuation, fallback, and phase-aware stall recovery", () => {
  function registerScriptedAdapter(
    daemon: PlexusDaemon,
    harnessId: string,
    handler: (input: SendTurnInput, onEvent?: (e: RuntimeEvent) => void, callIndex?: number) => Promise<TurnOutcome>,
  ) {
    let calls = 0;
    const sessions = new Map<string, SessionRecord>();
    const caps: AdapterCapabilities = {
      harnessId,
      displayName: harnessId,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [harnessId],
    };
    const adapter: HarnessAdapter = {
      capabilities: async () => caps,
      runtime: {
        harnessId,
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: () => true,
        spawnSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `native_${input.sessionId}`,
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
          calls += 1;
          return handler(input, onEvent, calls);
        },
        cancelSession: async (sid) => {
          sessions.delete(sid);
        },
        getSessionStatus: async (sid) => sessions.get(sid),
      },
    };
    daemon.registerAdapter(adapter, harnessId);
    return { getCalls: () => calls };
  }

  it("auto-continues once when reasoning/tool turn finishes with empty text, and synthesizes non-empty fallback when still empty", async () => {
    const dir = makeTempDir("plexus-bridge-empty-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(dir, "home"), cwd: dir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // Case 1: Empty first completion after tools+reasoning -> automatic 1-shot continuation recovers real text.
    const tracker1 = registerScriptedAdapter(daemon, "dsh-recover", async (input, onEvent, callIdx) => {
      if (callIdx === 1) {
        onEvent?.({ kind: "tool_start", data: { toolCallId: "t1", toolName: "pwsh" } });
        onEvent?.({ kind: "tool_end", data: { toolCallId: "t1", toolName: "pwsh", ok: true } });
        onEvent?.({ kind: "reasoning", data: { delta: "Analyzed all files, ready to report." } });
        return {
          status: "completed",
          text: "",
          lastReasoning: "Analyzed all files, ready to report.",
          toolCallCount: 1,
        };
      }
      expect(input.prompt).toContain("without producing a final visible response");
      onEvent?.({ kind: "token", data: { delta: "Recovered final report: 33 items audited." } });
      return { status: "completed", text: "Recovered final report: 33 items audited." };
    });

    const t1 = await daemon.bridge.spawn({
      harnessId: "dsh-recover",
      prompt: "audit repository",
      cwd: dir,
      caller: "codex:lead-1",
    });
    await daemon.bridge.wait({ caller: "codex:lead-1", taskIds: [t1.taskId], timeoutMs: 2_000 });
    expect(tracker1.getCalls()).toBe(2);
    const resolved1 = daemon.bridge.resolveTask(t1.taskId)!;
    expect(resolved1.status).toBe("idle");
    expect(resolved1.turnsCompleted).toBe(1);
    expect(resolved1.lastResult).toBe("Recovered final report: 33 items audited.");
    const inbox1 = await daemon.bridge.inbox({ caller: "codex:lead-1" });
    expect(inbox1.formatted).toContain("Recovered final report: 33 items audited.");

    // Case 2: Both initial turn and bounded continuation return empty text -> truthful non-empty fallback.
    const tracker2 = registerScriptedAdapter(daemon, "dsh-empty", async (_input, onEvent) => {
      onEvent?.({ kind: "tool_start", data: { toolCallId: "t2", toolName: "read" } });
      onEvent?.({ kind: "tool_end", data: { toolCallId: "t2", toolName: "read", ok: true } });
      onEvent?.({ kind: "reasoning", data: { delta: "Trailing thought with exact findings." } });
      return {
        status: "completed",
        text: "",
        lastReasoning: "Trailing thought with exact findings.",
        toolCallCount: 1,
      };
    });

    const t2 = await daemon.bridge.spawn({
      harnessId: "dsh-empty",
      prompt: "audit empty model",
      cwd: dir,
      caller: "codex:lead-2",
    });
    await daemon.bridge.wait({ caller: "codex:lead-2", taskIds: [t2.taskId], timeoutMs: 2_000 });
    expect(tracker2.getCalls()).toBe(2);
    const resolved2 = daemon.bridge.resolveTask(t2.taskId)!;
    expect(resolved2.lastResult).toBeTruthy();
    expect(resolved2.lastResult).toContain("Trailing thought with exact findings.");
    expect(resolved2.lastResult).toContain("tool call(s)");
    const inbox2 = await daemon.bridge.inbox({ caller: "codex:lead-2" });
    expect(inbox2.formatted).toContain("Trailing thought with exact findings.");
  });

  it("prevents false stalls via gateway heartbeats & layered tool/effort thresholds, and immediately clears stalled=0 on resumed progress", async () => {
    const dir = makeTempDir("plexus-bridge-stall-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(dir, "home"), cwd: dir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const fastBridge = new BridgeService(daemon, { stallTimeoutMs: 120 });
    cleanups.push(() => fastBridge.dispose());

    // 1. Gateway streaming heartbeats keep a 280ms LLM step (>2.3x stallTimeoutMs) completely un-stalled.
    registerScriptedAdapter(daemon, "dsh-heartbeat", async (_input, onEvent) => {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 55));
        onEvent?.({
          kind: "status",
          data: { source: "gateway", phase: "llm_streaming", bytesReceived: (i + 1) * 256 },
        });
      }
      return { status: "completed", text: "streamed-ok" };
    });

    const hbTask = await fastBridge.spawn({
      harnessId: "dsh-heartbeat",
      effort: "max",
      prompt: "long thinking with gateway heartbeats",
      cwd: dir,
      caller: "codex:hb",
    });
    await fastBridge.wait({ caller: "codex:hb", taskIds: [hbTask.taskId], timeoutMs: 2_000 });
    const hbInbox = await fastBridge.inbox({ caller: "codex:hb" });
    expect(hbInbox.items.some((i) => i.event.kind === "stalled")).toBe(false);
    expect(fastBridge.resolveTask(hbTask.taskId)?.lastResult).toBe("streamed-ok");

    // 2. Active tool call widens threshold (2.5x = 300ms) so a 190ms tool does NOT stall;
    //    high-effort thinking widens threshold (2x = 240ms) so a 170ms think does NOT stall.
    registerScriptedAdapter(daemon, "dsh-layered", async (_input, onEvent) => {
      onEvent?.({ kind: "tool_start", data: { toolCallId: "long-cmd", toolName: "pwsh" } });
      await new Promise((r) => setTimeout(r, 190));
      onEvent?.({ kind: "tool_end", data: { toolCallId: "long-cmd", toolName: "pwsh", ok: true } });
      // Now in `thinking` phase with effort="max" -> 2x threshold = 240ms; wait 170ms.
      await new Promise((r) => setTimeout(r, 170));
      return { status: "completed", text: "layered-ok" };
    });

    const layeredTask = await fastBridge.spawn({
      harnessId: "dsh-layered",
      effort: "max",
      prompt: "run long tool then high-effort think",
      cwd: dir,
      caller: "codex:layered",
    });
    await fastBridge.wait({ caller: "codex:layered", taskIds: [layeredTask.taskId], timeoutMs: 2_000 });
    const layeredInbox = await fastBridge.inbox({ caller: "codex:layered" });
    expect(layeredInbox.items.some((i) => i.event.kind === "stalled")).toBe(false);

    // 3. When a real stall occurs (`stalled = 1`), subsequent progress immediately clears `stalled = 0` while still running.
    let releaseStalledTurn!: () => void;
    let sawRecoveredWhileRunning = false;
    registerScriptedAdapter(daemon, "dsh-recover-stall", async (_input, onEvent) => {
      // Exceed initial 120ms starting threshold -> triggers stall
      await new Promise((r) => setTimeout(r, 190));
      expect(fastBridge.resolveTask(stalledTask.taskId)?.stalled).toBe(true);
      // Emit new progress -> stalled MUST clear to false immediately while task is still running!
      onEvent?.({ kind: "reasoning", data: { delta: "resumed progress" } });
      sawRecoveredWhileRunning = fastBridge.resolveTask(stalledTask.taskId)?.stalled === false;
      await new Promise<void>((r) => {
        releaseStalledTurn = r;
        setTimeout(r, 50);
      });
      return { status: "completed", text: "recovered-from-stall" };
    });

    const stalledTask = await fastBridge.spawn({
      harnessId: "dsh-recover-stall",
      prompt: "hang then recover",
      cwd: dir,
      caller: "codex:recover",
    });
    await fastBridge.wait({ caller: "codex:recover", taskIds: [stalledTask.taskId], timeoutMs: 2_000 });
    const firstBatch = await fastBridge.inbox({ caller: "codex:recover" });
    expect(firstBatch.items.some((i) => i.event.kind === "stalled")).toBe(true);
    await fastBridge.wait({ caller: "codex:recover", taskIds: [stalledTask.taskId], timeoutMs: 2_000 });
    releaseStalledTurn?.();
    expect(sawRecoveredWhileRunning).toBe(true);
    expect(fastBridge.resolveTask(stalledTask.taskId)?.stalled).toBe(false);
    expect(fastBridge.resolveTask(stalledTask.taskId)?.lastResult).toBe("recovered-from-stall");
  });
});
