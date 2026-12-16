import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GroupMessage,
  GroupRoom,
  KanbanBoard,
  KanbanCard,
  NativeHarnessSessionSummary,
  SkillCatalogItem,
} from "@plexus/protocol";
import { GroupView, NativeSessionPickerModal, usePlexusStore } from "../src/index.js";

afterEach(() => {
  cleanup();
  usePlexusStore.setState({
    locale: "zh-CN",
    groups: [],
    groupMessages: {},
    groupStreams: {},
  });
});

const sampleGroup: GroupRoom = {
  id: "grp_demo_1",
  name: "多运行时架构群",
  cwd: "C:/repo/demo",
  boardId: "board_grp_1",
  paused: false,
  nextSeq: 3,
  channels: [
    { name: "main", topic: "主频道", archived: false, createdAt: 1000 },
    { name: "review", topic: "代码审查", archived: false, createdAt: 1001 },
  ],
  members: [
    {
      alias: "codex-1",
      harnessId: "codex",
      nativeSessionId: "thread-c1",
      title: "Codex Thread 1",
      cwd: "C:/repo/demo",
      channels: ["main", "review"],
      state: "waiting",
      lastReadSeq: 2,
      lastPostSeq: 1,
      joinedAt: 1000,
      updatedAt: 1000,
    },
    {
      alias: "dsh-1",
      harnessId: "dsh",
      nativeSessionId: "sess-d1",
      title: "DSH Session 1",
      cwd: "C:/repo/demo",
      channels: ["main"],
      state: "working",
      lastReadSeq: 2,
      lastPostSeq: 0,
      joinedAt: 1000,
      updatedAt: 1000,
    },
  ],
  loopGuard: {
    enabled: true,
    maxEvents: 20,
    windowSeconds: 300,
    cooldownSeconds: 600,
  },
  createdAt: 1000,
  updatedAt: 2000,
};

const sampleBoard: KanbanBoard = {
  id: "board_grp_1",
  name: "多运行时架构群 看板",
  cwd: "C:/repo/demo",
  wipLimits: {},
  policy: {
    readOnlyCoordinator: false,
    disallowedCoordinatorTools: [],
    requireReviewGateBeforeDone: false,
  },
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleCards: KanbanCard[] = [
  {
    id: "card_1",
    boardId: "board_grp_1",
    title: "重构消息总线",
    description: "优化事件分发延迟",
    column: "Ready",
    priority: "high",
    acceptanceCriteria: ["单测通过"],
    dependsOn: [],
    workspaceMode: "share",
    createdAt: 1000,
    updatedAt: 1000,
  },
];

const sampleMessages: GroupMessage[] = [
  {
    id: "gmsg_1",
    groupId: "grp_demo_1",
    seq: 1,
    channel: "main",
    fromKind: "user",
    fromId: "user",
    fromAlias: "用户",
    mentions: ["codex-1", "dsh-1"],
    mentionAll: true,
    channelMentions: [],
    body: "@全体 一起看下右侧看板任务",
    skills: ["wish-coding-principles"],
    images: [
      {
        name: "mockup.png",
        mimeType: "image/png",
        dataUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      },
    ],
    files: [{ name: "design.md", mimeType: "text/markdown", path: "C:/Plexus/group-attachments/grp_demo_1/gmsg_1/design.md" }],
    createdAt: 1500,
  },
];

const sampleSkills: SkillCatalogItem[] = [
  {
    name: "wish-coding-principles",
    description: "First-principles engineering discipline",
    source: "global",
    filePath: "C:/skills/wish-coding-principles/SKILL.md",
  },
  {
    name: "scientific-review",
    description: "Systematic biomedical literature synthesis",
    source: "project",
    filePath: "C:/repo/demo/.agents/skills/scientific-review/SKILL.md",
  },
];

describe("GroupView & NativeSessionPickerModal", () => {
  it("renders native-only picker, filters harnesses, disables existing members, and submits selected native sessions", async () => {
    const nativeList: NativeHarnessSessionSummary[] = [
      {
        harnessId: "codex",
        nativeSessionId: "thread-c1",
        title: "Codex Existing",
        cwd: "C:/repo/demo",
        updatedAt: Date.now(),
        active: true,
        source: "sqlite",
      },
      {
        harnessId: "dsh",
        nativeSessionId: "sess-d2",
        title: "DSH Backend Debug",
        cwd: "C:/repo/demo",
        updatedAt: Date.now() - 1000,
        active: false,
        source: "workspace.json",
      },
    ];
    const onCreateGroup = vi.fn();

    render(
      <NativeSessionPickerModal
        open
        mode="create"
        defaultCwd="C:/repo/demo"
        boards={[sampleBoard]}
        onLoadNativeSessions={async () => nativeList}
        onCreateGroup={onCreateGroup}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Codex Existing")).toBeInTheDocument();
      expect(screen.getByText("DSH Backend Debug")).toBeInTheDocument();
    });

    // Strict native-only banner present; zero hosted-session creation controls.
    expect(screen.getByText(/仅接入已有 Agent Harness 原生会话/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/核心架构协作组/), {
      target: { value: "跨端协作群" },
    });
    fireEvent.click(screen.getByText("DSH Backend Debug"));
    fireEvent.click(screen.getByRole("button", { name: "创建群组" }));

    await waitFor(() => {
      expect(onCreateGroup).toHaveBeenCalledTimes(1);
    });
    expect(onCreateGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "跨端协作群",
        members: [
          expect.objectContaining({
            harnessId: "dsh",
            nativeSessionId: "sess-d2",
            alias: "dsh-1",
          }),
        ],
      }),
    );
  });

  it("renders GroupView with @mention autocomplete, live streaming bubble, shared Kanban card dispatch, member rename/remove, and store reducers", async () => {
    const onPostMessage = vi.fn();
    const onDispatchCard = vi.fn();
    const onRenameMember = vi.fn();
    const onRemoveMember = vi.fn();

    render(
      <GroupView
        group={sampleGroup}
        messages={sampleMessages}
        skills={sampleSkills}
        liveStreams={{
          "dsh-1": {
            alias: "dsh-1",
            channel: "main",
            text: "正在分析总线吞吐...",
            reasoning: "Comparing bus lock contention across workers",
            tools: [
              {
                id: "t1",
                callId: "t1",
                toolName: "read_file",
                title: "Read bus.ts",
                status: "running",
                target: "bus.ts",
                arguments: { path: "bus.ts" },
              },
            ],
            updatedAt: 2000,
          },
        }}
        board={sampleBoard}
        boardCards={sampleCards}
        kanbanLeases={{}}
        onCreateGroupClick={vi.fn()}
        onAddMembersClick={vi.fn()}
        onRenameMember={onRenameMember}
        onRemoveMember={onRemoveMember}
        onPostMessage={onPostMessage}
        onPauseGroup={vi.fn()}
        onResumeGroup={vi.fn()}
        onCreateChannel={vi.fn()}
        onArchiveChannel={vi.fn()}
        onToggleMemberChannel={vi.fn()}
        onUpdateLoopGuard={vi.fn()}
        onResetLoopGuard={vi.fn()}
        onDispatchCard={onDispatchCard}
        onCreateCard={vi.fn()}
        onMoveCard={vi.fn()}
      />,
    );

    expect(screen.getByText("多运行时架构群")).toBeInTheDocument();
    expect(screen.getByText("原生权限 · 无限制")).toBeInTheDocument();
    expect(screen.getByText(/正在分析总线吞吐/)).toBeInTheDocument();

    // Unified TranscriptPrimitives inside GroupView: persisted /skill badge, image thumb -> Lightbox, file chip, live ReasoningBlock & ToolCallCard
    expect(screen.getByTestId("message-skill-badge")).toHaveTextContent("/wish-coding-principles");
    expect(screen.getByText("design.md")).toBeInTheDocument();
    expect(screen.getByTestId("session-thinking-block")).toBeInTheDocument();
    expect(screen.getByTestId("session-tool-card")).toHaveTextContent("Read bus.ts");

    fireEvent.click(screen.getByRole("button", { name: /mockup\.png/ }));
    expect(screen.getByRole("dialog", { name: "mockup.png" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "mockup.png" })).not.toBeInTheDocument();

    // Type "@" in unified SessionComposer -> mention autocomplete popup surfaces @全体, @codex-1, @#review
    const textarea = screen.getByPlaceholderText(/输入群消息/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@cod", selectionStart: 4 } });
    const listbox = await screen.findByRole("listbox", { name: "Mentions" });
    expect(listbox).toHaveTextContent("@codex-1");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@codex-1 ");

    // Type "/" -> unified /skill autocomplete popup works identically to SessionInspectorView
    fireEvent.change(textarea, { target: { value: "@codex-1 /wish", selectionStart: 14 } });
    const skillPopover = await screen.findByTestId("session-skill-popover");
    expect(skillPopover).toHaveTextContent("/wish-coding-principles");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@codex-1 /wish-coding-principles ");

    // Clipboard Ctrl+V image paste attaches image preview chip
    const pastedPng = new File([new Uint8Array([137, 80, 78, 71])], "clip.png", {
      type: "image/png",
    });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => pastedPng }],
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("session-attachments-strip")).toHaveTextContent("clip.png");
    });

    // Send multimodal group message (body + /skill + pasted image)
    fireEvent.click(screen.getByTestId("group-send-btn"));
    await waitFor(() => {
      expect(onPostMessage).toHaveBeenCalledWith(
        "grp_demo_1",
        expect.objectContaining({
          channel: "main",
          body: "@codex-1 /wish-coding-principles",
          skills: ["wish-coding-principles"],
          images: [expect.objectContaining({ name: "clip.png", mimeType: "image/png" })],
        }),
      );
    });

    // 1-click dispatch card from embedded Shared Kanban dock
    fireEvent.click(screen.getByRole("button", { name: "派发" }));
    expect(onDispatchCard).toHaveBeenCalledWith("grp_demo_1", "card_1", "codex-1");

    // Switch to "原生成员" dock tab: inline rename validation + commit + trash delete button
    fireEvent.click(screen.getByRole("tab", { name: /原生成员/ }));
    fireEvent.click(screen.getByTestId("group-rename-member-codex-1"));
    const aliasInput = screen.getByLabelText("新 @成员别名");
    fireEvent.change(aliasInput, { target: { value: "dsh-1" } });
    fireEvent.click(screen.getByTestId("group-rename-member-save"));
    expect(screen.getByRole("alert")).toHaveTextContent("同名成员别名");
    expect(onRenameMember).not.toHaveBeenCalled();

    fireEvent.change(aliasInput, { target: { value: "architect" } });
    fireEvent.change(screen.getByLabelText(/角色备注/), { target: { value: "主审" } });
    fireEvent.click(screen.getByTestId("group-rename-member-save"));
    await waitFor(() => {
      expect(onRenameMember).toHaveBeenCalledWith("grp_demo_1", "codex-1", {
        alias: "architect",
        role: "主审",
      });
    });

    fireEvent.click(screen.getByTestId("group-remove-member-dsh-1"));
    await waitFor(() => {
      expect(onRemoveMember).toHaveBeenCalledWith("grp_demo_1", "dsh-1");
    });

    // Verify store reducers for group.* bus events including member_renamed & member_removed
    const st = usePlexusStore.getState();
    st.applyBusEnvelope({
      sequence: 10,
      scope: "group:grp_demo_1",
      type: "group.created",
      createdAt: 3000,
      payload: { group: sampleGroup },
    });
    expect(usePlexusStore.getState().groups).toHaveLength(1);

    st.applyBusEnvelope({
      sequence: 11,
      scope: "group:grp_demo_1",
      type: "group.member_stream",
      createdAt: 3001,
      payload: {
        groupId: "grp_demo_1",
        alias: "codex-1",
        channel: "main",
        kind: "token",
        data: { delta: "Hello group!" },
      },
    });
    expect(usePlexusStore.getState().groupStreams["grp_demo_1"]?.["codex-1"]?.text).toBe(
      "Hello group!",
    );

    // Structured tool_start + tool_end events populate unified ToolCallCard fields
    st.applyBusEnvelope({
      sequence: 111,
      scope: "group:grp_demo_1",
      type: "group.member_stream",
      createdAt: 3001,
      payload: {
        groupId: "grp_demo_1",
        alias: "codex-1",
        channel: "main",
        kind: "tool_start",
        data: {
          toolCallId: "call-1",
          toolName: "run_tests",
          title: "Run Vitest",
          target: "packages/core",
          arguments: { filter: "group" },
        },
      },
    });
    st.applyBusEnvelope({
      sequence: 112,
      scope: "group:grp_demo_1",
      type: "group.member_stream",
      createdAt: 3001,
      payload: {
        groupId: "grp_demo_1",
        alias: "codex-1",
        channel: "main",
        kind: "tool_end",
        data: {
          toolCallId: "call-1",
          ok: true,
          output: "All tests passed",
          durationMs: 142,
        },
      },
    });
    const streamTool = usePlexusStore.getState().groupStreams["grp_demo_1"]?.["codex-1"]?.tools[0];
    expect(streamTool).toMatchObject({
      callId: "call-1",
      toolName: "run_tests",
      title: "Run Vitest",
      target: "packages/core",
      status: "completed",
      output: "All tests passed",
      durationMs: 142,
    });

    const renamedGroup: GroupRoom = {
      ...sampleGroup,
      members: sampleGroup.members.map((m) =>
        m.alias === "codex-1" ? { ...m, alias: "architect" } : m,
      ),
    };
    st.applyBusEnvelope({
      sequence: 12,
      scope: "group:grp_demo_1",
      type: "group.member_renamed",
      createdAt: 3002,
      payload: {
        groupId: "grp_demo_1",
        oldAlias: "codex-1",
        alias: "architect",
        group: renamedGroup,
      },
    });
    expect(usePlexusStore.getState().groupStreams["grp_demo_1"]?.["architect"]?.text).toBe(
      "Hello group!",
    );
    expect(usePlexusStore.getState().groupStreams["grp_demo_1"]?.["codex-1"]).toBeUndefined();

    st.applyBusEnvelope({
      sequence: 13,
      scope: "group:grp_demo_1",
      type: "group.deleted",
      createdAt: 3003,
      payload: { groupId: "grp_demo_1" },
    });
    expect(usePlexusStore.getState().groups).toHaveLength(0);
  });
});
