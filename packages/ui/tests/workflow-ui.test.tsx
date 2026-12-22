import "@testing-library/jest-dom/vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRunNodeResult, WorkflowRunWorkspaceResult } from "@plexus/protocol";
import type { CreateWorkflowCausalityGraph, WorkflowRunState } from "@plexus/workflow-engine/projections";
import {
  FACE_COLORS,
  WorkflowAgentFace,
  WorkflowArtifactViewer,
  WorkflowArtifactsDock,
  WorkflowCompletionCard,
  WorkflowConfirmModal,
  WorkflowHubView,
  WorkflowRunDigest,
  WorkflowRunSidePane,
  WorkflowScriptTranscriptTab,
  getWorkflowRunConcurrency,
  getWorkflowRunControlFlags,
  resetWorkspaceEntryOpenState,
  resetWorkspaceResultCache,
  usePlexusStore,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  resetWorkspaceEntryOpenState();
  resetWorkspaceResultCache();
  usePlexusStore.setState({
    locale: "zh-CN",
    lastSeq: 0,
    workflowMeta: {},
    interactions: [],
  });
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const sampleGraph: CreateWorkflowCausalityGraph = {
  phases: [
    { id: "ph-plan", name: "Plan Phase" },
    { id: "ph-exec", name: "Execute Phase" },
  ],
  phaseEdges: [{ from: "ph-plan", to: "ph-exec" }],
  lanes: [
    { id: "lane-arch", name: "Architect" },
    { id: "lane-impl", name: "Implementer" },
  ],
  steps: [
    {
      id: "step-plan",
      phase: "ph-plan",
      lane: "lane-arch",
      kind: "ask",
      label: "Architect Plan",
    },
    {
      id: "step-impl",
      phase: "ph-exec",
      lane: "lane-impl",
      kind: "ask",
      label: "Implement Fix",
    },
  ],
  participants: [
    {
      id: "part-arch",
      phase: "ph-plan",
      lane: "lane-arch",
      steps: ["step-plan"],
    },
    {
      id: "part-impl",
      phase: "ph-exec",
      lane: "lane-impl",
      steps: ["step-impl"],
    },
  ],
  handoffs: [{ from: "part-arch", to: "part-impl" }],
  holes: [{ siteId: "hole-review", name: "Release Approval", type: "string", phase: "ph-exec" }],
};

const sampleRun: WorkflowRunState = {
  runId: "dwfrun-ui-001",
  status: "running",
  subagentModel: "antigravity/gemini-3.5-pro",
  concurrency: { cap: 4, ceiling: 16 },
  actors: [
    {
      siteId: "lane-arch",
      ordinal: 1,
      name: "Architect",
      status: "completed",
      sessionId: "sess-1",
    },
    {
      siteId: "lane-impl",
      ordinal: 1,
      name: "Implementer",
      status: "running",
      sessionId: "sess-2",
    },
  ],
  nodes: [
    {
      kind: "ask",
      siteId: "step-plan",
      ordinal: 1,
      actorSiteId: "lane-arch",
      actorOrdinal: 1,
      phase: "settled",
      outcome: "ok",
      turn: 2,
    },
    {
      kind: "ask",
      siteId: "step-impl",
      ordinal: 1,
      actorSiteId: "lane-impl",
      actorOrdinal: 1,
      phase: "executing",
      turn: 3,
      lastTool: { name: "ReadFile", target: "packages/core/src/index.ts" },
    },
  ],
  holes: [
    {
      siteId: "hole-review",
      ordinal: 1,
      name: "Release Approval",
      type: "string",
      state: "waiting",
      prompt: "Provide release approval note",
    },
  ],
  pendingQuestions: [
    {
      qid: "q-ui-1",
      actorSiteId: "step-impl",
      actorOrdinal: 1,
      actorName: "Implementer",
      question: "Use Redis or SQLite cache?",
      askedAt: 1000,
    },
  ],
  artifacts: [{ id: "art-summary", kind: "markdown", title: "Release Summary", version: 1 }],
  reports: [{ siteId: "step-plan", ordinal: 1, preview: "Architecture approved" }],
  usage: { spentTokens: 0, nodesUsed: 2 },
  lastEventSequence: 4,
};

describe("@plexus/ui workflow components", () => {
  it("enforces static UI import purity (only @plexus/workflow-engine/projections, no node:*)", () => {
    const srcDir = resolve(import.meta.dirname, "../src");
    const files = walkFiles(srcDir);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/from\s+["']@plexus\/workflow-engine["']/);
      expect(text).not.toMatch(/from\s+["']node:/);
    }
  });

  it("renders 9-color ZCode squircle WorkflowAgentFace with 7 expressions and result badge", () => {
    expect(FACE_COLORS).toHaveLength(9);
    expect(FACE_COLORS).toEqual([
      "#54B9A6",
      "#F19D38",
      "#6464EF",
      "#885CF5",
      "#3C82F6",
      "#ED712E",
      "#EB4699",
      "#5BC67A",
      "#EA4045",
    ]);
    const { container, rerender } = render(
      <WorkflowAgentFace avatarIndex={1} status="running" label="Builder" />,
    );
    const el = container.querySelector(".plexus-agent-face");
    expect(el).toHaveAttribute("data-status", "running");
    const svg = container.querySelector("svg.wf-face");
    expect(svg).toHaveAttribute("viewBox", "0 0 20 20");
    expect(svg?.querySelector("rect.wf-face-body")).toHaveAttribute("rx", "7");
    for (const expr of ["dots", "pill", "happy", "sleepy", "focused", "sad", "confused"]) {
      expect(svg?.querySelector(`[data-eye-expression="${expr}"]`)).toBeInTheDocument();
    }

    rerender(<WorkflowAgentFace avatarIndex={0} status="done" label="Builder" />);
    expect(container.querySelector('[data-agent-result-badge="completed"]')).toBeInTheDocument();

    rerender(<WorkflowAgentFace avatarIndex={2} status="failed" label="Builder" />);
    expect(container.querySelector('[data-agent-result-badge="failed"]')).toBeInTheDocument();
  });

  it("supports tri-state subagentModel and concurrency stepper in WorkflowConfirmModal (zh-CN default)", () => {
    const onConfirm = vi.fn();
    render(
      <WorkflowConfirmModal
        open={true}
        name="Audit Flow"
        scriptHash="abc1234567"
        graph={sampleGraph}
        phaseNames={["Plan Phase", "Execute Phase"]}
        modelBindings={{ Architect: "antigravity/gemini-3.5-pro" }}
        declaredArtifacts={[{ id: "out-report", kind: "markdown" }]}
        worldRunCommands={["pnpm test"]}
        availableModels={["deepseek/deepseek-flash", "antigravity/gemini-3.5-pro"]}
        defaultMaxConcurrency={4}
        onConfirm={onConfirm}
        onCancel={() => {}}
      />,
    );

    fireEvent.click(screen.getByLabelText("增加初始并发"));
    fireEvent.click(screen.getByRole("radio", { name: "自定义" }));
    fireEvent.change(screen.getByRole("textbox", { name: "自定义" }), {
      target: { value: "provider/custom-model" },
    });
    fireEvent.click(screen.getByText("开始运行"));

    expect(onConfirm).toHaveBeenCalledWith({
      subagentModel: "provider/custom-model",
      maxConcurrency: 5,
    });
  });

  it("renders ZCode metro-rail WorkflowRunDigest and updates subagentModel & typed maxConcurrency via settings popover", () => {
    const onUpdateSettings = vi.fn();
    const runWithLimit: WorkflowRunState = {
      ...sampleRun,
      concurrencyCeiling: 4,
      concurrency: { cap: 2, ceiling: 4, limit: 12 },
    };
    expect(getWorkflowRunConcurrency(runWithLimit)).toEqual({
      current: 12,
      defaultConcurrency: 4,
    });

    const { container, rerender } = render(
      <WorkflowRunDigest
        run={runWithLimit}
        graph={sampleGraph}
        title="Release Pipeline"
        availableModels={["antigravity/gemini-3.5-pro", "dsh:p1/m1$max"]}
        onUpdateSettings={onUpdateSettings}
      />,
    );

    expect(screen.getByText("Release Pipeline")).toBeInTheDocument();
    expect(screen.getByText("等待确认")).toBeInTheDocument();
    expect(container.querySelector(".wf-timeline")).toBeInTheDocument();
    expect(container.querySelector(".plexus-station-card")).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-testid="workflow-agent-pill"].wf-pill').length).toBeGreaterThanOrEqual(2);
    expect(container.querySelectorAll(".wf-lamp").length).toBeGreaterThanOrEqual(2);

    // Manual typing of numeric concurrency + preset model selection
    fireEvent.click(screen.getByLabelText("配置"));
    const concurrencyInput = screen.getByTestId("popover-concurrency-value") as HTMLInputElement;
    expect(concurrencyInput.value).toBe("12");
    fireEvent.click(screen.getByLabelText("增加并发数"));
    expect(concurrencyInput.value).toBe("13");
    fireEvent.change(concurrencyInput, { target: { value: "24" } });
    expect(concurrencyInput.value).toBe("24");
    fireEvent.change(screen.getByLabelText("子代理模型"), {
      target: { value: "dsh:p1/m1$max" },
    });
    fireEvent.click(screen.getByText("应用"));
    expect(onUpdateSettings).toHaveBeenCalledWith("dwfrun-ui-001", {
      maxConcurrency: 24,
      subagentModel: "dsh:p1/m1$max",
    });

    // Out-of-range concurrency disables Apply; custom model + reset to default works cleanly
    fireEvent.click(screen.getByLabelText("配置"));
    const input2 = screen.getByTestId("popover-concurrency-value") as HTMLInputElement;
    fireEvent.change(input2, { target: { value: "9999" } });
    expect(screen.getByRole("button", { name: "应用" })).toBeDisabled();
    fireEvent.change(input2, { target: { value: "8" } });
    fireEvent.change(screen.getByLabelText("子代理模型"), {
      target: { value: "__custom__" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "自定义" }), {
      target: { value: "dsh:custom/model$max" },
    });
    fireEvent.click(screen.getByText("应用"));
    expect(onUpdateSettings).toHaveBeenLastCalledWith("dwfrun-ui-001", {
      maxConcurrency: 8,
      subagentModel: "dsh:custom/model$max",
    });

    // Bus workflow.settings_updated syncs store & side pane pill reads concurrency.limit (not cap)
    const updatedRun: WorkflowRunState = {
      ...sampleRun,
      subagentModel: "dsh:custom/model$max",
      concurrencyCeiling: 4,
      concurrency: { cap: 2, ceiling: 4, limit: 8 },
    };
    usePlexusStore.setState({
      workflowRuns: { revision: 1, runs: [runWithLimit] },
      workflowMeta: { "dwfrun-ui-001": { name: "Release Pipeline", maxConcurrency: 12 } },
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 10,
      scope: "run:dwfrun-ui-001",
      type: "workflow.settings_updated",
      payload: {
        runId: "dwfrun-ui-001",
        maxConcurrency: 8,
        subagentModel: "dsh:custom/model$max",
        projection: updatedRun,
      },
      createdAt: Date.now(),
    });
    const storeAfter = usePlexusStore.getState();
    expect(storeAfter.workflowMeta["dwfrun-ui-001"]?.maxConcurrency).toBe(8);
    expect(storeAfter.workflowRuns.runs[0]?.concurrency?.limit).toBe(8);
    expect(storeAfter.workflowRuns.runs[0]?.subagentModel).toBe("dsh:custom/model$max");

    rerender(<WorkflowRunSidePane run={updatedRun} graph={sampleGraph} />);
    expect(screen.getByText("最大并发数 8")).toBeInTheDocument();
  });

  it("renders ZCode collapsible stations, interactive hole<T>(), escalation, and '—' metric fallback", () => {
    const onFillHole = vi.fn();
    const onReplyEscalation = vi.fn();
    const onOpenSession = vi.fn();

    const completedNoMetrics: WorkflowRunState = {
      ...sampleRun,
      status: "completed",
      usage: { spentTokens: 0 },
    };

    const { container } = render(
      <WorkflowRunSidePane
        run={completedNoMetrics}
        graph={sampleGraph}
        onFillHole={onFillHole}
        onReplyEscalation={onReplyEscalation}
        onOpenSession={onOpenSession}
      />,
    );

    expect(container.querySelectorAll('[data-testid="workflow-run-spine-rail"]').length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector(".wf-completion-figures")).toBeInTheDocument();
    expect(container.querySelectorAll('[data-testid="workflow-artifact-sheet"]').length).toBeGreaterThanOrEqual(1);

    // Completed phase ("Plan Phase") starts collapsed in ZCode v4; active phase stays expanded.
    expect(screen.queryByText("Architect")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Plan Phase"));
    expect(screen.getByText("Architect")).toBeInTheDocument();

    expect(screen.getByText(/第 3 轮 · ReadFile/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Answer for q-ui-1"), {
      target: { value: "Use SQLite WAL" },
    });
    fireEvent.click(screen.getByText("回复"));
    expect(onReplyEscalation).toHaveBeenCalledWith("q-ui-1", "Use SQLite WAL");

    // Frontstage keeps raw hole prompt, hole# id, and TS code input tucked inside Developer Options
    expect(screen.queryByText("Provide release approval note")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Fill code for hole-review")).not.toBeInTheDocument();
    expect(screen.getByText(/等待确认/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("开发者选项"));
    expect(screen.getByText("Provide release approval note")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Fill code for hole-review"), {
      target: { value: "Approved v1.0" },
    });
    fireEvent.click(screen.getByText("提交"));
    expect(onFillHole).toHaveBeenCalledWith("dwfrun-ui-001", "hole-review", "Approved v1.0");

    fireEvent.click(screen.getAllByText("会话")[0]!);
    expect(onOpenSession).toHaveBeenCalled();

    // WorkflowCompletionCard strictly shows "—" (never "0") when durationMs & spentTokens are missing
    const dashes = screen.getAllByText("—");
    expect(dashes.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("0s")).not.toBeInTheDocument();
  });

  it("switches UI locale cleanly between zh-CN and en", () => {
    usePlexusStore.getState().setLocale("en");
    const { rerender } = render(
      <WorkflowRunSidePane
        run={{ ...sampleRun, holes: [] }}
        graph={sampleGraph}
      />,
    );
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByText(/turn 3 · ReadFile/)).toBeInTheDocument();

    rerender(<WorkflowRunSidePane run={sampleRun} graph={sampleGraph} />);
    expect(screen.getByText("Waiting for review")).toBeInTheDocument();
  });

  it("hydrates live workflowMeta title from workflow.notification started events", () => {
    usePlexusStore.setState({ workflowMeta: {} });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 101,
      createdAt: 1700000000000,
      scope: "run:dwfrun-live-meta",
      type: "workflow.notification",
      payload: {
        kind: "started",
        runId: "dwfrun-live-meta",
        name: "架构重构实时工作流",
        cwd: "/repo/demo-workspace",
        maxConcurrency: 6,
      },
    });
    const meta = usePlexusStore.getState().workflowMeta["dwfrun-live-meta"];
    expect(meta?.name).toBe("架构重构实时工作流");
    expect(meta?.maxConcurrency).toBe(6);
  });

  it("renders WorkflowCompletionCard unavailable figures as '—' never '0'", () => {
    render(
      <WorkflowCompletionCard
        run={{ ...sampleRun, status: "completed", usage: { spentTokens: 0 }, actors: [] }}
      />,
    );
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3);
  });

  it("renders WorkflowHubView and triggers launch preparation", () => {
    const onPrepareLaunch = vi.fn();
    render(
      <WorkflowHubView
        items={[
          {
            id: "audit",
            name: "Audit",
            description: "Project workflow",
            source: "project",
            filePath: ".plexus/workflows/audit.dwf.ts",
          },
        ]}
        onPrepareLaunch={onPrepareLaunch}
      />,
    );

    fireEvent.click(screen.getByText("启动"));
    expect(onPrepareLaunch).toHaveBeenCalledOnce();
  });

  it("applies session.token, workflow.graph, and workflow.progress envelopes cleanly in zustand store", () => {
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 7,
      createdAt: Date.now(),
      scope: "workflow:dwfrun-ui-001",
      type: "session.token",
      payload: { sessionId: "sess-1", delta: "hello " },
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 8,
      createdAt: Date.now(),
      scope: "workflow:dwfrun-ui-001",
      type: "session.token",
      payload: { sessionId: "sess-1", delta: "world" },
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 9,
      createdAt: Date.now(),
      scope: "workflow:dwfrun-ui-001",
      type: "workflow.graph",
      payload: { runId: "dwfrun-ui-001", graph: sampleGraph },
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 10,
      createdAt: Date.now(),
      scope: "workflow:dwfrun-ui-001",
      type: "workflow.progress",
      payload: {
        runId: "dwfrun-ui-001",
        envelope: {
          runId: "dwfrun-ui-001",
          sequence: 10,
          eventType: "run-started",
          payload: { type: "run-started", subagentModel: "deepseek/deepseek-flash" },
        },
      },
    });
    expect(usePlexusStore.getState().lastSeq).toBe(10);
    expect(usePlexusStore.getState().sessionStreams["sess-1"]).toBe("hello world");
    expect(usePlexusStore.getState().workflowGraphs["dwfrun-ui-001"]?.phases).toHaveLength(2);
    expect(
      usePlexusStore.getState().workflowRuns.runs.find((r) => r.runId === "dwfrun-ui-001")?.status,
    ).toBe("running");
  });

  it("supports two-step inline workflow deletion in WorkflowRunDigest and WorkflowRunSidePane and cleans scoped store state on workflow.deleted", () => {
    const onDeleteDigest = vi.fn();
    render(<WorkflowRunDigest run={sampleRun} graph={sampleGraph} onDelete={onDeleteDigest} />);
    fireEvent.click(screen.getByLabelText("删除"));
    expect(onDeleteDigest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onDeleteDigest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("删除"));
    fireEvent.click(screen.getByRole("button", { name: "停止并删除" }));
    expect(onDeleteDigest).toHaveBeenCalledWith("dwfrun-ui-001");

    cleanup();
    const onDeleteSide = vi.fn();
    render(
      <WorkflowRunSidePane
        run={{ ...sampleRun, status: "stopped" }}
        graph={sampleGraph}
        onDelete={onDeleteSide}
      />,
    );
    fireEvent.click(screen.getByLabelText("删除"));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    expect(onDeleteSide).toHaveBeenCalledWith("dwfrun-ui-001");

    usePlexusStore.setState({
      workflowRuns: { revision: 1, runs: [sampleRun] },
      workflowGraphs: { "dwfrun-ui-001": sampleGraph },
      workflowMeta: { "dwfrun-ui-001": { name: "Sample" } },
      sessions: [
        {
          sessionId: "wf_dwfrun-ui-001_lane-arch_1",
          harnessId: "dsh",
          runtimeTier: "L3",
          modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
          cwd: ".",
          workspaceMode: "inherit",
          status: "completed",
          parentSessionId: "dwfrun-ui-001",
          createdAt: 1,
          updatedAt: 2,
        },
        {
          sessionId: "unrelated-sess",
          harnessId: "dsh",
          runtimeTier: "L3",
          modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
          cwd: ".",
          workspaceMode: "inherit",
          status: "idle",
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      interactions: [
        {
          interactionId: "int-del",
          scope: "run:dwfrun-ui-001",
          sourceKind: "workflow_ask",
          sessionId: "wf_dwfrun-ui-001_lane-arch_1",
          title: "Scoped ask",
          prompt: "?",
          status: "pending",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    usePlexusStore.getState().applyBusEnvelope({
      sequence: 99,
      createdAt: Date.now(),
      scope: "global",
      type: "workflow.deleted",
      payload: { runId: "dwfrun-ui-001" },
    });

    const st = usePlexusStore.getState();
    expect(st.workflowRuns.runs).toHaveLength(0);
    expect(st.workflowGraphs["dwfrun-ui-001"]).toBeUndefined();
    expect(st.workflowMeta["dwfrun-ui-001"]).toBeUndefined();
    expect(st.interactions).toHaveLength(0);
    expect(st.sessions.map((s) => s.sessionId)).toEqual(["unrelated-sess"]);
  });

  it("computes lifecycle control flags and keeps Pause, Resume, and Delete always visible with accurate disabled states", () => {
    expect(getWorkflowRunControlFlags({ status: "running" })).toEqual({
      canPause: true,
      canResume: false,
    });
    expect(getWorkflowRunControlFlags({ status: "pending" })).toEqual({
      canPause: true,
      canResume: false,
    });
    expect(getWorkflowRunControlFlags({ status: "stopped", stopReason: "user" })).toEqual({
      canPause: false,
      canResume: true,
    });
    expect(getWorkflowRunControlFlags({ status: "stopped", stopReason: "superseded" })).toEqual({
      canPause: false,
      canResume: false,
    });
    expect(getWorkflowRunControlFlags({ status: "errored" })).toEqual({
      canPause: false,
      canResume: true,
    });
    expect(getWorkflowRunControlFlags({ status: "completed" })).toEqual({
      canPause: false,
      canResume: false,
    });

    const onStop = vi.fn();
    const onResume = vi.fn();
    const onDelete = vi.fn();

    // Running: Pause enabled, Resume disabled, Delete enabled (digest + side pane)
    const { rerender } = render(
      <>
        <WorkflowRunDigest run={sampleRun} graph={sampleGraph} onStop={onStop} onResume={onResume} onDelete={onDelete} />
        <WorkflowRunSidePane run={sampleRun} graph={sampleGraph} onStop={onStop} onResume={onResume} onDelete={onDelete} />
      </>,
    );
    let pauseBtns = screen.getAllByRole("button", { name: "暂停" });
    let resumeBtns = screen.getAllByRole("button", { name: "继续" });
    let deleteBtns = screen.getAllByRole("button", { name: "删除" });
    expect(pauseBtns).toHaveLength(2);
    expect(resumeBtns).toHaveLength(2);
    expect(deleteBtns).toHaveLength(2);
    pauseBtns.forEach((b) => expect(b).toBeEnabled());
    resumeBtns.forEach((b) => expect(b).toBeDisabled());

    // Single click arms confirmation without stopping immediately (anti-misclick guard)
    fireEvent.click(pauseBtns[0]!);
    expect(onStop).not.toHaveBeenCalled();
    // Keyboard-origin arming focuses Cancel rather than Confirm so repeated Enter/Space disarms safely
    fireEvent.click(pauseBtns[1]!, { detail: 0 });
    expect(onStop).not.toHaveBeenCalled();
    const cancelBtns = screen.getAllByTestId("workflow-pause-cancel-btn");
    expect(cancelBtns).toHaveLength(2);
    expect(document.activeElement).toBe(cancelBtns[1]);
    // Cancelling disarms without calling onStop
    fireEvent.click(cancelBtns[1]!);
    expect(onStop).not.toHaveBeenCalled();

    // Confirming armed pause invokes onStop with exact UI component provenance
    const digestConfirmBtn = screen.getByTestId("workflow-pause-confirm-btn");
    fireEvent.click(digestConfirmBtn);
    expect(onStop).toHaveBeenNthCalledWith(1, sampleRun.runId, "ui:digest");

    // Re-arm SidePane pause and confirm
    const sidePanePauseBtn = screen.getAllByRole("button", { name: "暂停" })[1]!;
    fireEvent.click(sidePanePauseBtn);
    fireEvent.click(screen.getByTestId("workflow-pause-confirm-btn"));
    expect(onStop).toHaveBeenNthCalledWith(2, sampleRun.runId, "ui:sidepane");
    expect(onStop).toHaveBeenCalledTimes(2);

    // Stopped (user): Pause disabled, Resume enabled
    rerender(
      <>
        <WorkflowRunDigest
          run={{ ...sampleRun, status: "stopped", stopReason: "user" }}
          graph={sampleGraph}
          onStop={onStop}
          onResume={onResume}
          onDelete={onDelete}
        />
        <WorkflowRunSidePane
          run={{ ...sampleRun, status: "stopped", stopReason: "user" }}
          graph={sampleGraph}
          onStop={onStop}
          onResume={onResume}
          onDelete={onDelete}
        />
      </>,
    );
    pauseBtns = screen.getAllByRole("button", { name: "暂停" });
    resumeBtns = screen.getAllByRole("button", { name: "继续" });
    pauseBtns.forEach((b) => expect(b).toBeDisabled());
    resumeBtns.forEach((b) => expect(b).toBeEnabled());
    expect(screen.getAllByText(/已暂停/).length).toBeGreaterThanOrEqual(2);
    fireEvent.click(resumeBtns[0]!);
    fireEvent.click(resumeBtns[1]!);
    expect(onResume).toHaveBeenCalledTimes(2);

    // Errored: Pause disabled, Resume enabled with in-place continue hint
    rerender(
      <>
        <WorkflowRunDigest
          run={{ ...sampleRun, status: "errored", error: "DriverError" }}
          graph={sampleGraph}
          onStop={onStop}
          onResume={onResume}
          onDelete={onDelete}
        />
        <WorkflowRunSidePane
          run={{ ...sampleRun, status: "errored", error: "DriverError" }}
          graph={sampleGraph}
          onStop={onStop}
          onResume={onResume}
          onDelete={onDelete}
        />
      </>,
    );
    pauseBtns = screen.getAllByRole("button", { name: "暂停" });
    resumeBtns = screen.getAllByRole("button", { name: "继续" });
    pauseBtns.forEach((b) => expect(b).toBeDisabled());
    resumeBtns.forEach((b) => {
      expect(b).toBeEnabled();
      expect(b).toHaveAttribute("title", "原地继续（保留原工作流与原代理会话，从中断步骤续跑）");
    });

    // Completed & superseded: both Pause and Resume disabled, Delete remains rendered
    for (const terminalRun of [
      { ...sampleRun, status: "completed" as const },
      { ...sampleRun, status: "stopped" as const, stopReason: "superseded" as const },
    ]) {
      rerender(
        <>
          <WorkflowRunDigest run={terminalRun} graph={sampleGraph} onStop={onStop} onResume={onResume} onDelete={onDelete} />
          <WorkflowRunSidePane run={terminalRun} graph={sampleGraph} onStop={onStop} onResume={onResume} onDelete={onDelete} />
        </>,
      );
      screen.getAllByRole("button", { name: "暂停" }).forEach((b) => expect(b).toBeDisabled());
      screen.getAllByRole("button", { name: "继续" }).forEach((b) => expect(b).toBeDisabled());
      expect(screen.getAllByRole("button", { name: "删除" })).toHaveLength(2);
    }
  });

  it("clicks workspace pills to open ZCode WorkspaceSidePane with chapters, peek, expanded command output, landing highlight, and empty state", async () => {
    const wsGraph: CreateWorkflowCausalityGraph = {
      phases: [{ id: "ph-audit", name: "Audit Phase" }],
      phaseEdges: [],
      lanes: [
        { id: "workspace", name: "workspace" },
        { id: "lane-auditor", name: "Auditor" },
      ],
      steps: [
        {
          id: "step-read",
          phase: "ph-audit",
          lane: "workspace",
          source: "site-read",
          kind: "world-read",
          label: "Read notes",
        },
        {
          id: "step-run",
          phase: "ph-audit",
          lane: "workspace",
          source: "site-run",
          kind: "world-run" as unknown as "world-read",
          label: "Verify script",
        },
        {
          id: "step-ask",
          phase: "ph-audit",
          lane: "lane-auditor",
          kind: "ask",
          label: "Review audit",
        },
      ],
      participants: [
        {
          id: "part-ws",
          phase: "ph-audit",
          lane: "workspace",
          steps: ["step-read", "step-run"],
        },
        {
          id: "part-auditor",
          phase: "ph-audit",
          lane: "lane-auditor",
          steps: ["step-ask"],
        },
      ],
      handoffs: [{ from: "part-ws", to: "part-auditor" }],
      holes: [],
    };

    const wsRun: WorkflowRunState = {
      ...sampleRun,
      runId: "dwfrun-ws-ui",
      status: "completed",
      lastEventSequence: 42,
      actors: [
        {
          siteId: "lane-auditor",
          ordinal: 1,
          name: "Auditor",
          status: "completed",
          sessionId: "sess-aud",
        },
      ],
      nodes: [
        {
          siteId: "site-read",
          ordinal: 1,
          kind: "world-read",
          phase: "settled",
          outcome: "ok",
        },
        {
          siteId: "site-run",
          ordinal: 1,
          kind: "world-read",
          phase: "settled",
          outcome: "ok",
        },
        {
          siteId: "site-run",
          ordinal: 2,
          kind: "world-read",
          phase: "settled",
          outcome: "ok",
          cached: true,
        },
      ],
      holes: [],
      escalations: [],
    };

    const workspaceData: WorkflowRunWorkspaceResult = {
      nodes: [
        {
          siteId: "site-read",
          ordinal: 1,
          kind: "world-read",
          op: "read",
          args: ["docs/readme.md"],
          status: "completed",
          summary: { resultBytes: 256 },
          createdAt: 1000,
          updatedAt: 1050,
        },
        {
          siteId: "site-run",
          ordinal: 1,
          kind: "world-run",
          op: "run",
          args: ["python", ["verify.py"]],
          status: "completed",
          summary: { resultBytes: 320, exitCode: 1, stdoutBytes: 42, stderrBytes: 28 },
          createdAt: 1100,
          updatedAt: 1450,
        },
        {
          siteId: "site-run",
          ordinal: 2,
          kind: "world-run",
          op: "run",
          args: ["python", ["verify.py"]],
          status: "completed",
          summary: { resultBytes: 320, exitCode: 0, stdoutBytes: 18, stderrBytes: 0 },
          createdAt: 2000,
          updatedAt: 2020,
        },
      ],
    };

    const onLoadWorkspace = vi.fn(async (): Promise<WorkflowRunWorkspaceResult> => workspaceData);
    const onLoadNodeResult = vi.fn(
      async (_runId: string, _siteId: string, ordinal: number): Promise<WorkflowRunNodeResult> => ({
        status: "completed",
        truncated: false,
        totalBytes: 120,
        result:
          ordinal === 1
            ? {
                exitCode: 1,
                stdout: "stdout-check-line\nError: peek-fatal-line",
                stderr: "stderr-fatal-line",
              }
            : { exitCode: 0, stdout: "replayed-stdout", stderr: "" },
      }),
    );

    const onOpenWorkspace = vi.fn();
    const { container: digestContainer, unmount: unmountDigest } = render(
      <WorkflowRunDigest run={wsRun} graph={wsGraph} onOpenWorkspace={onOpenWorkspace} />,
    );
    const digestWsPill = digestContainer.querySelector<HTMLButtonElement>('[data-workspace-open="true"]');
    expect(digestWsPill).toBeInTheDocument();
    expect(digestWsPill?.querySelector(".wf-pill-go")).toBeInTheDocument();
    expect(digestWsPill?.querySelector(".lucide-circle-alert")).not.toBeInTheDocument();
    fireEvent.click(digestWsPill!);
    expect(onOpenWorkspace).toHaveBeenCalledWith("ph-audit");
    unmountDigest();

    const { container, rerender } = render(
      <WorkflowRunSidePane
        run={wsRun}
        graph={wsGraph}
        onLoadWorkspace={onLoadWorkspace}
        onLoadNodeResult={onLoadNodeResult}
      />,
    );

    // Completed phase is collapsed by default; expand "Audit Phase" if needed, then click the workspace pill
    if (!container.querySelector('[data-workspace-open="true"]')) {
      fireEvent.click(screen.getByText("Audit Phase"));
    }
    const paneWsPill = container.querySelector<HTMLButtonElement>('[data-workspace-open="true"]');
    expect(paneWsPill).toBeInTheDocument();
    fireEvent.click(paneWsPill!);

    await waitFor(() => {
      expect(screen.getByTestId("workflow-workspace-list")).toBeInTheDocument();
    });
    expect(onLoadWorkspace).toHaveBeenCalledWith("dwfrun-ws-ui");
    expect(screen.getAllByTestId("workflow-workspace-chapter").length).toBeGreaterThanOrEqual(1);

    // Collapsed terminal peek shows error-matched line in error style
    await waitFor(() => {
      expect(container.querySelector(".wf-ws-peek-line.is-error")?.textContent).toContain("Error: peek-fatal-line");
    });

    // Click and keyboard-toggle expandable terminal card
    const cards = screen.getAllByTestId("workflow-workspace-card");
    const runCard1 = cards.find(
      (el) => el.dataset.siteId === "site-run" && el.dataset.ordinal === "1",
    )!;
    fireEvent.click(runCard1);
    await waitFor(() => {
      expect(screen.getByTestId("workflow-workspace-card-body")).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("workflow-workspace-card-body").querySelector(".wf-ws-cmd-text")
        ?.textContent,
    ).toBe("python verify.py");
    expect(screen.getByText(/stdout-check-line/)).toBeInTheDocument();
    expect(screen.getByText(/stderr-fatal-line/)).toBeInTheDocument();
    expect(screen.getByTestId("workflow-workspace-copy")).toBeInTheDocument();

    // Collapse back via Enter key, verify replayed card chip exists on ordinal 2
    runCard1.focus();
    fireEvent.keyDown(runCard1, { key: "Enter" });
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-workspace-card-body")).not.toBeInTheDocument();
    });
    const runCard2 = screen
      .getAllByTestId("workflow-workspace-card")
      .find((el) => el.dataset.siteId === "site-run" && el.dataset.ordinal === "2")!;
    expect(
      runCard2.querySelector('[data-testid="workflow-workspace-replayed"]') ??
        runCard2.querySelector(".wf-ws-replayed"),
    ).toBeInTheDocument();

    // Close the closeable workspace tab and return to timeline, then test workspaceLanding
    const closeWsBtn = container.querySelector<HTMLButtonElement>('[aria-label*="关闭"], [aria-label*="Close"]');
    if (closeWsBtn) {
      fireEvent.click(closeWsBtn);
      await waitFor(() => {
        expect(screen.queryByTestId("workflow-workspace-list")).not.toBeInTheDocument();
      });
    }

    // Landing prop switches tab & highlights first card of target phase
    rerender(
      <WorkflowRunSidePane
        run={wsRun}
        graph={wsGraph}
        workspaceLanding={{ phaseId: "ph-audit", openedAt: 999 }}
        onLoadWorkspace={onLoadWorkspace}
        onLoadNodeResult={onLoadNodeResult}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector(".wf-ws-card-list, .wf-ws-list")?.querySelector(".wf-ws-landed")).toBeTruthy();
    });

    // Empty workspace state renders WorkspaceNotStarted
    onLoadWorkspace.mockResolvedValueOnce({ nodes: [] });
    rerender(
      <WorkflowRunSidePane
        run={{ ...wsRun, runId: "dwfrun-ws-empty" }}
        graph={wsGraph}
        workspaceLanding={{ phaseId: "ph-audit", openedAt: 1001 }}
        onLoadWorkspace={onLoadWorkspace}
        onLoadNodeResult={onLoadNodeResult}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("workflow-workspace-not-started")).toBeInTheDocument();
    });
  });

  it("counts both world-read and world-run nodes in WorkflowScriptTranscriptTab and opens workspace tab", () => {
    const onOpenWorkspaceTab = vi.fn();
    usePlexusStore.setState({ locale: "en" });
    const runWithWorld: WorkflowRunState = {
      ...sampleRun,
      nodes: [
        { siteId: "s-1", ordinal: 1, kind: "world-read", phase: "settled", outcome: "ok" },
        {
          siteId: "s-2",
          ordinal: 1,
          kind: "world-run" as unknown as "world-read",
          phase: "settled",
          outcome: "ok",
        },
      ],
    };
    render(
      <WorkflowScriptTranscriptTab
        run={runWithWorld}
        scriptText={'const x = await files.read("a.txt");'}
        onOpenWorkspaceTab={onOpenWorkspaceTab}
      />,
    );
    expect(screen.getByText("Workspace Log (2)")).toBeInTheDocument();
    const openBtn = screen.getByRole("button", { name: "Script steps" });
    fireEvent.click(openBtn);
    expect(onOpenWorkspaceTab).toHaveBeenCalledTimes(1);
  });

  it("renders dismiss button on pending escalation banners, clears pendingQuestions on escalation.resolved, and preserves unclipped metro scrollbar room", () => {
    usePlexusStore.setState({ locale: "zh-CN" });
    const onDismissEscalation = vi.fn();
    const runWithEscalation: WorkflowRunState = {
      ...sampleRun,
      pendingQuestions: [
        {
          qid: "esc_stale_123",
          actorSiteId: "lane-arch",
          actorOrdinal: 1,
          actorName: "文献查重员·2",
          question: "子代理因提供方拦截已暂停",
          context: "451 censorship_blocked",
          askedAt: Date.now(),
        },
      ],
    };

    render(
      <>
        <WorkflowRunDigest run={runWithEscalation} graph={sampleGraph} />
        <WorkflowRunSidePane
          run={runWithEscalation}
          graph={sampleGraph}
          onReplyEscalation={vi.fn()}
          onDismissEscalation={onDismissEscalation}
        />
      </>,
    );

    // Side pane renders explicit dismiss button and fires onDismissEscalation(qid)
    const dismissBtn = screen.getByRole("button", { name: "忽略 esc_stale_123" });
    fireEvent.click(dismissBtn);
    expect(onDismissEscalation).toHaveBeenCalledWith("esc_stale_123");

    // Digest metro plot reserves full scrollbar allowance (inner plotHeight + 20px, never clipped +6px)
    const plotEl = screen.getByTestId("workflow-digest-plot");
    const scrollerEl = screen.getByTestId("workflow-digest-scroller");
    const innerCanvas = scrollerEl.firstElementChild as HTMLElement;
    expect(innerCanvas).toBeTruthy();
    const outerH = Number.parseFloat(plotEl.style.height);
    const innerH = Number.parseFloat(innerCanvas.style.height);
    expect(outerH - innerH).toBeGreaterThanOrEqual(20);

    // Store strips pendingQuestions from matching workflow run immediately upon escalation.resolved
    usePlexusStore.setState({
      workflowRuns: { revision: 1, runs: [runWithEscalation] },
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 50,
      createdAt: Date.now(),
      scope: `run:${sampleRun.runId}`,
      type: "escalation.resolved",
      payload: { qid: "esc_stale_123", answer: "Dismissed by user", cancelled: true },
    });
    const updatedRun = usePlexusStore
      .getState()
      .workflowRuns.runs.find((r) => r.runId === sampleRun.runId);
    expect(updatedRun?.pendingQuestions ?? []).toHaveLength(0);
  });

  it("normalizes workflow.metadata_updated title into workflowMeta.name and clears empty titles", () => {
    const runId = "dwfrun_meta_sync_test";
    usePlexusStore.setState({ workflowMeta: {} });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 60,
      createdAt: Date.now(),
      scope: `run:${runId}`,
      type: "workflow.metadata_updated",
      payload: { runId, meta: { runId, title: "重命名后的工作流" } },
    });
    expect(usePlexusStore.getState().workflowMeta[runId]?.name).toBe("重命名后的工作流");

    usePlexusStore.getState().applyBusEnvelope({
      sequence: 61,
      createdAt: Date.now(),
      scope: `run:${runId}`,
      type: "workflow.metadata_updated",
      payload: { runId, meta: { runId, name: "" } },
    });
    expect(usePlexusStore.getState().workflowMeta[runId]?.name).toBeUndefined();
  });

  it("supports collapsible WorkflowCompletionCard, default-collapsed bounded stage reports, and collapsible transcript sections", () => {
    usePlexusStore.setState({ locale: "zh-CN" });
    const onOpenArtifact = vi.fn();
    const longPreview = "阶段分析结果摘要行\n".repeat(12) + "A".repeat(120);
    const runWithLongReports: WorkflowRunState = {
      ...sampleRun,
      runId: "dwfrun-collapse-ui",
      status: "completed",
      usage: { spentTokens: 12_400, nodesUsed: 3 },
      reports: [
        { siteId: "phase-explore", ordinal: 1, preview: longPreview },
        { siteId: "phase-verify", ordinal: 2, preview: "复核通过" },
      ],
    };

    const { container } = render(
      <>
        <WorkflowCompletionCard run={runWithLongReports} onOpenArtifact={onOpenArtifact} />
        <WorkflowArtifactsDock
          run={runWithLongReports}
          defaultExpanded={true}
          onOpenArtifact={onOpenArtifact}
        />
        <WorkflowArtifactViewer
          runId={runWithLongReports.runId}
          artifactId="__reports__"
          run={runWithLongReports}
        />
        <WorkflowScriptTranscriptTab
          run={runWithLongReports}
          scriptText={'phase("调研");'}
          onOpenWorkspaceTab={vi.fn()}
        />
      </>,
    );

    // 1. Completion card starts expanded with figures visible & top-right /// resize handle, and stage reports start collapsed.
    const cardToggle = screen.getByTestId("completion-card-toggle");
    expect(cardToggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".wf-completion-figures")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-completion-body")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-artifacts-dock")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-artifact-viewer")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-transcript-script")).toBeInTheDocument();
    expect(screen.queryByTestId("completion-reports-list")).not.toBeInTheDocument();

    // 2. Clicking reports toggle opens bounded stage report list & allows expanding/collapsing long preview item.
    const reportsToggle = screen.getByTestId("completion-reports-toggle");
    expect(reportsToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(reportsToggle);
    expect(reportsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("completion-reports-list")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-completion-reports")).toBeInTheDocument();

    const expandItemBtns = screen.getAllByRole("button", { name: "展开" });
    expect(expandItemBtns.length).toBeGreaterThanOrEqual(1);
    const firstCodeEl = screen.getByTestId("completion-reports-list").querySelector(".plexus-report-code");
    expect(firstCodeEl?.classList.contains("is-clamped")).toBe(true);
    fireEvent.click(expandItemBtns[0]!);
    expect(firstCodeEl?.classList.contains("is-clamped")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(firstCodeEl?.classList.contains("is-clamped")).toBe(true);

    // 3. View-all button opens reports summary tab without collapsing header.
    fireEvent.click(screen.getByTestId("completion-reports-open-all"));
    expect(onOpenArtifact).toHaveBeenCalledWith("__reports__");

    // 4. Collapsing WorkflowCompletionCard hides figures/reports and shows compact summary.
    fireEvent.click(cardToggle);
    expect(cardToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".wf-completion-figures")).not.toBeInTheDocument();
    expect(screen.getByTestId("completion-compact-summary")).toBeInTheDocument();

    // 5. Transcript tab starts with Stage Reports collapsed and expands on click with its /// handle.
    expect(screen.queryByTestId("transcript-reports-list")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /阶段汇报 \(2\)/ }));
    expect(screen.getByTestId("transcript-reports-list")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-transcript-reports")).toBeInTheDocument();
  });

  it("makes first agent pill avatar clickable, renders turn/tool stats without lastTool, shows truncation banner, and guards store watermarks/tombstones", () => {
    const onOpenSession = vi.fn();
    const cachedFirstRun: WorkflowRunState = {
      ...sampleRun,
      actors: [
        {
          siteId: "lane-arch",
          ordinal: 1,
          name: "Architect",
          sessionId: "sess-first-actor",
          status: "completed",
          phaseName: "Plan Phase",
        },
        {
          siteId: "lane-impl",
          ordinal: 1,
          name: "Implementer",
          sessionId: "sess-second-actor",
          status: "running",
          phaseName: "Execute Phase",
        },
      ],
      nodes: [
        {
          siteId: "step-plan",
          ordinal: 1,
          phase: "settled",
          outcome: "ok",
          cached: true,
          actorSiteId: "lane-arch",
          actorOrdinal: 1,
          phaseName: "Plan Phase",
          turn: 12,
          toolCalls: 14,
        },
      ],
    };

    const truncatedGraph: CreateWorkflowCausalityGraph = {
      ...sampleGraph,
      truncated: true,
    };

    render(
      <WorkflowRunSidePane
        run={cachedFirstRun}
        graph={truncatedGraph}
        onOpenSession={onOpenSession}
      />,
    );

    expect(screen.getByTestId("workflow-truncated-banner")).toBeInTheDocument();
    // Expand first phase if collapsed by default (done phase collapses by default)
    const phaseBtns = screen.getAllByRole("button", { name: /Plan Phase/ });
    if (phaseBtns[0]?.getAttribute("aria-expanded") === "false") {
      fireEvent.click(phaseBtns[0]!);
    }

    const pills = screen.getAllByTestId("workflow-agent-pill");
    const firstPill = pills.find((el) => el.textContent?.includes("Architect"));
    expect(firstPill).toBeDefined();
    expect(firstPill?.tagName).toBe("BUTTON");
    fireEvent.click(firstPill!);
    expect(onOpenSession).toHaveBeenCalledWith("sess-first-actor");
    expect(screen.getByText("第 12 轮 · 14 次工具调用")).toBeInTheDocument();

    // Store watermark protection: raw workflow.run-caps-changed with global bus seq 208400 must NOT
    // poison run.lastEventSequence so subsequent journal-sequenced workflow.progress still applies.
    usePlexusStore.setState({
      deletedSessionIds: {},
      deletedRunIds: {},
      deletedBoardIds: {},
      deletedGroupIds: {},
      deletedTeamIds: {},
      workflowRuns: {
        revision: 1,
        runs: [
          {
            ...sampleRun,
            lastEventSequence: 5,
            concurrencyCeiling: 4,
            concurrency: { cap: 4, ceiling: 4, limit: 4 },
          },
        ],
      },
      sessions: [
        {
          sessionId: "sess-del-1",
          harnessId: "dsh",
          runtimeTier: "L1",
          modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "m1" },
          cwd: ".",
          workspaceMode: "inherit",
          status: "idle",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      kanbanBoards: [
        {
          id: "board-grp-1",
          name: "Group Board",
          policy: { readOnlyCoordinator: true, disallowedCoordinatorTools: [] },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      groups: [
        {
          id: "grp-1",
          name: "Alpha",
          cwd: ".",
          boardId: "board-grp-1",
          paused: false,
          members: [],
          channels: [{ name: "main", archived: false, createdAt: 1 }],
          loopGuard: {
            enabled: true,
            maxAutonomousEvents: 12,
            windowMs: 60_000,
            cooldownMs: 30_000,
            state: "open",
          },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    usePlexusStore.getState().applyBusEnvelope({
      sequence: 208400,
      scope: "run:dwfrun-ui-001",
      type: "workflow.run-caps-changed",
      payload: {
        runId: "dwfrun-ui-001",
        event: { type: "run-caps-changed", runId: "dwfrun-ui-001", caps: { maxConcurrency: 2 } },
      },
      createdAt: Date.now(),
    });
    expect(usePlexusStore.getState().workflowRuns.runs[0]?.lastEventSequence).toBe(5);

    usePlexusStore.getState().applyBusEnvelope({
      sequence: 208401,
      scope: "run:dwfrun-ui-001",
      type: "workflow.progress",
      payload: {
        runId: "dwfrun-ui-001",
        envelope: {
          runId: "dwfrun-ui-001",
          sequence: 6,
          eventType: "run-caps-changed",
          payload: { type: "run-caps-changed", runId: "dwfrun-ui-001", caps: { maxConcurrency: 8 } },
        },
      },
      createdAt: Date.now(),
    });
    expect(usePlexusStore.getState().workflowRuns.runs[0]?.concurrency?.limit).toBe(8);

    // Tombstone blocks late session.updated resurrection after deletion.
    usePlexusStore.getState().removeSession("sess-del-1");
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 208402,
      scope: "session:sess-del-1",
      type: "session.updated",
      payload: {
        session: {
          sessionId: "sess-del-1",
          harnessId: "dsh",
          runtimeTier: "L1",
          modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "m1" },
          cwd: ".",
          workspaceMode: "inherit",
          status: "running",
          createdAt: 1,
          updatedAt: 2,
        },
      },
      createdAt: Date.now(),
    });
    expect(usePlexusStore.getState().sessions.some((s) => s.sessionId === "sess-del-1")).toBe(false);

    // group.deleted cascades linked board removal in store.
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 208403,
      scope: "global",
      type: "group.deleted",
      payload: { groupId: "grp-1", deletedBoardId: "board-grp-1" },
      createdAt: Date.now(),
    });
    expect(usePlexusStore.getState().groups).toHaveLength(0);
    expect(usePlexusStore.getState().kanbanBoards).toHaveLength(0);
  });
});
