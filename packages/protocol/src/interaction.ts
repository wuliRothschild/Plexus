import { z } from "zod";
import { OwnerHostKindSchema } from "./host-bridge.js";

export const InteractionSourceKindSchema = z.enum([
  "acp_permission",
  "user_input",
  "workflow_ask",
  "workflow_hole",
  "broker_escalation",
  "teamwork_gate",
]);
export type InteractionSourceKind = z.infer<typeof InteractionSourceKindSchema>;

export const InteractionBriefStateSchema = z.enum(["awaiting_agent", "ready"]);
export type InteractionBriefState = z.infer<typeof InteractionBriefStateSchema>;

export const InteractionStatusSchema = z.enum([
  "pending",
  "answered",
  "escalated",
  "cancelled",
  "expired",
]);
export type InteractionStatus = z.infer<typeof InteractionStatusSchema>;

export function isTerminalInteractionStatus(status: InteractionStatus): boolean {
  return status === "answered" || status === "cancelled" || status === "expired";
}

export const InteractionOptionSchema = z
  .object({
    value: z.string().min(1).max(256),
    label: z.string().min(1).max(256),
    description: z.string().max(1_024).optional(),
    requireReason: z.boolean().optional(),
    optionId: z.string().max(256).optional(),
    kind: z.string().max(64).optional(),
  })
  .strict();
export type InteractionOption = z.infer<typeof InteractionOptionSchema>;

export const InteractionQuestionOptionSchema = z
  .object({
    label: z.string().min(1).max(256),
    description: z.string().max(1_024).optional(),
    value: z.string().max(256).optional(),
  })
  .strict();
export type InteractionQuestionOption = z.infer<typeof InteractionQuestionOptionSchema>;

export const InteractionQuestionSchema = z
  .object({
    id: z.string().min(1).max(128),
    header: z.string().max(128).optional(),
    question: z.string().min(1).max(4_096),
    options: z.array(InteractionQuestionOptionSchema).max(32).optional(),
    allowOther: z.boolean().optional(),
    isSecret: z.boolean().optional(),
    multiSelect: z.boolean().optional(),
    inputType: z.enum(["text", "choice", "confirm", "number", "boolean"]).optional(),
  })
  .strict();
export type InteractionQuestion = z.infer<typeof InteractionQuestionSchema>;

export const InteractionDecisionSchema = z
  .object({
    value: z.string().max(256).optional(),
    label: z.string().max(256).optional(),
    optionId: z.string().max(256).optional(),
    reason: z.string().max(4_096).optional(),
    text: z.string().max(16_384).optional(),
    answers: z.record(z.string().min(1).max(128), z.array(z.string().max(4_096)).max(32)).optional(),
    outcome: z.enum(["selected", "answered", "cancelled"]),
  })
  .strict();
export type InteractionDecision = z.infer<typeof InteractionDecisionSchema>;

export const InteractionRequestSchema = z
  .object({
    interactionId: z.string().min(1).max(128),
    scope: z.string().min(1).max(256),
    sourceKind: InteractionSourceKindSchema,
    sessionId: z.string().min(1).max(256),
    ownerHost: OwnerHostKindSchema.optional(),
    parentSessionId: z.string().max(256).optional(),
    actorName: z.string().max(128).optional(),
    title: z.string().min(1).max(256),
    prompt: z.string().min(1).max(32_768),
    context: z.string().max(16_384).optional(),
    options: z.array(InteractionOptionSchema).max(32).optional(),
    questions: z.array(InteractionQuestionSchema).max(32).optional(),
    status: InteractionStatusSchema,
    decision: InteractionDecisionSchema.optional(),
    responderId: z.string().max(320).optional(),
    runId: z.string().max(256).optional(),
    holeSiteId: z.string().max(256).optional(),
    briefState: InteractionBriefStateSchema.optional(),
    summaryLabel: z.string().max(512).optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    resolvedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type InteractionRequest = z.infer<typeof InteractionRequestSchema>;

/**
 * Formats structured runtime questions into a clean, readable markdown prompt consumed
 * consistently by parent agents (`wait`/`inbox`), `InteractionReactor`, and `NeedsYouView`.
 */
export function formatUserInputQuestionsPrompt(
  questions: readonly InteractionQuestion[],
  leadText?: string,
): string {
  const parts: string[] = [];
  if (leadText?.trim()) {
    parts.push(leadText.trim());
  }
  questions.forEach((q, idx) => {
    const header = q.header?.trim() ? `[${q.header.trim()}] ` : "";
    const prefix = questions.length > 1 ? `${idx + 1}. ` : "";
    const flags: string[] = [];
    if (q.multiSelect) flags.push("multi-select");
    if (q.isSecret) flags.push("secret");
    const flagSuffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
    const lines = [`${prefix}${header}${q.question}${flagSuffix}`];
    if (q.options && q.options.length > 0) {
      q.options.forEach((opt, oi) => {
        const desc = opt.description?.trim() ? ` — ${opt.description.trim()}` : "";
        lines.push(`   ${oi + 1}) ${opt.label}${desc}`);
      });
    }
    parts.push(lines.join("\n"));
  });
  return parts.join("\n\n") || "Input requested";
}

function toAnswerStringArray(val: unknown): string[] {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? [trimmed] : [];
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return [String(val)];
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item.trim() : String(item ?? "").trim()))
      .filter(Boolean);
  }
  if (val && typeof val === "object" && "answers" in val) {
    return toAnswerStringArray((val as { answers?: unknown }).answers);
  }
  return [];
}

function matchOptionLabel(
  raw: string,
  options?: readonly InteractionQuestionOption[],
): string {
  const trimmed = raw.trim();
  if (!trimmed || !options || options.length === 0) return trimmed;
  // Numeric 1-based shorthand ("1", "2") selects the matching option label cleanly.
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    if (idx >= 0 && idx < options.length) {
      return options[idx]!.label;
    }
  }
  const lower = trimmed.toLowerCase();
  const exact = options.find(
    (o) => o.label.toLowerCase() === lower || o.value?.toLowerCase() === lower,
  );
  return exact ? exact.label : trimmed;
}

/**
 * Single Source of Truth normalizing any human or agent answer payload (structured `answers` map,
 * selected option, JSON-encoded `{ [questionId]: ... }`, or plain text) into canonical
 * `{ [questionId]: { answers: string[] } }` expected by Codex, Claude, ACP, and ZCode drivers.
 */
export function normalizeUserInputAnswers(
  questions: readonly InteractionQuestion[],
  input: {
    answers?: Record<string, string[] | { answers: string[] }>;
    text?: string;
    value?: string;
    label?: string;
    reason?: string;
  },
): Record<string, { answers: string[] }> {
  const out: Record<string, { answers: string[] }> = {};
  const questionById = new Map(questions.map((q) => [q.id, q]));

  const assignForQuestion = (q: InteractionQuestion, rawValues: string[]) => {
    const mapped = rawValues
      .map((v) => matchOptionLabel(v, q.options))
      .filter((v) => v.length > 0);
    if (mapped.length > 0) {
      out[q.id] = { answers: mapped };
    }
  };

  if (input.answers && typeof input.answers === "object") {
    for (const [key, val] of Object.entries(input.answers)) {
      const vals = toAnswerStringArray(val);
      if (vals.length === 0) continue;
      const q =
        questionById.get(key) ??
        questions.find(
          (item) =>
            item.question === key ||
            item.header?.toLowerCase() === key.toLowerCase(),
        );
      if (q) {
        assignForQuestion(q, vals);
      } else {
        out[key] = { answers: vals };
      }
    }
  }

  const fallbackText = (input.text ?? input.label ?? input.value ?? input.reason ?? "").trim();

  // Support JSON-encoded structured answers passed via plain `answer` string from CLI/MCP.
  if (Object.keys(out).length === 0 && fallbackText.startsWith("{") && fallbackText.endsWith("}")) {
    try {
      const parsed = JSON.parse(fallbackText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record =
          "answers" in parsed &&
          parsed.answers &&
          typeof parsed.answers === "object" &&
          !Array.isArray(parsed.answers)
            ? (parsed.answers as Record<string, unknown>)
            : (parsed as Record<string, unknown>);
        for (const [key, val] of Object.entries(record)) {
          const vals = toAnswerStringArray(val);
          if (vals.length === 0) continue;
          const q =
            questionById.get(key) ??
            questions.find(
              (item) =>
                item.question === key ||
                item.header?.toLowerCase() === key.toLowerCase(),
            );
          if (q) {
            assignForQuestion(q, vals);
          } else {
            out[key] = { answers: vals };
          }
        }
      }
    } catch {
      // Fall back to plain-text mapping below.
    }
  }

  if (Object.keys(out).length === 0 && fallbackText && questions.length > 0) {
    if (questions.length === 1) {
      assignForQuestion(questions[0]!, [fallbackText]);
    } else {
      // Parse "id: answer" or "1: answer" lines when replying to multi-question prompts as text.
      const lines = fallbackText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        const kv = /^([^:：]+)[:：]\s*(.+)$/.exec(line);
        if (!kv) continue;
        const rawKey = kv[1]!.trim();
        const rawVal = kv[2]!.trim();
        if (!rawVal) continue;
        const numMatch = /^(?:q)?(\d+)$/i.exec(rawKey);
        const q =
          questionById.get(rawKey) ??
          (numMatch ? questions[Number(numMatch[1]) - 1] : undefined) ??
          questions.find((item) => item.header?.toLowerCase() === rawKey.toLowerCase());
        if (q) {
          assignForQuestion(q, [rawVal]);
        }
      }
      // Guarantee every question receives at least the raw fallback text if nothing keyed matched.
      if (Object.keys(out).length === 0) {
        for (const q of questions) {
          assignForQuestion(q, [fallbackText]);
        }
      }
    }
  }

  return out;
}

/**
 * Formats normalized user-input answers into concise readable text for transcripts, history,
 * and follow-up turns on non-blocking questions.
 */
export function formatUserInputAnswersSummary(
  questions: readonly InteractionQuestion[] | undefined,
  answers: Record<string, string[] | { answers: string[] }> | undefined,
): string {
  if (!answers || Object.keys(answers).length === 0) return "";
  const qList = questions ?? [];
  const qById = new Map(qList.map((q) => [q.id, q]));
  const lines: string[] = [];
  for (const [qid, entry] of Object.entries(answers)) {
    const vals = toAnswerStringArray(entry);
    if (vals.length === 0) continue;
    const q = qById.get(qid);
    const label = q?.header?.trim() || q?.question?.slice(0, 64) || qid;
    lines.push(qList.length <= 1 ? vals.join(", ") : `${label}: ${vals.join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * Single source of truth determining whether an interaction requires direct human action right now
 * (and should therefore count toward the "Needs you" notification badge).
 *
 * Excludes:
 * - Terminal states (`answered` / `cancelled` / `expired`).
 * - `workflow_hole` entries still in `briefState === "awaiting_agent"` (lead agent has not yet
 *   decided whether to auto-fill or push a human brief).
 * - `acp_permission` / `broker_escalation` entries still in `status === "pending"` with a
 *   `parentSessionId` (currently being handled autonomously by the lead/parent agent).
 */
export function isInteractionActionableForHuman(
  item: Pick<InteractionRequest, "status" | "sourceKind" | "briefState" | "parentSessionId">,
): boolean {
  if (isTerminalInteractionStatus(item.status)) return false;
  if (item.sourceKind === "workflow_hole" && item.briefState === "awaiting_agent") {
    return false;
  }
  if (
    item.status === "pending" &&
    Boolean(item.parentSessionId) &&
    item.briefState !== "ready" &&
    (item.sourceKind === "acp_permission" || item.sourceKind === "broker_escalation")
  ) {
    return false;
  }
  return true;
}
