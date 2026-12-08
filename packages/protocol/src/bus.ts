import { z } from "zod";

export const AgentMessageKindSchema = z.enum([
  "mention",
  "peer_send",
  "escalate",
  "reply",
  "artifact",
]);
export type AgentMessageKind = z.infer<typeof AgentMessageKindSchema>;

export const AgentMessageSchema = z
  .object({
    id: z.string().min(1).max(128),
    scope: z.string().min(1).max(256),
    sequence: z.number().int().nonnegative(),
    kind: AgentMessageKindSchema,
    fromSessionId: z.string().min(1).max(256),
    fromName: z.string().min(1).max(128).optional(),
    toSessionId: z.string().min(1).max(256).optional(),
    mentions: z.array(z.string().min(1).max(128)).max(64).optional(),
    qid: z.string().min(1).max(128).optional(),
    replyToId: z.string().min(1).max(128).optional(),
    body: z.string().max(65_536),
    metadata: z.record(z.unknown()).optional(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type AgentMessage = z.infer<typeof AgentMessageSchema>;

export const BusEventEnvelopeSchema = z
  .object({
    sequence: z.number().int().nonnegative(),
    scope: z.string().min(1).max(256),
    type: z.string().min(1).max(128),
    payload: z.record(z.unknown()),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type BusEventEnvelope = z.infer<typeof BusEventEnvelopeSchema>;

export const StreamFrameSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("token_delta"),
      sessionId: z.string().min(1).max(256),
      delta: z.string(),
      sequence: z.number().int().nonnegative(),
      timestamp: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reasoning_delta"),
      sessionId: z.string().min(1).max(256),
      delta: z.string(),
      sequence: z.number().int().nonnegative(),
      timestamp: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("tool_start"),
      sessionId: z.string().min(1).max(256),
      toolCallId: z.string().min(1).max(128),
      toolName: z.string().min(1).max(64),
      target: z.string().max(256).optional(),
      sequence: z.number().int().nonnegative(),
      timestamp: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("tool_end"),
      sessionId: z.string().min(1).max(256),
      toolCallId: z.string().min(1).max(128),
      toolName: z.string().min(1).max(64),
      ok: z.boolean(),
      summary: z.string().max(1_024).optional(),
      sequence: z.number().int().nonnegative(),
      timestamp: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("usage"),
      sessionId: z.string().min(1).max(256),
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cachedTokens: z.number().int().nonnegative().optional(),
      cacheWriteTokens: z.number().int().nonnegative().optional(),
      thoughtTokens: z.number().int().nonnegative().optional(),
      totalTokens: z.number().int().nonnegative().optional(),
      prefillTokPerSec: z.number().nonnegative().optional(),
      decodeTokPerSec: z.number().nonnegative().optional(),
      sequence: z.number().int().nonnegative(),
      timestamp: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("bus_event"),
      event: BusEventEnvelopeSchema,
    })
    .strict(),
]);
export type StreamFrame = z.infer<typeof StreamFrameSchema>;
