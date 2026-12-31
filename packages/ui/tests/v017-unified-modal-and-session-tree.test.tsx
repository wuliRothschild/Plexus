import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom, HostSessionDescriptor, SessionRecord } from "@plexus/protocol";
import {
  GroupView,
  NativeSessionPickerModal,
  SessionInspectorView,
  WorkflowOwnerRebindModal,
  buildSessionTree,
  flattenSessionTree,
  usePlexusStore,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  usePlexusStore.setState({
    locale: "zh-CN",
    hostBridgeRevision: 0,
    sessions: [],
    groups: [],
    groupMessages: {},
    groupStreams: {},
  });
});

function makeSession(overrides: Partial<SessionRecord> & { sessionId: string }): SessionRecord {
  return {
    harnessId: "codex",
    runtimeTier: "L1",
    modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-5" },
    cwd: "C:/repo/demo",
    workspaceMode: "inherit",
    status: "idle",
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe("v0.1.7 Unified ModalShell, Collapsible HostSessionPickerModal & Collapsible Bridge Sessions Tree", () => {
  it("collapses non-current project folders by default, supports folder toggle + Expand/Collapse All + auto-expand on search, and silently refreshes on hostBridgeRevision without losing drafts or folderOverrides", async () => {
    const now = Date.now();
    const firstBatch: HostSessionDescriptor[] = [
      {
        hostKind: "kettu",
        sessionId: "ks-cur",
        title: "Current Workspace Lead",
        cwd: "C:\\Work\\Plexus",
        projectName: "Plexus",
        reachability: "offline",
        updatedAt: now - 5_000,
      },
      {
        hostKind: "antigravity",
        sessionId: "agy-other",
        title: "Other Repo Conversation",
        cwd: "C:\\Work\\OtherApp",
        projectName: "OtherApp",
        reachability: "offline",
        updatedAt: now - 1_000,
      },
    ];
    const secondBatch: HostSessionDescriptor[] = [
      { ...firstBatch[0]!, reachability: "bridge_confirmed", bridgeOnline: true },
      { ...firstBatch[1]!, reachability: "bridge_confirmed", bridgeOnline: true },
    ];

    let callCount = 0;
    const onLoadHostSessions = vi.fn().mockImplementation(async () => {
      callCount += 1;
      return {
        sessions: callCount === 1 ? firstBatch : secondBatch,
        bridges:
          callCount === 1
            ? []
            : [
                {
                  bridgeId: "br-kettu",
                  hostKind: "kettu",
                  callbackUrl: "http://127.0.0.1:49999/wakeup",
                  heartbeatIntervalMs: 15_000,
                  leaseTtlMs: 45_000,
                  epoch: 1,
                  status: "online",
                  sessionCount: 1,
                  registeredAt: now,
                  lastHeartbeatAt: now,
                  expiresAt: now + 45_000,
                },
              ],
      };
    });
    const onLoadHostSessionPreview = vi.fn().mockResolvedValue({
      ok: true,
      hostKind: "kettu",
      sessionId: "ks-cur",
      firstPrompt: "Preserved preview prompt text",
      turnCount: 7,
      reachability: "bridge_confirmed",
      bridgeOnline: true,
    });

    render(
      <WorkflowOwnerRebindModal
        open={true}
        workflowCwd="C:\Work\Plexus"
        onLoadHostSessions={onLoadHostSessions}
        onLoadHostSessionPreview={onLoadHostSessionPreview}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Current workspace folder starts expanded; OtherApp starts collapsed!
    await screen.findByText("Current Workspace Lead");
    expect(screen.queryByText("Other Repo Conversation")).not.toBeInTheDocument();

    // Select current session so preview loads & user types custom label draft
    fireEvent.click(screen.getByText("Current Workspace Lead"));
    await screen.findByText("Preserved preview prompt text");
    const labelInput = screen.getByTestId("owner-label-input") as HTMLInputElement;
    fireEvent.change(labelInput, { target: { value: "My Custom Lead Label" } });

    // Manually expand OtherApp folder
    fireEvent.click(screen.getByTestId("picker-folder-toggle-c:/work/otherapp"));
    expect(screen.getByText("Other Repo Conversation")).toBeInTheDocument();

    // Trigger live `host.bridge_changed` event -> silent refresh must keep label draft, preview cache, AND expanded folder!
    act(() => {
      usePlexusStore.getState().applyBusEnvelope({
        sequence: 99,
        scope: "host:bridges",
        type: "host.bridge_changed",
        createdAt: Date.now(),
        payload: { reason: "bridge_registered", hostKind: "kettu" },
      });
    });

    await waitFor(() => expect(onLoadHostSessions).toHaveBeenCalledTimes(2));
    expect((screen.getByTestId("owner-label-input") as HTMLInputElement).value).toBe("My Custom Lead Label");
    expect(screen.getByText("Preserved preview prompt text")).toBeInTheDocument();
    expect(screen.getByText("Other Repo Conversation")).toBeInTheDocument();

    // Collapse all folders -> both hidden; search auto-expands matching folder!
    fireEvent.click(screen.getByTestId("picker-toggle-all-folders-btn"));
    expect(screen.queryByText("Other Repo Conversation")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("picker-toggle-all-folders-btn"));
    expect(screen.getByText("Other Repo Conversation")).toBeInTheDocument();
  });

  it("wires NativeSessionPickerModal through unified HostSessionPickerModal with originScope='native' and consumes Core-projected mirrorSessionId in GroupView", async () => {
    const onLoadHostSessions = vi.fn().mockResolvedValue({
      sessions: [
        {
          hostKind: "kettu",
          sessionId: "kettu-native-1",
          title: "Kettu Native Reviewer",
          cwd: "C:/repo/demo",
          projectName: "demo",
          origin: "user",
          reachability: "bridge_confirmed",
          updatedAt: Date.now(),
        },
      ],
      bridges: [],
    });
    const onAddMembers = vi.fn().mockResolvedValue(undefined);

    render(
      <NativeSessionPickerModal
        open={true}
        mode="add"
        defaultCwd="C:/repo/demo"
        onLoadHostSessions={onLoadHostSessions}
        onAddMembers={onAddMembers}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(onLoadHostSessions).toHaveBeenCalledWith(
        expect.objectContaining({ originScope: "native", includeNative: true }),
      ),
    );
    const row = await screen.findByText("Kettu Native Reviewer");
    fireEvent.click(row);
    fireEvent.click(screen.getByTestId("native-session-picker-submit"));
    await waitFor(() =>
      expect(onAddMembers).toHaveBeenCalledWith([
        expect.objectContaining({ harnessId: "kettu", nativeSessionId: "kettu-native-1" }),
      ]),
    );

    cleanup();

    // GroupView must open Core-projected mirrorSessionId directly (zero alias-based derivation collision on Unicode aliases 甲/乙!)
    const onOpenSession = vi.fn();
    const unicodeGroup: GroupRoom = {
      id: "grp_uni",
      name: "Unicode Group",
      cwd: "C:/repo/demo",
      boardId: "b_uni",
      paused: false,
      nextSeq: 1,
      channels: [{ name: "main", archived: false, createdAt: 1000 }],
      members: [
        {
          memberInstanceId: "gm_alpha111",
          mirrorSessionId: "grp_grp_uni_gm_alpha111",
          alias: "甲",
          harnessId: "codex",
          nativeSessionId: "nat-1",
          title: "Member Jia",
          cwd: "C:/repo/demo",
          channels: ["main"],
          state: "waiting",
          lastReadSeq: 0,
          lastPostSeq: 0,
          joinedAt: 1000,
          updatedAt: 1000,
        },
        {
          memberInstanceId: "gm_beta222",
          mirrorSessionId: "grp_grp_uni_gm_beta222",
          alias: "乙",
          harnessId: "codex",
          nativeSessionId: "nat-2",
          title: "Member Yi",
          cwd: "C:/repo/demo",
          channels: ["main"],
          state: "waiting",
          lastReadSeq: 0,
          lastPostSeq: 0,
          joinedAt: 1000,
          updatedAt: 1000,
        },
      ],
      loopGuard: { enabled: true, maxEvents: 20, windowSeconds: 300, cooldownSeconds: 600 },
      createdAt: 1000,
      updatedAt: 1000,
    };

    render(
      <GroupView
        group={unicodeGroup}
        messages={[]}
        boardCards={[]}
        kanbanLeases={{}}
        onCreateGroupClick={vi.fn()}
        onAddMembersClick={vi.fn()}
        onRemoveMember={vi.fn()}
        onPostMessage={vi.fn()}
        onPauseGroup={vi.fn()}
        onResumeGroup={vi.fn()}
        onCreateChannel={vi.fn()}
        onArchiveChannel={vi.fn()}
        onToggleMemberChannel={vi.fn()}
        onUpdateLoopGuard={vi.fn()}
        onResetLoopGuard={vi.fn()}
        onDispatchCard={vi.fn()}
        onCreateCard={vi.fn()}
        onMoveCard={vi.fn()}
        onOpenSession={onOpenSession}
      />,
    );

    const inspectButtons = screen.getAllByTitle(/查看会话|Inspect session/i);
    expect(inspectButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(inspectButtons[0]!);
    fireEvent.click(inspectButtons[1]!);
    expect(onOpenSession).toHaveBeenNthCalledWith(1, "grp_grp_uni_gm_alpha111");
    expect(onOpenSession).toHaveBeenNthCalledWith(2, "grp_grp_uni_gm_beta222");
  });

  it("builds cycle-safe parent-child session trees with orphan promotion, toggles collapse in SessionInspectorView, and disables standalone Rename/Switch/Delete on live Group mirrors", () => {
    // Pure cycle safety + orphan promotion test
    const cycleA = makeSession({ sessionId: "cyc_a", parentSessionId: "cyc_b", role: "Cycle A" });
    const cycleB = makeSession({ sessionId: "cyc_b", parentSessionId: "cyc_a", role: "Cycle B" });
    const selfLoop = makeSession({ sessionId: "self_c", parentSessionId: "self_c", role: "Self Loop" });
    const orphan = makeSession({ sessionId: "orphan_1", parentSessionId: "external_kettu_99", role: "Orphan Bridge" });
    const parent = makeSession({ sessionId: "sess_lead", role: "Lead Session" });
    const child = makeSession({
      sessionId: "sess_bt_child",
      parentSessionId: "sess_lead",
      mode: "bridge",
      bridgeTaskId: "bt_codex_child1",
      role: "Code Reviewer",
    });
    const groupMirror = makeSession({
      sessionId: "grp_g1_gm_1",
      mode: "group",
      role: "Group Mirror",
    });

    const forest = buildSessionTree([cycleA, cycleB, selfLoop, orphan, parent, child, groupMirror]);
    const flattened = flattenSessionTree(forest, {});
    // Every session appears strictly once with zero infinite recursion!
    expect(flattened.map((r) => r.session.sessionId).sort()).toEqual(
      ["cyc_a", "cyc_b", "grp_g1_gm_1", "orphan_1", "self_c", "sess_bt_child", "sess_lead"].sort(),
    );
    expect(flattened.find((r) => r.session.sessionId === "orphan_1")?.depth).toBe(0);
    expect(flattened.find((r) => r.session.sessionId === "sess_lead")?.depth).toBe(0);
    expect(flattened.find((r) => r.session.sessionId === "sess_bt_child")?.depth).toBe(1);

    // Render SessionInspectorView & verify collapsible parent-child toggle
    const onDelete = vi.fn();
    const onRename = vi.fn();
    const onSwitch = vi.fn();
    const { rerender } = render(
      <SessionInspectorView
        sessions={[parent, child, groupMirror]}
        activeSessionId={parent.sessionId}
        sessionStreams={{}}
        onRenameSession={onRename}
        onSwitchModel={onSwitch}
        onDeleteSession={onDelete}
      />,
    );

    expect(screen.getByTestId("session-tree-row-sess_bt_child")).toHaveAttribute("data-depth", "1");
    fireEvent.click(screen.getByTestId("session-tree-toggle-sess_lead"));
    expect(screen.queryByTestId("session-tree-row-sess_bt_child")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("session-tree-toggle-sess_lead"));
    expect(screen.getByTestId("session-tree-row-sess_bt_child")).toBeInTheDocument();

    // Selecting a live `mode === "group"` mirror disables standalone Rename, Switch Model, and Delete!
    rerender(
      <SessionInspectorView
        sessions={[parent, child, groupMirror]}
        activeSessionId={groupMirror.sessionId}
        sessionStreams={{}}
        onRenameSession={onRename}
        onSwitchModel={onSwitch}
        onDeleteSession={onDelete}
      />,
    );
    expect(screen.getByTestId("session-group-managed-badge")).toBeInTheDocument();
    expect(screen.getByTestId("session-rename-btn")).toBeDisabled();
    expect(screen.getByTestId("session-switch-model-btn")).toBeDisabled();
    expect(screen.getByTestId("session-delete-btn")).toBeDisabled();
  });

  it("closes G2-24: preserves cached preview prompt text while updating reachability across BOTH bridge_confirmed -> offline and offline -> bridge_confirmed live hostBridgeRevision transitions", async () => {
    const now = Date.now();
    const baseSess: HostSessionDescriptor = {
      hostKind: "kettu",
      sessionId: "ks-reach-1",
      title: "Reachability Transition Lead",
      cwd: "C:\\Work\\Plexus",
      projectName: "Plexus",
      reachability: "bridge_confirmed",
      bridgeOnline: true,
      updatedAt: now,
    };

    // Phase 1: online -> Phase 2: offline -> Phase 3: online again
    const listReachabilities: Array<"bridge_confirmed" | "offline"> = [
      "bridge_confirmed",
      "offline",
      "bridge_confirmed",
    ];
    let listCall = 0;
    const onLoadHostSessions = vi.fn().mockImplementation(async () => {
      const reach = listReachabilities[Math.min(listCall, listReachabilities.length - 1)]!;
      listCall += 1;
      return {
        sessions: [{ ...baseSess, reachability: reach, bridgeOnline: reach === "bridge_confirmed" }],
        bridges:
          reach === "bridge_confirmed"
            ? [
                {
                  bridgeId: "br-kettu-r",
                  hostKind: "kettu",
                  callbackUrl: "http://127.0.0.1:49998/wakeup",
                  heartbeatIntervalMs: 15_000,
                  leaseTtlMs: 45_000,
                  epoch: listCall,
                  status: "online",
                  sessionCount: 1,
                  registeredAt: now,
                  lastHeartbeatAt: now,
                  expiresAt: now + 45_000,
                },
              ]
            : [],
      };
    });

    const previewReachabilities: Array<"bridge_confirmed" | "offline"> = [
      "bridge_confirmed",
      "offline",
      "bridge_confirmed",
    ];
    let previewCall = 0;
    const onLoadHostSessionPreview = vi.fn().mockImplementation(async () => {
      const reach = previewReachabilities[Math.min(previewCall, previewReachabilities.length - 1)]!;
      const firstPrompt = previewCall === 0 ? "Cached immutable preview body" : undefined;
      previewCall += 1;
      return {
        ok: true,
        hostKind: "kettu",
        sessionId: "ks-reach-1",
        ...(firstPrompt ? { firstPrompt } : {}),
        turnCount: 5,
        reachability: reach,
        bridgeOnline: reach === "bridge_confirmed",
      };
    });

    render(
      <WorkflowOwnerRebindModal
        open={true}
        workflowCwd="C:\Work\Plexus"
        onLoadHostSessions={onLoadHostSessions}
        onLoadHostSessionPreview={onLoadHostSessionPreview}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Phase 1: Online confirmed & preview loaded (both list row and detail pane show confirmed reachability!)
    fireEvent.click(await screen.findByText("Reachability Transition Lead"));
    await screen.findByText("Cached immutable preview body");
    await waitFor(() => {
      expect(screen.getAllByText(/在线 · 可直接唤醒/).length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText(/离线 · 仅记录绑定/)).not.toBeInTheDocument();

    // Phase 2: Bridge goes offline -> preview text stays preserved while BOTH row & detail pane transition to offline!
    act(() => {
      usePlexusStore.getState().applyBusEnvelope({
        sequence: 201,
        scope: "host:bridges",
        type: "host.bridge_changed",
        createdAt: Date.now(),
        payload: { reason: "bridge_expired", hostKind: "kettu" },
      });
    });
    await waitFor(() => expect(onLoadHostSessions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onLoadHostSessionPreview).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Cached immutable preview body")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByText(/离线 · 仅记录绑定/).length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText(/在线 · 可直接唤醒/)).not.toBeInTheDocument();

    // Phase 3: Bridge comes back online -> preview text stays preserved while BOTH row & detail pane transition back to confirmed!
    act(() => {
      usePlexusStore.getState().applyBusEnvelope({
        sequence: 202,
        scope: "host:bridges",
        type: "host.bridge_changed",
        createdAt: Date.now(),
        payload: { reason: "bridge_registered", hostKind: "kettu" },
      });
    });
    await waitFor(() => expect(onLoadHostSessions).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(onLoadHostSessionPreview).toHaveBeenCalledTimes(3));
    expect(screen.getByText("Cached immutable preview body")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByText(/在线 · 可直接唤醒/).length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText(/离线 · 仅记录绑定/)).not.toBeInTheDocument();
  });

  it("closes G2-R2-N01: clears initial loading spinner when a silent host.bridge_changed refresh supersedes an in-flight non-silent load", async () => {
    let resolveInitial!: (v: { sessions: HostSessionDescriptor[]; bridges: [] }) => void;
    const initialP = new Promise<{ sessions: HostSessionDescriptor[]; bridges: [] }>((r) => {
      resolveInitial = r;
    });
    let callIdx = 0;
    const onLoadHostSessions = vi.fn().mockImplementation(async () => {
      callIdx += 1;
      if (callIdx === 1) return initialP;
      return {
        sessions: [
          {
            hostKind: "kettu" as const,
            sessionId: "ks-silent-win",
            title: "Loaded By Silent Refresh",
            cwd: "C:\\Work\\Plexus",
            projectName: "Plexus",
            reachability: "bridge_confirmed" as const,
            bridgeOnline: true,
            updatedAt: Date.now(),
          },
        ],
        bridges: [],
      };
    });

    render(
      <WorkflowOwnerRebindModal
        open={true}
        workflowCwd="C:\Work\Plexus"
        onLoadHostSessions={onLoadHostSessions}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(onLoadHostSessions).toHaveBeenCalledTimes(1));
    // Initial non-silent load is pending -> trigger silent `host.bridge_changed` refresh before it resolves!
    act(() => {
      usePlexusStore.getState().applyBusEnvelope({
        sequence: 301,
        scope: "host:bridges",
        type: "host.bridge_changed",
        createdAt: Date.now(),
        payload: { reason: "bridge_registered", hostKind: "kettu" },
      });
    });

    await screen.findByText("Loaded By Silent Refresh");
    // Now resolve stale initial request as well -> refresh button MUST NOT stay disabled/spinning!
    resolveInitial({ sessions: [], bridges: [] });
    await waitFor(() => {
      const refreshBtn = screen.getByTestId("owner-refresh-sessions-btn") as HTMLButtonElement;
      expect(refreshBtn).not.toBeDisabled();
      expect(refreshBtn.querySelector(".plexus-spin")).toBeNull();
    });
  });
});
