export const CREATE_WORKFLOW_GRAPH_MAX_STEPS = 512;
export const CREATE_WORKFLOW_GRAPH_MAX_LANES = 256;
export const CREATE_WORKFLOW_GRAPH_MAX_PARTICIPANTS = 512;
export const CREATE_WORKFLOW_GRAPH_MAX_HANDOFFS = 1_024;
export const CREATE_WORKFLOW_GRAPH_MAX_HANDOFF_TYPES = 8;
export const CREATE_WORKFLOW_GRAPH_MAX_PHASES = 128;
export const CREATE_WORKFLOW_GRAPH_MAX_PHASE_EDGES = 512;
export const CREATE_WORKFLOW_GRAPH_MAX_HOLES = 128;
export const CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS = 64;
export const CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS = 128;

export interface CreateWorkflowNamePattern {
  head?: string;
  tail?: string;
}

export interface CreateWorkflowEdge {
  from: string;
  to: string;
  back?: true;
}

export interface CreateWorkflowStep {
  id: string;
  kind: "ask" | "world-read" | "world-run" | "hole";
  label: string;
  labelPattern?: CreateWorkflowNamePattern;
  line?: number;
  column?: number;
  lane: string;
  lanes?: string[];
  source?: string;
  phase?: string;
  repeat?: "stack" | "serial";
  fill?: string;
}

export interface CreateWorkflowLane {
  id: string;
  name?: string;
  namePattern?: CreateWorkflowNamePattern;
  line?: number;
  column?: number;
}

export interface CreateWorkflowParticipant {
  id: string;
  phase: string;
  lane: string;
  steps: string[];
  member?: { index: number; of: number };
  many?: true;
}

export interface CreateWorkflowHandoff extends CreateWorkflowEdge {
  types?: string[];
}

export interface CreateWorkflowPhase {
  id: string;
  name?: string;
  line?: number;
  column?: number;
  alongside?: string[];
  fill?: string;
}

export interface CreateWorkflowStream {
  from: string;
  to: string;
}

export interface CreateWorkflowHole {
  siteId: string;
  name: string;
  type: string;
  phase?: string;
  tail?: boolean;
}

export interface CreateWorkflowCausalityGraph {
  steps: CreateWorkflowStep[];
  lanes: CreateWorkflowLane[];
  participants: CreateWorkflowParticipant[];
  handoffs: CreateWorkflowHandoff[];
  phases?: CreateWorkflowPhase[];
  phaseEdges?: CreateWorkflowEdge[];
  phaseStreams?: CreateWorkflowStream[];
  holes?: CreateWorkflowHole[];
  exits?: string[];
  sink?: string[];
  truncated?: boolean;
}

export type ToolCallCreateWorkflowCausalityGraph = CreateWorkflowCausalityGraph;
