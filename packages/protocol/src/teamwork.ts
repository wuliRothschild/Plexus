import { z } from "zod";
import { ModelTargetSchema } from "./adapter.js";

export const TEAMWORK_STAGES = [
  "Intake",
  "Specification",
  "Plan & Shard",
  "Execution",
  "Independent Verification",
  "Delivery",
] as const;

export const DEFAULT_TEAMWORK_STAGES = TEAMWORK_STAGES;

export const DEFAULT_TEAM_ROLES = [
  "Lead",
  "Architect",
  "Implementer",
  "Reviewer",
  "Verifier",
] as const;

export const TeamworkStageSchema = z.string().trim().min(1).max(120);
export type TeamworkStage = z.infer<typeof TeamworkStageSchema>;

export const TeamRoleSchema = z.string().trim().min(1).max(120);
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const StageExecutionModeSchema = z.enum(["manual", "workflow", "kanban", "hybrid"]);
export type StageExecutionMode = z.infer<typeof StageExecutionModeSchema>;

export const StageSpecSchema = z
  .object({
    id: TeamworkStageSchema,
    label: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(1_000).optional(),
    mode: StageExecutionModeSchema.default("hybrid"),
    roles: z.array(TeamRoleSchema).max(32).default([]),
    validateSpec: z.boolean().optional(),
    loopBackTo: z.array(TeamworkStageSchema).max(16).default([]),
    requiresHumanApproval: z.boolean().default(false),
  })
  .strict();
export type StageSpec = z.infer<typeof StageSpecSchema>;

export const DEFAULT_TEAMWORK_STAGE_SPECS: StageSpec[] = [
  { id: "Intake", mode: "hybrid", roles: ["Lead"], loopBackTo: [], requiresHumanApproval: false },
  {
    id: "Specification",
    mode: "hybrid",
    roles: ["Lead", "Architect"],
    validateSpec: true,
    loopBackTo: ["Intake"],
    requiresHumanApproval: false,
  },
  { id: "Plan & Shard", mode: "workflow", roles: ["Architect", "Lead"], loopBackTo: ["Specification"], requiresHumanApproval: false },
  { id: "Execution", mode: "kanban", roles: ["Implementer"], loopBackTo: ["Plan & Shard"], requiresHumanApproval: false },
  {
    id: "Independent Verification",
    mode: "hybrid",
    roles: ["Verifier", "Reviewer"],
    validateSpec: true,
    loopBackTo: ["Execution"],
    requiresHumanApproval: false,
  },
  { id: "Delivery", mode: "manual", roles: ["Lead"], loopBackTo: [], requiresHumanApproval: false },
];

export const StageLoopEventSchema = z
  .object({
    from: TeamworkStageSchema,
    to: TeamworkStageSchema,
    reason: z.string().max(1_000).optional(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type StageLoopEvent = z.infer<typeof StageLoopEventSchema>;

export const SpecProviderKindSchema = z.enum(["openspec", "markdown", "none"]);
export type SpecProviderKind = z.infer<typeof SpecProviderKindSchema>;

export const StageGateSchema = z
  .object({
    id: z.string().min(1).max(128),
    stage: TeamworkStageSchema,
    description: z.string().min(1).max(500),
    passed: z.boolean().default(false),
    required: z.boolean().optional(),
    interactionId: z.string().max(128).optional(),
    verifierSessionId: z.string().max(256).optional(),
    evidence: z.string().max(4_000).optional(),
    checkedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type StageGate = z.infer<typeof StageGateSchema>;

export const TeamMemberSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    role: TeamRoleSchema,
    target: ModelTargetSchema.optional(),
    sessionId: z.string().max(256).optional(),
  })
  .strict();
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const SpecWorkItemSchema = z
  .object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(500),
    done: z.boolean(),
    sourcePath: z.string().max(1_024).optional(),
  })
  .strict();
export type SpecWorkItem = z.infer<typeof SpecWorkItemSchema>;

export const SpecValidationResultSchema = z
  .object({
    ok: z.boolean(),
    provider: SpecProviderKindSchema,
    summary: z.string().max(2_048),
    issues: z.array(z.string().max(500)).max(64).default([]),
  })
  .strict();
export type SpecValidationResult = z.infer<typeof SpecValidationResultSchema>;

export interface SpecProvider {
  readonly kind: SpecProviderKind;
  detect(cwd: string): Promise<boolean>;
  listWorkItems(cwd: string, changeId?: string): Promise<SpecWorkItem[]>;
  syncStatus(
    cwd: string,
    updates: Array<{ id: string; done: boolean }>,
    changeId?: string,
  ): Promise<void>;
  validateGate(cwd: string, changeId?: string): Promise<SpecValidationResult>;
}

export const TeamRunSchema = z
  .object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(240),
    cwd: z.string().min(1).max(1_024),
    stages: z.array(StageSpecSchema).min(1).max(64).optional(),
    currentStage: TeamworkStageSchema.default("Intake"),
    specProvider: SpecProviderKindSchema.default("none"),
    specChangeId: z.string().max(128).optional(),
    roster: z.array(TeamMemberSchema).max(128).default([]),
    gates: z.array(StageGateSchema).max(256).default([]),
    loopHistory: z.array(StageLoopEventSchema).max(128).optional(),
    linkedWorkflowRunIds: z.array(z.string().min(1).max(128)).max(64).default([]),
    linkedBoardIds: z.array(z.string().min(1).max(128)).max(32).default([]),
    status: z.enum(["active", "blocked", "completed", "cancelled"]).default("active"),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((run, ctx) => {
    const stages = run.stages && run.stages.length > 0 ? run.stages : DEFAULT_TEAMWORK_STAGE_SPECS;
    const seen = new Set<string>();
    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i]!;
      if (seen.has(stage.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", i, "id"],
          message: `Duplicate Teamwork stage id "${stage.id}"`,
        });
      }
      seen.add(stage.id);
    }
    if (!seen.has(run.currentStage)) {
      ctx.addIssue({
        code: "custom",
        path: ["currentStage"],
        message: `currentStage "${run.currentStage}" does not exist in configured stages`,
      });
    }
    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i]!;
      for (const target of stage.loopBackTo ?? []) {
        if (!seen.has(target)) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "loopBackTo"],
            message: `Stage "${stage.id}" references unknown loopBackTo target "${target}"`,
          });
        }
      }
    }
  });
export type TeamRun = z.infer<typeof TeamRunSchema>;

/** Resolves effective stage specifications for a `TeamRun`, falling back to default 6 stages. */
export function resolveTeamStages(run?: Pick<TeamRun, "stages">): StageSpec[] {
  return run?.stages && run.stages.length > 0 ? run.stages : DEFAULT_TEAMWORK_STAGE_SPECS;
}
