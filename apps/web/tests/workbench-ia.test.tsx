import React from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { KanbanBoard, SessionRecord, TeamRun } from "@plexus/protocol";
import type { CreateWorkflowCausalityGraph, WorkflowRunState } from "@plexus/workflow-engine/projections";
import { usePlexusStore, type SavedWorkflowHubItem, type WorkflowMetaItem } from "@plexus/ui";
import { App, TopbarConnectionPill } from "../src/App.js";
import { WorkbenchSidebar } from "../src/components/WorkbenchSidebar.js";
import { WorkflowWorkbenchView } from "../src/components/WorkflowWorkbenchView.js";
import {
  computePaneBounds,
  resizeRightPaneWidth,
  resizeSidebarWidth,
} from "../src/components/pane-layout.js";

const mockRun: WorkflowRunState = {
  runId: "dwfrun_ia_alpha",
  status: "running",
  usage: { spentTokens: 2450, nodesUsed: 3 },
  actors: [{ siteId: "a1", ordinal: 1, name: "Researcher", status: "running" }],
  nodes: [{ kind: "world-run", siteId: "w1", ordinal: 1, phase: "settled", outcome: "ok" }],
  lastEventSequence: 3,
};

const mockGraph: CreateWorkflowCausalityGraph = {
  phases: [{ id: "ph-1", name: "Phase 1" }],
  phaseEdges: [],
  lanes: [{ id: "a1", name: "Researcher" }],
  steps: [{ id: "s1", phase: "ph-1", lane: "a1", kind: "ask", label: "Research" }],
  participants: [{ id: "p1", phase: "ph-1", lane: "a1", steps: ["s1"] }],
  handoffs: [],
  holes: [],
};

const mockMeta: Record<string, WorkflowMetaItem> = {
  dwfrun_ia_alpha: {
    name: "架构重构工作流",
    cwd: "C:/Projects/demo-app",
    groupName: "核心研发",
    sortOrder: 0,
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now() - 30_000,
    spentTokens: 2450,
  },
};

const mockTemplates: SavedWorkflowHubItem[] = [
  {
    id: "tpl-demo",
    name: "标准评审模板",
    description: "End-to-end engineering pipeline",
    source: "project",
    filePath: "C:/Projects/demo-app/.plexus/workflows/demo.dwf.ts",
    defaultConcurrency: 4,
  },
];

describe("v0.1.1 Workbench IA Scheme A & context-aware sidebar", () => {
  it("keeps WorkflowHubView strictly inside the Templates sub-view and hides it from Overview and Canvas", () => {
    const commonProps = {
      workflowRuns: [mockRun],
      workflowGraphs: { dwfrun_ia_alpha: mockGraph },
      workflowMeta: mockMeta,
      savedWorkflows: mockTemplates,
      selectedRunId: "dwfrun_ia_alpha",
      selectedProjectCwd: null,
      workflowSearch: "",
      availableModels: ["deepseek/deepseek-chat"],
      busyRunActions: {},
      composerOpen: false,
      quickScriptText: "",
      onChangeSubView: vi.fn(),
      onToggleComposer: vi.fn(),
      onChangeQuickScript: vi.fn(),
      onPrepareQuickScript: vi.fn(),
      onOpenSaveComposerAsTemplate: vi.fn(),
      onSelectRunCanvas: vi.fn(),
      onStopRun: vi.fn(),
      onResumeRun: vi.fn(),
      onDeleteRun: vi.fn(),
      onUpdateSettings: vi.fn(),
      onInspectSidePane: vi.fn(),
      onOpenArtifact: vi.fn(),
      onOpenSession: vi.fn(),
      onOpenWorkspace: vi.fn(),
      onSelectPhase: vi.fn(),
      onSaveRunAsTemplate: vi.fn(),
      onPrepareTemplate: vi.fn(),
      onDeleteTemplate: vi.fn(),
      onCreateTemplate: vi.fn(),
    };

    const overviewHtml = renderToString(
      React.createElement(WorkflowWorkbenchView, { ...commonProps, subView: "overview" }),
    );
    expect(overviewHtml).toContain("总览列表");
    expect(overviewHtml).toContain("运行画布");
    expect(overviewHtml).toContain("模板库");
    expect(overviewHtml).toContain("架构重构工作流");
    expect(overviewHtml).toContain("Projects/demo-app");
    expect(overviewHtml).not.toContain("标准评审模板");

    const canvasHtml = renderToString(
      React.createElement(WorkflowWorkbenchView, { ...commonProps, subView: "canvas" }),
    );
    expect(canvasHtml).toContain("workflow-canvas-view");
    expect(canvasHtml).toContain("存为模板");
    expect(canvasHtml).not.toContain("标准评审模板");

    const templatesHtml = renderToString(
      React.createElement(WorkflowWorkbenchView, { ...commonProps, subView: "templates" }),
    );
    expect(templatesHtml).toContain("workflow-templates-view");
    expect(templatesHtml).toContain("标准评审模板");
  });

  it("renders workflow controls & groups ONLY on the workflow tab and hides workflow runs on all non-workflow tabs", () => {
    const boards: KanbanBoard[] = [
      {
        id: "board-1",
        name: "看板一号",
        cwd: "/repo",
        wipLimits: {},
        policy: { readOnlyCoordinator: true, disallowedCoordinatorTools: [], requireReviewGateBeforeDone: false },
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];
    const teamRuns: TeamRun[] = [];
    const sessions: SessionRecord[] = [
      {
        sessionId: "sess-sb-1",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        cwd: "/repo",
        workspaceMode: "inherit",
        status: "idle",
        role: "Coding Agent",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    const baseSidebarProps = {
      width: 256,
      navItems: [
        { id: "workflow" as const, label: "工作流", icon: null },
        { id: "kanban" as const, label: "看板", icon: null },
        { id: "sessions" as const, label: "会话", icon: null },
        { id: "providers" as const, label: "模型与运行时", icon: null },
      ],
      selectedRunId: "dwfrun_ia_alpha",
      selectedProjectCwd: null,
      workflowSearch: "",
      inboxPendingCount: 0,
      workflowRuns: [mockRun],
      workflowMeta: mockMeta,
      kanbanBoards: boards,
      teamRuns,
      sessions,
      busyRunActions: {},
      onNavigateTab: vi.fn(),
      onNewWorkflow: vi.fn(),
      onSelectRun: vi.fn(),
      onSelectBoard: vi.fn(),
      onSelectTeam: vi.fn(),
      onSelectSession: vi.fn(),
      onSelectProjectCwd: vi.fn(),
      onChangeSearch: vi.fn(),
      onStopRun: vi.fn(),
      onResumeRun: vi.fn(),
      onRequestDeleteRun: vi.fn(),
      onDeleteRun: vi.fn(),
      onReorderRuns: vi.fn(),
      onAssignGroup: vi.fn(),
    };

    const wfSidebarHtml = renderToString(
      React.createElement(WorkbenchSidebar, { ...baseSidebarProps, activeTab: "workflow" }),
    );
    expect(wfSidebarHtml).toContain("sidebar-project-filter");
    expect(wfSidebarHtml).toContain("sidebar-workflow-search");
    expect(wfSidebarHtml).toContain("核心研发");
    expect(wfSidebarHtml).toContain("架构重构工作流");
    expect(wfSidebarHtml).not.toContain('draggable="true"');
    expect(wfSidebarHtml).toContain('data-sortable-scope="sidebar-workflow-runs"');
    expect(wfSidebarHtml).toContain("data-sortable-id=");
    expect(wfSidebarHtml).toContain("plexus-row-nowrap");
    expect(wfSidebarHtml).toContain("plexus-row-title-ellipsis");
    const wfNavMatch = wfSidebarHtml.match(/data-testid="nav-tab-workflow"[^>]*>/);
    const kbNavMatch = wfSidebarHtml.match(/data-testid="nav-tab-kanban"[^>]*>/);
    expect(wfNavMatch?.[0]).toBeDefined();
    expect(kbNavMatch?.[0]).toBeDefined();
    expect(wfNavMatch?.[0]).not.toContain("plexus-sortable-item");
    expect(wfNavMatch?.[0]).not.toContain("data-sortable-id");
    expect(kbNavMatch?.[0]).not.toContain("plexus-sortable-item");
    expect(kbNavMatch?.[0]).not.toContain("data-sortable-id");
    expect(wfSidebarHtml).not.toContain("近期运行");
    expect(wfSidebarHtml).not.toContain("上移");
    expect(wfSidebarHtml).not.toContain("下移");

    for (const nonWfTab of ["kanban", "sessions", "providers", "settings"] as const) {
      const html = renderToString(
        React.createElement(WorkbenchSidebar, { ...baseSidebarProps, activeTab: nonWfTab }),
      );
      expect(html).not.toContain("sidebar-workflow-context");
      expect(html).not.toContain("架构重构工作流");
    }

    const kanbanSidebarHtml = renderToString(
      React.createElement(WorkbenchSidebar, { ...baseSidebarProps, activeTab: "kanban" }),
    );
    expect(kanbanSidebarHtml).toContain("看板一号");

    const sessionSidebarHtml = renderToString(
      React.createElement(WorkbenchSidebar, { ...baseSidebarProps, activeTab: "sessions" }),
    );
    expect(sessionSidebarHtml).toContain("Coding Agent");
    expect(sessionSidebarHtml).toContain("待命");
    expect(sessionSidebarHtml).not.toContain("· idle");

    usePlexusStore.setState({
      sessions,
      locale: "zh-CN",
    });
    const appSessionsHtml = renderToString(
      React.createElement(App, { initialTab: "sessions", initialToken: "tok" }),
    );
    expect(appSessionsHtml).toContain("is-viewport-locked");
    expect(appSessionsHtml).not.toContain("sc-session-rail");
    expect(appSessionsHtml).toContain("拖拽调整宽度，双击恢复默认");

    // 20%-80% manual pane resize bounds across container widths & spacious default right pane
    const bounds = computePaneBounds(1400);
    expect(bounds.defaultRight).toBeGreaterThanOrEqual(480);
    expect(bounds.expandedRight).toBeGreaterThanOrEqual(660);
    expect(bounds.minSidebar).toBeLessThanOrEqual(1400 * 0.2);
    expect(bounds.maxSidebar).toBeGreaterThanOrEqual(1400 * 0.8);
    expect(bounds.minRight).toBeLessThanOrEqual(1400 * 0.2);
    expect(bounds.maxRight).toBeGreaterThanOrEqual(1400 * 0.8);

    // Dragging sidebar up to 80% smoothly compresses open right pane instead of stalling early
    const draggedSide = resizeSidebarWidth(1120, 420, true, 1400);
    expect(draggedSide.sidebarWidth).toBe(1120);
    expect(draggedSide.rightPaneWidth).toBeLessThan(420);

    const draggedRight = resizeRightPaneWidth(1120, 256, true, 1400);
    expect(draggedRight.rightPaneWidth).toBe(1120);
    expect(draggedRight.sidebarWidth).toBeLessThan(256);

    // Topbar restores exact v0.1.0 recessed green "已连接" pill (no invented plexus-connection-pill wrapper)
    expect(appSessionsHtml).toContain('data-testid="topbar-connection-pill"');
    expect(appSessionsHtml).toContain('class="plexus-telemetry-pill"');
    expect(appSessionsHtml).not.toContain("plexus-connection-pill");

    const connectedActiveHtml = renderToString(
      React.createElement(TopbarConnectionPill, {
        connected: true,
        working: true,
        connectedLabel: "已连接",
        connectingLabel: "连接中",
      }),
    );
    expect(connectedActiveHtml).toContain(
      'class="plexus-telemetry-pill" data-connected="true" data-working="true"',
    );
    expect(connectedActiveHtml).not.toContain("plexus-connection-pill");
    expect(connectedActiveHtml).toContain(
      'class="plexus-status-dot" data-running="true" style="background-color:var(--plexus-green)"',
    );
    expect(connectedActiveHtml).toContain("plexus-shimmer-text");
    expect(connectedActiveHtml).toContain("已连接");

    const connectedIdleHtml = renderToString(
      React.createElement(TopbarConnectionPill, {
        connected: true,
        working: false,
        connectedLabel: "已连接",
        connectingLabel: "连接中",
      }),
    );
    expect(connectedIdleHtml).toContain(
      'class="plexus-telemetry-pill" data-connected="true" data-working="false"',
    );
    expect(connectedIdleHtml).toContain(
      'class="plexus-status-dot" data-running="false" style="background-color:var(--plexus-green)"',
    );
    expect(connectedIdleHtml).not.toContain("plexus-shimmer-text");

    // In Tauri desktop shell, topbar NEVER renders manual token input box even while reconnecting
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        location: { search: "", origin: "http://tauri.localhost" },
        localStorage: { getItem: () => null, setItem: () => {} },
        __TAURI__: { core: { invoke: async () => ({ url: "http://127.0.0.1:4242", token: "t" }) } },
      };
      usePlexusStore.setState({ connected: false, locale: "zh-CN" });
      const tauriHtml = renderToString(React.createElement(App, { initialTab: "groups" }));
      expect(tauriHtml).toContain('data-testid="topbar-connection-pill"');
      expect(tauriHtml).not.toContain('type="password"');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
