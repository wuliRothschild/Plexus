import type { WorkflowRunState } from "@plexus/workflow-engine/projections";

export interface WorkflowRunControlFlags {
  canPause: boolean;
  canResume: boolean;
}

export interface WorkflowRunSettingsUpdate {
  maxConcurrency: number;
  subagentModel: string | null;
}

export interface WorkflowRunConcurrencyDisplay {
  current: number;
  defaultConcurrency: number;
}

/**
 * Computes consistent Pause and Resume availability for a workflow run across sidebar,
 * digest card, and side-pane controls without duplicating lifecycle rules.
 */
export function getWorkflowRunControlFlags(
  run: Pick<WorkflowRunState, "status" | "stopReason">,
): WorkflowRunControlFlags {
  const canPause = run.status === "running" || run.status === "pending";
  const canResume =
    (run.status === "stopped" && run.stopReason !== "superseded") || run.status === "errored";
  return { canPause, canResume };
}

/** Returns whether a run accepts live/stopped settings edits (not completed or superseded). */
export function canEditWorkflowRunSettings(
  run: Pick<WorkflowRunState, "status" | "stopReason">,
): boolean {
  return run.status !== "completed" && !(run.status === "stopped" && run.stopReason === "superseded");
}

/**
 * Resolves a workflow run's own configured concurrency limit (`concurrency.limit`) and default ceiling,
 * avoiding confusion with shared adaptive bucket `concurrency.cap`.
 */
export function getWorkflowRunConcurrency(
  run: Pick<WorkflowRunState, "concurrency" | "concurrencyCeiling">,
  fallback = 4,
): WorkflowRunConcurrencyDisplay {
  const defaultConcurrency = run.concurrencyCeiling ?? run.concurrency?.ceiling ?? fallback;
  const current = run.concurrency?.limit ?? defaultConcurrency ?? run.concurrency?.cap ?? fallback;
  return { current, defaultConcurrency };
}
