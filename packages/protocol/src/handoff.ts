import { z } from "zod";
import {
  SubagentRoutingPolicySchema,
  defaultSubagentRoutingPolicy,
} from "./bridge.js";
import { truncateUtf8Bytes } from "./kernel.js";

export const DEFAULT_HANDOFF_BUDGET_RATIO = 0.25;
export const MAX_HANDOFF_BUDGET_RATIO = 0.8;

/** Default accepted queued+running bridge tasks per caller (`0` = unlimited). */
export const DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER = 65535;
/** Default simultaneously executing bridge tasks per caller (`0` = unlimited active slots). */
export const DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER = 0;
/** Default per-turn wall-clock timeout for bridge tasks in ms (`0` = unlimited). */
export const DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS = 0;

/** Default gateway timeouts in milliseconds (`0` = unlimited / no premature cutoff). */
export const DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS = 0;
export const DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS = 0;
export const DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS = 0;
/**
 * Maximum 32-bit signed Node.js / `@deepseek-ai/dsh-timeout` timer delay (2^31 - 1 ms, ~24.85 days).
 * Used when projecting Plexus's unlimited (`0`) timeout into DSH's finite-positive `streamIdleTimeoutMs`.
 */
export const DSH_MAX_TIMER_DELAY_MS = 2_147_483_647;

export const BridgeRuntimeSettingsSchema = z
  .object({
    /** Accepted queued + running tasks per caller (`0` = unlimited, default `65535`). */
    maxConcurrentPerCaller: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER),
    /** Active simultaneously running execution slots per caller (`0` = unlimited; excess accepted tasks queue FIFO). */
    maxActivePerCaller: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER),
    /** Default per-turn wall-clock timeout in ms (`0` = unlimited; no premature kill while progressing). */
    defaultTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(86_400_000)
      .default(DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS),
  })
  .strict();
export type BridgeRuntimeSettings = z.infer<typeof BridgeRuntimeSettingsSchema>;

export function defaultBridgeRuntimeSettings(): BridgeRuntimeSettings {
  return {
    maxConcurrentPerCaller: DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
    maxActivePerCaller: DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER,
    defaultTimeoutMs: DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS,
  };
}

export const GatewayTimeoutSettingsSchema = z
  .object({
    /** Streaming first-byte (TTFB / prefill + deep reasoning) timeout in ms (`0` = unlimited). */
    firstByteTimeoutMs: z
      .number()
      .int()
      .min(0)
      .default(DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS),
    /** Mid-stream per-chunk idle timeout in ms (`0` = unlimited). */
    streamIdleTimeoutMs: z
      .number()
      .int()
      .min(0)
      .default(DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS),
    /** Non-streaming total response timeout in ms (`0` = unlimited). */
    nonStreamTimeoutMs: z
      .number()
      .int()
      .min(0)
      .default(DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS),
  })
  .strict();
export type GatewayTimeoutSettings = z.infer<typeof GatewayTimeoutSettingsSchema>;

export function defaultGatewayTimeoutSettings(): GatewayTimeoutSettings {
  return {
    firstByteTimeoutMs: DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS,
    streamIdleTimeoutMs: DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS,
    nonStreamTimeoutMs: DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS,
  };
}

/**
 * Projects Plexus gateway timeout settings onto DSH's finite positive `streamIdleTimeoutMs` contract:
 * when either first-byte or mid-stream timeout is unlimited (`0`), maps to `DSH_MAX_TIMER_DELAY_MS`
 * (`2147483647` ms) so DSH's pi-ai client never undercuts Plexus Gateway during long prefill/reasoning.
 */
export function resolveDshStreamIdleTimeoutMs(
  settings: Pick<GatewayTimeoutSettings, "firstByteTimeoutMs" | "streamIdleTimeoutMs">,
): number {
  const firstByte = Number.isFinite(settings.firstByteTimeoutMs)
    ? Math.max(0, Math.round(settings.firstByteTimeoutMs))
    : 0;
  const streamIdle = Number.isFinite(settings.streamIdleTimeoutMs)
    ? Math.max(0, Math.round(settings.streamIdleTimeoutMs))
    : 0;
  if (firstByte === 0 || streamIdle === 0) {
    return DSH_MAX_TIMER_DELAY_MS;
  }
  return Math.min(DSH_MAX_TIMER_DELAY_MS, Math.max(1_000, firstByte, streamIdle));
}

export const HandoffPolicySchema = z
  .object({
    mode: z.enum(["ratio", "fixed", "unlimited"]).default("ratio"),
    ratio: z
      .number()
      .finite()
      .gt(0, "budgetRatio must be > 0")
      .lte(MAX_HANDOFF_BUDGET_RATIO, `budgetRatio must be <= ${MAX_HANDOFF_BUDGET_RATIO}`)
      .default(DEFAULT_HANDOFF_BUDGET_RATIO),
    maxTokens: z.number().int().positive("maxTokens must be a positive integer").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === "fixed" && val.maxTokens === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxTokens"],
        message: "maxTokens is required when handoff mode is fixed",
      });
    }
  });
export type HandoffPolicy = z.infer<typeof HandoffPolicySchema>;

export const DEFAULT_DB_BUS_EVENT_MAX_ROWS = 50_000;
export const DEFAULT_DB_BUS_EVENT_MAX_AGE_DAYS = 7;
export const DEFAULT_DB_SESSION_EVENT_MAX_ROWS = 50_000;
export const DEFAULT_DB_SESSION_EVENT_MAX_AGE_DAYS = 30;
export const DEFAULT_DB_MAX_TOOL_RESULT_BYTES = 65_536;
export const DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES = 262_144;

export const DatabaseRetentionSettingsSchema = z
  .object({
    busEventMaxRows: z.number().int().min(100).max(5_000_000).default(DEFAULT_DB_BUS_EVENT_MAX_ROWS),
    busEventMaxAgeDays: z.number().int().min(1).max(365).default(DEFAULT_DB_BUS_EVENT_MAX_AGE_DAYS),
    sessionEventMaxRows: z
      .number()
      .int()
      .min(100)
      .max(5_000_000)
      .default(DEFAULT_DB_SESSION_EVENT_MAX_ROWS),
    sessionEventMaxAgeDays: z
      .number()
      .int()
      .min(1)
      .max(365)
      .default(DEFAULT_DB_SESSION_EVENT_MAX_AGE_DAYS),
    maxToolResultBytes: z
      .number()
      .int()
      .min(1_024)
      .max(4_194_304)
      .default(DEFAULT_DB_MAX_TOOL_RESULT_BYTES),
    maxBusPayloadBytes: z
      .number()
      .int()
      .min(4_096)
      .max(8_388_608)
      .default(DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES),
  })
  .strict();
export type DatabaseRetentionSettings = z.infer<typeof DatabaseRetentionSettingsSchema>;

export function defaultDatabaseRetentionSettings(): DatabaseRetentionSettings {
  return {
    busEventMaxRows: DEFAULT_DB_BUS_EVENT_MAX_ROWS,
    busEventMaxAgeDays: DEFAULT_DB_BUS_EVENT_MAX_AGE_DAYS,
    sessionEventMaxRows: DEFAULT_DB_SESSION_EVENT_MAX_ROWS,
    sessionEventMaxAgeDays: DEFAULT_DB_SESSION_EVENT_MAX_AGE_DAYS,
    maxToolResultBytes: DEFAULT_DB_MAX_TOOL_RESULT_BYTES,
    maxBusPayloadBytes: DEFAULT_DB_MAX_BUS_PAYLOAD_BYTES,
  };
}

export const PersistedAppSettingsSchema = z
  .object({
    handoff: HandoffPolicySchema.default({
      mode: "ratio",
      ratio: DEFAULT_HANDOFF_BUDGET_RATIO,
    }),
    subagentRouting: SubagentRoutingPolicySchema.default(defaultSubagentRoutingPolicy()),
    bridge: BridgeRuntimeSettingsSchema.default(defaultBridgeRuntimeSettings()),
    gateway: GatewayTimeoutSettingsSchema.default(defaultGatewayTimeoutSettings()),
    retention: DatabaseRetentionSettingsSchema.default(defaultDatabaseRetentionSettings()),
  })
  .strict();
export type PersistedAppSettings = z.infer<typeof PersistedAppSettingsSchema>;

export function defaultPersistedAppSettings(): PersistedAppSettings {
  return {
    handoff: {
      mode: "ratio",
      ratio: DEFAULT_HANDOFF_BUDGET_RATIO,
    },
    subagentRouting: defaultSubagentRoutingPolicy(),
    bridge: defaultBridgeRuntimeSettings(),
    gateway: defaultGatewayTimeoutSettings(),
    retention: defaultDatabaseRetentionSettings(),
  };
}

export const HandoffReasonSchema = z.enum([
  "usage_limit",
  "model_swap",
  "manual",
  "recovery",
]);
export type HandoffReason = z.infer<typeof HandoffReasonSchema>;

export const HandoffMessageSchema = z
  .object({
    role: z.enum(["user", "assistant", "system"]),
    text: z.string(),
  })
  .strict();
export type HandoffMessage = z.infer<typeof HandoffMessageSchema>;

export const ContextHandoffSchema = z
  .object({
    fromSessionId: z.string().min(1).max(256),
    fromHarnessId: z.string().min(1).max(128),
    fromModel: z.string().min(1).max(256),
    toModel: z.string().min(1).max(256).optional(),
    reason: HandoffReasonSchema,
    goal: z.string(),
    summary: z.string(),
    recentMessages: z.array(HandoffMessageSchema).default([]),
    changedFiles: z.array(z.string().max(1_024)).default([]),
    openQuestions: z.array(z.string().max(4_000)).default([]),
    artifactRefs: z.array(z.string().max(512)).default([]),
    estimatedTokens: z.number().int().nonnegative(),
    maxTokens: z.number().int().positive().optional(),
    targetContextWindow: z.number().int().positive().optional(),
    truncated: z.boolean().default(false),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type ContextHandoff = z.infer<typeof ContextHandoffSchema>;

const utf8Encoder = new TextEncoder();

/** Estimates token count safely across ASCII and CJK UTF-8 sequences. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(utf8Encoder.encode(text).byteLength / 3.5);
}

function estimateHandoffTokens(draft: {
  goal: string;
  summary: string;
  recentMessages: readonly HandoffMessage[];
  changedFiles: readonly string[];
  openQuestions: readonly string[];
  artifactRefs: readonly string[];
}): number {
  let total = estimateTextTokens(draft.goal) + estimateTextTokens(draft.summary) + 64;
  for (const m of draft.recentMessages) {
    total += estimateTextTokens(m.text) + 8;
  }
  for (const f of draft.changedFiles) {
    total += estimateTextTokens(f) + 2;
  }
  for (const q of draft.openQuestions) {
    total += estimateTextTokens(q) + 4;
  }
  for (const r of draft.artifactRefs) {
    total += estimateTextTokens(r) + 2;
  }
  return total;
}

export interface ComputeHandoffBudgetOptions {
  maxTokens?: number;
  targetContextWindow?: number;
  targetMaxOutputTokens?: number;
  budgetRatio?: number;
}

/**
 * Computes the positive integer token budget for a cross-harness handoff.
 * Rejects invalid non-positive or non-finite values loudly instead of silently clamping.
 * Returns `undefined` for lossless handoffs when neither an explicit cap nor target window is set.
 */
export function computeHandoffBudget(opts: ComputeHandoffBudgetOptions): number | undefined {
  if (opts.maxTokens !== undefined) {
    if (!Number.isFinite(opts.maxTokens) || !Number.isInteger(opts.maxTokens) || opts.maxTokens <= 0) {
      throw new RangeError(
        `Invalid handoff maxTokens (${String(opts.maxTokens)}): must be a finite positive integer`,
      );
    }
    return opts.maxTokens;
  }

  if (opts.targetContextWindow !== undefined) {
    if (
      !Number.isFinite(opts.targetContextWindow) ||
      !Number.isInteger(opts.targetContextWindow) ||
      opts.targetContextWindow <= 0
    ) {
      throw new RangeError(
        `Invalid targetContextWindow (${String(opts.targetContextWindow)}): must be a finite positive integer`,
      );
    }
    const ratio = opts.budgetRatio ?? DEFAULT_HANDOFF_BUDGET_RATIO;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > MAX_HANDOFF_BUDGET_RATIO) {
      throw new RangeError(
        `Invalid handoff budgetRatio (${String(ratio)}): must be within (0, ${MAX_HANDOFF_BUDGET_RATIO}]`,
      );
    }
    if (opts.targetMaxOutputTokens !== undefined) {
      if (
        !Number.isFinite(opts.targetMaxOutputTokens) ||
        !Number.isInteger(opts.targetMaxOutputTokens) ||
        opts.targetMaxOutputTokens <= 0
      ) {
        throw new RangeError(
          `Invalid targetMaxOutputTokens (${String(opts.targetMaxOutputTokens)}): must be a finite positive integer`,
        );
      }
    }
    const usable =
      opts.targetMaxOutputTokens !== undefined && opts.targetMaxOutputTokens < opts.targetContextWindow
        ? opts.targetContextWindow - opts.targetMaxOutputTokens
        : opts.targetContextWindow;
    return Math.max(1, Math.floor(usable * ratio));
  }

  return undefined;
}

export interface BuildContextHandoffInput {
  fromSessionId: string;
  fromHarnessId: string;
  fromModel: string;
  toModel?: string;
  reason: HandoffReason;
  goal: string;
  summary?: string;
  recentMessages?: HandoffMessage[];
  changedFiles?: string[];
  openQuestions?: string[];
  artifactRefs?: string[];
  maxTokens?: number;
  targetContextWindow?: number;
  targetMaxOutputTokens?: number;
  budgetRatio?: number;
  createdAt?: number;
}

/**
 * Builds a portable, UTF-8 safe cross-harness handoff sized by explicit cap,
 * target model context window proportion, or lossless transfer when unbounded.
 */
export function buildContextHandoff(input: BuildContextHandoffInput): ContextHandoff {
  const maxTokens = computeHandoffBudget({
    maxTokens: input.maxTokens,
    targetContextWindow: input.targetContextWindow,
    targetMaxOutputTokens: input.targetMaxOutputTokens,
    budgetRatio: input.budgetRatio,
  });

  let goal = input.goal;
  let summary = input.summary ?? "";
  const recentMessages = [...(input.recentMessages ?? [])];
  const changedFiles = [...(input.changedFiles ?? [])];
  const openQuestions = [...(input.openQuestions ?? [])];
  const artifactRefs = [...(input.artifactRefs ?? [])];

  const count = () =>
    estimateHandoffTokens({
      goal,
      summary,
      recentMessages,
      changedFiles,
      openQuestions,
      artifactRefs,
    });

  let truncated = false;
  if (maxTokens !== undefined && count() > maxTokens) {
    truncated = true;
    while (count() > maxTokens && recentMessages.length > 0) {
      recentMessages.shift();
    }

    if (count() > maxTokens) {
      const fixedOverhead = estimateHandoffTokens({
        goal: "",
        summary: "",
        recentMessages: [],
        changedFiles,
        openQuestions,
        artifactRefs,
      });
      const remainingBudget = Math.max(1, maxTokens - fixedOverhead);
      const goalBudgetBytes = Math.max(0, Math.floor(remainingBudget * 0.3 * 3.5));
      goal = truncateUtf8Bytes(goal, goalBudgetBytes).text;
      const leftAfterGoal = Math.max(
        0,
        maxTokens -
          estimateHandoffTokens({
            goal,
            summary: "",
            recentMessages: [],
            changedFiles,
            openQuestions,
            artifactRefs,
          }),
      );
      summary = truncateUtf8Bytes(summary, Math.max(0, Math.floor(leftAfterGoal * 3.2))).text;
    }

    while (count() > maxTokens && openQuestions.length > 0) {
      openQuestions.pop();
    }
    while (count() > maxTokens && changedFiles.length > 0) {
      changedFiles.pop();
    }
    while (count() > maxTokens && artifactRefs.length > 0) {
      artifactRefs.pop();
    }
    if (count() > maxTokens) {
      const summaryBytes = utf8Encoder.encode(summary).byteLength;
      if (summaryBytes > 0) {
        const excess = count() - maxTokens;
        summary = truncateUtf8Bytes(
          summary,
          Math.max(0, summaryBytes - Math.ceil(excess * 3.6) - 64),
        ).text;
      }
    }
    if (count() > maxTokens) {
      const goalBytes = utf8Encoder.encode(goal).byteLength;
      if (goalBytes > 0) {
        const excess = count() - maxTokens;
        goal = truncateUtf8Bytes(
          goal,
          Math.max(0, goalBytes - Math.ceil(excess * 3.6) - 64),
        ).text;
      }
    }
  }

  return ContextHandoffSchema.parse({
    fromSessionId: input.fromSessionId,
    fromHarnessId: input.fromHarnessId,
    fromModel: input.fromModel,
    ...(input.toModel ? { toModel: input.toModel } : {}),
    reason: input.reason,
    goal,
    summary,
    recentMessages,
    changedFiles,
    openQuestions,
    artifactRefs,
    estimatedTokens: count(),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(input.targetContextWindow !== undefined
      ? { targetContextWindow: input.targetContextWindow }
      : {}),
    truncated,
    createdAt: input.createdAt ?? Date.now(),
  });
}

/** Renders a portable plain-text handoff block to seed a replacement session seamlessly. */
export function renderContextHandoffPrompt(handoff: ContextHandoff): string {
  const parts: string[] = [
    `[Plexus Context Handoff (${handoff.reason})]`,
    `Previous session: ${handoff.fromSessionId} (${handoff.fromHarnessId} / ${handoff.fromModel})`,
    `Goal:\n${handoff.goal}`,
  ];
  if (handoff.summary.trim()) {
    parts.push(`Progress Summary:\n${handoff.summary.trim()}`);
  }
  if (handoff.changedFiles.length > 0) {
    parts.push(`Changed Files:\n- ${handoff.changedFiles.join("\n- ")}`);
  }
  if (handoff.openQuestions.length > 0) {
    parts.push(`Open Questions:\n- ${handoff.openQuestions.join("\n- ")}`);
  }
  if (handoff.recentMessages.length > 0) {
    parts.push(
      `Recent Transcript:\n${handoff.recentMessages
        .map((m) => `[${m.role}] ${m.text}`)
        .join("\n")}`,
    );
  }
  return parts.join("\n\n");
}
