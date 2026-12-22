import React from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { getMessages, usePlexusStore, type WorkflowMetaItem } from "@plexus/ui";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import { WorkbenchSidebar } from "../src/components/WorkbenchSidebar.js";
import { WorkflowWorkbenchView } from "../src/components/WorkflowWorkbenchView.js";
import { InlineRenameInput, buildWorkflowCardMenuItems } from "../src/components/workflow-card-menu.js";

function makeSampleRun(overrides: Partial<WorkflowRunState> = {}): WorkflowRunState {
  return {
    runId: "dwfrun_test_menu_1",
    status: "running",
    usage: { spentTokens: 0, nodesUsed: 1 },
    actors: [],
    nodes: [],
    holes: [{ siteId: "gate_1", ordinal: 1, name: "确认立项", prompt: "Pick", state: "waiting" }],
    pendingQuestions: [],
    lastEventSequence: 1,
    ...overrides,
  };
}

describe("Workflow card context menu & waiting status dots", () => {
  it("builds shared menu items for running vs paused runs and invokes handlers", () => {
    const msg = getMessages("zh-CN");
    const onStartRename = vi.fn();
    const onCopyId = vi.fn();
    const onStop = vi.fn();
    const onRequestDelete = vi.fn();

    const runningItems = buildWorkflowCardMenuItems({
      run: makeSampleRun({ status: "running" }),
      msg,
      onOpenCanvas: vi.fn(),
      onStartRename,
      onStartGroup: vi.fn(),
      onStop,
      onSaveAsTemplate: vi.fn(),
      onCopyId,
      onRequestDelete,
    });

    expect(runningItems.map((item) => item.id)).toEqual([
      "open-canvas",
      "rename",
      "group",
      "pause",
      "save-template",
      "copy-id",
      "delete",
    ]);
    expect(runningItems.find((i) => i.id === "rename")?.label).toBe("重命名");
    expect(runningItems.find((i) => i.id === "delete")?.label).toBe("停止并删除");

    runningItems.find((i) => i.id === "rename")?.onSelect();
    runningItems.find((i) => i.id === "copy-id")?.onSelect();
    expect(onStartRename).toHaveBeenCalledTimes(1);
    expect(onCopyId).toHaveBeenCalledTimes(1);

    const pausedItems = buildWorkflowCardMenuItems({
      run: makeSampleRun({ status: "stopped", stopReason: "user", holes: [] }),
      msg,
      busy: "resume",
      onResume: vi.fn(),
      onRequestDelete,
    });
    expect(pausedItems.find((i) => i.id === "resume")?.disabled).toBe(true);
    expect(pausedItems.find((i) => i.id === "delete")?.label).toBe("删除");
  });

  it("renders visible waiting status dots on both sidebar items and overview cards plus inline rename input", () => {
    usePlexusStore.setState({ locale: "zh-CN" });
    const run = makeSampleRun();
    const workflowMeta: Record<string, WorkflowMetaItem> = {
      [run.runId]: {
        name: "发布流水线主线",
        cwd: "C:/repo",
        groupName: "核心组",
        sortOrder: 0,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        spentTokens: 0,
      },
    };

    const sidebarHtml = renderToString(
      React.createElement(WorkbenchSidebar, {
        activeTab: "workflow",
        width: 260,
        navItems: [{ id: "workflow", label: "工作流", icon: null }],
        selectedRunId: run.runId,
        selectedProjectCwd: null,
        workflowSearch: "",
        inboxPendingCount: 0,
        workflowRuns: [run],
        workflowMeta,
        kanbanBoards: [],
        teamRuns: [],
        sessions: [],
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
        onRenameRun: vi.fn(),
        onSaveRunAsTemplate: vi.fn(),
        onCopyRunId: vi.fn(),
      }),
    );

    const overviewHtml = renderToString(
      React.createElement(WorkflowWorkbenchView, {
        subView: "overview",
        workflowRuns: [run],
        workflowGraphs: {},
        workflowMeta,
        savedWorkflows: [],
        selectedRunId: run.runId,
        selectedProjectCwd: null,
        workflowSearch: "",
        availableModels: [],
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
        onRenameRun: vi.fn(),
        onCopyRunId: vi.fn(),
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
      }),
    );

    expect(sidebarHtml).toContain('class="plexus-status-dot" data-status="waiting"');
    expect(sidebarHtml).toContain("发布流水线主线");
    expect(sidebarHtml).toContain('data-testid="workflow-pause-btn"');
    expect(sidebarHtml).toContain("点击进入暂停确认");
    expect(overviewHtml).toContain('class="plexus-status-dot" data-status="waiting"');
    expect(overviewHtml).toContain("发布流水线主线");
    expect(overviewHtml).toContain('data-testid="workflow-pause-btn"');
    expect(overviewHtml).toContain("点击进入暂停确认");

    const renameInputHtml = renderToString(
      React.createElement(InlineRenameInput, {
        value: "新工作流名称",
        placeholder: "输入名称",
        ariaLabel: "重命名工作流",
        onChange: vi.fn(),
        onCommit: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    expect(renameInputHtml).toContain("plexus-inline-rename-input");
    expect(renameInputHtml).toContain("新工作流名称");
  });
});
