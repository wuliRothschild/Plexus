export {
  MergeConflictError,
  WorkspaceManager,
  type WorkspaceDiffReport,
  type WorkspaceRecord,
} from "./workspace-manager.js";
export {
  TOPIC_GIT_CHECKPOINT,
  captureHiddenGitCheckpoint,
  listHiddenGitCheckpoints,
  type CaptureGitCheckpointInput,
  type CaptureGitCheckpointResult,
  type HiddenGitCheckpointRecord,
} from "./git-checkpoint.js";
export {
  TurnRollbackManager,
  type BeginTurnRollbackInput,
  type RollbackTurnResult,
} from "./turn-rollback.js";
