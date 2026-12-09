import type { WorkflowRunState } from "@plexus/workflow-engine/projections";

export interface WorkflowRunControlFlags {
  canPause: boolean;
  canResume: boolean;
}

export type EffectiveWorkflowStatus = WorkflowRunState["status"] | "waiting";

/**
 * Returns true when an active run has one or more checkpoints (`hole<T>()`) waiting on human review.
 */
export function isWorkflowWaitingForHole(
  run: Pick<WorkflowRunState, "status" | "holes">,
): boolean {
  return (
    (run.status === "running" || run.status === "pending") &&
    Boolean(run.holes?.some((h) => h.state === "waiting"))
  );
}

/**
 * Resolves the UI-facing status of a workflow run so paused-on-hole runs surface as `"waiting"`
 * rather than misleadingly claiming `"running"`.
 */
export function getEffectiveWorkflowStatus(
  run: Pick<WorkflowRunState, "status" | "holes">,
): EffectiveWorkflowStatus {
  return isWorkflowWaitingForHole(run) ? "waiting" : run.status;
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
