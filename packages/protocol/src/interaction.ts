import { z } from "zod";

export const InteractionSourceKindSchema = z.enum([
  "acp_permission",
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

export const InteractionDecisionSchema = z
  .object({
    value: z.string().max(256).optional(),
    label: z.string().max(256).optional(),
    optionId: z.string().max(256).optional(),
    reason: z.string().max(4_096).optional(),
    text: z.string().max(16_384).optional(),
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
    parentSessionId: z.string().max(256).optional(),
    actorName: z.string().max(128).optional(),
    title: z.string().min(1).max(256),
    prompt: z.string().min(1).max(32_768),
    context: z.string().max(16_384).optional(),
    options: z.array(InteractionOptionSchema).max(32).optional(),
    status: InteractionStatusSchema,
    decision: InteractionDecisionSchema.optional(),
    responderId: z.string().max(256).optional(),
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
