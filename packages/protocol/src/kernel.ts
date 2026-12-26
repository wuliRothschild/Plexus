import { z } from "zod";

export const RuntimeErrorKindSchema = z.enum([
  "usage_limit",
  "auth",
  "content_blocked",
  "transient",
  "cancelled",
  "invalid_request",
  "unavailable",
  "fatal",
]);
export type RuntimeErrorKind = z.infer<typeof RuntimeErrorKindSchema>;

export const RuntimeErrorSchema = z
  .object({
    kind: RuntimeErrorKindSchema,
    message: z.string().min(1).max(4_096),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().positive().optional(),
    code: z.string().max(128).optional(),
    errorType: z.string().max(128).optional(),
    cleanMessage: z.string().max(4_096).optional(),
    cause: z.string().max(2_048).optional(),
  })
  .strict();
export type RuntimeError = z.infer<typeof RuntimeErrorSchema>;

export interface StructuredUpstreamError {
  readonly httpStatus?: number;
  readonly errorCode?: string;
  readonly errorType?: string;
  readonly cleanMessage: string;
  readonly isHardQuota: boolean;
}

const HARD_QUOTA_TYPE_OR_CODE_RE =
  /^(?:exceeded_current_quota_error|insufficient_quota|quota_exceeded|quota_reached|quota_exhausted|usage_limit_reached|usage_limit_exceeded|billing_hard_limit_reached|billing_not_active|credit_balance_too_low|plan_limit_reached|account_deactivated)$/i;

const HARD_QUOTA_MESSAGE_RE =
  /\b(?:exceeded_current_quota_error|insufficient_quota|exceeded\s+your\s+current\s+quota|individual\s+quota\s+(?:reached|exceeded|exhausted)|quota\s+(?:reached|exceeded|exhausted)|usage\s+limit(?:\s+reached|\s+exceeded)?|billing\s+(?:hard\s+limit|not\s+active)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits?|balance\s+is\s+insufficient|plan\s+limit\s+reached|upgrade\s+your\s+subscription)\b/i;

function extractJsonObjectSubstring(text: string): string | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  return text.slice(start, end + 1);
}

function tryParseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.startsWith("{") ? trimmed : extractJsonObjectSubstring(trimmed);
  if (!candidate) return undefined;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Recursively unwraps single- or multi-layer escaped upstream JSON error payloads
 * (such as `Internal error: turn failed: 429 {"error":"{\"error\":{\"message\":\"...\",\"type\":\"exceeded_current_quota_error\"}}"}`)
 * into normalized error fields and accurately distinguishes non-retryable hard quota/billing
 * exhaustion from transient RPM/TPM rate limiting.
 */
export function parseStructuredUpstreamError(
  raw: string,
  explicitHttpStatus?: number,
): StructuredUpstreamError {
  const trimmed = raw.trim() || "Unknown runtime error";
  let httpStatus = explicitHttpStatus;
  if (httpStatus === undefined) {
    const statusMatch = /(?:^|[\s:(\[])([45]\d\d)(?:\b|[\s:)\]])/.exec(trimmed);
    if (statusMatch?.[1]) {
      const n = Number(statusMatch[1]);
      if (Number.isInteger(n) && n >= 400 && n <= 599) httpStatus = n;
    }
  }

  let errorType: string | undefined;
  let errorCode: string | undefined;
  let cleanMessage: string | undefined;
  let current: unknown = tryParseJsonRecord(trimmed);

  for (let depth = 0; depth < 6 && current !== undefined; depth += 1) {
    if (typeof current === "string") {
      const nested = tryParseJsonRecord(current);
      if (nested) {
        current = nested;
        continue;
      }
      if (!cleanMessage && current.trim()) cleanMessage = current.trim();
      break;
    }
    if (typeof current !== "object" || current === null || Array.isArray(current)) break;
    const rec = current as Record<string, unknown>;
    if (typeof rec.type === "string" && rec.type.trim()) errorType = rec.type.trim();
    else if (typeof rec.error_type === "string" && rec.error_type.trim()) {
      errorType = rec.error_type.trim();
    }
    if (typeof rec.code === "string" && rec.code.trim()) errorCode = rec.code.trim();
    else if (typeof rec.code === "number" && Number.isFinite(rec.code)) {
      errorCode = String(rec.code);
    } else if (typeof rec.status === "string" && rec.status.trim() && !errorCode) {
      errorCode = rec.status.trim();
    }

    if (typeof rec.message === "string" && rec.message.trim()) {
      const nestedMsg = tryParseJsonRecord(rec.message);
      if (nestedMsg) {
        current = nestedMsg;
        continue;
      }
      cleanMessage = rec.message.trim();
    } else if (typeof rec.detail === "string" && rec.detail.trim()) {
      cleanMessage = rec.detail.trim();
    }

    if (rec.error !== undefined && rec.error !== null) {
      if (typeof rec.error === "string") {
        const nested = tryParseJsonRecord(rec.error);
        if (nested) {
          current = nested;
          continue;
        }
        if (!cleanMessage && rec.error.trim()) cleanMessage = rec.error.trim();
      } else if (typeof rec.error === "object" && !Array.isArray(rec.error)) {
        current = rec.error;
        continue;
      }
    }
    break;
  }

  const finalCleanMessage = (cleanMessage || trimmed).trim();
  const isHardQuota =
    httpStatus === 402 ||
    Boolean(errorType && HARD_QUOTA_TYPE_OR_CODE_RE.test(errorType)) ||
    Boolean(errorCode && HARD_QUOTA_TYPE_OR_CODE_RE.test(errorCode)) ||
    HARD_QUOTA_MESSAGE_RE.test(finalCleanMessage) ||
    HARD_QUOTA_MESSAGE_RE.test(trimmed);

  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorType ? { errorType } : {}),
    cleanMessage: finalCleanMessage,
    isHardQuota,
  };
}

export type Result<T, E = RuntimeError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function assertNever(value: never, message = `Unexpected discriminated variant: ${String(value)}`): never {
  throw new Error(message);
}

function extractRetryAfterMs(message: string): number | undefined {
  const secMatch = /\bretry[- ]?after[:\s]+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)?\b/i.exec(message);
  if (secMatch?.[1]) {
    const ms = Math.round(Number(secMatch[1]) * 1_000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const resetsMatch =
    /\bresets?\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?\b/i.exec(
      message,
    );
  if (resetsMatch && (resetsMatch[1] || resetsMatch[2] || resetsMatch[3] || resetsMatch[4])) {
    const days = Number(resetsMatch[1] ?? 0);
    const hours = Number(resetsMatch[2] ?? 0);
    const mins = Number(resetsMatch[3] ?? 0);
    const secs = Number(resetsMatch[4] ?? 0);
    const totalMs = Math.round((((days * 24 + hours) * 60 + mins) * 60 + secs) * 1_000);
    if (Number.isFinite(totalMs) && totalMs > 0) return totalMs;
  }
  return undefined;
}

const PROVIDER_ERROR_BANNER_MAX_CHARS = 800;
const PROVIDER_ERROR_BANNER_MAX_LINES = 6;
const EXPLICIT_ERROR_BANNER_PREFIX_RE =
  /^(?:⚠|⚠️|❌|⛔|🚨|error\s*:|fatal\s*:|http\s+[45]\d\d\s*[:\-])\s*/i;

const PROVIDER_ERROR_BANNER_PATTERNS: readonly RegExp[] = [
  // Quota / usage limit banners (e.g. Antigravity "⚠ Individual quota reached. Please upgrade your subscription... Resets in 3h55m12s.")
  /^(?:⚠|⚠️|❌|⛔|error[:\s]|warning[:\s])?\s*(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b/i,
  /\b(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b[\s\S]{0,240}\b(?:upgrade\s+your\s+subscription|increase\s+your\s+limits|resets?\s+in\s+\d+|try\s+again\s+(?:later|in))\b/i,
  /^(?:⚠|⚠️|❌|⛔|error[:\s])?\s*(?:rate\s+limit(?:ed)?|usage\s+limit(?:\s+reached|\s+exceeded)?|too\s+many\s+requests|insufficient[_\s]quota|resource[_\s]exhausted)\b/i,
  /\byou(?:'ve| have)\s+(?:reached|hit|exceeded)\s+(?:your\s+)?(?:usage|rate|message|daily|hourly|weekly|monthly)?\s*(?:limit|quota)\b/i,
  // Content moderation / censorship block banners
  /\b(?:censorship_blocked|content_policy_violation|content_filter|the\s+content\s+you\s+provided(?:\s+or\s+machine\s+outputted)?\s+is\s+blocked|prohibited_content|recitation_blocked)\b/i,
  // Short banner-prefixed auth / upstream unavailability / overload errors
  /^(?:⚠|⚠️|❌|⛔|error[:\s]|http\s+[45]\d\d[:\s])\s*(?:unauthorized|forbidden|authentication\s+(?:failed|required)|invalid\s+api\s+key|service\s+unavailable|bad\s+gateway|gateway\s+timeout|overloaded|model\s+is\s+currently\s+overloaded)\b/i,
  // Antigravity / ACP executor initialization & stale model-key failure banners
  /\bfailed\s+to\s+construct\s+executor\s*:/i,
  /\bunknown\s+model\s+key\b[\s\S]{0,160}\b(?:model\s+not\s+found|not\s+found|unavailable)\b/i,
  /\bloadcodeassist\b[\s\S]{0,160}\b(?:eof|connection\s+reset|timed?\s*out|unavailable)\b/i,
];

const SHORT_AUTH_OR_BILLING_BANNER_RE =
  /\b(?:please\s+(?:log\s*in|sign\s*in|authenticate|re-authenticate)|invalid\s+api\s+key|billing\s+(?:hard\s+limit|not\s+active))\b/i;

/**
 * Detects plain-text provider error banners emitted by ACP/harness adapters as a
 * `"completed"` turn (e.g., Antigravity's `"⚠ Individual quota reached..."` or
 * `"⚠ failed to construct executor: unknown model key ...: model not found"`).
 * Separates structural banner gating (length, line budget, explicit CLI error prefix,
 * or exact provider signatures) from semantic error classification (`classifyRuntimeError`)
 * so newly introduced harness banners never slip through ad-hoc suffix regexes while
 * normal analytical prose mentioning words like "quota" or "rate limit" never false-positives.
 */
export function detectProviderErrorBannerInText(text: string | undefined): RuntimeError | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > PROVIDER_ERROR_BANNER_MAX_CHARS) return undefined;
  if (trimmed.includes("```")) return undefined;

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0 || nonEmptyLines.length > PROVIDER_ERROR_BANNER_MAX_LINES) {
    return undefined;
  }

  const hasExplicitBannerPrefix =
    trimmed.length <= 480 && EXPLICIT_ERROR_BANNER_PREFIX_RE.test(trimmed);
  const matched =
    hasExplicitBannerPrefix ||
    PROVIDER_ERROR_BANNER_PATTERNS.some((re) => re.test(trimmed)) ||
    (trimmed.length <= 320 && SHORT_AUTH_OR_BILLING_BANNER_RE.test(trimmed));
  if (!matched) return undefined;

  const classified = classifyRuntimeError(trimmed);
  return isPausableProviderErrorKind(classified.kind) ? classified : undefined;
}

export function classifyRuntimeError(raw: unknown, aborted = false): RuntimeError {
  const errObj = raw instanceof Error ? raw : undefined;
  const recordObj =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  const explicitCode =
    typeof recordObj?.code === "string" || typeof recordObj?.code === "number"
      ? String(recordObj.code)
      : undefined;
  const rawMessage = errObj?.message ?? (typeof recordObj?.message === "string" ? recordObj.message : String(raw ?? "Unknown runtime error"));
  const message = rawMessage.trim() || "Unknown runtime error";
  const parsed = parseStructuredUpstreamError(message);
  const code = explicitCode ?? parsed.errorCode;
  const structuredMeta = {
    ...(code ? { code } : {}),
    ...(parsed.errorType ? { errorType: parsed.errorType } : {}),
    ...(parsed.cleanMessage && parsed.cleanMessage !== message
      ? { cleanMessage: parsed.cleanMessage }
      : {}),
  };
  const lower = `${message}\n${parsed.cleanMessage}\n${parsed.errorType ?? ""}\n${parsed.errorCode ?? ""}`.toLowerCase();

  if (
    aborted ||
    code === "-32800" ||
    lower.includes("aborted") ||
    lower.includes("cancelled") ||
    lower.includes("canceled") ||
    errObj?.name === "AbortError"
  ) {
    return { kind: "cancelled", message, retryable: false, ...structuredMeta };
  }

  if (
    parsed.isHardQuota ||
    lower.includes("429") ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("quota") ||
    lower.includes("usage_limit") ||
    lower.includes("usage limit") ||
    lower.includes("resource_exhausted") ||
    lower.includes("too many requests") ||
    lower.includes("insufficient_quota") ||
    lower.includes("credit") ||
    lower.includes("billing") ||
    lower.includes("exhausted") ||
    lower.includes("capacity")
  ) {
    const retryAfterMs = extractRetryAfterMs(parsed.cleanMessage) ?? extractRetryAfterMs(message);
    return {
      kind: "usage_limit",
      message: parsed.cleanMessage || message,
      retryable: !parsed.isHardQuota,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication") ||
    lower.includes("auth_required") ||
    lower.includes("re-authenticate") ||
    lower.includes("please log in") ||
    lower.includes("please sign in") ||
    code === "-32000"
  ) {
    return { kind: "auth", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  if (
    code === "451" ||
    /(?:status|http|code|failed|error)[:=\s]+451\b/i.test(message) ||
    lower.includes("censorship_blocked") ||
    lower.includes("content_filter") ||
    lower.includes("content filter") ||
    lower.includes("content_policy_violation") ||
    lower.includes("content policy violation") ||
    lower.includes("content_blocked") ||
    lower.includes("content blocked") ||
    lower.includes("machine outputted is blocked") ||
    lower.includes("the content you provided is blocked") ||
    lower.includes("safety_block") ||
    lower.includes("moderation_blocked") ||
    lower.includes("prohibited_content") ||
    lower.includes("unavailable for legal reasons") ||
    lower.includes("recitation_blocked") ||
    lower.includes("output_blocked") ||
    lower.includes("input_blocked")
  ) {
    return { kind: "content_blocked", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  if (
    lower.includes("unknown model key") ||
    lower.includes("model not found") ||
    lower.includes("model_unavailable")
  ) {
    return { kind: "unavailable", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  if (
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("eai_again") ||
    lower.includes("enetunreach") ||
    lower.includes("ehostunreach") ||
    lower.includes("econnaborted") ||
    lower.includes("epipe") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("network error") ||
    lower.includes("network") ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("gateway timeout") ||
    lower.includes("connection reset") ||
    lower.includes("connection refused") ||
    lower.includes("connection closed") ||
    lower.includes("transport closed") ||
    lower.includes("broken pipe") ||
    lower.includes("unexpected eof") ||
    lower.includes("failed to construct executor") ||
    lower.includes("plan model not specified") ||
    lower.includes("loadcodeassist") ||
    lower.includes("exited (code=") ||
    lower.includes("process exited") ||
    lower.includes("child exited") ||
    lower.includes("is closed") ||
    lower.includes("stream closed") ||
    lower.includes("upstream") ||
    lower.includes("overloaded") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("timed out") ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ENETUNREACH" ||
    code === "EHOSTUNREACH" ||
    code === "ECONNABORTED" ||
    code === "EPIPE"
  ) {
    const retryAfterMs = extractRetryAfterMs(parsed.cleanMessage) ?? extractRetryAfterMs(message);
    return {
      kind: "transient",
      message: parsed.cleanMessage || message,
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  if (
    lower.includes("400") ||
    lower.includes("422") ||
    lower.includes("invalid_request") ||
    lower.includes("invalid params") ||
    code === "-32602"
  ) {
    return { kind: "invalid_request", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  if (
    code === "ENOENT" ||
    code === "-32601" ||
    lower.includes("enoent") ||
    lower.includes("not found") ||
    lower.includes("unavailable") ||
    lower.includes("model_unavailable") ||
    lower.includes("model not found") ||
    lower.includes("no registered runtime adapter")
  ) {
    return { kind: "unavailable", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  return { kind: "fatal", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
}

/**
 * Returns true when a runtime error indicates external provider/quota/network unavailability
 * where a workflow run should pause cleanly (`stopped(provider)`) so the user can resume later.
 */
export function isPausableProviderErrorKind(kind?: RuntimeErrorKind): boolean {
  return (
    kind === "usage_limit" ||
    kind === "auth" ||
    kind === "content_blocked" ||
    kind === "transient" ||
    kind === "unavailable"
  );
}

/**
 * Extracts structured JSON from either raw JSON prose or fenced ```json blocks.
 */
export function extractStructuredJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // Fall through to line-tail JSON scan cleanly.
      }
    }
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i]!.trim();
      if (
        (candidate.startsWith("{") && candidate.endsWith("}")) ||
        (candidate.startsWith("[") && candidate.endsWith("]"))
      ) {
        try {
          return JSON.parse(candidate);
        } catch {
          // Keep scanning upwards.
        }
      }
    }
    return undefined;
  }
}

const utf8Encoder = new TextEncoder();

/**
 * Truncates text cleanly on codepoint boundaries so returned UTF-8 byte count never exceeds `maxBytes`.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): {
  text: string;
  truncated: boolean;
  totalBytes: number;
  returnedBytes: number;
} {
  const totalBytes = utf8Encoder.encode(text).byteLength;
  if (maxBytes <= 0) {
    return { text: "", truncated: totalBytes > 0, totalBytes, returnedBytes: 0 };
  }
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, totalBytes, returnedBytes: totalBytes };
  }

  let usedBytes = 0;
  let endCodeUnitIndex = 0;
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0;
    const chBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    usedBytes += chBytes;
    endCodeUnitIndex += ch.length;
  }

  return {
    text: text.slice(0, endCodeUnitIndex),
    truncated: true,
    totalBytes,
    returnedBytes: usedBytes,
  };
}
