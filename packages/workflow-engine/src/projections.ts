/**
 * 浏览器安全的纯投影桶：
 * `@zcode/dynamic-workflow/projections`。
 *
 * 下游浏览器端消费者把 `AnalysisCore` 冻结成 core.json，在浏览器里解码后现场重算站点图 / 因果图 /
 * CFG / 交接图 / actor 图，再用 `*ToMermaid` 或 display 契约画出来。那条链上不能有
 * `typescript`——它是分析器铸造 core 时才需要的编译器，几 MB 大，也不该进前端包。
 *
 * 因此这里**只**再导出运行时不 import `typescript` 的模块：core 的类型与规范文本、JSON
 * 编解码、五个投影、归约器、mermaid 与文本序列化器、图类型。`analyzeWorkflowScript`、
 * 编译器、lowering、引擎一概不在——它们走根导出。
 */
export {
  isActorSite,
  serializeCore,
  type AnalysisCore,
  type CoreActorSite,
  type CoreAskSite,
  type CoreFacts,
  type CoreFanoutSite,
  type CoreHoleSite,
  type CoreSimpleSite,
  type CoreSites,
  type CoreTypes,
} from "./analysis/core.js";
export {
  decodeAnalysisCore,
  encodeAnalysisCore,
  type AnalysisCoreJson,
  type MapEntries,
} from "./analysis/core-json.js";
export type {
  ActorEvent,
  ControlFact,
  IssueEvent,
  JumpEvent,
  MarkEvent,
  OrderEvent,
  OrderRegion,
  OrderTrace,
  PhaseInfo,
  SettleEvent,
} from "./analysis/causality-order.js";
export {
  isStructuralRegionKind,
  UNPHASED_ID,
  type JumpKind,
  type RegionKind,
  type StructuralRegionKind,
  type TraceRegionKind,
} from "./analysis/constants.js";
export { projectSiteGraph } from "./analysis/graph.js";
export { toActorGraph, type ActorEdge, type ActorGraph, type ActorNode } from "./analysis/actor-graph.js";
export {
  MAIN_LANE,
  projectCausalityGraph,
  SINK_ID,
  UNKNOWN_LANE,
  WORKSPACE_LANE,
  type CausalityGraph,
  type Certainty,
  type Lane,
  type NamePattern,
  type OrderEdge,
  type OrderKind,
  type Phase,
  type Region,
  type Step,
  type StepKind,
} from "./analysis/causality-graph.js";
export { reduceOrdering, type ReducibleEdge } from "./analysis/causality-reduce.js";
export {
  FLOW_ABORT,
  FLOW_ENTRY,
  FLOW_SINK,
  projectControlFlow,
  type ControlFlowGraph,
  type FlowEdge,
  type FlowEdgeKind,
  type FlowHole,
  type FlowNode,
  type FlowNodeKind,
  type FlowPhase,
  type FlowVia,
} from "./analysis/flow-graph.js";
export {
  FANOUT_EXPAND_CAP,
  projectHandoffGraph,
  UNPHASED,
  type Handoff,
  type HandoffGraph,
  type HandoffParticipant,
} from "./analysis/handoff-graph.js";
export {
  actorGraphToMermaid,
  causalityGraphToMermaid,
  controlFlowToMermaid,
  handoffGraphToMermaid,
  phaseFlowToMermaid,
  phaseGraphToMermaid,
  siteGraphToMermaid,
} from "./analysis/mermaid.js";
export {
  serializeActorGraph,
  serializeCausalityGraph,
  serializeControlFlow,
  serializeGraph,
  serializeHandoffGraph,
} from "./analysis/serialize.js";
export type { ActorSite, SiteEdge, SiteGraph, SiteKind, SiteLoc, SiteNode } from "./analysis/types.js";
export {
  boundCausalityGraph,
} from "./projections-ui/create-workflow-graph-bounds.js";
export { foldPhaseEdges, type RawEdge } from "./projections-ui/create-workflow-graph-fold.js";
export {
  CREATE_WORKFLOW_GRAPH_MAX_HANDOFFS,
  CREATE_WORKFLOW_GRAPH_MAX_HANDOFF_TYPES,
  CREATE_WORKFLOW_GRAPH_MAX_HOLES,
  CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS,
  CREATE_WORKFLOW_GRAPH_MAX_LANES,
  CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS,
  CREATE_WORKFLOW_GRAPH_MAX_PARTICIPANTS,
  CREATE_WORKFLOW_GRAPH_MAX_PHASES,
  CREATE_WORKFLOW_GRAPH_MAX_PHASE_EDGES,
  CREATE_WORKFLOW_GRAPH_MAX_STEPS,
  type CreateWorkflowCausalityGraph,
  type CreateWorkflowEdge,
  type CreateWorkflowHandoff,
  type CreateWorkflowHole,
  type CreateWorkflowLane,
  type CreateWorkflowNamePattern,
  type CreateWorkflowParticipant,
  type CreateWorkflowPhase,
  type CreateWorkflowStep,
  type CreateWorkflowStream,
} from "./projections-ui/create-workflow-display.js";
export {
  WORKFLOW_ARTIFACT_LIMITS,
  WORKFLOW_RUNS_LEGACY_LIMITS,
  WORKFLOW_RUNS_LIMITS,
  canonicalWorkflowRun,
  clampWorkflowRunsForLegacy,
  readProviderStopDetails,
  reduceWorkflowRunsState,
  workflowRunStepCounts,
  type WorkflowRunActor,
  type WorkflowRunArtifactSummary,
  type WorkflowRunConcurrency,
  type WorkflowRunHole,
  type WorkflowRunNode,
  type WorkflowRunPendingQuestion,
  type WorkflowRunPhase,
  type WorkflowRunProgressEnvelope,
  type WorkflowRunReport,
  type WorkflowRunState,
  type WorkflowRunsState,
  type WorkflowRunUsage,
} from "./projections-ui/workflow-runs/zcode-protocol-index.js";
export {
  buildWorkflowTimeline,
  type TimelineArc,
  type TimelineBand,
  type TimelineInk,
  type TimelinePill,
  type TimelineRail,
  type TimelineStation,
  type WorkflowTimelineModel,
} from "./projections-ui/workflow-timeline/timeline-model.js";
export {
  STATION_GAP,
  STATION_PITCH,
  STATION_WIDTH,
  timelineLayout,
  timelineWidth,
  type TimelineLayout,
} from "./projections-ui/workflow-timeline/timeline-geometry.js";
export {
  spineLayout,
  SPINE_JOINT_PX,
  SPINE_TRACK_X,
  type SpineJoint,
  type SpineLayout,
  type SpineRailPiece,
  type SpineSection,
} from "./projections-ui/workflow-timeline/workflowRunSpine.js";
export { workflowCardDetail, workflowSummaryParts } from "./projections-ui/workflow-timeline/timeline-summary.js";
export type { StepRunStatus, WorkflowCausalityGraphData } from "./projections-ui/workflow-graph/types.js";
