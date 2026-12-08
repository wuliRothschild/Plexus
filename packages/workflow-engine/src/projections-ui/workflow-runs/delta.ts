import type {
  WorkflowRunActor,
  WorkflowRunNode,
  WorkflowRunState,
  WorkflowRunsState,
} from "./workflow-runs.js";

export type WorkflowRunHeaderKey = Exclude<keyof WorkflowRunState, "actors" | "nodes">;

export interface WorkflowRunEntryRef {
  siteId: string;
  ordinal: number;
}

export interface WorkflowRunRemovedDelta {
  op: "workflowRun.removed";
  runId: string;
  revision: number;
}

export interface WorkflowRunUpdatedDelta {
  op: "workflowRun.updated";
  runId: string;
  revision: number;
  run?: Partial<Pick<WorkflowRunState, WorkflowRunHeaderKey>>;
  cleared?: WorkflowRunHeaderKey[];
  removedActors?: WorkflowRunEntryRef[];
  removedNodes?: WorkflowRunEntryRef[];
  actors?: WorkflowRunActor[];
  nodes?: WorkflowRunNode[];
}

export type ConversationDelta =
  | WorkflowRunRemovedDelta
  | WorkflowRunUpdatedDelta
  | {
      op: "state.updated";
      patch: { workflowRuns: WorkflowRunsState };
    };
