import type { TurnOutcome } from "@plexus/protocol";

export interface NormalizedTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens: number;
}

export interface NormalizeTokenUsageOptions {
  /**
   * Set to `true` when `inputTokens` / `prompt_tokens` already includes cached input
   * tokens (OpenAI Chat, OpenAI Responses, Gemini, and ZCode v4 `ModelUsage`), so
   * `totalTokens` fallback does not double-count cache reads/writes.
   */
  cacheIncludedInInput?: boolean;
}

function readNonNegativeInt(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.round(val);
    }
  }
  return undefined;
}

function readNestedNonNegativeInt(
  obj: Record<string, unknown>,
  parents: readonly string[],
  keys: readonly string[],
): number | undefined {
  for (const parentKey of parents) {
    const nested = obj[parentKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const hit = readNonNegativeInt(nested as Record<string, unknown>, keys);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/**
 * Normalizes heterogeneous LLM / ACP / ZCode usage payloads into canonical integer
 * token counters, preserving disjoint cache/thought breakdowns without double-counting.
 */
export function normalizeTokenUsage(
  raw: unknown,
  opts: NormalizeTokenUsageOptions = {},
): NormalizedTokenUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const u = raw as Record<string, unknown>;

  const input = readNonNegativeInt(u, [
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens",
    "promptTokenCount",
    "input",
  ]);
  const output = readNonNegativeInt(u, [
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
    "candidatesTokenCount",
    "output",
  ]);
  const rawTotal = readNonNegativeInt(u, [
    "totalTokens",
    "total_tokens",
    "totalTokenCount",
    "total",
  ]);
  const cachedRead =
    readNonNegativeInt(u, [
      "cachedReadTokens",
      "cacheReadTokens",
      "cache_read_input_tokens",
      "cachedTokens",
      "cached_tokens",
      "cachedContentTokenCount",
      "cacheRead",
    ]) ??
    readNestedNonNegativeInt(
      u,
      ["prompt_tokens_details", "input_tokens_details"],
      ["cached_tokens", "cachedTokens"],
    );
  const cachedWrite = readNonNegativeInt(u, [
    "cachedWriteTokens",
    "cacheWriteTokens",
    "cache_creation_input_tokens",
    "cacheWrite",
  ]);
  const thought =
    readNonNegativeInt(u, [
      "thoughtTokens",
      "reasoningTokens",
      "reasoning_tokens",
      "thoughtsTokenCount",
    ]) ??
    readNestedNonNegativeInt(
      u,
      ["completion_tokens_details", "output_tokens_details"],
      ["reasoning_tokens", "reasoningTokens"],
    );

  if (
    input === undefined &&
    output === undefined &&
    rawTotal === undefined &&
    cachedRead === undefined &&
    cachedWrite === undefined &&
    thought === undefined
  ) {
    return undefined;
  }

  const inputTokens = input ?? 0;
  const outputTokens = output ?? 0;
  const componentSum =
    inputTokens +
    outputTokens +
    (opts.cacheIncludedInInput ? 0 : (cachedRead ?? 0) + (cachedWrite ?? 0));
  const totalTokens =
    rawTotal !== undefined && (rawTotal > 0 || componentSum === 0)
      ? rawTotal
      : componentSum;

  return {
    inputTokens,
    outputTokens,
    ...(cachedRead !== undefined ? { cachedReadTokens: cachedRead } : {}),
    ...(cachedWrite !== undefined ? { cachedWriteTokens: cachedWrite } : {}),
    ...(thought !== undefined ? { thoughtTokens: thought } : {}),
    totalTokens,
  };
}

export function resolveOutcomeTotalTokens(
  outcome: Pick<
    TurnOutcome,
    "totalTokens" | "inputTokens" | "outputTokens" | "cachedReadTokens" | "cachedWriteTokens"
  >,
): number {
  if (
    typeof outcome.totalTokens === "number" &&
    Number.isFinite(outcome.totalTokens) &&
    outcome.totalTokens >= 0
  ) {
    return Math.round(outcome.totalTokens);
  }
  const input = outcome.inputTokens ?? 0;
  const output = outcome.outputTokens ?? 0;
  const cachedRead = outcome.cachedReadTokens ?? 0;
  const cachedWrite = outcome.cachedWriteTokens ?? 0;
  const sum = input + output + cachedRead + cachedWrite;
  return Number.isFinite(sum) && sum > 0 ? Math.round(sum) : 0;
}
