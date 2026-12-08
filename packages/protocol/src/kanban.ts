import { z } from "zod";
import { ModelTargetSchema } from "./adapter.js";

export const KANBAN_COLUMNS = [
  "Backlog",
  "Ready",
  "In Progress",
  "Review",
  "Done",
  "Blocked",
] as const;

export const KanbanColumnSchema = z.enum(KANBAN_COLUMNS);
export type KanbanColumn = z.infer<typeof KanbanColumnSchema>;

export const WorkspaceIsolationModeSchema = z.enum(["inherit", "share", "branch"]);
export type WorkspaceIsolationMode = z.infer<typeof WorkspaceIsolationModeSchema>;

export const OrchestratorPolicySchema = z
  .object({
    readOnlyCoordinator: z.boolean().default(false),
    disallowedCoordinatorTools: z
      .array(z.string().min(1).max(64))
      .default(["write_file", "edit_file", "delete_file", "run_destructive_shell"]),
    requireReviewGateBeforeDone: z.boolean().default(false),
  })
  .strict();
export type OrchestratorPolicy = z.infer<typeof OrchestratorPolicySchema>;

export const KanbanBoardSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    cwd: z.string().min(1).max(1_024),
    wipLimits: z.record(KanbanColumnSchema, z.number().int().positive()).default({
      "In Progress": 4,
      Review: 4,
    }),
    policy: OrchestratorPolicySchema.default({}),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type KanbanBoard = z.infer<typeof KanbanBoardSchema>;

export const CardLeaseSchema = z
  .object({
    cardId: z.string().min(1).max(128),
    workerSessionId: z.string().min(1).max(256),
    leaseToken: z.string().min(1).max(128),
    acquiredAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    lastHeartbeatAt: z.number().int().nonnegative(),
  })
  .strict();
export type CardLease = z.infer<typeof CardLeaseSchema>;

export const KanbanCardSchema = z
  .object({
    id: z.string().min(1).max(128),
    boardId: z.string().min(1).max(128),
    title: z.string().min(1).max(240),
    description: z.string().max(16_384).default(""),
    acceptanceCriteria: z.array(z.string().max(1_024)).max(32).default([]),
    column: KanbanColumnSchema.default("Backlog"),
    priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
    dependsOn: z.array(z.string().min(1).max(128)).max(32).default([]),
    target: ModelTargetSchema.optional(),
    workspaceMode: WorkspaceIsolationModeSchema.default("inherit"),
    workspacePath: z.string().max(1_024).optional(),
    assigneeSessionId: z.string().max(256).optional(),
    assigneeName: z.string().max(128).optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type KanbanCard = z.infer<typeof KanbanCardSchema>;

export const SwarmMentionEventSchema = z
  .object({
    id: z.string().min(1).max(128),
    boardId: z.string().min(1).max(128),
    cardId: z.string().min(1).max(128).optional(),
    fromSessionId: z.string().min(1).max(256),
    mentions: z.array(z.string().min(1).max(128)).min(1).max(32),
    message: z.string().min(1).max(16_384),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type SwarmMentionEvent = z.infer<typeof SwarmMentionEventSchema>;
