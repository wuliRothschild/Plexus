import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  deepMergePlainObjects,
  parseModelRef,
  resolveProviderModelConfig,
  resolveReasoningRequestParams,
  type ProviderProfile,
  type ResolvedProviderModelConfig,
} from "@plexus/protocol";
import { resolveProviderApiKey, type ProviderRegistryStore } from "../config/providers.js";
import { normalizeTokenUsage } from "../runtime/usage.js";

export interface GatewayTokenMeta {
  sessionId: string;
  providerId: string;
  modelId?: string;
  reasoningEffort?: string;
  createdAt: number;
}

export interface ModelGatewayOptions {
  providers: ProviderRegistryStore;
  validateDaemonToken?: (candidate: string) => boolean;
  fetchImpl?: typeof fetch;
}

interface SseFrame {
  event?: string;
  data: string;
}

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface NormalizedChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: OpenAiToolCall[];
}

interface NormalizedToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function resolveOpenAiChatEndpoint(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

function resolveOpenAiResponsesEndpoint(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  return base.endsWith("/responses") ? base : `${base}/responses`;
}

function resolveAnthropicEndpoint(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (base.endsWith("/messages")) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/messages`;
  return `${base}/v1/messages`;
}

function resolveGeminiEndpoint(baseUrl: string, modelId: string, stream: boolean): string {
  const base = normalizeBaseUrl(baseUrl);
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return `${base}/models/${encodeURIComponent(modelId)}:${action}`;
}

function redactSecret(text: string, secret?: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[REDACTED]");
}

function safeTokenMatch(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function* parseSseStream(body: ReadableStream<Uint8Array> | null): AsyncGenerator<SseFrame, void, undefined> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, "");
        buffer = buffer.slice(nlIdx + 1);

        if (rawLine === "") {
          if (dataLines.length > 0) {
            yield {
              ...(currentEvent ? { event: currentEvent } : {}),
              data: dataLines.join("\n"),
            };
          }
          currentEvent = undefined;
          dataLines = [];
          continue;
        }
        if (rawLine.startsWith(":")) continue;
        if (rawLine.startsWith("event:")) {
          currentEvent = rawLine.slice("event:".length).trim();
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice("data:".length).trimStart());
        }
      }
    }
    if (dataLines.length > 0) {
      yield {
        ...(currentEvent ? { event: currentEvent } : {}),
        data: dataLines.join("\n"),
      };
    }
  } finally {
    reader.releaseLock();
  }
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (typeof part === "object" && part !== null) {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === "string") return obj.text;
        if (typeof obj.content === "string") return obj.content;
      }
      return "";
    })
    .filter(Boolean)
    .join("");
}

function normalizeOpenAiMessages(rawMessages: unknown): NormalizedChatMessage[] {
  if (!Array.isArray(rawMessages)) return [];
  const out: NormalizedChatMessage[] = [];
  for (const raw of rawMessages) {
    if (typeof raw !== "object" || raw === null) continue;
    const msg = raw as Record<string, unknown>;
    const roleRaw = String(msg.role ?? "user");
    const role: NormalizedChatMessage["role"] =
      roleRaw === "system" || roleRaw === "developer"
        ? "system"
        : roleRaw === "assistant"
          ? "assistant"
          : roleRaw === "tool"
            ? "tool"
            : "user";

    const toolCallsRaw = Array.isArray(msg.tool_calls) ? msg.tool_calls : undefined;
    const toolCalls: OpenAiToolCall[] | undefined = toolCallsRaw
      ? toolCallsRaw
          .filter((tc): tc is Record<string, unknown> => typeof tc === "object" && tc !== null)
          .map((tc) => {
            const fn = (tc.function as Record<string, unknown> | undefined) ?? {};
            return {
              id: String(tc.id ?? `call_${randomUUID().slice(0, 8)}`),
              type: "function",
              function: {
                name: String(fn.name ?? "tool"),
                arguments:
                  typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
              },
            };
          })
      : undefined;

    out.push({
      role,
      content: extractTextContent(msg.content),
      ...(typeof msg.tool_call_id === "string" ? { toolCallId: msg.tool_call_id } : {}),
      ...(typeof msg.name === "string" ? { toolName: msg.name } : {}),
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    });
  }
  return out;
}

function normalizeAnthropicMessages(
  system: unknown,
  rawMessages: unknown,
): NormalizedChatMessage[] {
  const out: NormalizedChatMessage[] = [];
  const sysText = extractTextContent(system);
  if (sysText) {
    out.push({ role: "system", content: sysText });
  }
  if (!Array.isArray(rawMessages)) return out;

  for (const raw of rawMessages) {
    if (typeof raw !== "object" || raw === null) continue;
    const msg = raw as Record<string, unknown>;
    const role = msg.role === "assistant" ? "assistant" : "user";
    if (typeof msg.content === "string") {
      out.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const textParts: string[] = [];
    const toolCalls: OpenAiToolCall[] = [];
    const toolResults: NormalizedChatMessage[] = [];

    for (const block of msg.content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        textParts.push(b.text);
      } else if (b.type === "tool_use" && role === "assistant") {
        toolCalls.push({
          id: String(b.id ?? `toolu_${randomUUID().slice(0, 8)}`),
          type: "function",
          function: {
            name: String(b.name ?? "tool"),
            arguments: JSON.stringify(b.input ?? {}),
          },
        });
      } else if (b.type === "tool_result") {
        toolResults.push({
          role: "tool",
          toolCallId: String(b.tool_use_id ?? ""),
          content: extractTextContent(b.content),
        });
      }
    }

    if (toolResults.length > 0) {
      out.push(...toolResults);
      if (textParts.length > 0) {
        out.push({ role: "user", content: textParts.join("\n") });
      }
      continue;
    }

    out.push({
      role,
      content: textParts.join("\n"),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    });
  }
  return out;
}

function normalizeToolsFromOpenAi(rawTools: unknown): NormalizedToolSpec[] {
  if (!Array.isArray(rawTools)) return [];
  const specs: NormalizedToolSpec[] = [];
  for (const item of rawTools) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const fn = (obj.function as Record<string, unknown> | undefined) ?? obj;
    if (typeof fn.name !== "string" || !fn.name) continue;
    specs.push({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters:
        typeof fn.parameters === "object" && fn.parameters !== null
          ? (fn.parameters as Record<string, unknown>)
          : { type: "object", properties: {} },
    });
  }
  return specs;
}

function normalizeToolsFromAnthropic(rawTools: unknown): NormalizedToolSpec[] {
  if (!Array.isArray(rawTools)) return [];
  const specs: NormalizedToolSpec[] = [];
  for (const item of rawTools) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || !obj.name) continue;
    specs.push({
      name: obj.name,
      description: typeof obj.description === "string" ? obj.description : "",
      parameters:
        typeof obj.input_schema === "object" && obj.input_schema !== null
          ? (obj.input_schema as Record<string, unknown>)
          : { type: "object", properties: {} },
    });
  }
  return specs;
}

function writeOpenAiSseChunk(res: ServerResponse, payload: Record<string, unknown>): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function writeAnthropicSseEvent(
  res: ServerResponse,
  event: string,
  payload: Record<string, unknown>,
): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

async function pumpRawStream(upstreamRes: Response, res: ServerResponse): Promise<void> {
  if (!upstreamRes.body) {
    res.end();
    return;
  }
  const reader = upstreamRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } finally {
    reader.releaseLock();
    if (!res.writableEnded) res.end();
  }
}

interface UnifiedModelResult {
  id: string;
  model: string;
  text: string;
  toolCalls: OpenAiToolCall[];
  inputTokens: number;
  outputTokens: number;
  finishReason: "stop" | "tool_calls";
}

function writeUnifiedAsOpenAiResponse(
  res: ServerResponse,
  result: UnifiedModelResult,
  stream: boolean,
): void {
  const created = Math.floor(Date.now() / 1000);
  if (!stream) {
    sendJson(res, 200, {
      id: result.id,
      object: "chat.completion",
      created,
      model: result.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: result.text || (result.toolCalls.length > 0 ? null : ""),
            ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
          },
          finish_reason: result.finishReason,
        },
      ],
      usage: {
        prompt_tokens: result.inputTokens,
        completion_tokens: result.outputTokens,
        total_tokens: result.inputTokens + result.outputTokens,
      },
    });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  writeOpenAiSseChunk(res, {
    id: result.id,
    object: "chat.completion.chunk",
    created,
    model: result.model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });
  if (result.text) {
    writeOpenAiSseChunk(res, {
      id: result.id,
      object: "chat.completion.chunk",
      created,
      model: result.model,
      choices: [{ index: 0, delta: { content: result.text }, finish_reason: null }],
    });
  }
  if (result.toolCalls.length > 0) {
    writeOpenAiSseChunk(res, {
      id: result.id,
      object: "chat.completion.chunk",
      created,
      model: result.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: result.toolCalls.map((tc, idx) => ({
              index: idx,
              id: tc.id,
              type: "function",
              function: tc.function,
            })),
          },
          finish_reason: null,
        },
      ],
    });
  }
  writeOpenAiSseChunk(res, {
    id: result.id,
    object: "chat.completion.chunk",
    created,
    model: result.model,
    choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
    usage: {
      prompt_tokens: result.inputTokens,
      completion_tokens: result.outputTokens,
      total_tokens: result.inputTokens + result.outputTokens,
    },
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeUnifiedAsAnthropicResponse(
  res: ServerResponse,
  result: UnifiedModelResult,
  stream: boolean,
): void {
  const stopReason = result.toolCalls.length > 0 ? "tool_use" : "end_turn";
  const content: Array<Record<string, unknown>> = [];
  if (result.text) {
    content.push({ type: "text", text: result.text });
  }
  for (const tc of result.toolCalls) {
    let parsedInput: Record<string, unknown> = {};
    try {
      parsedInput = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
    } catch {
      parsedInput = {};
    }
    content.push({
      type: "tool_use",
      id: tc.id,
      name: tc.function.name,
      input: parsedInput,
    });
  }
  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }

  if (!stream) {
    sendJson(res, 200, {
      id: result.id,
      type: "message",
      role: "assistant",
      model: result.model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
      },
    });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  writeAnthropicSseEvent(res, "message_start", {
    type: "message_start",
    message: {
      id: result.id,
      type: "message",
      role: "assistant",
      model: result.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: result.inputTokens, output_tokens: 0 },
    },
  });

  content.forEach((block, index) => {
    if (block.type === "text") {
      writeAnthropicSseEvent(res, "content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      });
      if (typeof block.text === "string" && block.text.length > 0) {
        writeAnthropicSseEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: block.text },
        });
      }
      writeAnthropicSseEvent(res, "content_block_stop", { type: "content_block_stop", index });
    } else if (block.type === "tool_use") {
      writeAnthropicSseEvent(res, "content_block_start", {
        type: "content_block_start",
        index,
        content_block: {
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: {},
        },
      });
      writeAnthropicSseEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) },
      });
      writeAnthropicSseEvent(res, "content_block_stop", { type: "content_block_stop", index });
    }
  });

  writeAnthropicSseEvent(res, "message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: result.outputTokens },
  });
  writeAnthropicSseEvent(res, "message_stop", { type: "message_stop" });
  res.end();
}

/**
 * Embedded local multi-protocol model gateway mounted on `PlexusDaemon` under `/gateway/:providerId/*`.
 * Issues short-lived session tokens so real agent harnesses never receive raw upstream credentials.
 */
export class ModelGateway {
  private readonly providers: ProviderRegistryStore;
  private readonly validateDaemonToken?: (candidate: string) => boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionTokens = new Map<string, GatewayTokenMeta>();

  constructor(options: ModelGatewayOptions) {
    this.providers = options.providers;
    this.validateDaemonToken = options.validateDaemonToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  issueSessionToken(input: {
    sessionId: string;
    providerId: string;
    modelId?: string;
    reasoningEffort?: string;
  }): string {
    const token = `pgw_${randomBytes(24).toString("hex")}`;
    this.sessionTokens.set(token, {
      sessionId: input.sessionId,
      providerId: input.providerId,
      modelId: input.modelId,
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      createdAt: Date.now(),
    });
    return token;
  }

  revokeSessionToken(token: string): boolean {
    return this.sessionTokens.delete(token);
  }

  revokeSessionById(sessionId: string): void {
    for (const [token, meta] of this.sessionTokens.entries()) {
      if (meta.sessionId === sessionId) {
        this.sessionTokens.delete(token);
      }
    }
  }

  validateToken(candidate: string | undefined): { ok: boolean; meta?: GatewayTokenMeta } {
    if (!candidate) return { ok: false };
    for (const [token, meta] of this.sessionTokens.entries()) {
      if (safeTokenMatch(token, candidate)) {
        return { ok: true, meta };
      }
    }
    if (this.validateDaemonToken?.(candidate)) {
      return { ok: true };
    }
    return { ok: false };
  }

  private extractAuthCandidate(req: IncomingMessage, url: URL): string | undefined {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      return authHeader.slice("Bearer ".length).trim();
    }
    const apiKeyHeader = req.headers["x-api-key"];
    if (typeof apiKeyHeader === "string" && apiKeyHeader.trim()) {
      return apiKeyHeader.trim();
    }
    const googHeader = req.headers["x-goog-api-key"];
    if (typeof googHeader === "string" && googHeader.trim()) {
      return googHeader.trim();
    }
    return url.searchParams.get("key")?.trim() || undefined;
  }

  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<boolean> {
    if (!pathname.startsWith("/gateway/")) return false;

    const match = /^\/gateway\/([^/]+)(\/.*)$/.exec(pathname);
    if (!match) {
      sendJson(res, 404, { error: "Unknown gateway route" });
      return true;
    }

    const providerId = decodeURIComponent(match[1]!);
    const subpath = match[2]!;
    const candidate = this.extractAuthCandidate(req, url);
    const auth = this.validateToken(candidate);
    if (!auth.ok) {
      sendJson(res, 401, { error: "Unauthorized gateway token" });
      return true;
    }
    if (auth.meta && auth.meta.providerId !== providerId) {
      sendJson(res, 403, { error: `Gateway token scoped to provider "${auth.meta.providerId}"` });
      return true;
    }

    const profile = this.providers.get(providerId);
    if (!profile) {
      sendJson(res, 404, { error: `Unknown provider "${providerId}"` });
      return true;
    }

    if ((subpath === "/v1/models" || subpath === "/models") && method === "GET") {
      const ids =
        profile.models && profile.models.length > 0
          ? profile.models.filter((m) => m.enabled !== false).map((m) => m.id)
          : [profile.defaultModel];
      sendJson(res, 200, {
        object: "list",
        data: ids.map((id) => {
          const resolved = resolveProviderModelConfig(profile, id);
          return {
            id,
            object: "model",
            owned_by: profile.id,
            ...(resolved?.contextWindow !== undefined
              ? { context_window: resolved.contextWindow }
              : {}),
            ...(resolved?.maxOutputTokens !== undefined
              ? { max_output_tokens: resolved.maxOutputTokens }
              : {}),
            ...(resolved?.inputModalities ? { input_modalities: resolved.inputModalities } : {}),
            ...(resolved?.reasoningLevels ? { reasoning_levels: resolved.reasoningLevels } : {}),
          };
        }),
      });
      return true;
    }

    const upstreamKey = resolveProviderApiKey(profile);

    if ((subpath === "/v1/chat/completions" || subpath === "/chat/completions") && method === "POST") {
      const body = await readJsonBody(req);
      const reqCtx = this.resolveRequestModelContext(profile, body, auth.meta);
      await this.handleOpenAiChatRequest(profile, upstreamKey, reqCtx, body, res);
      return true;
    }

    if ((subpath === "/v1/messages" || subpath === "/messages") && method === "POST") {
      const body = await readJsonBody(req);
      const reqCtx = this.resolveRequestModelContext(profile, body, auth.meta);
      await this.handleAnthropicMessagesRequest(profile, upstreamKey, reqCtx, body, res);
      return true;
    }

    sendJson(res, 404, { error: `Unsupported gateway endpoint: ${method} ${subpath}` });
    return true;
  }

  private resolveRequestModelContext(
    profile: ProviderProfile,
    body: Record<string, unknown>,
    authMeta?: GatewayTokenMeta,
  ): {
    modelId: string;
    resolvedModel?: ResolvedProviderModelConfig;
    reasoningPatch?: Record<string, unknown>;
  } {
    const rawRequested =
      typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : authMeta?.modelId || profile.defaultModel;
    const effectiveRaw =
      authMeta?.modelId && rawRequested.toLowerCase() === "default"
        ? authMeta.modelId
        : rawRequested;
    const parsed = parseModelRef(effectiveRaw, { knownProviderIds: [profile.id] });
    const cleanModelId =
      parsed.providerId === profile.id || parsed.providerId === "default"
        ? parsed.modelId || profile.defaultModel
        : effectiveRaw.replace(/\$[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/, "");
    const activeEffort =
      parsed.effort ??
      (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()
        ? body.reasoning_effort.trim()
        : authMeta?.reasoningEffort);
    const resolvedModel = resolveProviderModelConfig(profile, cleanModelId);
    const reasoningPatch = resolveReasoningRequestParams(
      resolvedModel?.reasoningParamMapping,
      activeEffort,
      resolvedModel?.reasoningLevels,
    );
    return {
      modelId: cleanModelId,
      resolvedModel,
      reasoningPatch,
    };
  }

  private async handleOpenAiChatRequest(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    reqCtx: {
      modelId: string;
      resolvedModel?: ResolvedProviderModelConfig;
      reasoningPatch?: Record<string, unknown>;
    },
    body: Record<string, unknown>,
    res: ServerResponse,
  ): Promise<void> {
    const { modelId, resolvedModel, reasoningPatch } = reqCtx;
    if (profile.protocol === "openai") {
      const endpoint = resolveOpenAiChatEndpoint(profile.baseUrl);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (upstreamKey) headers.Authorization = `Bearer ${upstreamKey}`;

      let outbound: Record<string, unknown> = { ...body, model: modelId };
      if (
        typeof outbound.max_tokens !== "number" &&
        typeof outbound.max_completion_tokens !== "number" &&
        resolvedModel?.maxOutputTokens !== undefined
      ) {
        outbound.max_tokens = resolvedModel.maxOutputTokens;
      }
      if (reasoningPatch) {
        outbound = deepMergePlainObjects(outbound, reasoningPatch);
      }
      const upstreamRes = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(outbound),
      });

      if (!upstreamRes.ok) {
        const errText = redactSecret(await upstreamRes.text(), upstreamKey);
        sendJson(res, upstreamRes.status, { error: errText || upstreamRes.statusText });
        return;
      }

      const contentType = upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8";
      res.writeHead(upstreamRes.status, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      await pumpRawStream(upstreamRes, res);
      return;
    }

    const stream = body.stream === true;
    const messages = normalizeOpenAiMessages(body.messages);
    const tools = normalizeToolsFromOpenAi(body.tools);
    const maxTokens =
      typeof body.max_tokens === "number"
        ? body.max_tokens
        : typeof body.max_completion_tokens === "number"
          ? body.max_completion_tokens
          : resolvedModel?.maxOutputTokens;

    const result = await this.invokeTranslatedUpstream(profile, upstreamKey, modelId, {
      messages,
      tools,
      maxTokens,
      reasoningPatch,
    });
    if ("errorStatus" in result) {
      sendJson(res, result.errorStatus, { error: redactSecret(result.errorMessage, upstreamKey) });
      return;
    }
    writeUnifiedAsOpenAiResponse(res, result, stream);
  }

  private async handleAnthropicMessagesRequest(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    reqCtx: {
      modelId: string;
      resolvedModel?: ResolvedProviderModelConfig;
      reasoningPatch?: Record<string, unknown>;
    },
    body: Record<string, unknown>,
    res: ServerResponse,
  ): Promise<void> {
    const { modelId, resolvedModel, reasoningPatch } = reqCtx;
    if (profile.protocol === "anthropic") {
      const endpoint = resolveAnthropicEndpoint(profile.baseUrl);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      };
      if (upstreamKey) headers["x-api-key"] = upstreamKey;

      let outbound: Record<string, unknown> = { ...body, model: modelId };
      if (typeof outbound.max_tokens !== "number" && resolvedModel?.maxOutputTokens !== undefined) {
        outbound.max_tokens = resolvedModel.maxOutputTokens;
      }
      if (reasoningPatch) {
        outbound = deepMergePlainObjects(outbound, reasoningPatch);
      }
      const upstreamRes = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(outbound),
      });

      if (!upstreamRes.ok) {
        const errText = redactSecret(await upstreamRes.text(), upstreamKey);
        sendJson(res, upstreamRes.status, { error: errText || upstreamRes.statusText });
        return;
      }

      const contentType = upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8";
      res.writeHead(upstreamRes.status, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      await pumpRawStream(upstreamRes, res);
      return;
    }

    const stream = body.stream === true;
    const messages = normalizeAnthropicMessages(body.system, body.messages);
    const tools = normalizeToolsFromAnthropic(body.tools);
    const maxTokens =
      typeof body.max_tokens === "number" ? body.max_tokens : resolvedModel?.maxOutputTokens;

    const result = await this.invokeTranslatedUpstream(profile, upstreamKey, modelId, {
      messages,
      tools,
      maxTokens,
      reasoningPatch,
    });
    if ("errorStatus" in result) {
      sendJson(res, result.errorStatus, { error: redactSecret(result.errorMessage, upstreamKey) });
      return;
    }
    writeUnifiedAsAnthropicResponse(res, result, stream);
  }

  private async invokeTranslatedUpstream(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    modelId: string,
    reqData: {
      messages: NormalizedChatMessage[];
      tools: NormalizedToolSpec[];
      maxTokens?: number;
      reasoningPatch?: Record<string, unknown>;
    },
  ): Promise<UnifiedModelResult | { errorStatus: number; errorMessage: string }> {
    switch (profile.protocol) {
      case "openai":
        return this.callUpstreamOpenAiChat(profile, upstreamKey, modelId, reqData);
      case "anthropic":
        return this.callUpstreamAnthropic(profile, upstreamKey, modelId, reqData);
      case "openai-responses":
        return this.callUpstreamResponses(profile, upstreamKey, modelId, reqData);
      case "gemini":
        return this.callUpstreamGemini(profile, upstreamKey, modelId, reqData);
    }
  }

  private async callUpstreamOpenAiChat(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    modelId: string,
    reqData: {
      messages: NormalizedChatMessage[];
      tools: NormalizedToolSpec[];
      maxTokens?: number;
      reasoningPatch?: Record<string, unknown>;
    },
  ): Promise<UnifiedModelResult | { errorStatus: number; errorMessage: string }> {
    const endpoint = resolveOpenAiChatEndpoint(profile.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (upstreamKey) headers.Authorization = `Bearer ${upstreamKey}`;

    let outbound: Record<string, unknown> = {
      model: modelId,
      stream: true,
      stream_options: { include_usage: true },
      messages: reqData.messages.map((m) => {
        if (m.role === "tool") {
          return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
        }
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          return { role: "assistant", content: m.content || null, tool_calls: m.toolCalls };
        }
        return { role: m.role, content: m.content };
      }),
    };
    if (reqData.tools.length > 0) {
      outbound.tools = reqData.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (reqData.maxTokens !== undefined) outbound.max_tokens = reqData.maxTokens;
    if (reqData.reasoningPatch) {
      outbound = deepMergePlainObjects(outbound, reqData.reasoningPatch);
    }

    const upstreamRes = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(outbound),
    });
    if (!upstreamRes.ok) {
      return { errorStatus: upstreamRes.status, errorMessage: await upstreamRes.text() };
    }

    const contentType = upstreamRes.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      const json = (await upstreamRes.json()) as {
        id?: string;
        model?: string;
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: OpenAiToolCall[] };
          finish_reason?: string;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const choice = json.choices?.[0];
      const toolCalls = choice?.message?.tool_calls ?? [];
      return {
        id: json.id ?? `chatcmpl_${randomUUID().slice(0, 12)}`,
        model: json.model ?? modelId,
        text: choice?.message?.content ?? "",
        toolCalls,
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
        finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
      };
    }

    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const toolAcc = new Map<number, OpenAiToolCall>();

    for await (const frame of parseSseStream(upstreamRes.body)) {
      if (frame.data === "[DONE]") break;
      const chunk = JSON.parse(frame.data) as {
        choices?: Array<{
          delta?: {
            content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      if (chunk.usage) {
        inputTokens = chunk.usage.prompt_tokens ?? inputTokens;
        outputTokens = chunk.usage.completion_tokens ?? outputTokens;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.content === "string") text += delta.content;
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const entry = toolAcc.get(idx) ?? {
          id: tc.id ?? `call_${idx}`,
          type: "function" as const,
          function: { name: "", arguments: "" },
        };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
        toolAcc.set(idx, entry);
      }
    }

    const toolCalls = [...toolAcc.values()];
    return {
      id: `chatcmpl_${randomUUID().slice(0, 12)}`,
      model: modelId,
      text,
      toolCalls,
      inputTokens,
      outputTokens,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }

  private async callUpstreamAnthropic(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    modelId: string,
    reqData: {
      messages: NormalizedChatMessage[];
      tools: NormalizedToolSpec[];
      maxTokens?: number;
      reasoningPatch?: Record<string, unknown>;
    },
  ): Promise<UnifiedModelResult | { errorStatus: number; errorMessage: string }> {
    const endpoint = resolveAnthropicEndpoint(profile.baseUrl);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (upstreamKey) headers["x-api-key"] = upstreamKey;

    const systemParts = reqData.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const nonSystem = reqData.messages
      .filter((m) => m.role !== "system")
      .map((m) => {
        if (m.role === "tool") {
          return {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.content }],
          };
        }
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          const blocks: unknown[] = [];
          if (m.content) blocks.push({ type: "text", text: m.content });
          for (const tc of m.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: tc.id,
              name: tc.function.name,
              input: JSON.parse(tc.function.arguments || "{}"),
            });
          }
          return { role: "assistant", content: blocks };
        }
        return { role: m.role, content: m.content };
      });

    let outbound: Record<string, unknown> = {
      model: modelId,
      stream: true,
      max_tokens: reqData.maxTokens ?? 4096,
      messages: nonSystem,
    };
    if (systemParts) outbound.system = systemParts;
    if (reqData.tools.length > 0) {
      outbound.tools = reqData.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }
    if (reqData.reasoningPatch) {
      outbound = deepMergePlainObjects(outbound, reqData.reasoningPatch);
    }

    const upstreamRes = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(outbound),
    });
    if (!upstreamRes.ok) {
      return { errorStatus: upstreamRes.status, errorMessage: await upstreamRes.text() };
    }

    const contentType = upstreamRes.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      const json = (await upstreamRes.json()) as {
        id?: string;
        model?: string;
        content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };
      const texts: string[] = [];
      const toolCalls: OpenAiToolCall[] = [];
      for (const block of json.content ?? []) {
        if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
        if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id ?? `call_${randomUUID().slice(0, 8)}`,
            type: "function",
            function: {
              name: block.name ?? "tool",
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const anthUsage = normalizeTokenUsage(json.usage);
      return {
        id: json.id ?? `chatcmpl_${randomUUID().slice(0, 12)}`,
        model: json.model ?? modelId,
        text: texts.join(""),
        toolCalls,
        inputTokens: anthUsage
          ? anthUsage.inputTokens + (anthUsage.cachedReadTokens ?? 0) + (anthUsage.cachedWriteTokens ?? 0)
          : 0,
        outputTokens: anthUsage?.outputTokens ?? 0,
        finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
      };
    }

    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const toolBlocks = new Map<number, OpenAiToolCall>();

    for await (const frame of parseSseStream(upstreamRes.body)) {
      const raw = frame.data.trim();
      if (!raw || raw === "[DONE]") continue;
      let data: {
        type?: string;
        index?: number;
        message?: {
          usage?: {
            input_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
        usage?: { output_tokens?: number };
        content_block?: { type?: string; id?: string; name?: string };
        delta?: { type?: string; text?: string; partial_json?: string };
      };
      try {
        data = JSON.parse(raw);
      } catch {
        continue;
      }

      if (data.type === "message_start" && data.message?.usage) {
        const startUsage = normalizeTokenUsage(data.message.usage);
        if (startUsage) {
          inputTokens =
            startUsage.inputTokens +
            (startUsage.cachedReadTokens ?? 0) +
            (startUsage.cachedWriteTokens ?? 0);
        }
      } else if (data.type === "message_delta" && data.usage) {
        outputTokens = data.usage.output_tokens ?? outputTokens;
      } else if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
        toolBlocks.set(data.index ?? 0, {
          id: data.content_block.id ?? `call_${data.index ?? 0}`,
          type: "function",
          function: { name: data.content_block.name ?? "", arguments: "" },
        });
      } else if (data.type === "content_block_delta" && data.delta) {
        if (data.delta.type === "text_delta" && typeof data.delta.text === "string") {
          text += data.delta.text;
        } else if (data.delta.type === "input_json_delta" && typeof data.delta.partial_json === "string") {
          const block = toolBlocks.get(data.index ?? 0);
          if (block) block.function.arguments += data.delta.partial_json;
        }
      }
    }

    const toolCalls = [...toolBlocks.values()];
    return {
      id: `chatcmpl_${randomUUID().slice(0, 12)}`,
      model: modelId,
      text,
      toolCalls,
      inputTokens,
      outputTokens,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }

  private async callUpstreamResponses(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    modelId: string,
    reqData: {
      messages: NormalizedChatMessage[];
      tools: NormalizedToolSpec[];
      maxTokens?: number;
      reasoningPatch?: Record<string, unknown>;
    },
  ): Promise<UnifiedModelResult | { errorStatus: number; errorMessage: string }> {
    const endpoint = resolveOpenAiResponsesEndpoint(profile.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (upstreamKey) headers.Authorization = `Bearer ${upstreamKey}`;

    const input = reqData.messages.map((m) => {
      if (m.role === "tool") {
        return { type: "function_call_output", call_id: m.toolCallId, output: m.content };
      }
      return { role: m.role, content: m.content };
    });

    let outbound: Record<string, unknown> = { model: modelId, stream: true, input };
    if (reqData.tools.length > 0) {
      outbound.tools = reqData.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    }
    if (reqData.maxTokens !== undefined) outbound.max_output_tokens = reqData.maxTokens;
    if (reqData.reasoningPatch) {
      outbound = deepMergePlainObjects(outbound, reqData.reasoningPatch);
    }

    const upstreamRes = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(outbound),
    });
    if (!upstreamRes.ok) {
      return { errorStatus: upstreamRes.status, errorMessage: await upstreamRes.text() };
    }

    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const toolAcc = new Map<string, OpenAiToolCall>();

    for await (const frame of parseSseStream(upstreamRes.body)) {
      if (frame.data === "[DONE]") break;
      const payload = JSON.parse(frame.data) as {
        type?: string;
        delta?: string;
        call_id?: string;
        name?: string;
        item?: { type?: string; call_id?: string; name?: string; arguments?: string };
        response?: { usage?: { input_tokens?: number; output_tokens?: number } };
      };
      const evType = payload.type ?? frame.event ?? "";
      if (evType === "response.output_text.delta" && typeof payload.delta === "string") {
        text += payload.delta;
      } else if (
        evType === "response.output_item.added" &&
        payload.item?.type === "function_call" &&
        payload.item.call_id
      ) {
        toolAcc.set(payload.item.call_id, {
          id: payload.item.call_id,
          type: "function",
          function: { name: payload.item.name ?? "", arguments: payload.item.arguments ?? "" },
        });
      } else if (
        evType === "response.function_call_arguments.delta" &&
        payload.call_id &&
        typeof payload.delta === "string"
      ) {
        const entry = toolAcc.get(payload.call_id) ?? {
          id: payload.call_id,
          type: "function" as const,
          function: { name: payload.name ?? "", arguments: "" },
        };
        entry.function.arguments += payload.delta;
        toolAcc.set(payload.call_id, entry);
      } else if (evType === "response.completed" && payload.response?.usage) {
        inputTokens = payload.response.usage.input_tokens ?? inputTokens;
        outputTokens = payload.response.usage.output_tokens ?? outputTokens;
      }
    }

    const toolCalls = [...toolAcc.values()];
    return {
      id: `chatcmpl_${randomUUID().slice(0, 12)}`,
      model: modelId,
      text,
      toolCalls,
      inputTokens,
      outputTokens,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }

  private async callUpstreamGemini(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    modelId: string,
    reqData: {
      messages: NormalizedChatMessage[];
      tools: NormalizedToolSpec[];
      maxTokens?: number;
      reasoningPatch?: Record<string, unknown>;
    },
  ): Promise<UnifiedModelResult | { errorStatus: number; errorMessage: string }> {
    const endpoint = resolveGeminiEndpoint(profile.baseUrl, modelId, true);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (upstreamKey) headers["x-goog-api-key"] = upstreamKey;

    const systemText = reqData.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const contents = reqData.messages
      .filter((m) => m.role !== "system")
      .map((m) => {
        if (m.role === "tool") {
          return {
            role: "user",
            parts: [
              {
                functionResponse: {
                  name: m.toolName ?? "tool",
                  response: { result: m.content },
                },
              },
            ],
          };
        }
        const parts: unknown[] = [];
        if (m.content) parts.push({ text: m.content });
        if (m.role === "assistant" && m.toolCalls) {
          for (const tc of m.toolCalls) {
            parts.push({
              functionCall: {
                name: tc.function.name,
                args: JSON.parse(tc.function.arguments || "{}"),
              },
            });
          }
        }
        return { role: m.role === "assistant" ? "model" : "user", parts };
      });

    let outbound: Record<string, unknown> = {
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      ...(reqData.maxTokens !== undefined
        ? { generationConfig: { maxOutputTokens: reqData.maxTokens } }
        : {}),
      ...(reqData.tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: reqData.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                })),
              },
            ],
          }
        : {}),
    };
    if (reqData.reasoningPatch) {
      outbound = deepMergePlainObjects(outbound, reqData.reasoningPatch);
    }

    const upstreamRes = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(outbound),
    });
    if (!upstreamRes.ok) {
      return { errorStatus: upstreamRes.status, errorMessage: await upstreamRes.text() };
    }

    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const toolCalls: OpenAiToolCall[] = [];

    for await (const frame of parseSseStream(upstreamRes.body)) {
      const raw = frame.data.trim();
      if (!raw || raw === "[DONE]") continue;
      const chunk = JSON.parse(raw) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
          totalTokenCount?: number;
        };
      };
      if (chunk.usageMetadata) {
        const gem = normalizeTokenUsage(chunk.usageMetadata, { cacheIncludedInInput: true });
        if (gem) {
          inputTokens = gem.inputTokens;
          const accountedOut = Math.max(gem.outputTokens, gem.totalTokens - gem.inputTokens);
          outputTokens = accountedOut;
        }
      }
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (typeof part.text === "string" && !part.thought) text += part.text;
        if (part.functionCall) {
          toolCalls.push({
            id: `gem_${randomUUID().slice(0, 8)}`,
            type: "function",
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            },
          });
        }
      }
    }

    return {
      id: `chatcmpl_${randomUUID().slice(0, 12)}`,
      model: modelId,
      text,
      toolCalls,
      inputTokens,
      outputTokens,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }
}
