import type { SessionTranscriptEntry } from "@plexus/protocol";

export interface SessionUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  turnCount: number;
}

interface TurnBucket {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

function safeNonNeg(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/**
 * Formats token counts compactly while preserving exact integers under 10,000.
 */
export function formatSessionUsageCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/**
 * Computes authoritative whole-session token telemetry from structured transcript entries.
 *
 * Within the same `turnIndex`, live runtime `usage` snapshots are cumulative running totals
 * (not per-chunk deltas), so each turn takes its maximum cumulative snapshot, and distinct
 * turns are summed together to produce the true session total.
 */
export function summarizeSessionUsage(
  entries: readonly SessionTranscriptEntry[],
): SessionUsageSummary | null {
  const buckets = new Map<string, TurnBucket>();
  let fallbackTurnIdx = 0;
  let lastFallbackTotal = 0;

  for (const entry of entries) {
    if (entry.kind !== "usage") continue;
    const input = safeNonNeg(entry.inputTokens);
    const output = safeNonNeg(entry.outputTokens);
    const cachedRead = safeNonNeg(entry.cachedReadTokens);
    const cachedWrite = safeNonNeg(entry.cachedWriteTokens);
    const thought = safeNonNeg(entry.thoughtTokens);
    const explicitTotal = safeNonNeg(entry.totalTokens);
    const total =
      explicitTotal > 0
        ? explicitTotal
        : input + output + cachedRead + cachedWrite + thought;

    let key: string;
    if (typeof entry.turnIndex === "number" && Number.isFinite(entry.turnIndex)) {
      key = `turn:${entry.turnIndex}`;
    } else {
      if (lastFallbackTotal > 0 && total < lastFallbackTotal) {
        fallbackTurnIdx += 1;
      }
      lastFallbackTotal = total;
      key = `anon:${fallbackTurnIdx}`;
    }

    const prev = buckets.get(key);
    if (!prev) {
      buckets.set(key, {
        inputTokens: input,
        outputTokens: output,
        cachedReadTokens: cachedRead,
        cachedWriteTokens: cachedWrite,
        thoughtTokens: thought,
        totalTokens: total,
      });
    } else {
      prev.inputTokens = Math.max(prev.inputTokens, input);
      prev.outputTokens = Math.max(prev.outputTokens, output);
      prev.cachedReadTokens = Math.max(prev.cachedReadTokens, cachedRead);
      prev.cachedWriteTokens = Math.max(prev.cachedWriteTokens, cachedWrite);
      prev.thoughtTokens = Math.max(prev.thoughtTokens, thought);
      prev.totalTokens = Math.max(prev.totalTokens, total);
    }
  }

  if (buckets.size === 0) return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;
  let totalTokens = 0;
  for (const b of buckets.values()) {
    inputTokens += b.inputTokens;
    outputTokens += b.outputTokens;
    cachedReadTokens += b.cachedReadTokens;
    cachedWriteTokens += b.cachedWriteTokens;
    thoughtTokens += b.thoughtTokens;
    totalTokens += b.totalTokens;
  }

  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    turnCount: buckets.size,
  };
}
