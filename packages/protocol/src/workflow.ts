import { z } from "zod";

export const CREATE_WORKFLOW_GRAPH_LIMITS = {
  maxSteps: 512,
  maxLanes: 256,
  maxParticipants: 512,
  maxHandoffs: 1_024,
  maxHandoffTypes: 8,
  maxPhases: 128,
  maxPhaseEdges: 512,
  maxHoles: 128,
  maxIdChars: 64,
  maxNameChars: 128,
} as const;

export const WORKFLOW_RUNS_LIMITS = {
  maxRuns: 50,
  maxActors: 1_024,
  maxNodes: 1_024,
  maxTotalEntries: 6_144,
  maxReports: 64,
  maxReportPreviewLength: 2_048,
  maxResultPreviewLength: 2_048,
  maxErrorLength: 2_048,
  maxPendingQuestions: 32,
  maxQuestionLength: 2_048,
  maxConcurrencyKeyLength: 256,
  maxSubagentModelLength: 256,
  maxSessionIdLength: 256,
  maxConcurrencyCeiling: 1_024,
  maxActorNameLength: 128,
  maxArtifacts: 32,
  maxPhases: 128,
  maxPhaseNameLength: 128,
  maxHoles: 128,
  maxHoleTypeLength: 128,
  maxHolePromptLength: 500,
  maxInstructionsHeadLength: 240,
  maxLastToolNameLength: 64,
  maxLastToolTargetLength: 120,
} as const;

export const NamePatternSchema = z
  .object({
    head: z.string().min(1).max(128).optional(),
    tail: z.string().min(1).max(128).optional(),
  })
  .strict();
export type NamePattern = z.infer<typeof NamePatternSchema>;

export const WorkflowEdgeSchema = z
  .object({
    from: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
    to: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
    back: z.literal(true).optional(),
  })
  .strict();
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

export const CreateWorkflowCausalityGraphSchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            kind: z.enum(["ask", "world-read", "world-run", "hole"]),
            label: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxNameChars),
            labelPattern: NamePatternSchema.optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
            lane: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            lanes: z
              .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars))
              .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxLanes)
              .optional(),
            source: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars).optional(),
            phase: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars).optional(),
            repeat: z.enum(["stack", "serial"]).optional(),
            fill: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars).optional(),
          })
          .strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxSteps),
    lanes: z
      .array(
        z
          .object({
            id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            name: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxNameChars).optional(),
            namePattern: NamePatternSchema.optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxLanes),
    participants: z
      .array(
        z
          .object({
            id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            phase: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            lane: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            steps: z
              .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars))
              .min(1)
              .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxSteps),
            member: z
              .object({
                index: z.number().int().nonnegative(),
                of: z.number().int().positive(),
              })
              .strict()
              .optional(),
            many: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxParticipants),
    handoffs: z
      .array(
        WorkflowEdgeSchema.extend({
          types: z
            .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxNameChars))
            .min(1)
            .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxHandoffTypes)
            .optional(),
        }).strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxHandoffs),
    phases: z
      .array(
        z
          .object({
            id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            name: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxNameChars).optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
            alongside: z
              .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars))
              .min(1)
              .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxPhases)
              .optional(),
            fill: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars).optional(),
          })
          .strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxPhases)
      .optional(),
    phaseEdges: z.array(WorkflowEdgeSchema).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxPhaseEdges).optional(),
    phaseStreams: z
      .array(
        z
          .object({
            from: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            to: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
          })
          .strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxPhaseEdges)
      .optional(),
    holes: z
      .array(
        z
          .object({
            siteId: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars),
            name: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxNameChars),
            type: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxNameChars),
            phase: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars).optional(),
            tail: z.boolean().optional(),
          })
          .strict(),
      )
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxHoles)
      .optional(),
    exits: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars))
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxPhases)
      .optional(),
    sink: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_LIMITS.maxIdChars))
      .max(CREATE_WORKFLOW_GRAPH_LIMITS.maxSteps)
      .optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type CreateWorkflowCausalityGraph = z.infer<typeof CreateWorkflowCausalityGraphSchema>;

export const ToolCallCreateWorkflowDisplaySchema = z
  .object({
    kind: z.literal("create_workflow"),
    ok: z.boolean(),
    errorCount: z.number().int().nonnegative(),
    diagnostics: z
      .array(
        z
          .object({
            line: z.number().int().nonnegative(),
            column: z.number().int().nonnegative(),
            code: z.number().int().nonnegative(),
            message: z.string().min(1).max(2_048),
          })
          .strict(),
      )
      .max(100),
    causalityGraph: CreateWorkflowCausalityGraphSchema.optional(),
    truncated: z.boolean().optional(),
    fill: z
      .object({
        siteId: z.string().min(1).max(64),
        name: z.string().min(1).max(128),
        draftPath: z.string().min(1).max(1_024).optional(),
        line: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ToolCallCreateWorkflowDisplay = z.infer<typeof ToolCallCreateWorkflowDisplaySchema>;

export const WorkflowRunArtifactSummarySchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.enum(["file", "markdown", "chart", "table", "metrics", "board"]),
    title: z.string().max(120).optional(),
    version: z.number().int().positive(),
    contentType: z.string().max(128).optional(),
    primary: z.boolean().optional(),
    description: z.string().max(500).optional(),
  })
  .strict();
export type WorkflowRunArtifactSummary = z.infer<typeof WorkflowRunArtifactSummarySchema>;

export const WorkflowStopMetaSchema = z
  .object({
    remoteAddress: z.string().min(1).max(128).optional(),
    userAgent: z.string().min(1).max(256).optional(),
  })
  .strict();
export type WorkflowStopMeta = z.infer<typeof WorkflowStopMetaSchema>;

export const WorkflowStopRequestSchema = z
  .object({
    reason: z.enum(["user", "model", "interrupted"]).optional(),
    source: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type WorkflowStopRequest = z.infer<typeof WorkflowStopRequestSchema>;

export const WorkflowNotificationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("terminal"),
      runId: z.string().min(1).max(128),
      status: z.enum(["completed", "errored", "stopped"]),
      stopReason: z.enum(["user", "model", "provider", "interrupted", "superseded"]).optional(),
      stopSource: z.string().min(1).max(256).optional(),
      stopMeta: WorkflowStopMetaSchema.optional(),
      summary: z.string().max(500),
      result: z.string().max(4_000).optional(),
      resultForm: z.enum(["prose", "json"]).optional(),
      resultTruncated: z.boolean().optional(),
      error: z.string().max(2_000).optional(),
      reports: z
        .object({
          count: z.number().int().nonnegative(),
          shown: z.number().int().nonnegative(),
          preview: z.array(z.string().max(500)).max(8),
        })
        .strict()
        .optional(),
      artifacts: z.array(WorkflowRunArtifactSummarySchema).max(8).optional(),
      artifactsTruncated: z.boolean().optional(),
      durationMs: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("escalation"),
      runId: z.string().min(1).max(128),
      qid: z.string().min(1).max(128),
      actor: z.string().min(1).max(128),
      question: z.string().min(1).max(2_048),
      context: z.string().max(2_048).optional(),
      askedAt: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("hole"),
      runId: z.string().min(1).max(128),
      siteId: z.string().min(1).max(64),
      ordinal: z.number().int().nonnegative(),
      name: z.string().min(1).max(128),
      type: z.string().min(1).max(128),
      prompt: z.string().max(4_000).optional(),
      draftPath: z.string().max(1_024).optional(),
      line: z.number().int().positive().optional(),
      before: z.string().max(128).optional(),
      after: z.string().max(128).optional(),
      reachedAt: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("stall"),
      runId: z.string().min(1).max(128),
      sinceMs: z.number().int().nonnegative(),
      reason: z.string().max(500).optional(),
      cap: z.number().int().positive().optional(),
    })
    .strict(),
]);
export type WorkflowNotification = z.infer<typeof WorkflowNotificationSchema>;

export const DynamicWorkflowRunProgressPayloadSchema = z
  .object({
    runId: z.string().min(1).max(128),
    toolCallId: z.string().min(1).max(128).optional(),
    sequence: z.number().int().nonnegative(),
    eventType: z.string().min(1).max(64),
    payload: z.record(z.unknown()),
    actorSessionId: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxSessionIdLength).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type DynamicWorkflowRunProgressPayload = z.infer<
  typeof DynamicWorkflowRunProgressPayloadSchema
>;

export const WorkflowSettingsAdjustmentSchema = z
  .object({
    subagent_model: z.string().min(1).max(256).nullable().optional(),
    max_concurrency: z.number().int().positive().max(1_024).nullable().optional(),
  })
  .strict();
export type WorkflowSettingsAdjustment = z.infer<typeof WorkflowSettingsAdjustmentSchema>;

export const ResumeRejectionCodeSchema = z.enum([
  "not_found",
  "still_running",
  "already_running",
  "already_completed",
  "superseded",
  "not_resumable",
  "script_missing",
  "compile_failed",
  "script_mismatch",
  "script_changed",
  "args_changed",
  "model_unavailable",
  "predecessor_invalid",
]);
export type ResumeRejectionCode = z.infer<typeof ResumeRejectionCodeSchema>;
export type ResumeRejectedCode = ResumeRejectionCode;

export const SavedWorkflowMetaSchema = z
  .object({
    name: z.string().min(1).max(128),
    scope: z.enum(["project", "global"]),
    filePath: z.string().min(1).max(1_024),
    description: z.string().max(500).optional(),
    argsSchema: z.record(z.unknown()).optional(),
    subagentModel: z.string().max(256).optional(),
    maxConcurrency: z.number().int().positive().optional(),
    updatedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SavedWorkflowMeta = z.infer<typeof SavedWorkflowMetaSchema>;
