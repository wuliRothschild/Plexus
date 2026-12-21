import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RuntimeModelCatalogEntry,
  SessionRecord,
  SessionTranscriptEntry,
  SkillCatalogItem,
  WorkflowArtifactDetail,
} from "@plexus/protocol";
import type { CreateWorkflowCausalityGraph, WorkflowRunState } from "@plexus/workflow-engine/projections";
import {
  CreateSessionModal,
  ModelSwitchModal,
  ResizableSplitter,
  SessionComposer,
  SessionInspectorView,
  SessionTranscriptList,
  WorkflowArtifactViewer,
  WorkflowArtifactsDock,
  WorkflowHubView,
  WorkflowRunSidePane,
  applySavedOrder,
  reorderById,
  resetWorkspaceEntryOpenState,
  resetWorkspaceResultCache,
  resolveDropEdge,
  summarizeSessionUsage,
  usePlexusStore,
  useSortableList,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  resetWorkspaceEntryOpenState();
  resetWorkspaceResultCache();
  usePlexusStore.setState({
    locale: "zh-CN",
    rightTabByRunId: {},
    workspaceTabOpenByRunId: {},
    openedArtifactsByRunId: {},
    sessionTranscripts: {},
  });
});

const baseGraph: CreateWorkflowCausalityGraph = {
  phases: [{ id: "ph-1", name: "Analyze" }],
  phaseEdges: [],
  lanes: [{ id: "lane-a", name: "Analyst" }],
  steps: [{ id: "step-1", phase: "ph-1", lane: "lane-a", kind: "ask", label: "Analyze Repo" }],
  participants: [{ id: "part-a", phase: "ph-1", lane: "lane-a", steps: ["step-1"] }],
  handoffs: [],
  holes: [],
};

describe("v0.1.1 UI components: artifacts, side-pane persistence, transcripts, composer & model switch", () => {
  it("renders both declared artifacts and unattached workflow reports inside WorkflowArtifactsDock without blank drawer", () => {
    const onOpen = vi.fn();
    const run: WorkflowRunState = {
      runId: "dwfrun-rep-only",
      status: "completed",
      usage: { spentTokens: 320, nodesUsed: 2 },
      actors: [{ siteId: "lane-a", ordinal: 1, name: "Analyst", status: "completed" }],
      nodes: [],
      reports: [
        { siteId: "step-1", ordinal: 1, preview: "All 12 checks succeeded without warnings." },
      ],
      artifacts: [],
      lastEventSequence: 4,
    };

    render(<WorkflowArtifactsDock run={run} onOpenArtifact={onOpen} defaultExpanded />);
    expect(screen.getByTestId("workflow-reports-fallback-card")).toBeInTheDocument();
    expect(screen.getByText(/All 12 checks succeeded/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("workflow-reports-fallback-card"));
    expect(onOpen).toHaveBeenCalledWith("__reports__");
  });

  it("renders ZCode structured presets (metrics, board, table, chart) in WorkflowArtifactViewer", async () => {
    const run: WorkflowRunState = {
      runId: "dwfrun-art-presets",
      status: "completed",
      usage: { spentTokens: 100, nodesUsed: 1 },
      actors: [],
      nodes: [],
      artifacts: [
        { id: "m1", kind: "metrics", title: "KPIs", version: 1 },
        { id: "b1", kind: "board", title: "Sprint Board", version: 1 },
        { id: "t1", kind: "table", title: "Findings", version: 1 },
        { id: "c1", kind: "chart", title: "Latency Trend", version: 1 },
      ],
      lastEventSequence: 4,
    };

    const makeLoader = (detail: WorkflowArtifactDetail) => async () => detail;

    // metrics
    const mLoader = makeLoader({
      artifact: { id: "m1", kind: "metrics", title: "KPIs", version: 1 },
      spec: { metrics: [{ key: "passRate", label: "Pass Rate" }] },
      items: [{ item: { passRate: "100%" } }],
      updatedAt: 1000,
    });
    const { rerender } = render(
      <WorkflowArtifactViewer runId={run.runId} artifactId="m1" run={run} onLoadArtifactDetail={mLoader} />,
    );
    expect(await screen.findByTestId("artifact-metrics")).toHaveTextContent("100%");

    // board
    rerender(
      <WorkflowArtifactViewer
        runId={run.runId}
        artifactId="b1"
        run={run}
        onLoadArtifactDetail={makeLoader({
          artifact: { id: "b1", kind: "board", title: "Sprint Board", version: 1 },
          spec: { columns: ["Todo", "Done"], status: "status", cardTitle: "title" },
          items: [{ item: { id: "t-1", status: "Done", title: "Task Alpha" } }],
          updatedAt: 1000,
        })}
      />,
    );
    expect(await screen.findByTestId("artifact-board")).toHaveTextContent("Task Alpha");

    // table
    rerender(
      <WorkflowArtifactViewer
        runId={run.runId}
        artifactId="t1"
        run={run}
        onLoadArtifactDetail={makeLoader({
          artifact: { id: "t1", kind: "table", title: "Findings", version: 1 },
          spec: { columns: [{ key: "file", label: "File" }, { key: "status", label: "Status" }] },
          items: [{ item: { file: "driver.ts", status: "Clean" } }],
          updatedAt: 1000,
        })}
      />,
    );
    expect(await screen.findByTestId("artifact-table")).toHaveTextContent("driver.ts");

    // chart
    rerender(
      <WorkflowArtifactViewer
        runId={run.runId}
        artifactId="c1"
        run={run}
        onLoadArtifactDetail={makeLoader({
          artifact: { id: "c1", kind: "chart", title: "Latency Trend", version: 1 },
          spec: { type: "line", x: "step", y: ["ms"] },
          items: [
            { item: { step: 1, ms: 120 } },
            { item: { step: 2, ms: 85 } },
          ],
          updatedAt: 1000,
        })}
      />,
    );
    expect(await screen.findByTestId("artifact-chart")).toBeInTheDocument();
  });

  it("remembers right-pane tab per runId across remounts and honors one-shot workspaceLanding without snapping back", () => {
    const onConsumeWorkspaceLanding = vi.fn();
    const run: WorkflowRunState = {
      runId: "dwfrun-persist-tab",
      status: "completed",
      usage: { spentTokens: 500, nodesUsed: 2 },
      actors: [{ siteId: "lane-a", ordinal: 1, name: "Analyst", status: "completed", model: "dsh:deepseek/deepseek-chat" }],
      nodes: [{ kind: "world-run", siteId: "step-1", ordinal: 1, phase: "settled", outcome: "ok" }],
      artifacts: [{ id: "summary", kind: "markdown", title: "Summary Doc", version: 1 }],
      lastEventSequence: 5,
    };

    const { unmount } = render(
      <WorkflowRunSidePane
        run={run}
        graph={baseGraph}
        scriptText="export default async function () {}"
        workspaceLanding={{ phaseId: "ph-1", openedAt: 100 }}
        onConsumeWorkspaceLanding={onConsumeWorkspaceLanding}
      />,
    );

    expect(onConsumeWorkspaceLanding).toHaveBeenCalledTimes(1);
    expect(usePlexusStore.getState().rightTabByRunId[run.runId]).toBe("workspace");

    // User clicks Script/Transcript tab
    fireEvent.click(screen.getByText(/脚本与记录/i));
    expect(usePlexusStore.getState().rightTabByRunId[run.runId]).toBe("transcript");
    unmount();

    // Remount WITHOUT workspaceLanding after switching tabs back to workflow
    render(<WorkflowRunSidePane run={run} graph={baseGraph} scriptText="export default async function () {}" />);
    expect(usePlexusStore.getState().rightTabByRunId[run.runId]).toBe("transcript");
    expect(screen.getByText(/export default async function/)).toBeInTheDocument();
  });

  it("renders structured ZCode SessionInspectorView transcript, handles /skill popover & attachments, and submits ModelSwitchModal", async () => {
    const onSendTurn = vi.fn();
    const onSwitchModel = vi.fn();
    const sessions: SessionRecord[] = [
      {
        sessionId: "s-ui-1",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        cwd: "/repo",
        workspaceMode: "inherit",
        status: "idle",
        role: "Senior Architect",
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
    const transcripts: Record<string, SessionTranscriptEntry[]> = {
      "s-ui-1": [
        { id: "e1", seq: 1, sessionId: "s-ui-1", timestamp: 1000, kind: "user_message", text: "Check server.ts" },
        { id: "e2", seq: 2, sessionId: "s-ui-1", timestamp: 1001, kind: "reasoning", text: "Reading route registry" },
        {
          id: "e3",
          seq: 3,
          sessionId: "s-ui-1",
          timestamp: 1002,
          kind: "tool_call",
          callId: "tc-1",
          toolName: "ReadFile",
          target: "server.ts",
          arguments: { path: "server.ts" },
          status: "running",
        },
        {
          id: "e4",
          seq: 4,
          sessionId: "s-ui-1",
          timestamp: 1003,
          kind: "tool_result",
          callId: "tc-1",
          toolName: "ReadFile",
          status: "completed",
          output: "export class PlexusDaemon {}",
          durationMs: 14,
        },
        {
          id: "e5",
          seq: 5,
          sessionId: "s-ui-1",
          timestamp: 1004,
          kind: "text",
          text: "Found daemon:\n```ts\nconst ok = true;\n```",
        },
        {
          id: "e6",
          seq: 6,
          sessionId: "s-ui-1",
          timestamp: 1005,
          kind: "usage",
          inputTokens: 120,
          outputTokens: 45,
          cachedReadTokens: 800,
          totalTokens: 965,
        },
      ],
    };
    const skills: SkillCatalogItem[] = [
      { name: "strict-audit", description: "Strict engineering audit", source: "project", filePath: "/repo/.plexus/skills/strict-audit/SKILL.md" },
    ];

    render(
      <SessionInspectorView
        sessions={sessions}
        activeSessionId="s-ui-1"
        sessionStreams={{}}
        transcripts={transcripts}
        skills={skills}
        availableModels={["deepseek/deepseek-chat", "openai/gpt-4.1"]}
        onSendTurn={onSendTurn}
        onSwitchModel={onSwitchModel}
      />,
    );

    expect(screen.getByTestId("session-user-message")).toHaveTextContent("Check server.ts");
    expect(screen.getByTestId("session-thinking-block")).toBeInTheDocument();
    expect(screen.getByTestId("session-tool-card")).toHaveAttribute("data-tool-status", "completed");
    fireEvent.click(screen.getByTestId("session-tool-card").querySelector("button")!);
    expect(screen.getByTestId("rv-handle-session-tool-output")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("session-thinking-block").querySelector("button")!);
    expect(screen.getByTestId("rv-handle-session-thinking")).toBeInTheDocument();
    expect(screen.getByTestId("session-usage-pill")).toHaveTextContent("965");
    expect(screen.getByText(/const ok = true;/)).toBeInTheDocument();

    // Test SessionComposer /skill popover & submission cleanly
    const composerBox = screen.getByTestId("session-composer").querySelector("textarea")!;
    fireEvent.change(composerBox, { target: { value: "/strict" } });
    const popover = screen.getByTestId("session-skill-popover");
    fireEvent.click(popover.querySelector("button")!);
    fireEvent.change(composerBox, { target: { value: "/strict-audit Verify routes" } });

    const submitBtn = screen.getByRole("button", { name: /^发送$/ });
    fireEvent.click(submitBtn);
    expect(onSendTurn).toHaveBeenCalledWith(
      "s-ui-1",
      expect.objectContaining({
        prompt: "/strict-audit Verify routes",
        skills: ["strict-audit"],
      }),
    );

    // ModelSwitchModal warning + confirmation
    const onConfirmSwitch = vi.fn();
    render(
      <ModelSwitchModal
        open
        subjectLabel="Analyst"
        currentModel="dsh:deepseek/deepseek-chat"
        availableModels={["openai/gpt-4.1"]}
        isRunning
        onConfirm={onConfirmSwitch}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("model-switch-running-warning")).toBeInTheDocument();
  });

  it("contains ZCode artifact previews strictly inside 16:10 .wf-artifact-thumb boxes, hides duplicate session rail when embedded, and collapses long user prompts", () => {
    const runWithAllKinds: WorkflowRunState = {
      runId: "dwfrun-dock-kinds",
      status: "completed",
      usage: { spentTokens: 400, nodesUsed: 5 },
      actors: [],
      nodes: [],
      artifacts: [
        { id: "m", kind: "metrics", title: "Metrics", version: 1 },
        { id: "b", kind: "board", title: "Board", version: 2 },
        { id: "t", kind: "table", title: "Table", version: 1 },
        { id: "c", kind: "chart", title: "Chart", version: 1 },
        { id: "d", kind: "markdown", title: "Doc", version: 3 },
      ],
      lastEventSequence: 5,
    };
    const { container: dockContainer } = render(
      <WorkflowArtifactsDock run={runWithAllKinds} onOpenArtifact={vi.fn()} defaultExpanded />,
    );
    expect(dockContainer.querySelectorAll(".wf-artifact-tile")).toHaveLength(5);
    expect(dockContainer.querySelector(".wf-mini-metrics")).toBeTruthy();
    expect(dockContainer.querySelector(".wf-mini-board")).toBeTruthy();
    expect(dockContainer.querySelector(".wf-mini-table")).toBeTruthy();
    expect(dockContainer.querySelector(".wf-mini-chart")).toBeTruthy();
    for (const sheet of dockContainer.querySelectorAll(".wf-artifact-sheet")) {
      expect(sheet.closest(".wf-artifact-thumb")).not.toBeNull();
    }

    const longPrompt = Array.from({ length: 12 }, (_, idx) => `Instruction line ${idx + 1}`).join("\n");
    const sessions: SessionRecord[] = [
      {
        sessionId: "s-emb-1",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        cwd: "/repo/clinical-study",
        workspaceMode: "inherit",
        status: "idle",
        role: "Lead Analyst",
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
    const { container: scContainer } = render(
      <SessionInspectorView
        sessions={sessions}
        activeSessionId="s-emb-1"
        sessionStreams={{}}
        hideSessionRail
        transcripts={{
          "s-emb-1": [
            { id: "u1", seq: 1, sessionId: "s-emb-1", timestamp: 1000, kind: "user_message", text: longPrompt },
          ],
        }}
      />,
    );
    expect(scContainer.querySelector(".sc-session-rail")).toBeNull();
    expect(scContainer.querySelector(".sc-shell.is-rail-hidden")).not.toBeNull();
    expect(screen.getByText("待命")).toBeInTheDocument();
    const userText = scContainer.querySelector(".sc-user-text");
    expect(userText).toHaveClass("is-collapsed");
    fireEvent.click(screen.getByTestId("session-prompt-toggle"));
    expect(userText).not.toHaveClass("is-collapsed");
  });

  it("aggregates cumulative per-turn usage into a single whole-session header pill, reorders items purely, and renders full-height vertical splitter lines", () => {
    const entries: SessionTranscriptEntry[] = [
      { id: "u1", seq: 1, sessionId: "s-sum", turnIndex: 1, timestamp: 1, kind: "user_message", text: "turn 1" },
      // Cumulative snapshots inside turn 1 -> must take max (2000), NOT sum (1200 + 2000)
      { id: "g1", seq: 2, sessionId: "s-sum", turnIndex: 1, timestamp: 2, kind: "usage", inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400, totalTokens: 1200 },
      { id: "g2", seq: 3, sessionId: "s-sum", turnIndex: 1, timestamp: 3, kind: "usage", inputTokens: 1600, outputTokens: 400, cachedReadTokens: 800, totalTokens: 2000 },
      // Separate turn 2 -> summed with turn 1 max (2000 + 1500 = 3500)
      { id: "u2", seq: 4, sessionId: "s-sum", turnIndex: 2, timestamp: 4, kind: "user_message", text: "turn 2" },
      { id: "g3", seq: 5, sessionId: "s-sum", turnIndex: 2, timestamp: 5, kind: "usage", inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
    ];
    const summary = summarizeSessionUsage(entries);
    expect(summary).toEqual({
      inputTokens: 2800,
      outputTokens: 700,
      cachedReadTokens: 800,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 3500,
      turnCount: 2,
    });

    const { container } = render(
      <SessionInspectorView
        sessions={[
          {
            sessionId: "s-sum",
            harnessId: "dsh",
            runtimeTier: "L1",
            modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
            cwd: "/repo",
            workspaceMode: "inherit",
            status: "idle",
            role: "Analyst",
            createdAt: 1,
            updatedAt: 5,
          },
        ]}
        activeSessionId="s-sum"
        sessionStreams={{}}
        hideSessionRail
        transcripts={{ "s-sum": entries }}
      />,
    );
    const pills = screen.getAllByTestId("session-usage-pill");
    expect(pills).toHaveLength(1);
    expect(pills[0]).toHaveTextContent("3500");
    expect(container.querySelector(".sc-transcript [data-testid='session-usage-pill']")).toBeNull();

    // Pure drag-and-drop reorder utilities
    expect(reorderById(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(reorderById(["a", "b", "c"], "a", "b", "after")).toEqual(["b", "a", "c"]);
    expect(
      applySavedOrder(
        [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
        (x) => x.id,
        ["c", "stale", "a"],
      ).map((x) => x.id),
    ).toEqual(["c", "a", "b", "d"]);

    // Vertical splitter renders full-height hairline without pill; horizontal renders pill
    const { container: vSplit } = render(
      <ResizableSplitter ariaLabel="v" value={240} min={200} max={800} onChange={vi.fn()} />,
    );
    expect(vSplit.querySelector(".plexus-splitter-line")).not.toBeNull();
    expect(vSplit.querySelector(".plexus-splitter-pill")).toBeNull();

    const { container: hSplit } = render(
      <ResizableSplitter
        ariaLabel="h"
        orientation="horizontal"
        value={240}
        min={100}
        max={600}
        onChange={vi.fn()}
      />,
    );
    expect(hSplit.querySelector(".plexus-splitter-pill")).not.toBeNull();
  });

  it("supports grid drop edges, Pointer-Event DnD reordering, transcript retry pruning/badge, and uniform card row structure", () => {
    // 1. Grid axis edge detection
    const rect = { left: 100, width: 100, top: 40, height: 80 };
    expect(resolveDropEdge(rect, 120, 60, "grid")).toBe("before");
    expect(resolveDropEdge(rect, 150, 60, "grid")).toBe("after");
    expect(resolveDropEdge(rect, 180, 100, "grid")).toBe("after");

    // 2. Store handles session.transcript_pruned by removing seqs & updating retryCount in place
    usePlexusStore.setState({
      sessionTranscripts: {
        "s-prune": [
          {
            id: "u-1",
            seq: 1,
            sessionId: "s-prune",
            turnIndex: 0,
            timestamp: 100,
            kind: "user_message",
            text: "Original task",
          },
          {
            id: "ts-1",
            seq: 2,
            sessionId: "s-prune",
            turnIndex: 0,
            timestamp: 101,
            kind: "turn_status",
            status: "failed",
            error: "451 blocked",
          },
        ],
      },
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 10,
      createdAt: 200,
      scope: "session:s-prune",
      type: "session.transcript_pruned",
      senderId: "s-prune",
      payload: {
        sessionId: "s-prune",
        turnIndex: 0,
        removedSeqs: [2],
        updatedEntry: {
          id: "u-1",
          seq: 1,
          sessionId: "s-prune",
          turnIndex: 0,
          timestamp: 200,
          kind: "user_message",
          text: "Original task",
          retryCount: 2,
        },
      },
    });
    const prunedList = usePlexusStore.getState().sessionTranscripts["s-prune"]!;
    expect(prunedList).toHaveLength(1);
    expect(prunedList[0]).toMatchObject({ id: "u-1", kind: "user_message", retryCount: 2 });

    // 3. SessionTranscriptList renders retry badge only when retryCount > 0
    const { rerender } = render(
      <SessionTranscriptList
        entries={[
          {
            id: "u-no-retry",
            seq: 1,
            sessionId: "s-badge",
            timestamp: 100,
            kind: "user_message",
            text: "First prompt",
          },
        ]}
      />,
    );
    expect(screen.queryByTestId("session-prompt-retry-badge")).toBeNull();
    rerender(
      <SessionTranscriptList
        entries={[
          {
            id: "u-retried",
            seq: 1,
            sessionId: "s-badge",
            timestamp: 200,
            kind: "user_message",
            text: "Retried prompt",
            retryCount: 2,
          },
        ]}
      />,
    );
    expect(screen.getByTestId("session-prompt-retry-badge")).toHaveTextContent("重试 ×2");

    // 4. Pointer-Event DnD reorders items without native HTML5 draggable and cleans up ghost/body class
    const onReorder = vi.fn();
    function SortableHarness() {
      const sortable = useSortableList({
        scope: "test-pointer-dnd",
        ids: ["item-a", "item-b", "item-c"],
        onReorder: (nextIds) => onReorder(nextIds),
      });
      return (
        <div>
          {(["item-a", "item-b", "item-c"] as const).map((id) => (
            <div key={id} className="plexus-sortable-item" {...sortable.getItemProps(id)}>
              <span className="plexus-row-title-ellipsis">{id}</span>
            </div>
          ))}
        </div>
      );
    }
    const { container: dndBox } = render(<SortableHarness />);
    const itemEls = Array.from(dndBox.querySelectorAll<HTMLElement>("[data-sortable-id]"));
    expect(itemEls).toHaveLength(3);
    for (const el of itemEls) {
      expect(el.getAttribute("draggable")).toBeNull();
    }
    const rectMap: Record<string, { left: number; right: number; width: number; top: number; bottom: number; height: number }> = {
      "item-a": { left: 0, right: 200, width: 200, top: 0, bottom: 40, height: 40 },
      "item-b": { left: 0, right: 200, width: 200, top: 44, bottom: 84, height: 40 },
      "item-c": { left: 0, right: 200, width: 200, top: 88, bottom: 128, height: 40 },
    };
    for (const el of itemEls) {
      const id = el.getAttribute("data-sortable-id")!;
      const r = rectMap[id]!;
      el.getBoundingClientRect = () =>
        ({ ...r, x: r.left, y: r.top, toJSON: () => r }) as DOMRect;
    }

    const downEvt = Object.assign(
      new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: 50, clientY: 16 }),
      { pointerId: 7 },
    );
    fireEvent(itemEls[0]!, downEvt);
    const moveEvt = Object.assign(
      new MouseEvent("pointermove", { bubbles: true, cancelable: true, clientX: 50, clientY: 120 }),
      { pointerId: 7 },
    );
    window.dispatchEvent(moveEvt);
    expect(document.body.classList.contains("plexus-is-dragging")).toBe(true);
    expect(document.querySelector(".plexus-drag-ghost")).not.toBeNull();
    const upEvt = Object.assign(
      new MouseEvent("pointerup", { bubbles: true, cancelable: true, clientX: 50, clientY: 120 }),
      { pointerId: 7 },
    );
    window.dispatchEvent(upEvt);
    expect(onReorder).toHaveBeenCalledWith(["item-b", "item-c", "item-a"]);
    expect(document.body.classList.contains("plexus-is-dragging")).toBe(false);
    expect(document.querySelector(".plexus-drag-ghost")).toBeNull();

    // 5. Uniform single-line & 3-row structure in SessionInspectorView rail and WorkflowHubView cards
    const railSessions: SessionRecord[] = [
      {
        sessionId: "s-parented",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        cwd: "/repo",
        workspaceMode: "inherit",
        status: "running",
        parentSessionId: "dwfrun_alpha_12345",
        role: "Long Role Title With Parent Session ID That Must Truncate",
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        sessionId: "s-standalone",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "stepfun", modelId: "step-5" },
        cwd: "/repo",
        workspaceMode: "inherit",
        status: "idle",
        role: "Standalone Interactive Session Without Parent",
        createdAt: 1000,
        updatedAt: 1500,
      },
    ];
    const { container: railView } = render(
      <SessionInspectorView
        sessions={railSessions}
        activeSessionId="s-parented"
        sessionStreams={{}}
        transcripts={{}}
      />,
    );
    const railItems = Array.from(railView.querySelectorAll<HTMLElement>(".sc-session-item"));
    expect(railItems).toHaveLength(2);
    for (const item of railItems) {
      expect(item.querySelector(".plexus-row-nowrap")).not.toBeNull();
      expect(item.querySelector(".plexus-row-title-ellipsis")).not.toBeNull();
      // Always renders 3 uniform row containers (title row, model/time row, parent placeholder row)
      expect(item.querySelectorAll(":scope > .plexus-row-between, :scope > .plexus-mono-muted").length).toBe(3);
    }

    const { container: hubView } = render(
      <WorkflowHubView
        items={[
          {
            id: "tpl-1",
            name: "Very Long Workflow Template Name That Should Ellipsize Cleanly",
            description: "Template description",
            source: "project",
            filePath: "/repo/.plexus/workflows/tpl.dwf.ts",
          },
        ]}
        onPrepareLaunch={vi.fn()}
      />,
    );
    const hubCard = hubView.querySelector(".plexus-hub-card");
    expect(hubCard).not.toBeNull();
    expect(hubCard?.querySelector(".plexus-row-nowrap")).not.toBeNull();
    expect(hubCard?.querySelector(".plexus-row-title-ellipsis")).not.toBeNull();
    expect(hubCard?.querySelector(".plexus-hub-desc")).not.toBeNull();
  });

  it("supports cascading Runtime -> Available Model -> Effort switching without reset on catalog refresh", async () => {
    const runtimeCatalog: RuntimeModelCatalogEntry[] = [
      {
        harnessId: "dsh",
        displayName: "DSH",
        available: true,
        isDefaultExternal: true,
        models: [
          {
            value: "dsh:stepfun/step-5",
            providerId: "stepfun",
            providerLabel: "StepFun",
            modelId: "step-5",
            label: "step-5",
            reasoningLevels: ["medium", "max"],
            source: "provider",
          },
          {
            value: "dsh:deepseek/deepseek-chat",
            providerId: "deepseek",
            providerLabel: "DeepSeek",
            modelId: "deepseek-chat",
            label: "deepseek-chat",
            source: "provider",
          },
        ],
        updatedAt: 1000,
      },
      {
        harnessId: "antigravity",
        displayName: "Google Antigravity",
        available: true,
        isDefaultExternal: false,
        models: [
          {
            value: "antigravity:antigravity/gemini-4-hydrogen-xhigh",
            providerId: "antigravity",
            modelId: "gemini-4-hydrogen-xhigh",
            label: "Gemini 4 Hydrogen (XHigh) · gemini-4-hydrogen-xhigh",
            source: "native",
          },
        ],
        updatedAt: 1000,
      },
    ];

    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const { rerender } = render(
      <ModelSwitchModal
        open
        subjectLabel="文献查重员·2-c_hba1c_mortality_jshape"
        currentModel="dsh:stepfun/step-5$max"
        runtimeCatalog={runtimeCatalog}
        isRunning={false}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    const runtimeSelect = screen.getByTestId("model-runtime-select") as HTMLSelectElement;
    const modelSelect = screen.getByTestId("model-id-select") as HTMLSelectElement;
    const effortSelect = screen.getByTestId("model-effort-select") as HTMLSelectElement;

    expect(runtimeSelect.value).toBe("dsh");
    expect(modelSelect.value).toBe("dsh:stepfun/step-5");
    expect(effortSelect.value).toBe("max");
    expect(screen.getByTestId("model-target-preview").textContent).toContain("dsh:stepfun/step-5$max");
    expect(screen.getByRole("button", { name: "确认切换" })).toBeInTheDocument();

    // Switch runtime from DSH to Google Antigravity
    fireEvent.change(runtimeSelect, { target: { value: "antigravity" } });

    expect(runtimeSelect.value).toBe("antigravity");
    const optionValues = Array.from(modelSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(["antigravity:antigravity/gemini-4-hydrogen-xhigh"]);
    expect(optionValues.some((v) => v.includes("stepfun"))).toBe(false);
    expect(modelSelect.value).toBe("antigravity:antigravity/gemini-4-hydrogen-xhigh");
    expect(screen.queryByTestId("model-effort-select")).toBeNull();
    expect(screen.getByTestId("model-target-preview").textContent).toContain(
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    );

    // Background runtimeCatalog refresh must not overwrite user's chosen runtime/model
    rerender(
      <ModelSwitchModal
        open
        subjectLabel="文献查重员·2-c_hba1c_mortality_jshape"
        currentModel="dsh:stepfun/step-5$max"
        runtimeCatalog={[
          ...runtimeCatalog,
          {
            harnessId: "kimi-code",
            displayName: "Kimi Code",
            available: true,
            isDefaultExternal: false,
            models: [
              {
                value: "kimi-code:moonshot/kimi-k2",
                providerId: "moonshot",
                modelId: "kimi-k2",
                label: "kimi-k2",
                source: "native",
              },
            ],
            updatedAt: 2000,
          },
        ]}
        isRunning={false}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    expect((screen.getByTestId("model-runtime-select") as HTMLSelectElement).value).toBe(
      "antigravity",
    );
    expect((screen.getByTestId("model-id-select") as HTMLSelectElement).value).toBe(
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    );

    fireEvent.submit(runtimeSelect.closest("form")!);
    await Promise.resolve();
    expect(onConfirm).toHaveBeenCalledWith("antigravity:antigravity/gemini-4-hydrogen-xhigh");

    cleanup();

    // Legacy availableModels-only fallback still works cleanly and running warning labels update
    const onConfirmLegacy = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSwitchModal
        open
        subjectLabel="running-actor"
        currentModel="stepfun/step-5"
        availableModels={["stepfun/step-5", "antigravity:antigravity/gemini-4-hydrogen-xhigh"]}
        isRunning
        onConfirm={onConfirmLegacy}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId("model-switch-running-warning")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认切换并重跑" })).toBeInTheDocument();

    cleanup();

    // SessionInspectorView displays reasoning effort suffix ($max) in model header badge
    const effortSession: SessionRecord = {
      sessionId: "sess-effort-hdr",
      harnessId: "dsh",
      runtimeTier: "L1",
      modelTarget: {
        harnessId: "dsh",
        providerId: "stepfun",
        modelId: "step-5",
        thinking: { mode: "effort", effort: "max" },
      },
      cwd: "/repo",
      workspaceMode: "inherit",
      status: "idle",
      role: "文献查重员·2c",
      createdAt: 1000,
      updatedAt: 2000,
    };
    render(
      <SessionInspectorView
        sessions={[effortSession]}
        activeSessionId="sess-effort-hdr"
        sessionStreams={{}}
        transcripts={{}}
      />,
    );
    expect(screen.getAllByText(/stepfun\/step-5\$max/).length).toBeGreaterThanOrEqual(1);
  });

  it("supports session rename, branch, per-turn branch, duplicate, live running count, and CreateSessionModal", async () => {
    const onRenameSession = vi.fn();
    const onBranchSession = vi.fn();
    const onDuplicateSession = vi.fn();
    const onCreateSession = vi.fn();

    const runningSess: SessionRecord = {
      sessionId: "sess-run-1",
      harnessId: "dsh",
      runtimeTier: "L1",
      modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
      cwd: "/repo",
      workspaceMode: "inherit",
      status: "running",
      role: "Primary Researcher",
      createdAt: 1000,
      updatedAt: 2000,
    };
    const idleSess: SessionRecord = {
      ...runningSess,
      sessionId: "sess-idle-2",
      status: "idle",
      role: "Backup Reviewer",
    };
    const entries: SessionTranscriptEntry[] = [
      {
        id: "u1",
        seq: 1,
        sessionId: "sess-run-1",
        turnIndex: 0,
        timestamp: 1001,
        kind: "user_message",
        text: "Investigate timeout behavior",
      },
      {
        id: "r1",
        seq: 2,
        sessionId: "sess-run-1",
        turnIndex: 0,
        timestamp: 1002,
        kind: "reasoning",
        text: "Checking gateway stream watchdog config.",
      },
      {
        id: "tc1",
        seq: 3,
        sessionId: "sess-run-1",
        turnIndex: 0,
        timestamp: 1003,
        kind: "tool_call",
        callId: "call-1",
        toolName: "read_file",
        target: "src/gateway.ts",
        status: "running",
      },
      {
        id: "tr1",
        seq: 4,
        sessionId: "sess-run-1",
        turnIndex: 0,
        timestamp: 1004,
        kind: "tool_result",
        callId: "call-1",
        toolName: "read_file",
        status: "completed",
        output: "ok",
      },
      {
        id: "t1",
        seq: 5,
        sessionId: "sess-run-1",
        turnIndex: 0,
        timestamp: 1005,
        kind: "text",
        text: "Found undici 300s headersTimeout.",
      },
    ];

    render(
      <SessionInspectorView
        sessions={[runningSess, idleSess]}
        activeSessionId="sess-run-1"
        sessionStreams={{}}
        transcripts={{ "sess-run-1": entries }}
        hideSessionRail
        onCreateSession={onCreateSession}
        onRenameSession={onRenameSession}
        onBranchSession={onBranchSession}
        onDuplicateSession={onDuplicateSession}
      />,
    );

    expect(screen.getByTestId("sessions-running-count")).toHaveTextContent("1 运行中");

    // Rename inline
    fireEvent.click(screen.getByTestId("session-rename-btn"));
    const renameInput = screen.getByTestId("session-rename-input");
    fireEvent.change(renameInput, { target: { value: "Gateway Investigator" } });
    fireEvent.submit(renameInput.closest("form")!);
    expect(onRenameSession).toHaveBeenCalledWith("sess-run-1", "Gateway Investigator");

    // Whole-session branch button is removed from header; duplicate remains.
    expect(screen.queryByTestId("session-branch-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("session-duplicate-btn"));
    expect(onDuplicateSession).toHaveBeenCalledWith("sess-run-1");
    await waitFor(() => expect(screen.getByTestId("session-duplicate-btn")).not.toBeDisabled());

    // Per-entry branch with inline confirmation (user message, reasoning, tool call, model text)
    fireEvent.click(screen.getByTestId("session-branch-item-1"));
    expect(onBranchSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("session-branch-cancel-1"));
    expect(screen.queryByTestId("session-branch-confirm-1")).toBeNull();

    fireEvent.click(screen.getByTestId("session-branch-item-2"));
    fireEvent.click(screen.getByTestId("session-branch-confirm-2"));
    expect(onBranchSession).toHaveBeenCalledWith("sess-run-1", { upToSeq: 2 });
    await waitFor(() => expect(screen.queryByTestId("session-branch-confirm-2")).toBeNull());

    fireEvent.click(screen.getByTestId("session-branch-item-4"));
    fireEvent.click(screen.getByTestId("session-branch-confirm-4"));
    expect(onBranchSession).toHaveBeenCalledWith("sess-run-1", { upToSeq: 4 });
    await waitFor(() => expect(screen.queryByTestId("session-branch-confirm-4")).toBeNull());

    fireEvent.click(screen.getByTestId("session-branch-item-5"));
    fireEvent.click(screen.getByTestId("session-branch-confirm-5"));
    expect(onBranchSession).toHaveBeenCalledWith("sess-run-1", { upToSeq: 5 });
    await waitFor(() => expect(screen.queryByTestId("session-branch-confirm-5")).toBeNull());

    cleanup();

    // CreateSessionModal creates standalone session via RuntimeModelSelector
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const catalog: RuntimeModelCatalogEntry[] = [
      {
        harnessId: "antigravity",
        displayName: "Google Antigravity",
        available: true,
        isDefaultExternal: false,
        models: [
          {
            value: "antigravity:antigravity/gemini-4-neon-high",
            label: "Gemini 4 Neon High",
            providerId: "antigravity",
            modelId: "gemini-4-neon-high",
            source: "native",
          },
        ],
      },
    ];
    render(
      <CreateSessionModal
        open
        defaultCwd="/workspace"
        runtimeCatalog={catalog}
        onCreate={onCreate}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId("create-session-title-input"), {
      target: { value: "Antigravity Continuity Check" },
    });
    fireEvent.click(screen.getByTestId("create-session-submit-btn"));
    await Promise.resolve();
    expect(onCreate).toHaveBeenCalledWith({
      model: "antigravity:antigravity/gemini-4-neon-high",
      title: "Antigravity Continuity Check",
      cwd: "/workspace",
    });
  });

  it("clears SessionComposer input immediately on submit before turn completion and guards workflow-owned sessions with resume/open/duplicate controls", async () => {
    // 1. SessionComposer clears text immediately even while onSend is still in flight
    let resolveTurn!: () => void;
    const pendingSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveTurn = resolve;
        }),
    );
    render(<SessionComposer onSend={pendingSend} />);
    const textarea = screen.getByTestId("session-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "继续执行当前分析" } });
    expect(textarea.value).toBe("继续执行当前分析");
    fireEvent.click(screen.getByRole("button", { name: /^发送$/ }));
    expect(pendingSend).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("");
    resolveTurn();
    await Promise.resolve();
    cleanup();

    // 2. Workflow-managed session shows ownership bar (Open, Resume, Duplicate) and locks standalone composer
    const onOpenWorkflowRun = vi.fn();
    const onResumeWorkflowRun = vi.fn();
    const onDuplicateSession = vi.fn();
    const onSendTurn = vi.fn();
    const wfSession: SessionRecord = {
      sessionId: "wf_dwfrun_demo_actor_1",
      harnessId: "antigravity",
      runtimeTier: "L1",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-4-neon-xhigh",
      },
      cwd: "/repo",
      workspaceMode: "inherit",
      status: "failed",
      mode: "workflow",
      scopeId: "run:dwfrun_demo",
      parentSessionId: "dwfrun_demo",
      role: "Analyst-27",
      createdAt: 1000,
      updatedAt: 2000,
    };
    render(
      <SessionInspectorView
        sessions={[wfSession]}
        activeSessionId={wfSession.sessionId}
        sessionStreams={{}}
        transcripts={{}}
        hideSessionRail
        workflowRuns={[{ runId: "dwfrun_demo", name: "Manuscript Audit", status: "errored" }]}
        onOpenWorkflowRun={onOpenWorkflowRun}
        onResumeWorkflowRun={onResumeWorkflowRun}
        onDuplicateSession={onDuplicateSession}
        onSendTurn={onSendTurn}
      />,
    );

    expect(screen.getByTestId("workflow-session-owner-bar")).toBeInTheDocument();
    expect(screen.getByTestId("session-composer").querySelector("textarea")).toBeDisabled();

    fireEvent.click(screen.getByTestId("workflow-session-resume-btn"));
    expect(onResumeWorkflowRun).toHaveBeenCalledWith("dwfrun_demo");

    fireEvent.click(screen.getByTestId("workflow-session-open-btn"));
    expect(onOpenWorkflowRun).toHaveBeenCalledWith("dwfrun_demo");

    fireEvent.click(screen.getByTestId("workflow-session-duplicate-btn"));
    expect(onDuplicateSession).toHaveBeenCalledWith(wfSession.sessionId);
    expect(onSendTurn).not.toHaveBeenCalled();
  });
});
