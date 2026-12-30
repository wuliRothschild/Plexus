import type { ProviderStopDetails } from "../../engine/run-terminal.js";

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

export const WORKFLOW_RUNS_LEGACY_LIMITS = {
  maxActors: 256,
  maxNodes: 256,
} as const;

export interface WorkflowRunArtifactSummary {
  id: string;
  kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board";
  title?: string;
  version: number;
  contentType?: string;
  bytes?: number;
  itemCount?: number;
  primary?: true;
}

export interface WorkflowRunPhase {
  name: string;
  rounds: number;
}

export interface WorkflowRunUnlistedPhase {
  phaseName?: string;
  actors: number;
  actorsSettled?: number;
  actorsFailed?: number;
  settled: number;
}

export interface WorkflowRunUsage {
  spentTokens: number;
  nodesUsed: number;
  nodesUnlisted?: number;
  nodesUnlistedSettled?: number;
}

export interface WorkflowRunActor {
  siteId: string;
  ordinal: number;
  name?: string;
  sessionId?: string;
  status: "waiting" | "running" | "completed";
  phaseName?: string;
  model?: string;
}

export interface WorkflowRunNodeLastTool {
  name: string;
  target?: string;
}

export interface WorkflowRunNode {
  siteId: string;
  ordinal: number;
  kind?: "ask" | "world-read" | "world-run";
  phase: "queued" | "dispatched" | "executing" | "waiting" | "repairing" | "nudged" | "settled";
  outcome?: "ok" | "failed" | "cancelled";
  cached?: boolean;
  actorSiteId?: string;
  actorOrdinal?: number;
  phaseName?: string;
  instructionsHead?: string;
  turn?: number;
  toolCalls?: number;
  lastTool?: WorkflowRunNodeLastTool;
}

export interface WorkflowRunConcurrency {
  key?: string;
  cap: number;
  ceiling: number;
  limit?: number;
  cooldownMs?: number;
}

export interface WorkflowRunReport {
  siteId: string;
  ordinal: number;
  preview: string;
  artifactId?: string;
}

export interface WorkflowRunPendingQuestion {
  qid: string;
  actorSiteId?: string;
  actorOrdinal?: number;
  actorName?: string;
  question: string;
  context?: string;
  askedAt?: number;
}

export interface WorkflowRunHole {
  siteId: string;
  ordinal: number;
  name: string;
  type?: string;
  prompt?: string;
  state: "waiting" | "filled";
  since?: number;
  filledAt?: number;
  filledBy?: string;
}

export interface WorkflowRunState {
  runId: string;
  toolCallId?: string;
  status: "pending" | "running" | "completed" | "errored" | "stopped";
  stopReason?: "user" | "model" | "provider" | "interrupted" | "superseded";
  stopSource?: string;
  providerStop?: ProviderStopDetails;
  resumedFrom?: string;
  supersededBy?: string;
  usage: WorkflowRunUsage;
  error?: string;
  resumable?: true;
  resultPreview?: string;
  actors: WorkflowRunActor[];
  nodes: WorkflowRunNode[];
  reports?: WorkflowRunReport[];
  pendingQuestions?: WorkflowRunPendingQuestion[];
  concurrency?: WorkflowRunConcurrency;
  concurrencyCeiling?: number;
  subagentModel?: string;
  artifacts?: WorkflowRunArtifactSummary[];
  phases?: WorkflowRunPhase[];
  currentPhase?: string;
  phaseNames?: string[];
  phaseAlongside?: number[][];
  phaseHoles?: number[];
  holes?: WorkflowRunHole[];
  unlistedByPhase?: WorkflowRunUnlistedPhase[];
  truncated?: boolean;
  lastEventSequence: number;
}

export interface WorkflowRunsState {
  revision: number;
  runs: WorkflowRunState[];
}

export const WORKFLOW_RUN_FIELD_ORDER: readonly (keyof WorkflowRunState)[] = [
  "runId",
  "toolCallId",
  "status",
  "stopReason",
  "stopSource",
  "providerStop",
  "resumedFrom",
  "supersededBy",
  "usage",
  "error",
  "resumable",
  "resultPreview",
  "actors",
  "nodes",
  "reports",
  "pendingQuestions",
  "concurrency",
  "concurrencyCeiling",
  "subagentModel",
  "artifacts",
  "phases",
  "currentPhase",
  "phaseNames",
  "phaseAlongside",
  "phaseHoles",
  "holes",
  "unlistedByPhase",
  "truncated",
  "lastEventSequence",
] as const;

export const WORKFLOW_RUN_REQUIRED_HEADERS = new Set<string>([
  "runId",
  "status",
  "usage",
  "lastEventSequence",
]);
