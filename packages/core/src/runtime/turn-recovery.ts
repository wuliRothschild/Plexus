import { classifyRuntimeError, type RuntimeErrorKind } from "@plexus/protocol";

export type IncompleteTurnReason =
  | "empty_after_work"
  | "malformed_tool_markup"
  | "truncated_fragment";

export interface IncompleteTurnDetection {
  readonly incomplete: boolean;
  readonly reason?: IncompleteTurnReason;
  readonly continuationPrompt?: string;
}

const DSML_LEAK_RE = /｜\s*DSML\s*｜|<\/?\|DSML\|/i;
const LONE_PSEUDO_TOOL_STUB_RE =
  /^\s*<(?:write_file_here|edit_file_here|apply_patch|tool_call|function_calls?|invoke|parameter)\b[^>]*\/?>\s*$/i;
const LEAKED_PATCH_TAIL_RE = /\*\*\*\s*End Patch\b/i;
const MALFORMED_OPEN_TAG_FRAGMENT_RE =
  /^\s*<\s*[A-Za-z_][A-Za-z0-9_ -]{0,40}\?[^\n]{0,120}(?:\n\s*<\/?[^>]+>\s*)*$/s;

export const EMPTY_RESULT_CONTINUATION_PROMPT =
  "Your previous step ended after reasoning or tool execution without producing a final visible response. Deliver your complete final answer and findings now based on the work already completed, without repeating finished tool calls.";

export const MALFORMED_TOOL_MARKUP_CONTINUATION_PROMPT =
  "Your previous response terminated prematurely with malformed tool/patch markup instead of a clean final response. Verify whether any intended file edits were completed (use clean write/edit tools if needed, avoiding broken patch markup), then deliver your complete final answer clearly.";

export const TRUNCATED_FRAGMENT_CONTINUATION_PROMPT =
  "Your previous response stopped mid-output after running tools. Finish any remaining verification and deliver your complete final answer clearly without repeating already-finished steps.";

export const TRANSIENT_RECOVERY_CONTINUATION_PROMPT =
  "Your previous turn was interrupted by a transient connection or transport error. Resume cleanly from your current workspace and conversation state without repeating already-completed work, and deliver your complete final response.";

/**
 * Detects turns that technically settled as `"completed"` yet failed to emit a usable final answer:
 * 1) Empty visible text after performing tool calls or reasoning;
 * 2) Leaked DSML / patch / pseudo-tool markup fragments (e.g. `</｜DSML｜ parameter>`, `<write_file_here>`, `*** End Patch`);
 * 3) Tiny truncated markup stubs following multi-tool or deep-reasoning turns.
 *
 * Intentionally conservative so legitimate concise replies (e.g. `"OK"`, `"Done."`, `"ZETA-9182"`) never false-positive.
 */
export function detectIncompleteOrDegenerateTurnOutput(opts: {
  text: string;
  toolCallCount?: number;
  reasoningLength?: number;
}): IncompleteTurnDetection {
  const trimmed = opts.text.trim();
  const toolCalls = Math.max(0, opts.toolCallCount ?? 0);
  const reasoningLen = Math.max(0, opts.reasoningLength ?? 0);

  if (trimmed.length === 0) {
    if (toolCalls > 0 || reasoningLen > 0) {
      return {
        incomplete: true,
        reason: "empty_after_work",
        continuationPrompt: EMPTY_RESULT_CONTINUATION_PROMPT,
      };
    }
    return { incomplete: false };
  }

  // Raw DSML tool-call markup or lone pseudo-tool placeholder leaked into visible output.
  if (
    (trimmed.length <= 600 && DSML_LEAK_RE.test(trimmed)) ||
    LONE_PSEUDO_TOOL_STUB_RE.test(trimmed) ||
    (trimmed.length <= 320 && LEAKED_PATCH_TAIL_RE.test(trimmed) && (toolCalls > 0 || reasoningLen > 0)) ||
    (trimmed.length <= 240 && MALFORMED_OPEN_TAG_FRAGMENT_RE.test(trimmed))
  ) {
    return {
      incomplete: true,
      reason: "malformed_tool_markup",
      continuationPrompt: MALFORMED_TOOL_MARKUP_CONTINUATION_PROMPT,
    };
  }

  // Tiny broken markup stub after substantial tool/reasoning work.
  if (
    (toolCalls >= 3 || reasoningLen >= 250) &&
    trimmed.length < 48 &&
    /^(?:<|\*\*\*|```|\[tool\b)/i.test(trimmed)
  ) {
    return {
      incomplete: true,
      reason: "truncated_fragment",
      continuationPrompt: TRUNCATED_FRAGMENT_CONTINUATION_PROMPT,
    };
  }

  return { incomplete: false };
}

/**
 * Returns true when a failed turn error represents a recoverable transient network/transport
 * or subprocess crash (`ECONNRESET`, `ETIMEDOUT`, `socket hang up`, `502`/`503`/`504`, ACP exit)
 * where resuming the existing native session cleanly recovers in-flight progress.
 */
export function isTransientRecoverableTurnError(
  errorText?: string,
  errorClass?: RuntimeErrorKind,
): boolean {
  if (
    errorClass === "cancelled" ||
    errorClass === "auth" ||
    errorClass === "content_blocked" ||
    errorClass === "invalid_request" ||
    errorClass === "usage_limit" ||
    errorClass === "session_not_found" ||
    errorClass === "unavailable"
  ) {
    return false;
  }
  if (errorClass === "transient") return true;
  if (!errorText?.trim()) return false;
  const classified = classifyRuntimeError(errorText);
  return classified.kind === "transient";
}

/**
 * Single source of truth determining when retrying an error requires rebuilding a fresh runtime
 * subprocess (re-syncing isolated credentials and dropping any poisoned in-memory OAuth/transport state).
 */
export function requiresFreshRuntimeProcessAfterError(kind?: RuntimeErrorKind): boolean {
  return (
    kind === "usage_limit" ||
    kind === "auth" ||
    kind === "transient" ||
    kind === "unavailable"
  );
}

/**
 * Single source of truth determining when a turn error indicates stale/exhausted in-process credentials
 * requiring immediate subprocess teardown strictly BEFORE returning/throwing from the runtime adapter.
 */
export function requiresImmediateProcessTeardownAfterError(kind?: RuntimeErrorKind): boolean {
  return kind === "usage_limit" || kind === "auth";
}
