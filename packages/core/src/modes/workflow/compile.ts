import { createHash } from "node:crypto";
import {
  analyzeWorkflowScript,
  buildAskSpecs,
  checkSiteStability,
  collectActorBudgetDiagnostics,
  collectActorModels,
  collectArtifactDeclarations,
  collectDiagnostics,
  collectDuplicateActorNames,
  collectFacadeMisuse,
  collectHoleDiagnostics,
  collectPhaseMarkerDiagnostics,
  collectPhaseNames,
  collectSitePhases,
  collectSites,
  collectWorldRunCommands,
  createWorkflowProgram,
  encodeAnalysisCore,
  FANOUT_ACTOR_NAME_CODE,
  interpret,
  lowerWorkflow,
  spliceHoleBody,
  synthesizeAskSchemas,
  type AnalysisCore,
  type AnalysisCoreJson,
  type AskSpec,
  type CausalityGraph,
  type CompileDiagnostic,
  type ControlFlowGraph,
  type DeclaredArtifact,
  type HandoffGraph,
  type ModelReference,
  type SiteGraph,
  type SiteTable,
  type WorldRunCommands,
} from "@plexus/workflow-engine";
import {
  boundCausalityGraph,
  causalityGraphToMermaid,
  controlFlowToMermaid,
  handoffGraphToMermaid,
  phaseFlowToMermaid,
  projectControlFlow,
  projectHandoffGraph,
  projectCausalityGraph,
  projectSiteGraph,
  toActorGraph,
  type CreateWorkflowCausalityGraph,
} from "@plexus/workflow-engine/projections";

export interface CompiledWorkflowArtifact {
  ok: boolean;
  scriptHash: string;
  diagnostics: CompileDiagnostic[];
  askSpecs: Map<string, AskSpec>;
  sitePhases: ReadonlyMap<string, string>;
  phaseNames: string[];
  openHolePhaseIndices: number[];
  declaredArtifacts: DeclaredArtifact[];
  worldRunCommands: WorldRunCommands;
  modelReferences: ModelReference[];
  loweredJs?: string;
  holeBodies?: Record<string, string>;
  core?: AnalysisCore;
  coreJson?: AnalysisCoreJson;
  graph?: SiteGraph;
  causality?: CausalityGraph;
  flow?: ControlFlowGraph;
  handoff?: HandoffGraph;
  boundedGraph?: CreateWorkflowCausalityGraph;
  mermaid?: {
    causality: string;
    handoff: string;
    controlFlow: string;
    phaseFlow: string;
  };
  table?: SiteTable;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Single-pass compiler combining TS diagnostics, facade checks, schema synthesis,
 * 4-graph interpretation, bounded UI display graph, and `__host` lowering.
 */
export function compileWorkflowOnce(scriptText: string): CompiledWorkflowArtifact {
  const scriptHash = sha256Hex(scriptText);
  const workflow = createWorkflowProgram(scriptText);
  const typeDiagnostics = collectDiagnostics(workflow.program);

  if (typeDiagnostics.length > 0) {
    return {
      ok: false,
      scriptHash,
      diagnostics: typeDiagnostics,
      askSpecs: new Map(),
      sitePhases: new Map(),
      phaseNames: [],
      openHolePhaseIndices: [],
      declaredArtifacts: [],
      worldRunCommands: { commands: [], diagnostics: [] },
      modelReferences: [],
    };
  }

  const table = collectSites(workflow);
  const misuse = collectFacadeMisuse(workflow, table);
  if (misuse.length > 0) {
    return {
      ok: false,
      scriptHash,
      diagnostics: misuse,
      askSpecs: new Map(),
      sitePhases: new Map(),
      phaseNames: [],
      openHolePhaseIndices: [],
      declaredArtifacts: [],
      worldRunCommands: { commands: [], diagnostics: [] },
      modelReferences: [],
      table,
    };
  }

  const worldRun = collectWorldRunCommands(workflow, table);
  const artifacts = collectArtifactDeclarations(workflow, table);
  const models = collectActorModels(workflow, table);
  const schemaSynthesis = synthesizeAskSchemas(workflow, table);

  const diagnostics: CompileDiagnostic[] = [
    ...worldRun.diagnostics,
    ...artifacts.diagnostics,
    ...models.diagnostics,
    ...collectActorBudgetDiagnostics(workflow, table),
    ...collectPhaseMarkerDiagnostics(workflow, table),
    ...collectHoleDiagnostics(workflow, table),
    ...collectDuplicateActorNames(workflow, table),
    ...schemaSynthesis.diagnostics,
  ];

  const withholding = diagnostics.filter((d) => d.code !== FANOUT_ACTOR_NAME_CODE);
  if (withholding.length > 0) {
    return {
      ok: false,
      scriptHash,
      diagnostics,
      askSpecs: new Map(),
      sitePhases: new Map(),
      phaseNames: [],
      openHolePhaseIndices: [],
      declaredArtifacts: artifacts.declaredArtifacts,
      worldRunCommands: worldRun,
      modelReferences: models.references,
      table,
    };
  }

  const core = interpret(workflow, table);
  const graph = projectSiteGraph(core);
  const causality = projectCausalityGraph(core, graph);
  const flow = projectControlFlow(core);
  const handoff = projectHandoffGraph(core, causality, graph);
  void toActorGraph(graph);

  const boundedGraph = boundCausalityGraph(causality, flow, handoff);
  const sitePhases = collectSitePhases(core);
  const { phaseNames, holes } = collectPhaseNames(flow);
  const askSpecs = buildAskSpecs(table, schemaSynthesis.schemas);

  const ok = diagnostics.length === 0;
  const lowered = ok ? lowerWorkflow(workflow, table) : undefined;

  return {
    ok,
    scriptHash,
    diagnostics,
    askSpecs,
    sitePhases,
    phaseNames,
    openHolePhaseIndices: holes,
    declaredArtifacts: artifacts.declaredArtifacts,
    worldRunCommands: worldRun,
    modelReferences: models.references,
    ...(lowered !== undefined ? { loweredJs: lowered.code, holeBodies: lowered.holeBodies } : {}),
    core,
    coreJson: encodeAnalysisCore(core),
    graph,
    causality,
    flow,
    handoff,
    boundedGraph,
    mermaid: {
      causality: causalityGraphToMermaid(causality),
      handoff: handoffGraphToMermaid(handoff),
      controlFlow: controlFlowToMermaid(flow),
      phaseFlow: phaseFlowToMermaid(flow),
    },
    table,
  };
}

export interface HoleCompileResult {
  ok: boolean;
  effectiveScript?: string;
  compiled?: CompiledWorkflowArtifact;
  error?: string;
  diagnostics?: CompileDiagnostic[];
}

/**
 * Splices a `hole<T>()` body into `scriptText`, recompiles in a single pass,
 * and verifies preexisting site IDs remain stable across the patch.
 */
export function compileHolePatch(
  scriptText: string,
  holeSiteId: string,
  body: string,
): HoleCompileResult {
  const before = analyzeWorkflowScript(scriptText);
  if (!before.ok) {
    return { ok: false, error: "Original script failed analysis", diagnostics: before.diagnostics };
  }
  const prevWorkflow = createWorkflowProgram(scriptText);
  const prevTable = collectSites(prevWorkflow);

  const spliced = spliceHoleBody(scriptText, prevTable, holeSiteId, body);
  if (!spliced) {
    return { ok: false, error: `Hole site ${holeSiteId} not found or already filled` };
  }

  const nextCompiled = compileWorkflowOnce(spliced.text);
  if (!nextCompiled.ok || !nextCompiled.table) {
    return {
      ok: false,
      error: "Hole fill compilation failed",
      diagnostics: nextCompiled.diagnostics,
    };
  }

  const stability = checkSiteStability(
    prevTable,
    nextCompiled.table,
    holeSiteId,
    spliced.insertedAtLine,
    spliced.insertedLines,
  );
  if (!stability.ok) {
    return { ok: false, error: `Hole fill shifted existing site IDs: ${stability.detail}` };
  }

  return {
    ok: true,
    effectiveScript: spliced.text,
    compiled: nextCompiled,
  };
}
