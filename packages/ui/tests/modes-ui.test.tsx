import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterCapabilities,
  CardLease,
  KanbanBoard,
  KanbanCard,
  ProviderProfile,
  SessionRecord,
  TeamRun,
} from "@plexus/protocol";
import {
  KanbanBoardView,
  ProvidersView,
  SessionInspectorView,
  TeamworkView,
  usePlexusStore,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  usePlexusStore.setState({ locale: "zh-CN" });
});

const board: KanbanBoard = {
  id: "board-1",
  name: "Sprint Alpha",
  cwd: "/repo",
  wipLimits: { "In Progress": 3 },
  policy: {
    readOnlyCoordinator: true,
    disallowedCoordinatorTools: ["WriteFile", "RunCommand"],
    requireReviewGateBeforeDone: true,
  },
  createdAt: 1000,
  updatedAt: 1000,
};

const cards: KanbanCard[] = [
  {
    id: "card-1",
    boardId: "board-1",
    title: "Implement Auth Guard",
    description: "Add JWT check",
    column: "In Progress",
    priority: "high",
    acceptanceCriteria: ["Rejects expired token", "200 on valid token"],
    dependsOn: [],
    workspaceMode: "share",
    target: {
      harnessId: "antigravity",
      providerId: "antigravity",
      modelId: "gemini-3.5-pro",
    },
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "card-2",
    boardId: "board-1",
    title: "Add Rate Limit",
    description: "Per IP limiter",
    column: "Ready",
    priority: "medium",
    acceptanceCriteria: ["Returns 429"],
    dependsOn: [],
    workspaceMode: "share",
    target: {
      harnessId: "dsh",
      providerId: "deepseek",
      modelId: "deepseek-chat",
    },
    createdAt: 1000,
    updatedAt: 1000,
  },
];

const leases: Record<string, CardLease> = {
  "card-1": {
    cardId: "card-1",
    workerSessionId: "sess-card-1",
    leaseToken: "lease-xyz",
    acquiredAt: 1000,
    expiresAt: 60000,
    lastHeartbeatAt: 1000,
  },
};

describe("@plexus/ui Kanban, Teamwork & Session Inspector", () => {
  it("renders all 6 Kanban columns, lease status, and card actions", () => {
    const onMoveCard = vi.fn();
    const onClaimCard = vi.fn();
    const onCreateCard = vi.fn();
    const onOpenSession = vi.fn();

    render(
      <KanbanBoardView
        boards={[board]}
        cards={cards}
        leases={leases}
        onMoveCard={onMoveCard}
        onClaimCard={onClaimCard}
        onCreateCard={onCreateCard}
        onOpenSession={onOpenSession}
      />,
    );

    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-kanban-board")).toBeInTheDocument();
    expect(screen.getByText("Backlog")).toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();
    expect(screen.getByText("In Progress")).toBeInTheDocument();
    expect(screen.getByText("Review")).toBeInTheDocument();
    expect(screen.getByText("Done")).toBeInTheDocument();
    expect(screen.getByText("Blocked")).toBeInTheDocument();
    expect(screen.getByText("租约：sess-card-1")).toBeInTheDocument();

    fireEvent.click(screen.getByText("认领"));
    expect(onClaimCard).toHaveBeenCalledWith("card-2");

    fireEvent.click(screen.getByText("提交审核"));
    expect(onMoveCard).toHaveBeenCalledWith("card-1", "Review");

    fireEvent.click(screen.getByText("会话"));
    expect(onOpenSession).toHaveBeenCalledWith("sess-card-1");

    fireEvent.change(screen.getByLabelText("任务标题"), { target: { value: "Verify Metrics" } });
    fireEvent.click(screen.getByText("添加"));
    expect(onCreateCard).toHaveBeenCalled();
  });

  it("renders ZERO OpenSpec text or chrome in TeamworkView when specProvider !== 'openspec'", () => {
    const nonSpecRun: TeamRun = {
      id: "team-plain",
      title: "Standalone Refactor",
      cwd: "/repo",
      specProvider: "none",
      currentStage: "Execution",
      status: "active",
      roster: [
        {
          id: "m-1",
          name: "LeadAgent",
          role: "Lead",
          sessionId: "sess-lead",
          target: {
            harnessId: "antigravity",
            providerId: "antigravity",
            modelId: "gemini-3.5-pro",
          },
        },
      ],
      gates: [
        {
          id: "gate-1",
          stage: "Independent Verification",
          description: "Unit Tests",
          passed: true,
          verifierSessionId: "sess-verifier",
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
    };

    const { container } = render(<TeamworkView runs={[nonSpecRun]} />);
    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-teamwork-roster")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-teamwork-gates")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/openspec/i);
    expect(container.innerHTML).not.toMatch(/openspec/i);
    expect(screen.getByText("直接模式")).toBeInTheDocument();
  });

  it("renders OpenSpec badge only when specProvider === 'openspec' and supports stage advance", () => {
    const onAdvanceStage = vi.fn();
    const specRun: TeamRun = {
      id: "team-os",
      title: "Init Platform",
      cwd: "/repo",
      specProvider: "openspec",
      specChangeId: "init-plexus-platform",
      currentStage: "Specification",
      status: "active",
      roster: [
        {
          id: "m-2",
          name: "ArchAgent",
          role: "Architect",
          target: {
            harnessId: "antigravity",
            providerId: "antigravity",
            modelId: "gemini-3.5-pro",
          },
        },
      ],
      gates: [],
      createdAt: 1000,
      updatedAt: 1000,
    };

    render(<TeamworkView runs={[specRun]} onAdvanceStage={onAdvanceStage} />);
    expect(screen.getByText("OpenSpec")).toBeInTheDocument();
    expect(screen.getByText("OpenSpec 变更：init-plexus-platform")).toBeInTheDocument();
    fireEvent.click(screen.getByText("进入 Plan & Shard"));
    expect(onAdvanceStage).toHaveBeenCalledWith("team-os", "Plan & Shard");
  });

  it("renders open N-stage pipelines, loopBackTo controls, custom roles, and SSR output", () => {
    const onLoopBack = vi.fn();
    const customRun: TeamRun = {
      id: "team-clinical",
      title: "多阶段研发协同 7 阶段",
      cwd: "/repo",
      specProvider: "none",
      stages: [
        { id: "clean", label: "数据清洗", mode: "workflow", roles: ["数据工程师"], loopBackTo: [], requiresHumanApproval: false },
        { id: "stats", label: "统计分析", mode: "workflow", roles: ["统计师"], loopBackTo: ["clean"], requiresHumanApproval: false },
        { id: "review", label: "魔鬼盲审", mode: "manual", roles: ["方法学审稿人"], loopBackTo: ["clean", "stats"], requiresHumanApproval: true },
      ],
      currentStage: "review",
      status: "active",
      roster: [
        { id: "m1", name: "StatsBot", role: "方法学审稿人" },
      ],
      gates: [],
      linkedWorkflowRunIds: [],
      linkedBoardIds: [],
      createdAt: 1000,
      updatedAt: 1000,
    };

    const ssr = renderToString(
      React.createElement(TeamworkView, { runs: [customRun], onLoopBack }),
    );
    expect(ssr).toContain("多阶段研发协同 7 阶段");
    expect(ssr).toContain("魔鬼盲审");
    expect(ssr).toContain("方法学审稿人");

    render(<TeamworkView runs={[customRun]} onLoopBack={onLoopBack} />);
    fireEvent.click(screen.getByText("退回 统计分析"));
    expect(onLoopBack).toHaveBeenCalledWith("team-clinical", "stats");
  });

  it("renders multi-harness sessions with Open Native Window and live stream", () => {
    const onOpenNativeSession = vi.fn();
    const sessions: SessionRecord[] = [
      {
        sessionId: "sess-l1",
        nativeSessionId: "conv-agy-99",
        harnessId: "antigravity",
        runtimeTier: "L1",
        modelTarget: {
          harnessId: "antigravity",
          providerId: "antigravity",
          modelId: "gemini-3.5-pro",
        },
        cwd: "/repo",
        status: "running",
        workspaceMode: "share",
        workspacePath: "/repo/.plexus/worktrees/w1",
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        sessionId: "sess-dsh",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: {
          harnessId: "dsh",
          providerId: "deepseek",
          modelId: "deepseek-chat",
        },
        cwd: "/repo",
        status: "completed",
        workspaceMode: "inherit",
        createdAt: 900,
        updatedAt: 950,
      },
    ];

    render(
      <SessionInspectorView
        sessions={sessions}
        activeSessionId="sess-l1"
        sessionStreams={{ "sess-l1": "Streaming AGY response..." }}
        onOpenNativeSession={onOpenNativeSession}
      />,
    );

    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.getByTestId("session-stream-output")).toHaveTextContent(
      "Streaming AGY response...",
    );
    fireEvent.click(screen.getByText("打开原生窗口"));
    expect(onOpenNativeSession).toHaveBeenCalledWith("conv-agy-99", "antigravity");
  });

  it("renders ProvidersView adapters and supports saving and removing universal providers without hardcoded presets", () => {
    const onSaveProvider = vi.fn();
    const onRemoveProvider = vi.fn();
    const adapters: AdapterCapabilities[] = [
      {
        harnessId: "antigravity",
        displayName: "Google Antigravity",
        tiers: ["L1", "L2"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: true,
        supportsNativeDeepLink: true,
        ownedModelPrefixes: ["antigravity/"],
      },
    ];
    const providers: ProviderProfile[] = [
      {
        id: "custom-prov",
        displayName: "Custom Provider",
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
        defaultModel: "example-model",
        vision: false,
      },
    ];

    const { container } = render(
      <ProvidersView
        adapters={adapters}
        providers={providers}
        onSaveProvider={onSaveProvider}
        onRemoveProvider={onRemoveProvider}
      />,
    );

    expect(screen.getByText("Google Antigravity")).toBeInTheDocument();
    expect(screen.getByText("custom-prov")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/ZCode|本地网关|DeepSeek 直连|Anthropic Messages|Gemini REST|管辖前缀/);

    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "universal-api" } });
    fireEvent.change(screen.getByLabelText("默认模型"), { target: { value: "model-alpha" } });
    fireEvent.change(screen.getByLabelText("https://api.example.com/v1"), {
      target: { value: "https://llm.example.org/v1" },
    });
    fireEvent.click(screen.getByText("保存"));
    expect(onSaveProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "universal-api",
        protocol: "openai",
        baseUrl: "https://llm.example.org/v1",
        defaultModel: "model-alpha",
      }),
    );
    expect("isLocalGateway" in (onSaveProvider.mock.calls[0]?.[0] as Record<string, unknown>)).toBe(false);

    fireEvent.click(screen.getByLabelText("Remove provider custom-prov"));
    expect(onRemoveProvider).toHaveBeenCalledWith("custom-prov");
  });
});
