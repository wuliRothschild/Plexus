import { describe, expect, it } from "vitest";
import { analyzeWorkflowScript, compileWorkflowScript } from "../src/index.js";
import {
  boundCausalityGraph,
  buildWorkflowTimeline,
  reduceWorkflowRunsState,
  spineLayout,
} from "../src/projections.js";

describe("ZCode v4.0.0 projections-ui integration", () => {
  it("compiles a workflow with holes & phases, bounds display graph, reduces run events, and builds horizontal + spine timelines", () => {
    const script = `
interface DraftResult {
  notes: string;
}

const researcher = agent("Researcher", { system: "Inspect codebase", budget: { webSearch: 8 } });
const reviewer = agent("Reviewer", { system: "Review findings" });

phase("Discover");
const a = await researcher.ask<DraftResult>("Gather facts");

phase("Review");
const b = await reviewer.ask<string>(\`Verify \${a.notes}\`);

const verdict = await hole<boolean>("human_gate", "Approve findings?");
return { a, b, verdict };
`;
    const compiled = compileWorkflowScript(script);
    expect(compiled.ok).toBe(true);
    expect(compiled.diagnostics).toEqual([]);

    const analysis = analyzeWorkflowScript(script);
    expect(analysis.ok).toBe(true);
    expect(analysis.causality).toBeDefined();
    expect(analysis.flow).toBeDefined();
    expect(analysis.handoff).toBeDefined();

    const displayGraph = boundCausalityGraph(
      analysis.causality!,
      analysis.flow!,
      analysis.handoff!,
    );
    expect(displayGraph.phases?.length).toBeGreaterThanOrEqual(2);
    expect(displayGraph.holes?.length).toBe(1);

    let runsState = reduceWorkflowRunsState(undefined, {
      runId: "dwfrun-ui-1",
      sequence: 1,
      eventType: "run-started",
      payload: {
        status: "running",
        caps: { maxConcurrency: 4 },
      },
    })!;
    expect(runsState.runs).toHaveLength(1);

    runsState = reduceWorkflowRunsState(runsState, {
      runId: "dwfrun-ui-1",
      sequence: 2,
      eventType: "actor-created",
      actorSessionId: "sess-researcher",
      payload: {
        actor: { siteId: "actor#1", ordinal: 1 },
        name: "Researcher",
        phaseName: "Discover",
      },
    })!;

    runsState = reduceWorkflowRunsState(runsState, {
      runId: "dwfrun-ui-1",
      sequence: 3,
      eventType: "node-progress",
      payload: {
        instance: { siteId: "ask#1", ordinal: 1 },
        turn: 1,
        toolCalls: 2,
        lastTool: { name: "web_search", target: "plexus" },
      },
    })!;

    const timeline = buildWorkflowTimeline(displayGraph, runsState.runs[0]);
    expect(timeline.stations.length).toBeGreaterThanOrEqual(2);

    const spine = spineLayout(timeline);
    expect(spine.sections.length).toBe(timeline.stations.length);
  });

  it("does not copy the 'hole-reached' event discriminator into hole.type while preserving explicit valueType", () => {
    let state = reduceWorkflowRunsState(undefined, {
      runId: "dwfrun-hole-type",
      sequence: 1,
      eventType: "run-started",
      payload: {
        status: "running",
        caps: { maxConcurrency: 4 },
      },
    })!;

    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-hole-type",
      sequence: 2,
      eventType: "hole-reached",
      payload: {
        type: "hole-reached",
        instance: { siteId: "hole#plain", ordinal: 1 },
        name: "Confirm selection",
        prompt: "Internal agent note",
      },
    })!;

    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-hole-type",
      sequence: 3,
      eventType: "hole-reached",
      payload: {
        type: "hole-reached",
        valueType: "SelectionPlan",
        instance: { siteId: "hole#typed", ordinal: 1 },
        name: "Select model",
        prompt: "Internal typed note",
      },
    })!;

    const holes = state.runs[0]?.holes ?? [];
    expect(holes.find((h) => h.siteId === "hole#plain")?.type).toBeUndefined();
    expect(holes.find((h) => h.siteId === "hole#typed")?.type).toBe("SelectionPlan");
  });
});
