import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  deepMergePlainObjects,
  parseModelRef,
  parseStructuredUpstreamError,
  resolveProviderModelConfig,
  resolveReasoningRequestParams,
  type GatewayTimeoutSettings,
  type ProviderProfile,
  type ResolvedProviderModelConfig,
} from "@plexus/protocol";
import { resolveProviderApiKey, type ProviderRegistryStore } from "../config/providers.js";
import { normalizeTokenUsage, type NormalizedTokenUsage } from "../runtime/usage.js";
import { normalizeTimerDelayMs, resolveGatewayTimeoutSettings } from "./timeout-policy.js";
import {
  fetchWithPreFirstByteRetry,
  requestUpstreamHttp,
} from "./upstream-http.js";

export interface GatewayModelHealthEntry {
  harnessId?: string;
  providerId: string;
  modelId: string;
  status: "healthy" | "degraded" | "unhealthy";
  successCount: number;
  errorCount: number;
  consecutiveErrors: number;
  avgLatencyMs?: number;
  lastLatencyMs?: number;
  lastSuccessAt?: number;
  lastErrorAt?: number;
  lastError?: string;
  errorType?: string;
  cooldownUntil?: number;
}

export interface GatewayTokenMeta {
  sessionId: string;
  providerId: string;
  modelId?: string;
  reasoningEffort?: string;
  createdAt: number;
}

export interface GatewaySessionActivityEvent {
  sessionId: string;
  providerId: string;
  modelId: string;
  phase: "request_started" | "first_byte" | "streaming" | "completed" | "retryable_error";
  bytesReceived?: number;
}

export interface GatewaySessionUsageEvent {
  sessionId: string;
  providerId: string;
  modelId: string;
  usage: NormalizedTokenUsage;
}

export interface GatewaySessionTelemetryListener {
  onActivity?: (event: GatewaySessionActivityEvent) => void;
  onUsage?: (event: GatewaySessionUsageEvent) => void;
}

export interface ModelGatewayOptions {
  providers: ProviderRegistryStore;
  validateDaemonToken?: (candidate: string) => boolean;
  fetchImpl?: typeof fetch;
  /** Optional dynamic settings provider so live timeout updates apply without restarting the daemon. */
  getTimeoutSettings?: () => GatewayTimeoutSettings | undefined;
  /** Optional environment source for timeout overrides. */
  env?: NodeJS.ProcessEnv;
  /** First-byte (TTFB) timeout for streaming requests before headers are flushed (`0` = unlimited). */
  firstByteTimeoutMs?: number;
  /** Total first-byte/response timeout for non-streaming requests (`0` = unlimited). */
  nonStreamTimeoutMs?: number;
  /** Per-chunk idle timeout once streaming has begun (`0` = unlimited). */
  streamIdleTimeoutMs?: number;
  /** Minimum interval between repeated `streaming` activity heartbeat emissions per request. */
  activityThrottleMs?: number;
  /** Maximum pre-first-byte attempts for transient network/5xx errors (default `3`). */
  upstreamMaxAttempts?: number;
  /** Base exponential backoff delay in ms for pre-first-byte retries (default `750`). */
  retryBaseDelayMs?: number;
}

const DEFAULT_ACTIVITY_THROTTLE_MS = 1_500;
const MAX_NON_STREAM_USAGE_SNIFF_BYTES = 4 * 1024 * 1024;

interface SseFrame {
  event?: string;
  data: string;
}

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface NormalizedImagePart {
  mimeType: string;
  base64Data?: string;
  url?: string;
}

interface NormalizedChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: NormalizedImagePart[];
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

function parseDataImageUri(uri: string): NormalizedImagePart | undefined {
  const match = /^data:([^;,\s]+);base64,(.+)$/i.exec(uri.trim());
  if (!match) return undefined;
  return {
    mimeType: match[1]!.trim(),
    base64Data: match[2]!.trim(),
  };
}

function extractImagesFromContent(content: unknown): NormalizedImagePart[] {
  if (!Array.isArray(content)) return [];
  const images: NormalizedImagePart[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const obj = part as Record<string, unknown>;
    if (obj.type === "image_url") {
      const rawUrl =
        typeof obj.image_url === "string"
          ? obj.image_url
          : typeof obj.image_url === "object" && obj.image_url !== null
            ? (obj.image_url as Record<string, unknown>).url
            : undefined;
      if (typeof rawUrl === "string" && rawUrl.trim()) {
        const parsed = parseDataImageUri(rawUrl);
        if (parsed) {
          images.push(parsed);
        } else {
          images.push({ mimeType: "image/png", url: rawUrl.trim() });
        }
      }
      continue;
    }
    if (obj.type === "input_image") {
      const rawUrl = typeof obj.image_url === "string" ? obj.image_url : undefined;
      if (rawUrl && rawUrl.trim()) {
        const parsed = parseDataImageUri(rawUrl);
        if (parsed) images.push(parsed);
        else images.push({ mimeType: "image/png", url: rawUrl.trim() });
      }
      continue;
    }
    if (obj.type === "image" && typeof obj.source === "object" && obj.source !== null) {
      const src = obj.source as Record<string, unknown>;
      if (src.type === "base64" && typeof src.data === "string" && src.data.trim()) {
        images.push({
          mimeType: typeof src.media_type === "string" && src.media_type.trim() ? src.media_type.trim() : "image/png",
          base64Data: src.data.trim(),
        });
      } else if (src.type === "url" && typeof src.url === "string" && src.url.trim()) {
        images.push({
          mimeType: typeof src.media_type === "string" && src.media_type.trim() ? src.media_type.trim() : "image/png",
          url: src.url.trim(),
        });
      }
    }
  }
  return images;
}

function toOpenAiImageUrl(img: NormalizedImagePart): string | undefined {
  if (img.base64Data) return `data:${img.mimeType};base64,${img.base64Data}`;
  return img.url;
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

    const images = extractImagesFromContent(msg.content);
    out.push({
      role,
      content: extractTextContent(msg.content),
      ...(images.length > 0 ? { images } : {}),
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
    const images: NormalizedImagePart[] = [];
    const toolCalls: OpenAiToolCall[] = [];
    const toolResults: NormalizedChatMessage[] = [];

    for (const block of msg.content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        textParts.push(b.text);
      } else if (b.type === "image") {
        images.push(...extractImagesFromContent([b]));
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
        const resultImages = extractImagesFromContent(b.content);
        toolResults.push({
          role: "tool",
          toolCallId: String(b.tool_use_id ?? ""),
          content: extractTextContent(b.content),
          ...(resultImages.length > 0 ? { images: resultImages } : {}),
        });
      }
    }

    if (toolResults.length > 0) {
      out.push(...toolResults);
      if (textParts.length > 0 || images.length > 0) {
        out.push({
          role: "user",
          content: textParts.join("\n"),
          ...(images.length > 0 ? { images } : {}),
        });
      }
      continue;
    }

    out.push({
      role,
      content: textParts.join("\n"),
      ...(images.length > 0 ? { images } : {}),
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

class UpstreamWatchdogError extends Error {
  constructor(
    readonly phase: "first_byte" | "stream_idle",
    readonly timeoutMs: number,
  ) {
    super(
      phase === "first_byte"
        ? `Upstream first-byte timeout after ${timeoutMs}ms`
        : `Upstream stream idle timeout after ${timeoutMs}ms`,
    );
    this.name = "UpstreamWatchdogError";
  }
}

class PassthroughUsageObserver {
  private readonly decoder = new TextDecoder();
  private sseBuffer = "";
  private jsonChunks: Buffer[] = [];
  private jsonBytes = 0;
  private jsonOverflow = false;
  private anthropicStartUsage?: NormalizedTokenUsage;
  private latestUsage?: NormalizedTokenUsage;

  constructor(
    private readonly protocol: ProviderProfile["protocol"],
    private readonly isSse: boolean,
  ) {}

  feed(chunk: Uint8Array): void {
    if (!this.isSse) {
      if (this.jsonOverflow) return;
      this.jsonBytes += chunk.byteLength;
      if (this.jsonBytes > MAX_NON_STREAM_USAGE_SNIFF_BYTES) {
        this.jsonOverflow = true;
        this.jsonChunks = [];
        return;
      }
      this.jsonChunks.push(Buffer.from(chunk));
      return;
    }
    this.sseBuffer += this.decoder.decode(chunk, { stream: true });
    let nlIdx: number;
    while ((nlIdx = this.sseBuffer.indexOf("\n")) !== -1) {
      const line = this.sseBuffer.slice(0, nlIdx).replace(/\r$/, "");
      this.sseBuffer = this.sseBuffer.slice(nlIdx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice("data:".length).trim();
      if (!data || data === "[DONE]") continue;
      this.inspectJsonString(data);
    }
  }

  finish(): NormalizedTokenUsage | undefined {
    if (this.isSse) {
      const tail = (this.sseBuffer + this.decoder.decode()).trim();
      if (tail.startsWith("data:")) {
        const data = tail.slice("data:".length).trim();
        if (data && data !== "[DONE]") this.inspectJsonString(data);
      }
      return this.latestUsage ?? this.anthropicStartUsage;
    }
    if (!this.jsonOverflow && this.jsonChunks.length > 0) {
      this.inspectJsonString(Buffer.concat(this.jsonChunks).toString("utf8"));
    }
    return this.latestUsage ?? this.anthropicStartUsage;
  }

  private inspectJsonString(raw: string): void {
    let parsed: Record<string, unknown>;
    try {
      const val = JSON.parse(raw) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) return;
      parsed = val as Record<string, unknown>;
    } catch {
      return;
    }

    if (this.protocol === "openai") {
      if (parsed.usage) {
        const u = normalizeTokenUsage(parsed.usage, { cacheIncludedInInput: true });
        if (u) this.latestUsage = u;
      }
      return;
    }

    if (this.protocol === "openai-responses") {
      const nestedResp =
        parsed.response && typeof parsed.response === "object"
          ? (parsed.response as Record<string, unknown>)
          : undefined;
      const rawUsage = nestedResp?.usage ?? parsed.usage;
      if (rawUsage) {
        const u = normalizeTokenUsage(rawUsage, { cacheIncludedInInput: true });
        if (u) this.latestUsage = u;
      }
      return;
    }

    if (this.protocol === "anthropic") {
      const msg =
        parsed.message && typeof parsed.message === "object"
          ? (parsed.message as Record<string, unknown>)
          : undefined;
      if (parsed.type === "message_start" && msg?.usage) {
        const start = normalizeTokenUsage(msg.usage);
        if (start) {
          this.anthropicStartUsage = start;
          this.latestUsage = start;
        }
        return;
      }
      if (parsed.type === "message_delta" && parsed.usage) {
        const delta = normalizeTokenUsage(parsed.usage);
        if (delta) {
          const base = this.anthropicStartUsage;
          const inputTokens = delta.inputTokens > 0 ? delta.inputTokens : (base?.inputTokens ?? 0);
          const outputTokens = Math.max(delta.outputTokens, base?.outputTokens ?? 0);
          const cachedReadTokens = delta.cachedReadTokens ?? base?.cachedReadTokens;
          const cachedWriteTokens = delta.cachedWriteTokens ?? base?.cachedWriteTokens;
          const thoughtTokens = delta.thoughtTokens ?? base?.thoughtTokens;
          const totalTokens =
            inputTokens + outputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0);
          this.latestUsage = {
            inputTokens,
            outputTokens,
            ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
            ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
            ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
            totalTokens,
          };
        }
        return;
      }
      if (parsed.usage) {
        const direct = normalizeTokenUsage(parsed.usage);
        if (direct) this.latestUsage = direct;
      }
      return;
    }

    if (this.protocol === "gemini" && parsed.usageMetadata) {
      const gem = normalizeTokenUsage(parsed.usageMetadata, { cacheIncludedInInput: true });
      if (gem) {
        const accountedOut = Math.max(gem.outputTokens, gem.totalTokens - gem.inputTokens);
        this.latestUsage = {
          ...gem,
          outputTokens: accountedOut,
          totalTokens: Math.max(gem.totalTokens, gem.inputTokens + accountedOut),
        };
      }
    }
  }
}

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  phase: "first_byte" | "stream_idle",
  onTimeout: () => void,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
  const effectiveDelayMs = normalizeTimerDelayMs(timeoutMs);
  if (effectiveDelayMs <= 0) {
    return reader.read();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new UpstreamWatchdogError(phase, timeoutMs));
        }, effectiveDelayMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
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
  private readonly getTimeoutSettings?: () => GatewayTimeoutSettings | undefined;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly timeoutOverrides: Partial<GatewayTimeoutSettings>;
  private readonly activityThrottleMs: number;
  private readonly upstreamMaxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly sessionTokens = new Map<string, GatewayTokenMeta>();
  private readonly telemetryListeners = new Map<string, Set<GatewaySessionTelemetryListener>>();
  private readonly modelHealth = new Map<
    string,
    {
      harnessId?: string;
      providerId: string;
      modelId: string;
      successCount: number;
      errorCount: number;
      consecutiveErrors: number;
      totalLatencyMs: number;
      lastLatencyMs?: number;
      lastSuccessAt?: number;
      lastErrorAt?: number;
      lastError?: string;
      errorType?: string;
      cooldownUntil?: number;
    }
  >();

  constructor(options: ModelGatewayOptions) {
    this.providers = options.providers;
    this.validateDaemonToken = options.validateDaemonToken;
    this.env = options.env;
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => requestUpstreamHttp(input, init, this.env ?? process.env));
    this.getTimeoutSettings = options.getTimeoutSettings;
    this.timeoutOverrides = {
      ...(options.firstByteTimeoutMs !== undefined
        ? { firstByteTimeoutMs: options.firstByteTimeoutMs }
        : {}),
      ...(options.nonStreamTimeoutMs !== undefined
        ? { nonStreamTimeoutMs: options.nonStreamTimeoutMs }
        : {}),
      ...(options.streamIdleTimeoutMs !== undefined
        ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs }
        : {}),
    };
    this.activityThrottleMs = options.activityThrottleMs ?? DEFAULT_ACTIVITY_THROTTLE_MS;
    this.upstreamMaxAttempts = Math.max(1, Math.min(5, Math.round(options.upstreamMaxAttempts ?? 3)));
    this.retryBaseDelayMs = Math.max(0, Math.round(options.retryBaseDelayMs ?? 750));
  }

  recordHealthSuccess(
    providerId: string,
    modelId: string,
    latencyMs: number,
    opts?: { harnessId?: string },
  ): void {
    const cleanProv = providerId.trim() || "default";
    const cleanModel = modelId.trim() || "default";
    const cleanHarness = opts?.harnessId?.trim() || undefined;
    const key = cleanHarness
      ? `${cleanHarness}:${cleanProv}/${cleanModel}`
      : `${cleanProv}/${cleanModel}`;
    const prev = this.modelHealth.get(key) ?? {
      ...(cleanHarness ? { harnessId: cleanHarness } : {}),
      providerId: cleanProv,
      modelId: cleanModel,
      successCount: 0,
      errorCount: 0,
      consecutiveErrors: 0,
      totalLatencyMs: 0,
    };
    const safeLatency = Math.max(0, Math.round(latencyMs));
    prev.successCount += 1;
    prev.consecutiveErrors = 0;
    prev.totalLatencyMs += safeLatency;
    prev.lastLatencyMs = safeLatency;
    prev.lastSuccessAt = Date.now();
    prev.cooldownUntil = undefined;
    prev.errorType = undefined;
    this.modelHealth.set(key, prev);
  }

  recordHealthFailure(
    providerId: string,
    modelId: string,
    errorMessage: string,
    opts?: {
      harnessId?: string;
      status?: number;
      cooldownMs?: number;
      errorType?: string;
    },
  ): void {
    const cleanProv = providerId.trim() || "default";
    const cleanModel = modelId.trim() || "default";
    const cleanHarness = opts?.harnessId?.trim() || undefined;
    const key = cleanHarness
      ? `${cleanHarness}:${cleanProv}/${cleanModel}`
      : `${cleanProv}/${cleanModel}`;
    const parsed = parseStructuredUpstreamError(errorMessage, opts?.status);
    const prev = this.modelHealth.get(key) ?? {
      ...(cleanHarness ? { harnessId: cleanHarness } : {}),
      providerId: cleanProv,
      modelId: cleanModel,
      successCount: 0,
      errorCount: 0,
      consecutiveErrors: 0,
      totalLatencyMs: 0,
    };
    const now = Date.now();
    prev.errorCount += 1;
    prev.consecutiveErrors += 1;
    prev.lastErrorAt = now;
    prev.lastError = parsed.cleanMessage.slice(0, 280);
    const resolvedErrorType = opts?.errorType ?? parsed.errorType;
    if (resolvedErrorType) {
      prev.errorType = resolvedErrorType;
    }
    const effectiveCooldownMs =
      opts?.cooldownMs ?? (parsed.isHardQuota ? 300_000 : opts?.status === 429 ? 30_000 : 0);
    if (effectiveCooldownMs > 0) {
      prev.cooldownUntil = Math.max(prev.cooldownUntil ?? 0, now + effectiveCooldownMs);
    }
    this.modelHealth.set(key, prev);
  }

  /** Returns rolling runtime health & latency telemetry across observed provider/model pairs (Gateway + external Harnesses). */
  getHealthSnapshot(): GatewayModelHealthEntry[] {
    const now = Date.now();
    const out: GatewayModelHealthEntry[] = [];
    for (const entry of this.modelHealth.values()) {
      const inCooldown = entry.cooldownUntil !== undefined && entry.cooldownUntil > now;
      const status: GatewayModelHealthEntry["status"] =
        entry.consecutiveErrors >= 3 || inCooldown
          ? "unhealthy"
          : entry.consecutiveErrors > 0
            ? "degraded"
            : "healthy";
      out.push({
        ...(entry.harnessId ? { harnessId: entry.harnessId } : {}),
        providerId: entry.providerId,
        modelId: entry.modelId,
        status,
        successCount: entry.successCount,
        errorCount: entry.errorCount,
        consecutiveErrors: entry.consecutiveErrors,
        ...(entry.successCount > 0
          ? { avgLatencyMs: Math.round(entry.totalLatencyMs / entry.successCount) }
          : {}),
        ...(entry.lastLatencyMs !== undefined ? { lastLatencyMs: entry.lastLatencyMs } : {}),
        ...(entry.lastSuccessAt !== undefined ? { lastSuccessAt: entry.lastSuccessAt } : {}),
        ...(entry.lastErrorAt !== undefined ? { lastErrorAt: entry.lastErrorAt } : {}),
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
        ...(entry.errorType ? { errorType: entry.errorType } : {}),
        ...(inCooldown && entry.cooldownUntil !== undefined
          ? { cooldownUntil: entry.cooldownUntil }
          : {}),
      });
    }
    return out;
  }

  private sendNormalizedUpstreamError(
    res: ServerResponse,
    upstreamStatus: number,
    rawBody: string,
    upstreamKey?: string,
  ): {
    effectiveStatus: number;
    isHardQuota: boolean;
    cleanMessage: string;
    errorType?: string;
    errorCode?: string;
  } {
    const redacted = redactSecret(rawBody, upstreamKey);
    const parsed = parseStructuredUpstreamError(redacted, upstreamStatus);
    // Map non-retryable hard quota 429s to HTTP 402 so downstream harness SDKs (pi-ai/OpenAI/Anthropic)
    // fail fast in <1s instead of burning minutes on futile exponential 429 backoff.
    const effectiveStatus = parsed.isHardQuota && upstreamStatus === 429 ? 402 : upstreamStatus;
    const retryable =
      !parsed.isHardQuota &&
      (upstreamStatus === 429 || upstreamStatus >= 500 || upstreamStatus === 408);

    if (!res.writableEnded) {
      sendJson(res, effectiveStatus, {
        error: {
          message: parsed.cleanMessage || `Upstream HTTP ${upstreamStatus}`,
          type:
            parsed.errorType ??
            (parsed.isHardQuota
              ? "insufficient_quota"
              : upstreamStatus === 429
                ? "rate_limit_error"
                : "upstream_error"),
          ...(parsed.errorCode ? { code: parsed.errorCode } : {}),
          upstream_status: upstreamStatus,
          retryable,
        },
      });
    }
    return {
      effectiveStatus,
      isHardQuota: parsed.isHardQuota,
      cleanMessage: parsed.cleanMessage,
      ...(parsed.errorType ? { errorType: parsed.errorType } : {}),
      ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
    };
  }

  /** Resolves the live single-source timeout policy shared by ModelGateway and DSH projections. */
  getEffectiveTimeouts(): GatewayTimeoutSettings {
    return resolveGatewayTimeoutSettings({
      overrides: this.timeoutOverrides,
      settings: this.getTimeoutSettings?.(),
      env: this.env,
    });
  }

  subscribeSessionTelemetry(
    sessionId: string,
    listener: GatewaySessionTelemetryListener,
  ): () => void {
    let set = this.telemetryListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.telemetryListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.telemetryListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.telemetryListeners.delete(sessionId);
      }
    };
  }

  private emitSessionActivity(event: GatewaySessionActivityEvent): void {
    const set = this.telemetryListeners.get(event.sessionId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener.onActivity?.(event);
      } catch {
        // Telemetry listeners must never disrupt model HTTP traffic.
      }
    }
  }

  private emitSessionUsage(event: GatewaySessionUsageEvent): void {
    const set = this.telemetryListeners.get(event.sessionId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener.onUsage?.(event);
      } catch {
        // Telemetry listeners must never disrupt model HTTP traffic.
      }
    }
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
      await this.handleOpenAiChatRequest(profile, upstreamKey, reqCtx, body, res, auth.meta?.sessionId);
      return true;
    }

    if ((subpath === "/v1/messages" || subpath === "/messages") && method === "POST") {
      const body = await readJsonBody(req);
      const reqCtx = this.resolveRequestModelContext(profile, body, auth.meta);
      await this.handleAnthropicMessagesRequest(profile, upstreamKey, reqCtx, body, res, auth.meta?.sessionId);
      return true;
    }

    if ((subpath === "/v1/responses" || subpath === "/responses") && method === "POST") {
      const body = await readJsonBody(req);
      const reqCtx = this.resolveRequestModelContext(profile, body, auth.meta);
      await this.handleOpenAiResponsesRequest(profile, upstreamKey, reqCtx, body, res, auth.meta?.sessionId);
      return true;
    }

    const geminiMatch = /^\/(?:v1beta\/)?models\/(.+?):(streamGenerateContent|generateContent)$/.exec(
      subpath,
    );
    if (geminiMatch && method === "POST") {
      const body = await readJsonBody(req);
      const rawPathModel = decodeURIComponent(geminiMatch[1]!);
      const action = geminiMatch[2] as "streamGenerateContent" | "generateContent";
      const reqCtx = this.resolveRequestModelContext(
        profile,
        { ...body, model: rawPathModel },
        auth.meta,
      );
      await this.handleGeminiDirectRequest(
        profile,
        upstreamKey,
        reqCtx,
        action,
        url.search,
        body,
        res,
        auth.meta?.sessionId,
      );
      return true;
    }

    sendJson(res, 404, { error: `Unsupported gateway endpoint: ${method} ${subpath}` });
    return true;
  }

  private async passthroughUpstreamWithTelemetry(opts: {
    profile: ProviderProfile;
    upstreamKey: string | undefined;
    endpoint: string;
    headers: Record<string, string>;
    outbound: Record<string, unknown>;
    modelId: string;
    expectStream: boolean;
    res: ServerResponse;
    sessionId?: string;
  }): Promise<void> {
    const { profile, upstreamKey, endpoint, headers, outbound, modelId, expectStream, res, sessionId } =
      opts;
    const upstreamAc = new AbortController();
    let clientClosed = false;
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        upstreamAc.abort(new Error("Downstream client closed connection"));
      }
    };
    res.once("close", onClientClose);

    if (sessionId) {
      this.emitSessionActivity({
        sessionId,
        providerId: profile.id,
        modelId,
        phase: "request_started",
      });
    }

    const timeouts = this.getEffectiveTimeouts();
    const firstByteLimit = expectStream ? timeouts.firstByteTimeoutMs : timeouts.nonStreamTimeoutMs;
    const firstByteTimerDelayMs = normalizeTimerDelayMs(firstByteLimit);
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let firstByteTimedOut = false;
    if (firstByteTimerDelayMs > 0) {
      headerTimer = setTimeout(() => {
        firstByteTimedOut = true;
        upstreamAc.abort(new UpstreamWatchdogError("first_byte", firstByteLimit));
      }, firstByteTimerDelayMs);
      headerTimer.unref?.();
    }

    try {
      const requestStartedAt = Date.now();
      let upstreamRes: Response;
      try {
        upstreamRes = await fetchWithPreFirstByteRetry(
          () =>
            this.fetchImpl(endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify(outbound),
              signal: upstreamAc.signal,
            }),
          {
            maxAttempts: this.upstreamMaxAttempts,
            baseDelayMs: this.retryBaseDelayMs,
            signal: upstreamAc.signal,
            onRetry: () => {
              if (sessionId) {
                this.emitSessionActivity({
                  sessionId,
                  providerId: profile.id,
                  modelId,
                  phase: "retryable_error",
                });
              }
            },
          },
        );
      } catch (err) {
        if (headerTimer) clearTimeout(headerTimer);
        if (clientClosed || res.writableEnded) return;
        if (firstByteTimedOut) {
          this.recordHealthFailure(profile.id, modelId, `Upstream first-byte timeout after ${firstByteLimit}ms`);
          if (sessionId) {
            this.emitSessionActivity({
              sessionId,
              providerId: profile.id,
              modelId,
              phase: "retryable_error",
            });
          }
          sendJson(res, 504, {
            error: {
              message: `Upstream first-byte timeout after ${firstByteLimit}ms`,
              type: "timeout_error",
            },
          });
          return;
        }
        const msg = redactSecret(err instanceof Error ? err.message : String(err), upstreamKey);
        this.recordHealthFailure(profile.id, modelId, msg || "Upstream fetch failed");
        if (sessionId) {
          this.emitSessionActivity({
            sessionId,
            providerId: profile.id,
            modelId,
            phase: "retryable_error",
          });
        }
        sendJson(res, 502, { error: { message: msg || "Upstream fetch failed", type: "upstream_error" } });
        return;
      }

      if (!upstreamRes.ok) {
        if (headerTimer) clearTimeout(headerTimer);
        const errText = redactSecret(await upstreamRes.text(), upstreamKey);
        const normalized = this.sendNormalizedUpstreamError(
          res,
          upstreamRes.status,
          errText || upstreamRes.statusText,
          upstreamKey,
        );
        this.recordHealthFailure(profile.id, modelId, normalized.cleanMessage, {
          status: upstreamRes.status,
          ...(normalized.errorType ? { errorType: normalized.errorType } : {}),
          ...(normalized.isHardQuota ? { cooldownMs: 300_000 } : {}),
        });
        if (
          sessionId &&
          !normalized.isHardQuota &&
          (upstreamRes.status === 429 || upstreamRes.status >= 500 || upstreamRes.status === 408)
        ) {
          this.emitSessionActivity({
            sessionId,
            providerId: profile.id,
            modelId,
            phase: "retryable_error",
          });
        }
        return;
      }

      this.recordHealthSuccess(profile.id, modelId, Date.now() - requestStartedAt);

      const contentType = upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8";
      const isSse = contentType.toLowerCase().includes("text/event-stream");
      const observer = new PassthroughUsageObserver(profile.protocol, isSse);

      if (!upstreamRes.body) {
        if (headerTimer) clearTimeout(headerTimer);
        if (!res.writableEnded) {
          res.writeHead(upstreamRes.status, {
            "Content-Type": contentType,
            "Cache-Control": "no-store",
          });
          res.end();
        }
        if (sessionId) {
          this.emitSessionActivity({
            sessionId,
            providerId: profile.id,
            modelId,
            phase: "completed",
            bytesReceived: 0,
          });
        }
        return;
      }

      const reader = upstreamRes.body.getReader();
      let bytesReceived = 0;
      let lastActivityEmit = 0;

      try {
        // Wait for the first response body chunk BEFORE flushing 200 headers so a 0-byte TTFB hang
        // returns a clean retryable 504 that triggers the harness's built-in retry logic immediately.
        const firstRead = await readChunkWithTimeout(
          reader,
          firstByteLimit,
          "first_byte",
          () => {
            firstByteTimedOut = true;
            upstreamAc.abort(new UpstreamWatchdogError("first_byte", firstByteLimit));
          },
        );
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
        if (clientClosed || res.writableEnded) {
          await reader.cancel().catch(() => {});
          return;
        }

        res.writeHead(upstreamRes.status, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
        });

        if (!firstRead.done && firstRead.value) {
          bytesReceived += firstRead.value.byteLength;
          res.write(firstRead.value);
          observer.feed(firstRead.value);
          if (sessionId) {
            lastActivityEmit = Date.now();
            this.emitSessionActivity({
              sessionId,
              providerId: profile.id,
              modelId,
              phase: "first_byte",
              bytesReceived,
            });
          }
        }

        if (!firstRead.done) {
          while (true) {
            const streamIdleLimit = timeouts.streamIdleTimeoutMs;
            const nextRead = await readChunkWithTimeout(
              reader,
              streamIdleLimit,
              "stream_idle",
              () => {
                upstreamAc.abort(new UpstreamWatchdogError("stream_idle", streamIdleLimit));
              },
            );
            if (nextRead.done) break;
            if (clientClosed || res.writableEnded) {
              await reader.cancel().catch(() => {});
              return;
            }
            if (nextRead.value) {
              bytesReceived += nextRead.value.byteLength;
              res.write(nextRead.value);
              observer.feed(nextRead.value);
              if (sessionId) {
                const now = Date.now();
                if (now - lastActivityEmit >= this.activityThrottleMs) {
                  lastActivityEmit = now;
                  this.emitSessionActivity({
                    sessionId,
                    providerId: profile.id,
                    modelId,
                    phase: "streaming",
                    bytesReceived,
                  });
                }
              }
            }
          }
        }

        const extractedUsage = observer.finish();
        if (sessionId && extractedUsage) {
          this.emitSessionUsage({
            sessionId,
            providerId: profile.id,
            modelId,
            usage: extractedUsage,
          });
        }
        if (sessionId) {
          this.emitSessionActivity({
            sessionId,
            providerId: profile.id,
            modelId,
            phase: "completed",
            bytesReceived,
          });
        }
      } catch (err) {
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
        await reader.cancel().catch(() => {});
        if (clientClosed || res.writableEnded) return;
        if (err instanceof UpstreamWatchdogError && err.phase === "first_byte" && !res.headersSent) {
          if (sessionId) {
            this.emitSessionActivity({
              sessionId,
              providerId: profile.id,
              modelId,
              phase: "retryable_error",
            });
          }
          sendJson(res, 504, {
            error: {
              message: err.message,
              type: "timeout_error",
            },
          });
          return;
        }
        if (!res.headersSent) {
          const msg = redactSecret(err instanceof Error ? err.message : String(err), upstreamKey);
          sendJson(res, 502, { error: { message: msg || "Upstream stream error", type: "upstream_error" } });
          return;
        }
        // Headers already sent mid-stream: destroy response cleanly so client observes stream truncation & retries.
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      } finally {
        reader.releaseLock();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
    } finally {
      if (headerTimer) clearTimeout(headerTimer);
      res.removeListener("close", onClientClose);
    }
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
    sessionId?: string,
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
      await this.passthroughUpstreamWithTelemetry({
        profile,
        upstreamKey,
        endpoint,
        headers,
        outbound,
        modelId,
        expectStream: outbound.stream === true,
        res,
        sessionId,
      });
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
      this.sendNormalizedUpstreamError(res, result.errorStatus, result.errorMessage, upstreamKey);
      return;
    }
    if (sessionId && (result.inputTokens > 0 || result.outputTokens > 0)) {
      this.emitSessionUsage({
        sessionId,
        providerId: profile.id,
        modelId,
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          totalTokens: result.inputTokens + result.outputTokens,
        },
      });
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
    sessionId?: string,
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
      await this.passthroughUpstreamWithTelemetry({
        profile,
        upstreamKey,
        endpoint,
        headers,
        outbound,
        modelId,
        expectStream: outbound.stream === true,
        res,
        sessionId,
      });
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
      this.sendNormalizedUpstreamError(res, result.errorStatus, result.errorMessage, upstreamKey);
      return;
    }
    if (sessionId && (result.inputTokens > 0 || result.outputTokens > 0)) {
      this.emitSessionUsage({
        sessionId,
        providerId: profile.id,
        modelId,
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          totalTokens: result.inputTokens + result.outputTokens,
        },
      });
    }
    writeUnifiedAsAnthropicResponse(res, result, stream);
  }

  private async handleOpenAiResponsesRequest(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    reqCtx: {
      modelId: string;
      resolvedModel?: ResolvedProviderModelConfig;
      reasoningPatch?: Record<string, unknown>;
    },
    body: Record<string, unknown>,
    res: ServerResponse,
    sessionId?: string,
  ): Promise<void> {
    if (profile.protocol !== "openai-responses") {
      sendJson(res, 400, {
        error: `Provider "${profile.id}" uses protocol "${profile.protocol}", not "openai-responses"`,
      });
      return;
    }
    const { modelId, resolvedModel, reasoningPatch } = reqCtx;
    const endpoint = resolveOpenAiResponsesEndpoint(profile.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (upstreamKey) headers.Authorization = `Bearer ${upstreamKey}`;

    let outbound: Record<string, unknown> = { ...body, model: modelId };
    if (typeof outbound.max_output_tokens !== "number" && resolvedModel?.maxOutputTokens !== undefined) {
      outbound.max_output_tokens = resolvedModel.maxOutputTokens;
    }
    if (reasoningPatch) {
      outbound = deepMergePlainObjects(outbound, reasoningPatch);
    }
    await this.passthroughUpstreamWithTelemetry({
      profile,
      upstreamKey,
      endpoint,
      headers,
      outbound,
      modelId,
      expectStream: outbound.stream === true,
      res,
      sessionId,
    });
  }

  private async handleGeminiDirectRequest(
    profile: ProviderProfile,
    upstreamKey: string | undefined,
    reqCtx: {
      modelId: string;
      resolvedModel?: ResolvedProviderModelConfig;
      reasoningPatch?: Record<string, unknown>;
    },
    action: "streamGenerateContent" | "generateContent",
    search: string,
    body: Record<string, unknown>,
    res: ServerResponse,
    sessionId?: string,
  ): Promise<void> {
    if (profile.protocol !== "gemini") {
      sendJson(res, 400, {
        error: `Provider "${profile.id}" uses protocol "${profile.protocol}", not "gemini"`,
      });
      return;
    }
    const { modelId, resolvedModel, reasoningPatch } = reqCtx;
    const base = normalizeBaseUrl(profile.baseUrl);
    const qs = new URLSearchParams(search);
    qs.delete("key");
    if (action === "streamGenerateContent" && !qs.has("alt")) {
      qs.set("alt", "sse");
    }
    const qsStr = qs.toString();
    const endpoint = `${base}/models/${encodeURIComponent(modelId)}:${action}${qsStr ? `?${qsStr}` : ""}`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (upstreamKey) headers["x-goog-api-key"] = upstreamKey;

    let outbound: Record<string, unknown> = { ...body };
    delete outbound.model;
    if (resolvedModel?.maxOutputTokens !== undefined) {
      const genCfg =
        outbound.generationConfig && typeof outbound.generationConfig === "object"
          ? (outbound.generationConfig as Record<string, unknown>)
          : {};
      if (typeof genCfg.maxOutputTokens !== "number") {
        outbound.generationConfig = { ...genCfg, maxOutputTokens: resolvedModel.maxOutputTokens };
      }
    }
    if (reasoningPatch) {
      outbound = deepMergePlainObjects(outbound, reasoningPatch);
    }
    await this.passthroughUpstreamWithTelemetry({
      profile,
      upstreamKey,
      endpoint,
      headers,
      outbound,
      modelId,
      expectStream: action === "streamGenerateContent",
      res,
      sessionId,
    });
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
        if (m.images && m.images.length > 0) {
          const parts: unknown[] = [];
          if (m.content) parts.push({ type: "text", text: m.content });
          for (const img of m.images) {
            const url = toOpenAiImageUrl(img);
            if (url) parts.push({ type: "image_url", image_url: { url } });
          }
          return { role: m.role, content: parts };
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

    const startedAt = Date.now();
    const upstreamRes = await fetchWithPreFirstByteRetry(
      () =>
        this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(outbound),
        }),
      { maxAttempts: this.upstreamMaxAttempts, baseDelayMs: this.retryBaseDelayMs },
    );
    if (!upstreamRes.ok) {
      const errMsg = await upstreamRes.text();
      this.recordHealthFailure(profile.id, modelId, errMsg || upstreamRes.statusText, {
        status: upstreamRes.status,
      });
      return { errorStatus: upstreamRes.status, errorMessage: errMsg };
    }
    this.recordHealthSuccess(profile.id, modelId, Date.now() - startedAt);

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
          if (m.images && m.images.length > 0) {
            const blocks: unknown[] = [];
            if (m.content) blocks.push({ type: "text", text: m.content });
            for (const img of m.images) {
              if (img.base64Data) {
                blocks.push({
                  type: "image",
                  source: { type: "base64", media_type: img.mimeType, data: img.base64Data },
                });
              } else if (img.url) {
                blocks.push({ type: "image", source: { type: "url", url: img.url } });
              }
            }
            return {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: blocks }],
            };
          }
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
        if (m.images && m.images.length > 0) {
          const blocks: unknown[] = [];
          if (m.content) blocks.push({ type: "text", text: m.content });
          for (const img of m.images) {
            if (img.base64Data) {
              blocks.push({
                type: "image",
                source: { type: "base64", media_type: img.mimeType, data: img.base64Data },
              });
            } else if (img.url) {
              blocks.push({ type: "image", source: { type: "url", url: img.url } });
            }
          }
          return { role: m.role, content: blocks };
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

    const startedAt = Date.now();
    const upstreamRes = await fetchWithPreFirstByteRetry(
      () =>
        this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(outbound),
        }),
      { maxAttempts: this.upstreamMaxAttempts, baseDelayMs: this.retryBaseDelayMs },
    );
    if (!upstreamRes.ok) {
      const errMsg = await upstreamRes.text();
      this.recordHealthFailure(profile.id, modelId, errMsg || upstreamRes.statusText, {
        status: upstreamRes.status,
      });
      return { errorStatus: upstreamRes.status, errorMessage: errMsg };
    }
    this.recordHealthSuccess(profile.id, modelId, Date.now() - startedAt);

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
      if (m.images && m.images.length > 0) {
        const parts: unknown[] = [];
        if (m.content) parts.push({ type: "input_text", text: m.content });
        for (const img of m.images) {
          const url = toOpenAiImageUrl(img);
          if (url) parts.push({ type: "input_image", image_url: url });
        }
        return { role: m.role, content: parts };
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

    const startedAt = Date.now();
    const upstreamRes = await fetchWithPreFirstByteRetry(
      () =>
        this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(outbound),
        }),
      { maxAttempts: this.upstreamMaxAttempts, baseDelayMs: this.retryBaseDelayMs },
    );
    if (!upstreamRes.ok) {
      const errMsg = await upstreamRes.text();
      this.recordHealthFailure(profile.id, modelId, errMsg || upstreamRes.statusText, {
        status: upstreamRes.status,
      });
      return { errorStatus: upstreamRes.status, errorMessage: errMsg };
    }
    this.recordHealthSuccess(profile.id, modelId, Date.now() - startedAt);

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
        if (m.images && m.images.length > 0) {
          for (const img of m.images) {
            if (img.base64Data) {
              parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64Data } });
            } else if (img.url) {
              parts.push({ fileData: { mimeType: img.mimeType, fileUri: img.url } });
            }
          }
        }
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

    const startedAt = Date.now();
    const upstreamRes = await fetchWithPreFirstByteRetry(
      () =>
        this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(outbound),
        }),
      { maxAttempts: this.upstreamMaxAttempts, baseDelayMs: this.retryBaseDelayMs },
    );
    if (!upstreamRes.ok) {
      const errMsg = await upstreamRes.text();
      this.recordHealthFailure(profile.id, modelId, errMsg || upstreamRes.statusText, {
        status: upstreamRes.status,
      });
      return { errorStatus: upstreamRes.status, errorMessage: errMsg };
    }
    this.recordHealthSuccess(profile.id, modelId, Date.now() - startedAt);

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
