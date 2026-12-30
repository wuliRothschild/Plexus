import { z } from "zod";
import type { TurnOutcome } from "./adapter.js";

export const RuntimeErrorKindSchema = z.enum([
  "usage_limit",
  "auth",
  "content_blocked",
  "transient",
  "cancelled",
  "invalid_request",
  "session_not_found",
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
  /** Numeric HTTP error status (400..599) extracted strictly from a structured JSON field (never free-text regex). */
  readonly structuredHttpStatus?: number;
  readonly errorCode?: string;
  readonly errorType?: string;
  readonly errorStatus?: string;
  readonly cleanMessage: string;
  readonly isHardQuota: boolean;
}

function normalizeMachineToken(value: string | undefined): string {
  return value ? value.trim().replace(/[_-]+/g, " ") : "";
}

function normalizeMachineCodeSnake(value: string | undefined): string {
  return value ? value.trim().replace(/-/g, "_") : "";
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

  let structuredHttpStatus: number | undefined;
  let errorType: string | undefined;
  let errorCode: string | undefined;
  let errorStatus: string | undefined;
  let cleanMessage: string | undefined;
  const parsedRoot = tryParseJsonRecord(trimmed);
  const isWholeJson = trimmed.startsWith("{") && trimmed.endsWith("}") && parsedRoot !== undefined;
  let current: unknown = parsedRoot;

  const recordNumericHttpStatus = (val: unknown): void => {
    if (typeof val === "number" && Number.isInteger(val) && val >= 400 && val <= 599) {
      structuredHttpStatus = val;
      if (httpStatus === undefined) httpStatus = val;
    }
  };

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
      recordNumericHttpStatus(rec.code);
    }
    if (typeof rec.status === "string" && rec.status.trim()) {
      errorStatus = rec.status.trim();
      if (!errorCode) errorCode = errorStatus;
    } else {
      recordNumericHttpStatus(rec.status);
    }
    recordNumericHttpStatus(rec.statusCode);
    recordNumericHttpStatus(rec.httpStatus);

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

  // Separate display fallback (`finalCleanMessage`) from trusted error message text (`trustedMessageText`):
  // when the input IS a JSON object, NEVER fall back to raw serialized JSON `trimmed` for error
  // classification regexes so unrelated business properties (e.g. `"insufficient_quota":false` or
  // `"example":"HTTP 402 Payment Required"`) can never trigger `isHardQuota` (G2-R6-02).
  const finalCleanMessage = (cleanMessage || trimmed).trim();
  const trustedMessageText = isWholeJson ? (cleanMessage ?? "").trim() : finalCleanMessage;
  const hasAuthoritative402 =
    explicitHttpStatus === 402 ||
    structuredHttpStatus === 402 ||
    (trustedMessageText.length > 0 &&
      /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*402\b|\b402\s+payment\s+required\b/i.test(
        trustedMessageText,
      ));
  const isHardQuota =
    hasAuthoritative402 ||
    Boolean(errorType && HARD_QUOTA_TYPE_OR_CODE_RE.test(normalizeMachineCodeSnake(errorType))) ||
    Boolean(errorCode && HARD_QUOTA_TYPE_OR_CODE_RE.test(normalizeMachineCodeSnake(errorCode))) ||
    Boolean(errorStatus && HARD_QUOTA_TYPE_OR_CODE_RE.test(normalizeMachineCodeSnake(errorStatus))) ||
    (trustedMessageText.length > 0 && HARD_QUOTA_MESSAGE_RE.test(trustedMessageText)) ||
    (!isWholeJson && HARD_QUOTA_MESSAGE_RE.test(trimmed));

  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(structuredHttpStatus !== undefined ? { structuredHttpStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorType ? { errorType } : {}),
    ...(errorStatus ? { errorStatus } : {}),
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
const PROVIDER_ERROR_TAIL_MAX_CHARS = 480;
const PROVIDER_ERROR_TAIL_MAX_LINES = 3;
const EXPLICIT_ERROR_BANNER_PREFIX_RE =
  /^(?:⚠|⚠️|❌|⛔|🚨|error\s*:|fatal\s*:|http\s+[45]\d\d\s*[:\-])\s*/i;

/**
 * Single authoritative content-moderation / safety-block signatures shared across
 * `classifyRuntimeError()` and `detectProviderErrorBannerInText()` so error classification
 * and turn-level tail banner interception never drift apart.
 */
const CONTENT_BLOCK_MACHINE_CODES_RE =
  /\b(?:censorship_blocked|content_policy_violation|content_filter|content_blocked|safety_block|moderation_blocked|prohibited_content|recitation_blocked|output_blocked|input_blocked)\b|the\s+content\s+you\s+provided(?:\s+or\s+machine\s+outputted)?\s+is\s+blocked|machine\s+outputted\s+is\s+blocked/i;

const CONTENT_BLOCK_UPSTREAM_SENTENCE_RE =
  /the\s+content\s+you\s+provided(?:\s+or\s+machine\s+outputted)?\s+is\s+blocked|machine\s+outputted\s+is\s+blocked/i;

const CONTENT_BLOCK_HUMAN_PHRASES_RE =
  /\b(?:content\s+policy\s+violation|content\s+blocked|content\s+filter|unavailable\s+for\s+legal\s+reasons)\b/i;

const CONTENT_BLOCK_BANNER_LINE_RE =
  /^(?:⚠|⚠️|❌|⛔|🚨|error\s*:|fatal\s*:|warning\s*:|http\s+451\s*[:\-])?\s*(?:censorship_blocked|content_policy_violation|content_filter|content_blocked|safety_block|moderation_blocked|prohibited_content|recitation_blocked|output_blocked|input_blocked|content\s+policy\s+violation|content\s+blocked|content\s+filter|unavailable\s+for\s+legal\s+reasons)(?:[\s:.\-!]|$)/i;

const PROVIDER_ERROR_BANNER_PATTERNS: readonly RegExp[] = [
  // Quota / usage limit banners (e.g. Antigravity "⚠ Individual quota reached. Please upgrade your subscription... Resets in 3h55m12s.")
  /^(?:⚠|⚠️|❌|⛔|error[:\s]|warning[:\s])?\s*(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b/i,
  /\b(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b[\s\S]{0,240}\b(?:upgrade\s+your\s+subscription|increase\s+your\s+limits|resets?\s+in\s+\d+|try\s+again\s+(?:later|in))\b/i,
  /^(?:⚠|⚠️|❌|⛔|error[:\s])?\s*(?:rate\s+limit(?:ed)?|usage\s+limit(?:\s+reached|\s+exceeded)?|too\s+many\s+requests|insufficient[_\s]quota|resource[_\s]exhausted)\b/i,
  /\byou(?:'ve| have)\s+(?:reached|hit|exceeded)\s+(?:your\s+)?(?:usage|rate|message|daily|hourly|weekly|monthly)?\s*(?:limit|quota)\b/i,
  // Content moderation / censorship block banners (context-safe: standalone banner line or unmistakable upstream sentence; never bare JSON property names)
  CONTENT_BLOCK_BANNER_LINE_RE,
  CONTENT_BLOCK_UPSTREAM_SENTENCE_RE,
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
 * Provider-specific evidence required when matching an explicit `⚠`/`Error:`/`HTTP 4xx/5xx:`
 * prefixed banner so generic technical diagnostics (such as `Error: disk capacity below 10%.`)
 * are never misclassified as pausable provider banners.
 */
const PROVIDER_SPECIFIC_PREFIX_EVIDENCE_RE =
  /\b(?:http\s*(?:status\s*)?(?:401|402|403|429|451|500|502|503|504)|status(?:\s+code)?[:=\s]+(?:401|402|403|429|451|500|502|503|504)|quota|rate[\s_-]?limit(?:ed)?|usage[\s_-]?limit|too\s+many\s+requests|insufficient[_\s]quota|resource[_\s]exhausted|exceeded_current_quota_error|unauthorized|forbidden|authentication\s+(?:failed|required|error)|auth_required|invalid\s+api\s+key|re-authenticate|please\s+(?:log\s*in|sign\s*in)|billing\s+(?:hard\s+limit|not\s+active)|service\s+unavailable|bad\s+gateway|gateway\s+timeout|overloaded|temporarily\s+unavailable|model_unavailable|model\s+not\s+found|unknown\s+model\s+key|failed\s+to\s+construct\s+executor|plan\s+model\s+not\s+specified|loadcodeassist|upstream\s+(?:error|timeout|service|provider|overloaded|unavailable)|api\s+error|turn\s+failed|stream\s+closed|transport\s+closed|socket\s+hang\s+up|unexpected\s+eof|connection\s+(?:reset|refused|closed)|econnreset|econnrefused|etimedout)\b/i;

const SESSION_RESUME_UNSUPPORTED_RE =
  /\b(?:session_resume_unsupported|advertises\s+neither\s+session\/resume\s+nor\s+session\/load|does\s+not\s+support\s+(?:session\s+)?resum(?:e|ing))\b/i;

export function isSessionResumeUnsupportedError(raw: unknown): boolean {
  const errObj = raw instanceof Error ? raw : undefined;
  const recordObj =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  if (recordObj?.code === "session_resume_unsupported") return true;
  const rawMessage =
    errObj?.message ??
    (typeof recordObj?.message === "string" ? recordObj.message : typeof raw === "string" ? raw : "");
  return SESSION_RESUME_UNSUPPORTED_RE.test(rawMessage);
}

const SESSION_NOT_FOUND_EXCLUSIONS_RE =
  /\b(?:unknown\s+model\s+key|model\s+not\s+found|model_unavailable|no\s+registered\s+runtime\s+adapter|failed\s+to\s+construct\s+executor|plan\s+model\s+not\s+specified)\b/i;

const SPAWN_BINARY_ENOENT_RE =
  /\bspawn\s+[^\n]*\benoent\b|\benoent\b[^\n]*\b(?:executable|binary|command\s+not\s+found)\b/i;

const SESSION_NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /\b(?:session_not_found|thread_not_found|conversation_not_found)\b/i,
  /\b(?:session|thread|conversation)\b[^.\n]{0,80}\b(?:not\s+found|does\s+not\s+exist|no\s+longer\s+exists?|missing|deleted)\b/i,
  /\b(?:unknown|invalid|missing|non[- ]?existent)\s+(?:session|thread|conversation)(?:\s+id)?\b/i,
  /\bno\s+(?:such\s+)?(?:session|thread|conversation)(?:\s+found)?\b/i,
  /\bcould\s+not\s+find\s+(?:the\s+)?(?:session|thread|conversation)\b/i,
];

const SESSION_FILE_ENOENT_RE =
  /(?:\benoent\b[\s\S]{0,200}\b(?:sessions?|conversations?|threads?|rollout|jsonl|\.db)\b|\b(?:sessions?|conversations?|threads?|rollout)\b[\s\S]{0,200}\benoent\b)/i;

/**
 * Single authoritative predicate identifying permanent missing native session/thread/conversation
 * errors across all Agent Harnesses while strictly excluding model-missing, adapter-missing,
 * and binary-missing (`spawn ... ENOENT`) errors.
 */
export function isSessionNotFoundError(raw: unknown): boolean {
  const errObj = raw instanceof Error ? raw : undefined;
  const recordObj =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  if (recordObj?.kind === "session_not_found") return true;
  if (isSessionResumeUnsupportedError(raw)) return true;
  const rawMessage =
    errObj?.message ??
    (typeof recordObj?.message === "string" ? recordObj.message : typeof raw === "string" ? raw : "");
  const message = rawMessage.trim();
  if (!message) return false;
  const parsed = parseStructuredUpstreamError(message);
  const combined = `${message}\n${parsed.cleanMessage}\n${parsed.errorType ?? ""}\n${parsed.errorCode ?? ""}`;
  if (SESSION_NOT_FOUND_EXCLUSIONS_RE.test(combined)) return false;
  if (SPAWN_BINARY_ENOENT_RE.test(combined)) return false;
  if (SESSION_NOT_FOUND_PATTERNS.some((re) => re.test(combined))) return true;
  return SESSION_FILE_ENOENT_RE.test(combined);
}

const SINGLE_MACHINE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,96}$/;
const STRUCTURED_CANCELLED_TOKEN_RE =
  /^(?:cancelled|canceled|aborted|request_cancelled|request_canceled|user_cancelled|-32800)$/i;
const STRUCTURED_MODEL_UNAVAILABLE_TOKEN_RE =
  /^(?:model_not_found|model_unavailable|unknown_model_key)$/i;
const STRUCTURED_RATE_LIMIT_TOKEN_RE =
  /^(?:rate_limit(?:ed|_exceeded|_error)?|too_many_requests|resource_exhausted|quota(?:_exceeded|_reached|_exhausted)?|usage_limit(?:_reached|_exceeded)?)$/i;
const STRUCTURED_RATE_LIMIT_MESSAGE_RE =
  /\b(?:rate[\s_-]?limit(?:ed)?|too\s+many\s+requests|resource[\s_-]?exhausted|insufficient[\s_-]?quota|individual\s+quota\s+(?:reached|exceeded|exhausted)|quota\s+(?:reached|exceeded|exhausted)|usage[\s_-]?limit(?:\s+reached|\s+exceeded)?)\b/i;
const STRUCTURED_AUTH_TOKEN_RE =
  /^(?:unauthorized|forbidden|unauthenticated|permission_denied|authentication_(?:error|failed|required)|auth_required|invalid_api_key|invalid_auth|expired_api_key|api_key_invalid)$/i;
const STRUCTURED_AUTH_MESSAGE_RE =
  /\b(?:unauthorized|forbidden|unauthenticated|authentication\s+(?:failed|required|error)|auth_required|invalid[\s_-]+api[\s_-]+key|re-authenticate|please\s+(?:log\s*in|sign\s*in))\b/i;
const STRUCTURED_TRANSIENT_TOKEN_RE =
  /^(?:overloaded(?:_error)?|service_unavailable|bad_gateway|gateway_timeout|deadline_exceeded|internal_server_error|temporarily_unavailable|api_error|upstream_(?:error|timeout|unavailable|overloaded))$/i;
const STRUCTURED_TRANSIENT_MESSAGE_RE =
  /\b(?:service\s+unavailable|bad\s+gateway|gateway\s+timeout|overloaded|temporarily\s+unavailable|upstream\s+(?:error|timeout|service|provider|overloaded|unavailable)|failed\s+to\s+construct\s+executor|loadcodeassist|stream\s+closed|transport\s+closed|socket\s+hang\s+up|unexpected\s+eof|connection\s+(?:reset|refused|closed)|econnreset|econnrefused|etimedout)\b/i;

const EXPLICIT_HTTP_STATUS_IN_ERROR_MESSAGE_RE =
  /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*(401|402|403|429|451|500|502|503|504)\b|\b(402)\s+payment\s+required\b|\b(429)\s+too\s+many\s+requests\b|\b(401)\s+unauthorized\b|\b(403)\s+forbidden\b|\b(451)\s+unavailable\s+for\s+legal\s+reasons\b|\b(502)\s+bad\s+gateway\b|\b(503)\s+service\s+unavailable\b|\b(504)\s+gateway\s+timeout\b/i;

function extractExplicitHttpStatusFromErrorMessage(text: string): number | undefined {
  const m = EXPLICIT_HTTP_STATUS_IN_ERROR_MESSAGE_RE.exec(text);
  if (!m) return undefined;
  for (let i = 1; i < m.length; i += 1) {
    if (m[i]) return Number(m[i]);
  }
  return undefined;
}

function isKnownProviderMachineToken(token: string): boolean {
  const snake = normalizeMachineCodeSnake(token).toLowerCase();
  const spaced = normalizeMachineToken(token).toLowerCase();
  if (!snake) return false;
  return (
    HARD_QUOTA_TYPE_OR_CODE_RE.test(snake) ||
    CONTENT_BLOCK_MACHINE_CODES_RE.test(snake) ||
    CONTENT_BLOCK_HUMAN_PHRASES_RE.test(spaced) ||
    STRUCTURED_MODEL_UNAVAILABLE_TOKEN_RE.test(snake) ||
    STRUCTURED_RATE_LIMIT_TOKEN_RE.test(snake) ||
    STRUCTURED_AUTH_TOKEN_RE.test(snake) ||
    STRUCTURED_TRANSIENT_TOKEN_RE.test(snake) ||
    snake === "unavailable"
  );
}

/**
 * Single-pass authoritative structured upstream JSON error classifier shared across whole-text
 * banners, multi-line tail banners, and `classifyRuntimeError()`.
 *
 * Inspects strictly trusted error envelopes (explicit `error` field, `ok: false`, error-typed
 * flat envelopes such as `type: "error"`, or flat envelopes carrying a recognized upstream error
 * machine token)—NEVER scanning unrelated business objects like `{"type":"report","insufficient_quota":false}`,
 * sibling JSON keys like `"cancelled":false`, or bare prose numbers like `"below 402 MB"`—and maps
 * structured HTTP statuses, explicit HTTP error messages, and normalized machine tokens directly into
 * a `RuntimeError` in one pass (G2-R4-01 / G2-R5-01 / G2-R5-02 / G2-R6-01 / G2-R6-02).
 */
function classifyStructuredUpstreamErrorJson(trimmed: string): RuntimeError | undefined {
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const rec = obj as Record<string, unknown>;
  const hasExplicitErrorField =
    rec.error !== undefined &&
    rec.error !== null &&
    rec.error !== false &&
    (typeof rec.error === "object" || (typeof rec.error === "string" && rec.error.trim().length > 0));
  const rawCode =
    typeof rec.code === "string"
      ? rec.code.trim()
      : typeof rec.code === "number" && Number.isInteger(rec.code) && rec.code >= 400 && rec.code <= 599
        ? String(rec.code)
        : "";
  const rawType = typeof rec.type === "string" ? rec.type.trim() : "";
  const rawStatus = typeof rec.status === "string" ? rec.status.trim() : "";

  const hasTrustedFlatFailure =
    rec.ok !== true &&
    (rec.ok === false ||
      /(?:^|[_-])error$/i.test(rawType) ||
      /^(?:error|failed)$/i.test(rawStatus) ||
      isKnownProviderMachineToken(rawCode) ||
      isKnownProviderMachineToken(rawType) ||
      isKnownProviderMachineToken(rawStatus));

  const isTrustedErrorEnvelope = hasExplicitErrorField || hasTrustedFlatFailure;

  if (!isTrustedErrorEnvelope) {
    return undefined;
  }

  // Parse strictly the error payload itself when `rec.error` is present so unrelated sibling
  // JSON properties (e.g. `"cancelled":false`, `"note":"..."`) never pollute structured fields.
  const errorSliceSource = hasExplicitErrorField
    ? typeof rec.error === "string"
      ? rec.error.trim()
      : JSON.stringify(rec.error)
    : trimmed;
  const parsed = parseStructuredUpstreamError(errorSliceSource);

  const readNumericHttp = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isInteger(val) && val >= 400 && val <= 599 ? val : undefined;

  const allowOuterCodeFallback =
    rec.ok !== true && (hasTrustedFlatFailure || typeof rec.error === "string" || !hasExplicitErrorField);

  const structuredHttpStatus =
    parsed.structuredHttpStatus ??
    readNumericHttp(rec.statusCode) ??
    readNumericHttp(rec.httpStatus) ??
    readNumericHttp(rec.status) ??
    (allowOuterCodeFallback ? readNumericHttp(rec.code) : undefined);

  const machineTokens: string[] = [];
  const pushToken = (val: unknown): void => {
    if (typeof val === "string") {
      const s = val.trim();
      if (s) machineTokens.push(s);
    } else if (typeof val === "number" && Number.isFinite(val)) {
      machineTokens.push(String(val));
    }
  };

  pushToken(parsed.errorCode);
  pushToken(parsed.errorType);
  pushToken(parsed.errorStatus);

  const errorMessages: string[] = [];
  const pushMessage = (val: unknown): void => {
    if (typeof val !== "string") return;
    const s = val.trim();
    if (s) errorMessages.push(s);
  };

  if (parsed.cleanMessage && parsed.cleanMessage !== errorSliceSource) {
    pushMessage(parsed.cleanMessage);
  }

  if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
    const inner = rec.error as Record<string, unknown>;
    pushToken(inner.code);
    pushToken(inner.type);
    pushToken(inner.error_type);
    pushToken(inner.status);
    pushMessage(inner.message);
    pushMessage(inner.detail);
    if (errorMessages.length === 0) {
      pushMessage(rec.message);
      pushMessage(rec.detail);
    }
    if (hasTrustedFlatFailure) {
      pushToken(rawCode);
      pushToken(rawType);
      pushToken(rawStatus);
    }
  } else if (typeof rec.error === "string" && rec.error.trim()) {
    const errStr = rec.error.trim();
    if (SINGLE_MACHINE_TOKEN_RE.test(errStr)) {
      pushToken(errStr);
    }
    if (!errStr.startsWith("{")) {
      pushMessage(errStr);
    }
    if (allowOuterCodeFallback) {
      pushToken(rawCode);
      pushToken(rawType);
      pushToken(rawStatus);
    }
  } else {
    pushToken(rawCode);
    pushToken(rawType);
    pushToken(rawStatus);
    pushMessage(rec.message);
    pushMessage(rec.detail);
  }

  const snakeTokens = machineTokens.map((t) => normalizeMachineCodeSnake(t).toLowerCase());
  const spacedTokens = machineTokens.map((t) => normalizeMachineToken(t).toLowerCase());
  const messageText = errorMessages.join("\n");
  const trustedHttpStatus =
    structuredHttpStatus ??
    (messageText.length > 0 ? extractExplicitHttpStatusFromErrorMessage(messageText) : undefined);

  // Priority 0: Explicit structured cancellation token -> not a pausable provider error.
  if (snakeTokens.some((t) => STRUCTURED_CANCELLED_TOKEN_RE.test(t))) {
    return undefined;
  }

  const effectiveCode = parsed.errorCode ?? (allowOuterCodeFallback && rawCode ? rawCode : undefined);
  const effectiveType = parsed.errorType ?? (allowOuterCodeFallback && rawType ? rawType : undefined);
  const displayMessage =
    (errorMessages[0] ||
      [effectiveCode, parsed.errorStatus, effectiveType].filter(Boolean).join(": ") ||
      trimmed
    ).slice(0, 4_096);
  const retryAfterMs = extractRetryAfterMs(messageText) ?? extractRetryAfterMs(displayMessage);
  const structuredMeta = {
    ...(effectiveCode ? { code: effectiveCode } : {}),
    ...(effectiveType ? { errorType: effectiveType } : {}),
    ...(displayMessage !== trimmed ? { cleanMessage: displayMessage } : {}),
  };

  // Priority 1: Non-retryable hard quota / billing exhaustion (authoritative numeric 402,
  // explicit HTTP 402 error message, explicit hard-quota machine tokens, or quota messages).
  const isHardQuota =
    trustedHttpStatus === 402 ||
    parsed.isHardQuota ||
    snakeTokens.some((t) => HARD_QUOTA_TYPE_OR_CODE_RE.test(t)) ||
    (messageText.length > 0 && HARD_QUOTA_MESSAGE_RE.test(messageText));
  if (isHardQuota) {
    return {
      kind: "usage_limit",
      message: displayMessage,
      retryable: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  // Priority 2: Content moderation / safety block.
  const isContentBlocked =
    trustedHttpStatus === 451 ||
    snakeTokens.some((t) => CONTENT_BLOCK_MACHINE_CODES_RE.test(t)) ||
    spacedTokens.some((t) => CONTENT_BLOCK_HUMAN_PHRASES_RE.test(t)) ||
    (messageText.length > 0 &&
      (CONTENT_BLOCK_MACHINE_CODES_RE.test(messageText) ||
        CONTENT_BLOCK_HUMAN_PHRASES_RE.test(messageText)));
  if (isContentBlocked) {
    return {
      kind: "content_blocked",
      message: displayMessage,
      retryable: false,
      ...structuredMeta,
    };
  }

  // Priority 3: Model unavailable / unknown model key.
  const isModelUnavailable =
    snakeTokens.some((t) => STRUCTURED_MODEL_UNAVAILABLE_TOKEN_RE.test(t)) ||
    (messageText.length > 0 &&
      /\b(?:unknown\s+model\s+key|model\s+not\s+found|model_not_found|model_unavailable)\b/i.test(
        messageText,
      ));
  if (isModelUnavailable) {
    return {
      kind: "unavailable",
      message: displayMessage,
      retryable: false,
      ...structuredMeta,
    };
  }

  // Priority 4: Retryable rate limit / resource exhausted / HTTP 429.
  const isRateLimited =
    trustedHttpStatus === 429 ||
    snakeTokens.some((t) => STRUCTURED_RATE_LIMIT_TOKEN_RE.test(t)) ||
    (messageText.length > 0 && STRUCTURED_RATE_LIMIT_MESSAGE_RE.test(messageText));
  if (isRateLimited) {
    return {
      kind: "usage_limit",
      message: displayMessage,
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  // Priority 5: Authentication / authorization / permission denied.
  const isAuthError =
    trustedHttpStatus === 401 ||
    trustedHttpStatus === 403 ||
    snakeTokens.some((t) => STRUCTURED_AUTH_TOKEN_RE.test(t)) ||
    (messageText.length > 0 && STRUCTURED_AUTH_MESSAGE_RE.test(messageText));
  if (isAuthError) {
    return {
      kind: "auth",
      message: displayMessage,
      retryable: false,
      ...structuredMeta,
    };
  }

  // Priority 6: Transient upstream / gateway / overload / 5xx errors.
  const isTransientError =
    (trustedHttpStatus !== undefined && trustedHttpStatus >= 500 && trustedHttpStatus <= 504) ||
    snakeTokens.some((t) => STRUCTURED_TRANSIENT_TOKEN_RE.test(t)) ||
    (messageText.length > 0 && STRUCTURED_TRANSIENT_MESSAGE_RE.test(messageText));
  if (isTransientError) {
    return {
      kind: "transient",
      message: displayMessage,
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  // Priority 7: gRPC/service `UNAVAILABLE` token.
  if (snakeTokens.some((t) => t === "unavailable")) {
    return {
      kind: "unavailable",
      message: displayMessage,
      retryable: false,
      ...structuredMeta,
    };
  }

  return undefined;
}

function isPlainJsonObject(trimmed: string): boolean {
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function classifyProviderBannerCandidate(
  candidate: string,
  opts: { allowShortAuthFallback: boolean; maxPrefixChars: number },
): RuntimeError | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;

  // Normal structured business JSON outputs (e.g. `{"content_blocked":false,"answer":"ok"}`)
  // MUST NOT false-positive as provider error banners unless they are genuine upstream error envelopes.
  if (isPlainJsonObject(trimmed)) {
    return classifyStructuredUpstreamErrorJson(trimmed);
  }

  const parsed = parseStructuredUpstreamError(trimmed);
  const hasProviderPattern = PROVIDER_ERROR_BANNER_PATTERNS.some((re) => re.test(trimmed));
  const hasShortAuthOrBilling =
    opts.allowShortAuthFallback &&
    trimmed.length <= 320 &&
    SHORT_AUTH_OR_BILLING_BANNER_RE.test(trimmed);
  const hasExplicitBannerPrefix =
    trimmed.length <= opts.maxPrefixChars && EXPLICIT_ERROR_BANNER_PREFIX_RE.test(trimmed);
  const hasProviderSpecificPrefixEvidence =
    hasExplicitBannerPrefix &&
    (PROVIDER_SPECIFIC_PREFIX_EVIDENCE_RE.test(trimmed) ||
      CONTENT_BLOCK_MACHINE_CODES_RE.test(trimmed) ||
      CONTENT_BLOCK_HUMAN_PHRASES_RE.test(trimmed) ||
      parsed.isHardQuota ||
      Boolean(parsed.errorType));

  if (!hasProviderPattern && !hasShortAuthOrBilling && !hasProviderSpecificPrefixEvidence) {
    return undefined;
  }
  const classified = classifyRuntimeError(trimmed);
  return isPausableProviderErrorKind(classified.kind) ? classified : undefined;
}

const STRUCTURED_ERROR_JSON_MAX_CHARS = 65_536;

/**
 * Extracts raw text strictly after the final closed Markdown triple-backtick code fence.
 * Returns `undefined` if the text ends inside an unclosed triple-backtick code fence.
 */
function extractUnfencedTrailingText(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let lastFenceLineIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i]!)) {
      inFence = !inFence;
      lastFenceLineIdx = i;
    }
  }
  if (inFence) return undefined;
  return (lastFenceLineIdx >= 0 ? lines.slice(lastFenceLineIdx + 1) : lines).join("\n");
}

/**
 * Extracts non-empty trimmed lines strictly after the final closed Markdown code fence.
 * Returns `undefined` if the text ends inside an unclosed triple-backtick code fence.
 */
function extractUnfencedTrailingLines(text: string): string[] | undefined {
  const unfenced = extractUnfencedTrailingText(text);
  if (unfenced === undefined) return undefined;
  return unfenced
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Returns `true` iff `source[idx]` is a `"` preceded by an even number of consecutive
 * backslashes (so it is a genuine JSON string delimiter rather than an escaped `\"`).
 */
function isUnescapedJsonQuote(source: string, idx: number): boolean {
  if (source[idx] !== '"') return false;
  let backslashes = 0;
  for (let j = idx - 1; j >= 0 && source[j] === "\\"; j -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

/**
 * Extracts a complete standalone JSON object (single-line or arbitrarily pretty-printed multi-line
 * with any number of nested objects) located at the very end of the unfenced trailing text,
 * bounded strictly by `STRUCTURED_ERROR_JSON_MAX_CHARS` (64 KiB).
 *
 * Uses a single O(N) reverse balanced-brace pass from the final `"}"` (respecting JSON string
 * boundaries via backslash parity) so nested inner objects (e.g., 128+ items in `error.details[]`)
 * never exhaust any candidate cap, and verifies that the matched outermost `"{"` starts cleanly
 * on its own line so inline prose examples like `See {"error":...}` never false-positive
 * (G3-01 / G3-R2-01).
 */
function extractTrailingStandaloneJsonObject(text: string): string | undefined {
  const unfenced = extractUnfencedTrailingText(text);
  if (unfenced === undefined) return undefined;
  const suffix = unfenced.trimEnd();
  if (!suffix.endsWith("}")) return undefined;

  const windowStart = Math.max(0, suffix.length - STRUCTURED_ERROR_JSON_MAX_CHARS);
  const windowText = windowStart > 0 ? suffix.slice(windowStart) : suffix;

  let depth = 0;
  let inString = false;
  let matchedStart = -1;

  for (let i = windowText.length - 1; i >= 0; i -= 1) {
    const ch = windowText[i]!;
    if (ch === '"' && isUnescapedJsonQuote(windowText, i)) {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "}") {
      depth += 1;
    } else if (ch === "{") {
      depth -= 1;
      if (depth === 0) {
        matchedStart = i;
        break;
      }
      if (depth < 0) return undefined;
    }
  }

  if (matchedStart < 0 || inString || depth !== 0) return undefined;

  // Verify `matchedStart` is the first non-whitespace token on a non-truncated standalone line.
  const prevNl = windowText.lastIndexOf("\n", matchedStart - 1);
  const lineStart = prevNl + 1;
  if (
    lineStart === 0 &&
    windowStart > 0 &&
    suffix[windowStart - 1] !== "\n" &&
    suffix[windowStart - 1] !== "\r"
  ) {
    return undefined;
  }
  for (let j = lineStart; j < matchedStart; j += 1) {
    const ws = windowText[j]!;
    if (ws !== " " && ws !== "\t") return undefined;
  }

  return windowText.slice(matchedStart).trim();
}

/**
 * Detects plain-text provider error banners and structured upstream JSON error envelopes emitted
 * by ACP/harness adapters as a `"completed"` turn across three strictly separated paths:
 * 1. Complete standalone structured upstream JSON error envelopes (whole-text or unfenced
 *    standalone trailing JSON objects up to 64 KiB, independent of short-text line limits).
 * 2. Short whole-text unstructured error banners (`<= 800` chars, `<= 6` non-empty lines, no fences).
 * 3. Arbitrary-length unfenced trailing error banners (last 1–3 lines, `<= 480` chars).
 * Strictly ignores fenced code blocks and normal business JSON/diagnostics.
 */
export function detectProviderErrorBannerInText(text: string | undefined): RuntimeError | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  // 1. Whole-text structured JSON error envelope path (independent of short-text line/char caps,
  //    bounded by STRUCTURED_ERROR_JSON_MAX_CHARS) (G3-01).
  if (
    trimmed.startsWith("{") &&
    trimmed.endsWith("}") &&
    trimmed.length <= STRUCTURED_ERROR_JSON_MAX_CHARS
  ) {
    const wholeJsonMatch = classifyStructuredUpstreamErrorJson(trimmed);
    if (wholeJsonMatch) return wholeJsonMatch;
  }

  // 2. Short whole-text unstructured banner path (no code fences, <= 800 chars, <= 6 non-empty lines).
  if (trimmed.length <= PROVIDER_ERROR_BANNER_MAX_CHARS && !trimmed.includes("```")) {
    const nonEmptyLines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (nonEmptyLines.length > 0 && nonEmptyLines.length <= PROVIDER_ERROR_BANNER_MAX_LINES) {
      const wholeMatch = classifyProviderBannerCandidate(trimmed, {
        allowShortAuthFallback: true,
        maxPrefixChars: 480,
      });
      if (wholeMatch) return wholeMatch;
    }
  }

  // 3. Unfenced standalone trailing structured JSON error envelope path (any line count, up to 64 KiB) (G3-01).
  const trailingJson = extractTrailingStandaloneJsonObject(trimmed);
  if (trailingJson && trailingJson !== trimmed) {
    const trailingJsonMatch = classifyStructuredUpstreamErrorJson(trailingJson);
    if (trailingJsonMatch) return trailingJsonMatch;
  }

  // 4. Arbitrary-length multi-turn tail unstructured banner path: inspect last 1..3 non-empty unfenced lines.
  const tailLines = extractUnfencedTrailingLines(trimmed);
  if (!tailLines || tailLines.length === 0) return undefined;

  const maxSlice = Math.min(PROVIDER_ERROR_TAIL_MAX_LINES, tailLines.length);
  for (let count = 1; count <= maxSlice; count += 1) {
    const slice = tailLines.slice(tailLines.length - count);
    const firstLine = slice[0]!;
    const lastLine = slice[slice.length - 1]!;
    const candidate = slice.join("\n").trim();
    if (!candidate || candidate.length > PROVIDER_ERROR_TAIL_MAX_CHARS) continue;
    if (count > 1) {
      if (firstLine.startsWith("{") && lastLine.endsWith("}")) {
        const jsonMatch = classifyStructuredUpstreamErrorJson(candidate);
        if (jsonMatch) return jsonMatch;
      }
      const startsLikeBanner =
        EXPLICIT_ERROR_BANNER_PREFIX_RE.test(firstLine) ||
        PROVIDER_ERROR_BANNER_PATTERNS.some((re) => re.test(firstLine)) ||
        /\b(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b/i.test(firstLine) ||
        /\bfailed\s+to\s+construct\s+executor\b/i.test(firstLine);
      if (!startsLikeBanner) continue;
    }
    const match = classifyProviderBannerCandidate(candidate, {
      allowShortAuthFallback: false,
      maxPrefixChars: PROVIDER_ERROR_TAIL_MAX_CHARS,
    });
    if (match) return match;
  }

  return undefined;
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
  const normalizedCodeTokens = [
    parsed.errorType,
    normalizeMachineCodeSnake(parsed.errorType),
    normalizeMachineToken(parsed.errorType),
    parsed.errorCode,
    normalizeMachineCodeSnake(parsed.errorCode),
    normalizeMachineToken(parsed.errorCode),
    parsed.errorStatus,
    normalizeMachineCodeSnake(parsed.errorStatus),
    normalizeMachineToken(parsed.errorStatus),
  ]
    .filter(Boolean)
    .join("\n");
  const lower = `${message}\n${parsed.cleanMessage}\n${normalizedCodeTokens}`.toLowerCase();
  const structuredStatusLower = normalizeMachineCodeSnake(parsed.errorStatus).toLowerCase();

  // Real user cancellation / AbortError always retains highest priority.
  if (aborted || explicitCode === "-32800" || errObj?.name === "AbortError") {
    return { kind: "cancelled", message, retryable: false, ...structuredMeta };
  }

  // Single-source classification for structured JSON upstream error envelopes so
  // `classifyRuntimeError()` and `detectProviderErrorBannerInText()` share identical semantics
  // and sibling keys like `"cancelled":false` can never override a genuine structured error.
  if (isPlainJsonObject(message)) {
    const structuredJsonErr = classifyStructuredUpstreamErrorJson(message);
    if (structuredJsonErr) {
      return structuredJsonErr;
    }
  }

  if (
    code === "-32800" ||
    lower.includes("aborted") ||
    lower.includes("cancelled") ||
    lower.includes("canceled")
  ) {
    return { kind: "cancelled", message, retryable: false, ...structuredMeta };
  }

  if (parsed.isHardQuota) {
    const retryAfterMs = extractRetryAfterMs(parsed.cleanMessage) ?? extractRetryAfterMs(message);
    return {
      kind: "usage_limit",
      message: parsed.cleanMessage || message,
      retryable: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  if (
    code === "451" ||
    parsed.structuredHttpStatus === 451 ||
    /(?:status|http|code|failed|error)[:=\s]+451\b/i.test(message) ||
    CONTENT_BLOCK_MACHINE_CODES_RE.test(lower) ||
    CONTENT_BLOCK_HUMAN_PHRASES_RE.test(lower)
  ) {
    return { kind: "content_blocked", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  if (
    lower.includes("unknown model key") ||
    lower.includes("model not found") ||
    lower.includes("model_not_found") ||
    lower.includes("model_unavailable")
  ) {
    return { kind: "unavailable", message: parsed.cleanMessage || message, retryable: false, ...structuredMeta };
  }

  if (isSessionNotFoundError(raw)) {
    return {
      kind: "session_not_found",
      message: parsed.cleanMessage || message,
      retryable: false,
      ...structuredMeta,
    };
  }

  if (
    parsed.structuredHttpStatus === 429 ||
    structuredStatusLower === "resource_exhausted" ||
    lower.includes("429") ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("quota") ||
    lower.includes("usage_limit") ||
    lower.includes("usage limit") ||
    lower.includes("resource_exhausted") ||
    lower.includes("too many requests") ||
    lower.includes("too_many_requests") ||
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
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...structuredMeta,
    };
  }

  if (
    parsed.structuredHttpStatus === 401 ||
    parsed.structuredHttpStatus === 403 ||
    structuredStatusLower === "unauthenticated" ||
    structuredStatusLower === "permission_denied" ||
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("invalid api key") ||
    lower.includes("invalid_api_key") ||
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
    (parsed.structuredHttpStatus !== undefined &&
      parsed.structuredHttpStatus >= 500 &&
      parsed.structuredHttpStatus <= 504) ||
    structuredStatusLower === "deadline_exceeded" ||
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
    lower.includes("bad_gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("service_unavailable") ||
    lower.includes("gateway timeout") ||
    lower.includes("gateway_timeout") ||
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
 * Single authoritative TurnOutcome normalizer shared by all runtime adapters, adapter proxy,
 * HostPull persistence, workflow driver, session routes, bridge, and group consumers:
 * 1. For `status === "completed"`, unconditionally inspects `outcome.text` via
 *    `detectProviderErrorBannerInText()` (regardless of `toolCallCount` or `structuredResult`)
 *    and converts hits into failed provider outcomes with `structuredResult` cleared.
 * 2. For `status === "failed"`, guarantees valid `{ errorClass, runtimeError }` fields by
 *    resolving from structured `runtimeError` -> non-empty `error` -> non-empty `text`,
 *    upgrading generic `"fatal"` when a specific kind (such as `session_not_found`, `auth`,
 *    `usage_limit`, `content_blocked`, `transient`, `unavailable`, `cancelled`) is detected,
 *    and stripping any stray top-level `kind` property emitted by legacy adapters.
 */
export function normalizeTurnOutcome(outcome: TurnOutcome): TurnOutcome {
  const rawRecord = outcome as TurnOutcome & { kind?: unknown };
  const stripStrayKind = (value: TurnOutcome): TurnOutcome => {
    if (!("kind" in (value as unknown as Record<string, unknown>))) return value;
    const { kind: _dropped, ...rest } = value as TurnOutcome & { kind?: unknown };
    return rest;
  };

  if (outcome.status === "completed") {
    const bannerErr = detectProviderErrorBannerInText(outcome.text);
    if (bannerErr) {
      const { structuredResult: _droppedStructured, ...rest } = stripStrayKind(outcome);
      return {
        ...rest,
        status: "failed",
        error: bannerErr.message.slice(0, 4_096),
        errorClass: bannerErr.kind,
        runtimeError: bannerErr,
      };
    }
    return stripStrayKind(outcome);
  }

  if (outcome.status === "failed") {
    const cleanBase = stripStrayKind(outcome);
    const existingRuntimeErr = cleanBase.runtimeError;
    const existingErrText = typeof cleanBase.error === "string" ? cleanBase.error.trim() : "";
    const existingBodyText = typeof cleanBase.text === "string" ? cleanBase.text.trim() : "";

    let resolvedErr: RuntimeError | undefined =
      existingRuntimeErr && existingRuntimeErr.kind !== "fatal" ? existingRuntimeErr : undefined;
    if (!resolvedErr && existingErrText) {
      const classifiedFromErr = classifyRuntimeError(existingErrText);
      if (classifiedFromErr.kind !== "fatal") {
        resolvedErr = classifiedFromErr;
      }
    }
    if (!resolvedErr && existingBodyText) {
      const classifiedFromBody = classifyRuntimeError(existingBodyText);
      if (classifiedFromBody.kind !== "fatal") {
        resolvedErr = classifiedFromBody;
      }
    }
    if (!resolvedErr) {
      resolvedErr =
        existingRuntimeErr ??
        classifyRuntimeError(existingErrText || existingBodyText || "Turn failed");
    }

    const effectiveKind =
      cleanBase.errorClass && cleanBase.errorClass !== "fatal"
        ? cleanBase.errorClass
        : resolvedErr.kind;
    const finalRuntimeError: RuntimeError =
      resolvedErr.kind === effectiveKind
        ? resolvedErr
        : { ...resolvedErr, kind: effectiveKind };
    const { structuredResult: _droppedStructured, ...rest } = cleanBase;
    return {
      ...rest,
      error: (existingErrText || finalRuntimeError.message).slice(0, 4_096),
      errorClass: effectiveKind,
      runtimeError: finalRuntimeError,
    };
  }

  return stripStrayKind(outcome);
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
