import { z } from "zod";

/**
 * Display and payload bounds for workflow workspace transcripts (`world-read` / `world-run`),
 * mirrored 1:1 from ZCode v4.0.0 `workflow-workspace.ts`.
 */
export const WORKFLOW_WORKSPACE_LIMITS = {
  maxNodes: 2000,
  maxOpLength: 32,
  maxArgs: 16,
  maxErrorMessageLength: 2000,
  resultMaxBytes: 32 * 1024,
} as const;

export const WorkflowRunWorkspaceNodeKindSchema = z.enum(["world-read", "world-run"]);
export type WorkflowRunWorkspaceNodeKind = z.infer<typeof WorkflowRunWorkspaceNodeKindSchema>;

export const WorkflowRunWorkspaceNodeStatusSchema = z.enum(["running", "completed", "failed"]);
export type WorkflowRunWorkspaceNodeStatus = z.infer<typeof WorkflowRunWorkspaceNodeStatusSchema>;

export const WorkflowRunWorkspaceNodeErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().max(WORKFLOW_WORKSPACE_LIMITS.maxErrorMessageLength),
  })
  .strict();
export type WorkflowRunWorkspaceNodeError = z.infer<typeof WorkflowRunWorkspaceNodeErrorSchema>;

export const WorkflowRunWorkspaceNodeSummarySchema = z
  .object({
    resultBytes: z.number().int().nonnegative(),
    resultCount: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().optional(),
    stdoutBytes: z.number().int().nonnegative().optional(),
    stderrBytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkflowRunWorkspaceNodeSummary = z.infer<typeof WorkflowRunWorkspaceNodeSummarySchema>;

export const WorkflowRunWorkspaceNodeSchema = z
  .object({
    siteId: z.string().min(1).max(64),
    ordinal: z.number().int().nonnegative(),
    kind: WorkflowRunWorkspaceNodeKindSchema,
    op: z.string().min(1).max(WORKFLOW_WORKSPACE_LIMITS.maxOpLength).optional(),
    args: z.array(z.unknown()).max(WORKFLOW_WORKSPACE_LIMITS.maxArgs).optional(),
    inputTruncated: z.literal(true).optional(),
    status: WorkflowRunWorkspaceNodeStatusSchema,
    error: WorkflowRunWorkspaceNodeErrorSchema.optional(),
    summary: WorkflowRunWorkspaceNodeSummarySchema.optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type WorkflowRunWorkspaceNode = z.infer<typeof WorkflowRunWorkspaceNodeSchema>;

export const WorkflowRunWorkspaceResultSchema = z
  .object({
    nodes: z.array(WorkflowRunWorkspaceNodeSchema).max(WORKFLOW_WORKSPACE_LIMITS.maxNodes),
    truncated: z.boolean().optional(),
  })
  .strict();
export type WorkflowRunWorkspaceResult = z.infer<typeof WorkflowRunWorkspaceResultSchema>;

export const WorkflowRunNodeResultSchema = z
  .object({
    status: WorkflowRunWorkspaceNodeStatusSchema,
    result: z.unknown().optional(),
    error: WorkflowRunWorkspaceNodeErrorSchema.optional(),
    truncated: z.boolean(),
    totalBytes: z.number().int().nonnegative(),
  })
  .strict();
export type WorkflowRunNodeResult = z.infer<typeof WorkflowRunNodeResultSchema>;
