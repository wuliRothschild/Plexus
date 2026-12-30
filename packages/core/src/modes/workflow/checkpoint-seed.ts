import { createHash } from "node:crypto";
import type { ActorRef } from "@plexus/workflow-engine";
import type { SessionTranscriptStore } from "../../daemon/session-transcript-store.js";
import type { SqliteJournalStore } from "../../storage/sqlite-journal-store.js";

const MAX_RESULT_DIGEST_CHARS = 3_000;
const MIN_RESULT_DIGEST_CHARS = 120;
const MAX_TURN_TEXT_CHARS = 2_400;
const MIN_TURN_BLOCK_CHARS = 160;
const MAX_SEED_TOTAL_CHARS = 24_000;

export const WORKFLOW_CHECKPOINT_HEADER =
  "[Workflow Checkpoint Restored — Rebuilt Native Session]";

/**
 * Persisted logical checkpoint seed attached to `plexus_sessions.metadata_json`
 * when an actor's native session is reset or rebuilt from settled history.
 */
export interface PendingCheckpointSeed {
  seedText: string;
  checkpointDigest: string;
  createdAt: number;
  totalSettledAsks: number;
  verbatimPromptCount: number;
  deliveredTurnCount?: number;
  resultDigestCount: number;
  partialTranscript: boolean;
  stopToken?: string;
}

export function isPendingCheckpointSeed(raw: unknown): raw is PendingCheckpointSeed {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.seedText === "string" &&
    obj.seedText.length > 0 &&
    typeof obj.checkpointDigest === "string" &&
    obj.checkpointDigest.length > 0 &&
    typeof obj.createdAt === "number" &&
    Number.isFinite(obj.createdAt) &&
    typeof obj.totalSettledAsks === "number" &&
    Number.isInteger(obj.totalSettledAsks) &&
    obj.totalSettledAsks >= 0 &&
    typeof obj.verbatimPromptCount === "number" &&
    Number.isInteger(obj.verbatimPromptCount) &&
    obj.verbatimPromptCount >= 0 &&
    (obj.deliveredTurnCount === undefined ||
      (typeof obj.deliveredTurnCount === "number" &&
        Number.isInteger(obj.deliveredTurnCount) &&
        obj.deliveredTurnCount >= 0)) &&
    typeof obj.resultDigestCount === "number" &&
    Number.isInteger(obj.resultDigestCount) &&
    obj.resultDigestCount >= 0 &&
    typeof obj.partialTranscript === "boolean" &&
    (obj.stopToken === undefined || typeof obj.stopToken === "string")
  );
}

/**
 * Explicit allowlist of logical workflow metadata keys preserved across session upserts.
 * Stale adapter-specific runtime fields (e.g. `nativeDeepLink`) are intentionally excluded
 * so fresh native sessions never inherit dead links from a prior runtime instance.
 */
const PRESERVED_LOGICAL_METADATA_KEYS = [
  "pendingCheckpointSeed",
  "lastConsumedStopToken",
  "inheritedFromActorSiteId",
  "inheritedFromActorOrdinal",
  "seedSourceSessionId",
  "seedMessageCount",
] as const;

export function mergePreservedLogicalSessionMetadata(
  prevMeta: Record<string, unknown> | undefined,
  nextMeta: Record<string, unknown>,
  opts?: { clearKeys?: readonly string[] },
): Record<string, unknown> {
  const cleared = new Set(opts?.clearKeys ?? []);
  const merged: Record<string, unknown> = {};
  if (prevMeta) {
    for (const key of PRESERVED_LOGICAL_METADATA_KEYS) {
      if (cleared.has(key)) continue;
      if (prevMeta[key] !== undefined) {
        merged[key] = prevMeta[key];
      }
    }
  }
  for (const [k, v] of Object.entries(nextMeta)) {
    if (cleared.has(k) || v === undefined) {
      delete merged[k];
    } else {
      merged[k] = v;
    }
  }
  return merged;
}

function truncateToLimit(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 40) return text.slice(0, maxChars);
  const suffix = `\n... [truncated ${text.length} chars]`;
  const headLen = Math.max(16, maxChars - suffix.length);
  const exactSuffix = `\n... [truncated ${text.length - headLen} chars]`;
  const finalHeadLen = Math.max(8, maxChars - exactSuffix.length);
  const result = `${text.slice(0, finalHeadLen)}${exactSuffix}`;
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}

function serializeRawResult(result: unknown): string | undefined {
  if (result === undefined) return undefined;
  if (typeof result === "string") {
    const trimmed = result.trim();
    return trimmed || undefined;
  }
  try {
    const serialized = JSON.stringify(result, null, 2);
    return serialized && serialized.trim() ? serialized : undefined;
  } catch {
    const str = String(result).trim();
    return str || undefined;
  }
}

/**
 * Water-filling character budget allocator: short entries take only what they need and
 * redistribute unused surplus evenly to longer entries, while strictly guaranteeing
 * `sum(allocations) <= totalBudget` and `allocations[i] <= maxPerItem`.
 */
function allocateWaterFillBudgets(
  desiredLengths: readonly number[],
  totalBudget: number,
  maxPerItem: number,
): number[] {
  const n = desiredLengths.length;
  if (n === 0 || totalBudget <= 0) return desiredLengths.map(() => 0);
  const capped = desiredLengths.map((len) => Math.min(Math.max(0, len), maxPerItem));
  const allocations = new Array<number>(n).fill(0);
  const remaining = new Set<number>(capped.map((_, idx) => idx));
  let budgetLeft = totalBudget;

  while (remaining.size > 0 && budgetLeft > 0) {
    const fairShare = Math.floor(budgetLeft / remaining.size);
    if (fairShare <= 0) break;
    let settledAny = false;
    for (const idx of [...remaining]) {
      const need = capped[idx]! - allocations[idx]!;
      if (need <= fairShare) {
        allocations[idx]! += need;
        budgetLeft -= need;
        remaining.delete(idx);
        settledAny = true;
      }
    }
    if (!settledAny) {
      let idxOrder = 0;
      const extra = budgetLeft - fairShare * remaining.size;
      for (const idx of remaining) {
        const grant = fairShare + (idxOrder < extra ? 1 : 0);
        allocations[idx]! += grant;
        budgetLeft -= grant;
        idxOrder += 1;
      }
      break;
    }
  }
  return allocations;
}

export type BuildActorCheckpointSeedResult =
  | { ok: true; seed: PendingCheckpointSeed; hasPayload: boolean }
  | {
      ok: false;
      reason: "empty_checkpoint_evidence";
      totalSettledAsks: number;
      verbatimPromptCount: number;
      resultDigestCount: number;
    };

/**
 * Builds a deterministic, strictly budget-allocated checkpoint seed from an actor's settled
 * `completed` ask nodes and—ONLY when `allowTranscriptSlice === true` (i.e. zero-based
 * provenance integrity has been verified)—the strictly bounded prefix turns
 * `[0, maxTurnIndexExclusive)` of its Plexus transcript.
 *
 * Settled ask result digests are allocated FIRST so EVERY settled ask (including the latest)
 * is guaranteed traceable coverage inside `MAX_SEED_TOTAL_CHARS`; remaining budget goes to
 * verified transcript turns. All reported counts strictly match the actually delivered text.
 */
export function buildActorCheckpointSeed(opts: {
  journal: SqliteJournalStore;
  transcripts?: SessionTranscriptStore;
  runId: string;
  actor: ActorRef;
  actorName?: string;
  sourceSessionId?: string;
  maxTurnIndexExclusive?: number;
  allowTranscriptSlice?: boolean;
  stopToken?: string;
  createdAt?: number;
}): BuildActorCheckpointSeedResult {
  const settledAsks = opts.journal
    .listNodes(opts.runId, { kinds: ["ask"], withResult: true })
    .filter(
      (n) =>
        n.actorSiteId === opts.actor.siteId &&
        n.actorOrdinal === opts.actor.ordinal &&
        n.status === "completed",
    )
    .sort((a, b) => {
      const seqA = a.actorSeq ?? Number.MAX_SAFE_INTEGER;
      const seqB = b.actorSeq ?? Number.MAX_SAFE_INTEGER;
      if (seqA !== seqB) return seqA - seqB;
      return a.ordinal - b.ordinal;
    });

  const totalSettledAsks = settledAsks.length;
  const rawResultItems: Array<{ header: string; rawBody: string }> = [];
  for (let i = 0; i < settledAsks.length; i += 1) {
    const node = settledAsks[i]!;
    const rawBody = serializeRawResult(node.result);
    if (rawBody !== undefined) {
      const seqLabel = node.actorSeq !== undefined ? `#${node.actorSeq}` : `#${i}`;
      rawResultItems.push({
        header: `### Settled Ask ${seqLabel} (${node.siteId}@${node.ordinal})`,
        rawBody,
      });
    }
  }

  const rawTurnItems: Array<{ turnIdx: number; userText: string; assistantText: string }> = [];
  const allowSlice = Boolean(opts.allowTranscriptSlice && opts.transcripts && opts.sourceSessionId);
  if (allowSlice && opts.transcripts && opts.sourceSessionId) {
    const entries = opts.transcripts.list(opts.sourceSessionId);
    const turns = new Map<number, { userParts: string[]; assistantParts: string[] }>();

    for (const entry of entries) {
      if (typeof entry.turnIndex !== "number" || !Number.isSafeInteger(entry.turnIndex)) continue;
      if (entry.turnIndex < 0) continue;
      if (
        opts.maxTurnIndexExclusive !== undefined &&
        entry.turnIndex >= opts.maxTurnIndexExclusive
      ) {
        continue;
      }
      let bucket = turns.get(entry.turnIndex);
      if (!bucket) {
        bucket = { userParts: [], assistantParts: [] };
        turns.set(entry.turnIndex, bucket);
      }
      if (entry.kind === "user_message" && entry.text.trim()) {
        bucket.userParts.push(entry.text.trim());
      } else if (entry.kind === "text" && entry.text.trim()) {
        bucket.assistantParts.push(entry.text.trim());
      }
    }

    const sortedTurnIndices = [...turns.keys()].sort((a, b) => a - b);
    for (const turnIdx of sortedTurnIndices) {
      const bucket = turns.get(turnIdx)!;
      const userText = bucket.userParts.join("\n").trim();
      const assistantText = bucket.assistantParts.join("\n").trim();
      if (!userText && !assistantText) continue;
      rawTurnItems.push({ turnIdx, userText, assistantText });
    }
  }

  const actorLabel = opts.actorName
    ? `${opts.actorName} (${opts.actor.siteId}@${opts.actor.ordinal})`
    : `${opts.actor.siteId}@${opts.actor.ordinal}`;

  const renderHeader = (
    deliveredResults: number,
    deliveredVerbatim: number,
    isPartial: boolean,
    omittedResultsCount: number,
  ): string =>
    [
      WORKFLOW_CHECKPOINT_HEADER,
      `Actor: ${actorLabel}`,
      `Settled asks in checkpoint: ${totalSettledAsks} (result digests: ${deliveredResults}, verbatim turns: ${deliveredVerbatim}, partialTranscript: ${isPartial ? "yes" : "no"})`,
      omittedResultsCount > 0
        ? `Note: Only the most recent ${deliveredResults} of ${totalSettledAsks} settled ask result digests fit inside the checkpoint budget (${omittedResultsCount} earlier digest(s) omitted). Inspect workspace files as needed before acting.`
        : isPartial
          ? "Note: The original native runtime session was unavailable and only partial/digest checkpoint context could be reconstructed from Plexus records. Inspect workspace files as needed before acting."
          : "The original native runtime session was rebuilt cleanly from the verified Plexus transcript prefix and settled ask results.",
      "Do NOT redo already settled asks below; continue directly with the new task that follows.",
    ].join("\n\n");

  // Compute exact worst-case header length so body allocation NEVER overflows MAX_SEED_TOTAL_CHARS.
  const worstHeaderLen =
    renderHeader(totalSettledAsks, rawTurnItems.length, true, totalSettledAsks).length + 64;
  const totalBodyBudget = Math.max(0, MAX_SEED_TOTAL_CHARS - worstHeaderLen);

  // Step 1: Allocate Settled Ask Result Digests FIRST (prioritizing 100% ask coverage, and
  // preserving the latest settled asks if ask count is so huge even MIN_RESULT_DIGEST_CHARS overflows).
  const resultsSectionPrefix = "## Settled Ask Results\n";
  const deliveredResultBlocks: string[] = [];
  let selectedResultItems = rawResultItems;

  if (selectedResultItems.length > 0 && totalBodyBudget > resultsSectionPrefix.length + MIN_RESULT_DIGEST_CHARS) {
    const computeOverhead = (items: typeof rawResultItems): number =>
      resultsSectionPrefix.length +
      items.reduce((sum, it, idx) => sum + it.header.length + 1 + (idx > 0 ? 2 : 0), 0);

    // If all settled asks cannot fit even at MIN_RESULT_DIGEST_CHARS each, retain the latest suffix.
    let overhead = computeOverhead(selectedResultItems);
    while (
      selectedResultItems.length > 0 &&
      overhead + selectedResultItems.length * MIN_RESULT_DIGEST_CHARS > totalBodyBudget
    ) {
      selectedResultItems = selectedResultItems.slice(1);
      overhead = computeOverhead(selectedResultItems);
    }

    if (selectedResultItems.length > 0) {
      const digestBodyBudget = Math.max(0, totalBodyBudget - overhead);
      const budgets = allocateWaterFillBudgets(
        selectedResultItems.map((it) => it.rawBody.length),
        digestBodyBudget,
        MAX_RESULT_DIGEST_CHARS,
      );
      for (let i = 0; i < selectedResultItems.length; i += 1) {
        const item = selectedResultItems[i]!;
        const body = truncateToLimit(item.rawBody, budgets[i]!);
        if (body.length > 0) {
          deliveredResultBlocks.push(`${item.header}\n${body}`);
        }
      }
    }
  }

  const resultsSection =
    deliveredResultBlocks.length > 0
      ? resultsSectionPrefix + deliveredResultBlocks.join("\n\n")
      : "";
  const deliveredResultDigestCount = deliveredResultBlocks.length;
  const omittedResultsCount = Math.max(0, rawResultItems.length - deliveredResultDigestCount);

  // Step 2: Allocate remaining budget to verified transcript turns `[0, maxTurnIndexExclusive)`.
  const transcriptSectionPrefix = "## Reconstructed Prior Turns\n";
  const remainingForTranscript = Math.max(
    0,
    totalBodyBudget - (resultsSection ? resultsSection.length + 2 : 0),
  );
  const deliveredTranscriptBlocks: string[] = [];
  let deliveredVerbatimPromptCount = 0;
  let deliveredTurnCount = 0;
  let anyTurnTruncated = false;
  let omittedTurnsCount = rawTurnItems.length;

  if (
    rawTurnItems.length > 0 &&
    remainingForTranscript > transcriptSectionPrefix.length + MIN_TURN_BLOCK_CHARS
  ) {
    let selectedTurns = rawTurnItems;
    const computeTurnOverhead = (items: typeof rawTurnItems): number =>
      transcriptSectionPrefix.length +
      items.reduce((sum, it, idx) => {
        const titleLen = `### Turn ${it.turnIdx}`.length;
        const userHdr = it.userText ? "\nUser:\n".length : 0;
        const asstHdr = it.assistantText ? "\nAssistant:\n".length : 0;
        return sum + titleLen + userHdr + asstHdr + (idx > 0 ? 2 : 0);
      }, 0);

    let turnOverhead = computeTurnOverhead(selectedTurns);
    while (
      selectedTurns.length > 0 &&
      turnOverhead + selectedTurns.length * MIN_TURN_BLOCK_CHARS > remainingForTranscript
    ) {
      selectedTurns = selectedTurns.slice(1);
      turnOverhead = computeTurnOverhead(selectedTurns);
    }
    omittedTurnsCount = Math.max(0, rawTurnItems.length - selectedTurns.length);

    if (selectedTurns.length > 0) {
      const turnTextBudget = Math.max(0, remainingForTranscript - turnOverhead);
      const desiredPerTurn = selectedTurns.map(
        (it) =>
          Math.min(it.userText.length, MAX_TURN_TEXT_CHARS) +
          Math.min(it.assistantText.length, MAX_TURN_TEXT_CHARS),
      );
      const budgets = allocateWaterFillBudgets(
        desiredPerTurn,
        turnTextBudget,
        MAX_TURN_TEXT_CHARS * 2,
      );
      for (let i = 0; i < selectedTurns.length; i += 1) {
        const item = selectedTurns[i]!;
        const totalForTurn = budgets[i]!;
        if (totalForTurn <= 0) {
          anyTurnTruncated = true;
          continue;
        }
        const parts: string[] = [`### Turn ${item.turnIdx}`];
        let userBudget = 0;
        let asstBudget = 0;
        if (item.userText && item.assistantText) {
          const split = allocateWaterFillBudgets(
            [item.userText.length, item.assistantText.length],
            totalForTurn,
            MAX_TURN_TEXT_CHARS,
          );
          userBudget = split[0]!;
          asstBudget = split[1]!;
        } else if (item.userText) {
          userBudget = Math.min(totalForTurn, MAX_TURN_TEXT_CHARS);
        } else if (item.assistantText) {
          asstBudget = Math.min(totalForTurn, MAX_TURN_TEXT_CHARS);
        }
        const renderedUser = userBudget > 0 ? truncateToLimit(item.userText, userBudget) : "";
        const renderedAsst = asstBudget > 0 ? truncateToLimit(item.assistantText, asstBudget) : "";
        const userTruncated = Boolean(item.userText && renderedUser !== item.userText);
        const asstTruncated = Boolean(item.assistantText && renderedAsst !== item.assistantText);
        if (userTruncated || asstTruncated) {
          anyTurnTruncated = true;
        }
        if (!renderedUser && !renderedAsst) {
          anyTurnTruncated = true;
          continue;
        }
        deliveredTurnCount += 1;
        if (renderedUser) {
          if (!userTruncated) {
            deliveredVerbatimPromptCount += 1;
          }
          parts.push(`User:\n${renderedUser}`);
        }
        if (renderedAsst) {
          parts.push(`Assistant:\n${renderedAsst}`);
        }
        deliveredTranscriptBlocks.push(parts.join("\n"));
      }
    }
  }

  const transcriptSection =
    deliveredTranscriptBlocks.length > 0
      ? transcriptSectionPrefix + deliveredTranscriptBlocks.join("\n\n")
      : "";

  if (totalSettledAsks > 0 && deliveredResultDigestCount === 0 && deliveredTurnCount === 0) {
    return {
      ok: false,
      reason: "empty_checkpoint_evidence",
      totalSettledAsks,
      verbatimPromptCount: 0,
      resultDigestCount: 0,
    };
  }

  const partialTranscript =
    !allowSlice ||
    anyTurnTruncated ||
    omittedTurnsCount > 0 ||
    deliveredResultDigestCount < totalSettledAsks ||
    deliveredVerbatimPromptCount < totalSettledAsks ||
    (opts.maxTurnIndexExclusive !== undefined &&
      deliveredVerbatimPromptCount < opts.maxTurnIndexExclusive);

  const sections: string[] = [
    renderHeader(
      deliveredResultDigestCount,
      deliveredVerbatimPromptCount,
      partialTranscript,
      omittedResultsCount,
    ),
  ];
  if (resultsSection) sections.push(resultsSection);
  if (transcriptSection) sections.push(transcriptSection);

  const seedText = sections.join("\n\n");
  const checkpointDigest = createHash("sha256").update(seedText, "utf8").digest("hex");

  const hasPayload = deliveredResultDigestCount > 0 || deliveredTurnCount > 0;
  return {
    ok: true,
    hasPayload,
    seed: {
      seedText,
      checkpointDigest,
      createdAt: opts.createdAt ?? Date.now(),
      totalSettledAsks,
      verbatimPromptCount: deliveredVerbatimPromptCount,
      deliveredTurnCount,
      resultDigestCount: deliveredResultDigestCount,
      partialTranscript,
      ...(opts.stopToken ? { stopToken: opts.stopToken } : {}),
    },
  };
}
