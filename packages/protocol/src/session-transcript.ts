import { z } from "zod";
import { WorkflowRunArtifactSummarySchema } from "./workflow.js";

export const SessionAttachmentImageSchema = z
  .object({
    mimeType: z.string().min(1).max(128),
    base64Data: z.string().min(1).max(12_000_000),
    name: z.string().min(1).max(260).optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SessionAttachmentImage = z.infer<typeof SessionAttachmentImageSchema>;

export const SessionAttachmentFileSchema = z
  .object({
    name: z.string().min(1).max(260),
    mimeType: z.string().max(128).optional(),
    size: z.number().int().nonnegative().optional(),
    path: z.string().max(1_024).optional(),
    textContent: z.string().max(500_000).optional(),
    base64Data: z.string().min(1).max(12_000_000).optional(),
  })
  .strict();
export type SessionAttachmentFile = z.infer<typeof SessionAttachmentFileSchema>;

export const PersistedAttachmentImageSchema = z
  .object({
    name: z.string().optional(),
    mimeType: z.string(),
    size: z.number().int().nonnegative().optional(),
    dataUrl: z.string().optional(),
    path: z.string().max(1_024).optional(),
    attachmentUrl: z.string().max(1_024).optional(),
  })
  .strict();
export type PersistedAttachmentImage = z.infer<typeof PersistedAttachmentImageSchema>;

export const PersistedAttachmentFileSchema = z
  .object({
    name: z.string(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    path: z.string().max(1_024).optional(),
    attachmentUrl: z.string().max(1_024).optional(),
  })
  .strict();
export type PersistedAttachmentFile = z.infer<typeof PersistedAttachmentFileSchema>;

export const SkillCatalogItemSchema = z
  .object({
    name: z.string().min(1).max(128),
    description: z.string().max(1_000),
    source: z.enum(["project", "global", "builtin"]),
    filePath: z.string().min(1).max(1_024),
  })
  .strict();
export type SkillCatalogItem = z.infer<typeof SkillCatalogItemSchema>;

export const SessionTurnRequestSchema = z
  .object({
    prompt: z.string().max(200_000),
    images: z.array(SessionAttachmentImageSchema).max(12).optional(),
    files: z.array(SessionAttachmentFileSchema).max(24).optional(),
    skills: z.array(z.string().min(1).max(128)).max(16).optional(),
    steer: z.boolean().optional(),
  })
  .strict();
export type SessionTurnRequest = z.infer<typeof SessionTurnRequestSchema>;

export const SwitchModelRequestSchema = z
  .object({
    target: z.string().min(1).max(256),
  })
  .strict();
export type SwitchModelRequest = z.infer<typeof SwitchModelRequestSchema>;

export const SessionCreateRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(128).optional(),
    role: z.string().trim().min(1).max(128).optional(),
    harnessId: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(512).optional(),
    cwd: z.string().trim().min(1).max(1_024).optional(),
    systemPrompt: z.string().max(100_000).optional(),
  })
  .strict();
export type SessionCreateRequest = z.infer<typeof SessionCreateRequestSchema>;

export const SessionRenameRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(128).optional(),
    role: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.title || v.role), {
    message: "Either title or role is required",
  });
export type SessionRenameRequest = z.infer<typeof SessionRenameRequestSchema>;

export const SessionBranchRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(128).optional(),
    upToTurnIndex: z.number().int().nonnegative().optional(),
    upToSeq: z.number().int().nonnegative().optional(),
    model: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export type SessionBranchRequest = z.infer<typeof SessionBranchRequestSchema>;

export const SessionDuplicateRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(128).optional(),
    includeTranscript: z.boolean().default(true).optional(),
  })
  .strict();
export type SessionDuplicateRequest = z.infer<typeof SessionDuplicateRequestSchema>;

const SessionTranscriptBaseSchema = z.object({
  id: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  sessionId: z.string().min(1).max(256),
  timestamp: z.number().int().nonnegative(),
  turnIndex: z.number().int().nonnegative().optional(),
});

export const SessionTranscriptUserMessageSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("user_message"),
  text: z.string(),
  retryCount: z.number().int().positive().optional(),
  awaitingFullPromptDelivery: z.boolean().optional(),
  skills: z.array(z.string()).optional(),
  images: z.array(PersistedAttachmentImageSchema).optional(),
  files: z.array(PersistedAttachmentFileSchema).optional(),
}).strict();

export const SessionTranscriptTextSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("text"),
  text: z.string(),
}).strict();

export const SessionTranscriptReasoningSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("reasoning"),
  text: z.string(),
}).strict();

export const SessionTranscriptToolCallSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("tool_call"),
  callId: z.string().min(1).max(256),
  toolName: z.string().min(1).max(256),
  title: z.string().max(512).optional(),
  toolKind: z.string().max(64).optional(),
  target: z.string().max(1_024).optional(),
  arguments: z.unknown().optional(),
  status: z.enum(["running", "completed", "failed"]).default("running"),
  output: z.string().optional(),
  error: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  finishedAt: z.number().int().nonnegative().optional(),
}).strict();

export const SessionTranscriptToolResultSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("tool_result"),
  callId: z.string().min(1).max(256),
  toolName: z.string().max(256).optional(),
  status: z.enum(["completed", "failed"]),
  output: z.string().optional(),
  error: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
}).strict();

export const SessionTranscriptUsageSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("usage"),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedReadTokens: z.number().int().nonnegative().optional(),
  cachedWriteTokens: z.number().int().nonnegative().optional(),
  thoughtTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative(),
  modelId: z.string().max(256).optional(),
  providerId: z.string().max(128).optional(),
}).strict();

export const SessionTranscriptSystemNoticeSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("system_notice"),
  code: z.string().min(1).max(64),
  message: z.string(),
  metadata: z.record(z.unknown()).optional(),
}).strict();

export const SessionTranscriptTurnStatusSchema = SessionTranscriptBaseSchema.extend({
  kind: z.literal("turn_status"),
  status: z.enum(["started", "completed", "failed", "cancelled"]),
  error: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
}).strict();

export const SessionTranscriptEntrySchema = z.discriminatedUnion("kind", [
  SessionTranscriptUserMessageSchema,
  SessionTranscriptTextSchema,
  SessionTranscriptReasoningSchema,
  SessionTranscriptToolCallSchema,
  SessionTranscriptToolResultSchema,
  SessionTranscriptUsageSchema,
  SessionTranscriptSystemNoticeSchema,
  SessionTranscriptTurnStatusSchema,
]);
export type SessionTranscriptEntry = z.infer<typeof SessionTranscriptEntrySchema>;

export const SessionTranscriptEntryKindSchema = z.enum([
  "user_message",
  "text",
  "reasoning",
  "tool_call",
  "tool_result",
  "usage",
  "system_notice",
  "turn_status",
]);
export type SessionTranscriptEntryKind = z.infer<typeof SessionTranscriptEntryKindSchema>;

export const WorkflowArtifactReportItemSchema = z
  .object({
    seq: z.number().int().nonnegative().optional(),
    text: z.string(),
    createdAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkflowArtifactReportItem = z.infer<typeof WorkflowArtifactReportItemSchema>;

export const WorkflowArtifactDataItemSchema = z
  .object({
    seq: z.number().int().nonnegative().optional(),
    item: z.unknown(),
    createdAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkflowArtifactDataItem = z.infer<typeof WorkflowArtifactDataItemSchema>;

export const WorkflowArtifactDetailSchema = z
  .object({
    artifact: WorkflowRunArtifactSummarySchema,
    spec: z.record(z.unknown()).nullable().optional(),
    payload: z.unknown().optional(),
    previewText: z.string().optional(),
    items: z.array(WorkflowArtifactDataItemSchema).default([]),
    reports: z.array(WorkflowArtifactReportItemSchema).default([]),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type WorkflowArtifactDetail = z.infer<typeof WorkflowArtifactDetailSchema>;

export const WorkflowRunSummaryMetaSchema = z
  .object({
    runId: z.string().min(1).max(128),
    title: z.string().max(256).optional(),
    status: z.enum(["queued", "running", "paused", "completed", "errored", "stopped", "waiting"]),
    stopReason: z.string().max(64).optional(),
    scriptPath: z.string().max(1_024).optional(),
    draftPath: z.string().max(1_024).optional(),
    cwd: z.string().max(1_024).optional(),
    workspaceMode: z.enum(["inherit", "share", "branch"]).optional(),
    groupName: z.string().max(128).nullable().optional(),
    sortOrder: z.number().int().default(0),
    subagentModel: z.string().max(256).nullable().optional(),
    maxConcurrency: z.number().int().positive().nullable().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative().optional(),
    finishedAt: z.number().int().nonnegative().optional(),
    spentTokens: z.number().int().nonnegative().default(0),
    nodesSettled: z.number().int().nonnegative().default(0),
    nodesTotal: z.number().int().nonnegative().default(0),
    actorsTotal: z.number().int().nonnegative().default(0),
  })
  .strict();
export type WorkflowRunSummaryMeta = z.infer<typeof WorkflowRunSummaryMetaSchema>;
