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

  it("handles workflows exceeding 64 steps / 32 lanes and synthesizes runtime pills + fractions when static graph is truncated", () => {
    // 1. Verify raised static bounds compile 72 steps / 36 lanes without truncation.
    const lines: string[] = [];
    for (let i = 1; i <= 36; i += 1) {
      lines.push(`const a${i} = agent("Worker${i}");`);
    }
    for (let p = 1; p <= 12; p += 1) {
      lines.push(`phase("Stage ${p}");`);
      for (let k = 0; k < 3; k += 1) {
        const idx = (p - 1) * 3 + k + 1;
        lines.push(`await a${idx}.ask<string>("Step ${idx}a");`);
        lines.push(`await a${idx}.ask<string>("Step ${idx}b");`);
      }
    }
    lines.push(`return "done";`);
    const bigAnalysis = analyzeWorkflowScript(lines.join("\n"));
    expect(bigAnalysis.ok).toBe(true);
    const bigGraph = boundCausalityGraph(
      bigAnalysis.causality!,
      bigAnalysis.flow!,
      bigAnalysis.handoff!,
    );
    expect(bigGraph.truncated).toBeUndefined();
    expect(bigGraph.steps.length).toBe(72);
    expect(bigGraph.lanes.length).toBe(36);
    expect(bigGraph.phases?.length).toBe(12);

    // 2. Verify runtime fallback synthesis when a graph IS statically truncated after phase 1.
    const truncatedGraph = {
      ...bigGraph,
      truncated: true as const,
      steps: bigGraph.steps.slice(0, 6),
      lanes: bigGraph.lanes.slice(0, 3),
      participants: (bigGraph.participants ?? []).filter((p) => p.phase === bigGraph.phases?.[0]?.id),
      phases: bigGraph.phases?.slice(0, 10),
    };
    const trailingPhaseName = truncatedGraph.phases?.[8]?.name ?? "Stage 9";
    const syntheticRun = {
      runId: "dwfrun-trunc-1",
      status: "running" as const,
      currentPhase: trailingPhaseName,
      usage: { spentTokens: 1200, nodesUsed: 20 },
      actors: [
        {
          siteId: "actor#99",
          ordinal: 1,
          name: "Stage9WorkerA",
          sessionId: "sess-stage9-a",
          status: "running" as const,
          phaseName: trailingPhaseName,
          model: "antigravity/gemini-4-hydrogen-medium",
        },
        {
          siteId: "actor#100",
          ordinal: 1,
          name: "Stage9WorkerB",
          sessionId: "sess-stage9-b",
          status: "completed" as const,
          phaseName: trailingPhaseName,
          model: "dsh/deepseek-v4.1-flash",
        },
      ],
      nodes: [
        {
          siteId: "ask#99",
          ordinal: 1,
          kind: "ask" as const,
          phase: "executing" as const,
          actorSiteId: "actor#99",
          actorOrdinal: 1,
          phaseName: trailingPhaseName,
          turn: 3,
          toolCalls: 5,
          lastTool: { name: "grep", target: "src/" },
        },
        {
          siteId: "ask#100",
          ordinal: 1,
          kind: "ask" as const,
          phase: "settled" as const,
          outcome: "ok" as const,
          actorSiteId: "actor#100",
          actorOrdinal: 1,
          phaseName: trailingPhaseName,
          turn: 2,
          toolCalls: 4,
        },
      ],
      lastEventSequence: 42,
    };

    const timeline = buildWorkflowTimeline(truncatedGraph, syntheticRun);
    expect(timeline.truncated).toBe(true);
    const stage9 = timeline.stations.find((s) => s.naming.name === trailingPhaseName);
    expect(stage9).toBeDefined();
    expect(stage9?.status).toBe("running");
    expect(stage9?.fraction).toEqual({ settled: 1, observed: 2 });
    expect(stage9?.pills.length).toBe(2);
    expect(stage9?.pills.map((p) => p.instance?.sessionId).sort()).toEqual([
      "sess-stage9-a",
      "sess-stage9-b",
    ]);
  });

  it("preserves turn/toolCalls progress on cached node-settled and actor sessionId on replay", () => {
    let state = reduceWorkflowRunsState(undefined, {
      runId: "dwfrun-cache-1",
      sequence: 1,
      eventType: "run-started",
      payload: { status: "running", caps: { maxConcurrency: 4 } },
    })!;
    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-cache-1",
      sequence: 2,
      eventType: "actor-created",
      actorSessionId: "sess-actor-1",
      payload: { actor: { siteId: "actor#1", ordinal: 1 }, name: "Analyst" },
    })!;
    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-cache-1",
      sequence: 3,
      eventType: "node-queued",
      payload: {
        instance: { siteId: "ask#1", ordinal: 1 },
        kind: "ask",
        actor: { siteId: "actor#1", ordinal: 1 },
      },
    })!;
    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-cache-1",
      sequence: 4,
      eventType: "node-progress",
      payload: {
        instance: { siteId: "ask#1", ordinal: 1 },
        turn: 7,
        toolCalls: 11,
        lastTool: { name: "read_file", target: "README.md" },
      },
    })!;
    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-cache-1",
      sequence: 5,
      eventType: "node-settled",
      payload: {
        instance: { siteId: "ask#1", ordinal: 1 },
        outcome: "ok",
        cached: true,
        stats: { turns: 7, toolCalls: 11 },
      },
    })!;
    // Cold cached node born directly from node-settled { cached: true, stats } with no prior node-queued.
    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-cache-1",
      sequence: 6,
      eventType: "node-settled",
      payload: {
        instance: { siteId: "ask#2", ordinal: 1 },
        outcome: "ok",
        cached: true,
        stats: { turns: 4, toolCalls: 9 },
      },
    })!;
    // Replay actor-created without sessionId must preserve prior sessionId.
    state = reduceWorkflowRunsState(state, {
      runId: "dwfrun-cache-1",
      sequence: 7,
      eventType: "actor-created",
      payload: { actor: { siteId: "actor#1", ordinal: 1 }, name: "Analyst" },
    })!;

    const run = state.runs[0]!;
    expect(run.actors[0]?.sessionId).toBe("sess-actor-1");
    expect(run.nodes[0]?.turn).toBe(7);
    expect(run.nodes[0]?.toolCalls).toBe(11);
    expect(run.nodes[0]?.lastTool).toEqual({ name: "read_file", target: "README.md" });
    expect(run.nodes[1]?.turn).toBe(4);
    expect(run.nodes[1]?.toolCalls).toBe(9);
  });
});
