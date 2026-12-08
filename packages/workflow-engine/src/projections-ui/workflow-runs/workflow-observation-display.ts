export const WORKFLOW_RUN_STOP_REASONS = [
  "user",
  "model",
  "provider",
  "interrupted",
  "superseded",
] as const;
export type WorkflowRunStopReasonValue = (typeof WORKFLOW_RUN_STOP_REASONS)[number];
