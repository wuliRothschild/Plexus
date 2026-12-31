import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HostBridgeSummary,
  HostSessionDescriptor,
  WakeupStatusSummary,
  WorkflowOwnerView,
} from "@plexus/protocol";
import type {
  CreateWorkflowCausalityGraph,
  WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import {
  WorkflowApprovalCard,
  WorkflowOwnerRebindModal,
  WorkflowRunSidePane,
  usePlexusStore,
} from "../src/index.js";

beforeEach(() => {
  usePlexusStore.setState({
    locale: "en",
    lastSeq: 0,
    workflowMeta: {},
    interactions: [],
  });
});

afterEach(() => {
  cleanup();
  usePlexusStore.setState({
    locale: "en",
    lastSeq: 0,
    workflowMeta: {},
    interactions: [],
  });
});

const sampleGraph: CreateWorkflowCausalityGraph = {
  phases: [{ id: "ph-1", name: "Phase 1" }],
  phaseEdges: [],
  lanes: [{ id: "lane-1", name: "Worker" }],
  steps: [{ id: "step-1", phase: "ph-1", lane: "lane-1", kind: "ask", label: "Work" }],
  participants: [{ id: "part-1", phase: "ph-1", lane: "lane-1", steps: ["step-1"] }],
  handoffs: [],
  holes: [],
};

const sampleRun: WorkflowRunState = {
  runId: "dwfrun-owner-ui-1",
  status: "running",
  subagentModel: "dsh/deepseek-v4",
  concurrency: { cap: 4, ceiling: 16 },
  actors: [
    {
      siteId: "lane-1",
      ordinal: 1,
      name: "Worker",
      status: "running",
      sessionId: "sess-w1",
    },
  ],
  nodes: [],
  holes: [],
  pendingQuestions: [],
  artifacts: [],
  reports: [],
  usage: { spentTokens: 0, nodesUsed: 0 },
};

const sampleBridges: HostBridgeSummary[] = [
  {
    bridgeId: "kettu-1",
    hostKind: "kettu",
    callbackUrl: "http://127.0.0.1:41888/plexus/wakeup",
    heartbeatIntervalMs: 30_000,
    leaseTtlMs: 90_000,
    epoch: 1,
    status: "online",
    sessionCount: 2,
    registeredAt: 1_000,
    lastHeartbeatAt: 1_000,
    expiresAt: 91_000,
  },
];

const sampleSessions: HostSessionDescriptor[] = [
  {
    hostKind: "kettu",
    sessionId: "kettu-other-cwd",
    title: "Other Project Session",
    cwd: "C:\\Work\\OtherProject",
    permissionPolicy: "ask",
    updatedAt: 2_000,
  },
  {
    hostKind: "kettu",
    sessionId: "kettu-same-cwd",
    title: "Matching Repo Lead",
    cwd: "C:\\Work\\Plexus",
    permissionPolicy: "full-auto",
    updatedAt: 1_000,
  },
];

describe("v0.1.6 Workflow Lead Session Rebinding UI", () => {
  it("renders lead session badge + target_missing banner in WorkflowRunSidePane and submits hot rebind with matching cwd pinned first", async () => {
    const onLoadHostSessions = vi.fn().mockResolvedValue({
      sessions: sampleSessions,
      bridges: sampleBridges,
    });
    const onRebindOwner = vi.fn().mockResolvedValue(undefined);

    const currentOwner: WorkflowOwnerView = {
      host: "kettu",
      sessionId: "kettu-old-deleted",
      label: "Deleted Lead",
      ownerVersion: 3,
      bridgeStatus: "online",
    };
    const missingWakeup: WakeupStatusSummary = {
      state: "target_missing",
      lastError: "Session deleted in host",
      updatedAt: Date.now(),
    };

    render(
      <WorkflowRunSidePane
        run={sampleRun}
        graph={sampleGraph}
        cwd="C:\Work\Plexus"
        title="Multi-Host Flow"
        owner={currentOwner}
        lastWakeupStatus={missingWakeup}
        onLoadHostSessions={onLoadHostSessions}
        onRebindOwner={onRebindOwner}
      />,
    );

    // Lead badge & target_missing warning banner are visible
    expect(screen.getAllByText(/Kettu/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Switch Lead/i).length).toBeGreaterThan(0);

    // Open Switch Lead modal
    fireEvent.click(screen.getAllByRole("button", { name: /Switch Lead/i })[0]!);
    await waitFor(() => expect(onLoadHostSessions).toHaveBeenCalled());

    // In v0.1.7 "All Directories" view, matching cwd folder starts expanded while non-matching folders start collapsed.
    const matchBtn = await screen.findByText("Matching Repo Lead");
    expect(screen.queryByText("Other Project Session")).not.toBeInTheDocument();

    // Expanding all folders reveals the non-matching folder pinned below the matching cwd folder.
    fireEvent.click(screen.getByTestId("picker-toggle-all-folders-btn"));
    const otherBtn = screen.getByText("Other Project Session");
    expect(
      Boolean(matchBtn.compareDocumentPosition(otherBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Select matching session and confirm rebind
    fireEvent.click(matchBtn);
    const confirmBtn = screen.getByTestId("owner-confirm-btn");
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(onRebindOwner).toHaveBeenCalledWith(
        "dwfrun-owner-ui-1",
        expect.objectContaining({
          ownerHost: "kettu",
          ownerSessionId: "kettu-same-cwd",
          ownerLabel: "Matching Repo Lead",
          expectedOwnerVersion: 3,
          replayPending: true,
        }),
      ),
    );
  });

  it("allows manual offline host binding without blocking submit and supports pre-approval owner rebind on WorkflowApprovalCard", async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <WorkflowOwnerRebindModal
        open={true}
        workflowCwd="C:\Work\Plexus"
        onLoadHostSessions={vi.fn().mockResolvedValue({ sessions: [], bridges: [] })}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    // Switch to manual entry / offline host and enter a session ID directly
    const sessionInput = await screen.findByTestId("owner-session-id-input");
    fireEvent.change(sessionInput, { target: { value: "kettu-offline-99" } });

    expect(screen.getByTestId("owner-offline-hint")).toBeInTheDocument();
    const confirmBtn = screen.getByTestId("owner-confirm-btn");
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerSessionId: "kettu-offline-99",
        }),
      ),
    );

    cleanup();

    // Pending approval card also displays lead session & triggers pre-approval owner rebind
    const onApprovalRebind = vi.fn().mockResolvedValue(undefined);
    render(
      <WorkflowApprovalCard
        name="Pre-Approval Flow"
        scriptHash="abc123"
        cwd="C:\Work\Plexus"
        ownerHost="antigravity"
        ownerLabel="AGY Lead"
        parentSessionId="agy-conv-1"
        phaseNames={["Phase 1"]}
        modelBindings={{}}
        declaredArtifacts={[]}
        worldRunCommands={[]}
        onLoadHostSessions={vi.fn().mockResolvedValue({
          sessions: sampleSessions,
          bridges: sampleBridges,
        })}
        onRebindOwner={onApprovalRebind}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText(/AGY Lead/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Switch Lead/i }));
    const pick = await screen.findByText("Matching Repo Lead");
    fireEvent.click(pick);
    fireEvent.click(screen.getByTestId("owner-confirm-btn"));

    await waitFor(() =>
      expect(onApprovalRebind).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerHost: "kettu",
          ownerSessionId: "kettu-same-cwd",
        }),
      ),
    );
  });

  it("closes Codex P1-13: consumes real backend workflow.owner_changed (owner) and workflow.approval_owner_changed (ownerSessionId) bus envelopes", () => {
    usePlexusStore.setState({
      workflowMeta: {
        "dwfrun-store-1": {
          runId: "dwfrun-store-1",
          name: "StoreSyncFlow",
          cwd: "C:\\Work\\Plexus",
          owner: {
            host: "antigravity",
            sessionId: "agy-old-1",
            label: "AGY Old",
            ownerVersion: 1,
            bridgeStatus: "online",
          },
          lastWakeupStatus: {
            state: "target_missing",
            lastError: "Old session deleted",
            updatedAt: 1000,
          },
        },
      },
      pendingApprovals: [
        {
          approvalId: "appr-store-1",
          scriptHash: "hash-1",
          name: "PendingStoreFlow",
          cwd: "C:\\Work\\Plexus",
          ownerHost: "antigravity",
          ownerLabel: "AGY Old",
          parentSessionId: "agy-old-1",
          phaseNames: ["Phase 1"],
          modelBindings: {},
          declaredArtifacts: [],
          worldRunCommands: [],
          createdAt: 1000,
        },
      ],
    });

    // Backend emits `owner` (not `toOwner`) on workflow.owner_changed
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 10,
      scope: "run:dwfrun-store-1",
      type: "workflow.owner_changed",
      timestamp: 2000,
      payload: {
        runId: "dwfrun-store-1",
        owner: {
          host: "kettu",
          sessionId: "kettu-new-1",
          label: "Kettu New",
          ownerVersion: 2,
          bridgeStatus: "online",
        },
      },
    });

    const updatedMeta = usePlexusStore.getState().workflowMeta["dwfrun-store-1"];
    expect(updatedMeta?.owner?.host).toBe("kettu");
    expect(updatedMeta?.owner?.sessionId).toBe("kettu-new-1");
    expect(updatedMeta?.owner?.ownerVersion).toBe(2);
    expect(updatedMeta?.lastWakeupStatus).toBeUndefined();

    // Backend emits `ownerSessionId` (not `parentSessionId`) on workflow.approval_owner_changed
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 11,
      scope: "global",
      type: "workflow.approval_owner_changed",
      timestamp: 2001,
      payload: {
        approvalId: "appr-store-1",
        ownerHost: "kettu",
        ownerSessionId: "kettu-appr-new",
        ownerLabel: "Kettu Approval Lead",
      },
    });

    const updatedAppr = usePlexusStore
      .getState()
      .pendingApprovals.find((a) => a.approvalId === "appr-store-1");
    expect(updatedAppr?.ownerHost).toBe("kettu");
    expect(updatedAppr?.parentSessionId).toBe("kettu-appr-new");
    expect(updatedAppr?.ownerLabel).toBe("Kettu Approval Lead");

    // Round-2 P1-13: Clearing label (`ownerLabel: null`) removes stale old label; wakeup.owner_unresolved maps to "offline"
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 12,
      scope: "global",
      type: "workflow.approval_owner_changed",
      timestamp: 2002,
      payload: {
        approvalId: "appr-store-1",
        ownerHost: "kettu",
        ownerSessionId: "kettu-appr-unlabeled",
        ownerLabel: null,
      },
    });
    const clearedAppr = usePlexusStore
      .getState()
      .pendingApprovals.find((a) => a.approvalId === "appr-store-1");
    expect(clearedAppr?.parentSessionId).toBe("kettu-appr-unlabeled");
    expect(clearedAppr?.ownerLabel).toBeUndefined();

    usePlexusStore.getState().applyBusEnvelope({
      sequence: 13,
      scope: "run:dwfrun-store-1",
      type: "wakeup.owner_unresolved",
      timestamp: 2003,
      payload: {
        runId: "dwfrun-store-1",
        reason: "host_bridge_offline",
        attempts: 2,
      },
    });
    expect(usePlexusStore.getState().workflowMeta["dwfrun-store-1"]?.lastWakeupStatus?.state).toBe(
      "offline",
    );
  });

  it("renders master-detail harness/directory filters, deduplicates host bridge pills, loads on-demand preview, and clamps ownerLabel to 256 chars", async () => {
    const longTitle = "L".repeat(380);
    const onLoadHostSessions = vi.fn().mockResolvedValue({
      bridges: [
        {
          bridgeId: "agy-1",
          hostKind: "antigravity",
          callbackUrl: "http://127.0.0.1:41001/wakeup",
          heartbeatIntervalMs: 60_000,
          leaseTtlMs: 180_000,
          epoch: 1,
          status: "online",
          sessionCount: 1,
          registeredAt: 1000,
          lastHeartbeatAt: 1000,
          expiresAt: 181_000,
        },
        {
          bridgeId: "agy-2",
          hostKind: "antigravity",
          callbackUrl: "http://127.0.0.1:41002/wakeup",
          heartbeatIntervalMs: 60_000,
          leaseTtlMs: 180_000,
          epoch: 1,
          status: "online",
          sessionCount: 1,
          registeredAt: 1000,
          lastHeartbeatAt: 1000,
          expiresAt: 181_000,
        },
      ],
      sessions: [
        {
          hostKind: "codex",
          sessionId: "cx-1",
          title: longTitle,
          cwd: "C:\\Work\\Plexus",
          projectName: "Plexus",
          model: "gpt-6.3-astra",
          turnCount: 12,
          reachability: "offline",
          updatedAt: Date.now() - 120_000,
        },
        {
          hostKind: "kettu",
          sessionId: "kt-1",
          title: "Kettu Other Repo",
          cwd: "C:\\Work\\Alpha",
          projectName: "Alpha",
          reachability: "bridge_confirmed",
          updatedAt: Date.now() - 60_000,
        },
      ],
    });
    const onLoadHostSessionPreview = vi.fn().mockResolvedValue({
      hostKind: "codex",
      sessionId: "cx-1",
      firstPrompt: "Please inspect the workflow state machine.",
      lastReplyPreview: "All invariants verified.",
      turnCount: 12,
    });
    const onConfirm = vi.fn().mockResolvedValue(undefined);

    render(
      <WorkflowOwnerRebindModal
        open={true}
        workflowCwd="C:\Work\Plexus"
        registeredHarnesses={["antigravity", "codex", "claude", "hermes"]}
        onLoadHostSessions={onLoadHostSessions}
        onLoadHostSessionPreview={onLoadHostSessionPreview}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(onLoadHostSessions).toHaveBeenCalled());

    // 1. Two online Antigravity bridges deduplicate into a SINGLE pill showing "2 instances"
    const strip = screen.getByTestId("owner-bridge-strip");
    expect(strip.querySelectorAll(".plexus-badge")).toHaveLength(1);
    expect(strip.textContent).toContain("Antigravity");
    expect(strip.textContent).toContain("2 instances");

    // 2. Empty Plexus tab is hidden; registered harnesses (e.g. Hermes with 0) remain clickable
    expect(screen.queryByTestId("owner-harness-tab-plexus")).toBeNull();
    expect(screen.getByTestId("owner-harness-tab-hermes")).toBeInTheDocument();

    // 3. Filter to Current Directory hides Alpha repo session
    fireEvent.click(screen.getByTestId("owner-scope-current"));
    expect(screen.queryByText("Kettu Other Repo")).toBeNull();
    expect(screen.getByTestId("owner-session-option-codex-cx-1")).toBeInTheDocument();

    // 4. Clicking codex session triggers on-demand preview and clamps ownerLabel <= 256
    fireEvent.click(screen.getByTestId("owner-session-option-codex-cx-1"));
    await waitFor(() => expect(onLoadHostSessionPreview).toHaveBeenCalledWith("codex", "cx-1"));
    expect(await screen.findByText(/Please inspect the workflow state machine/i)).toBeInTheDocument();
    expect(screen.getByText(/All invariants verified/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("owner-confirm-btn"));
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerHost: "codex",
          ownerSessionId: "cx-1",
          ownerLabel: "L".repeat(256),
        }),
      ),
    );
  });

  it("renders dedicated session_not_found recovery CTA in WorkflowRunSidePane instead of quota copy and switches to resume once consumedAt is set", async () => {
    const onResetActorSession = vi.fn().mockResolvedValue(undefined);
    const onResume = vi.fn();

    const stoppedRun: WorkflowRunState = {
      ...sampleRun,
      status: "stopped",
      stopReason: "provider",
      error: "Session not found: nat-dead-999",
      providerStop: {
        kind: "session_not_found",
        reason: "session_not_found",
        subagent: "lane-1@1",
        subagentName: "Worker",
        sessionId: "wf_run_lane1_1",
        nativeSessionId: "nat-dead-999",
        stopToken: "tok-gen-1",
      },
    };

    const { rerender } = render(
      <WorkflowRunSidePane
        run={stoppedRun}
        graph={sampleGraph}
        title="Recovery Flow"
        onResetActorSession={onResetActorSession}
        onResume={onResume}
      />,
    );

    expect(screen.queryByTestId("provider-paused-banner")).toBeNull();
    const banner = screen.getByTestId("session-not-found-paused-banner");
    expect(banner.textContent).not.toMatch(/quota exhausted/i);

    fireEvent.click(screen.getByTestId("reset-actor-session-btn"));
    await waitFor(() =>
      expect(onResetActorSession).toHaveBeenCalledWith({
        runId: "dwfrun-owner-ui-1",
        siteId: "lane-1",
        ordinal: 1,
        expectedStopToken: "tok-gen-1",
        expectedNativeSessionId: "nat-dead-999",
        autoResume: true,
      }),
    );

    // Once consumedAt is persisted, CTA switches cleanly to Resume & Retry
    rerender(
      <WorkflowRunSidePane
        run={{
          ...stoppedRun,
          providerStop: {
            ...stoppedRun.providerStop!,
            consumedAt: Date.now(),
          },
        }}
        graph={sampleGraph}
        title="Recovery Flow"
        onResetActorSession={onResetActorSession}
        onResume={onResume}
      />,
    );
    expect(screen.queryByTestId("reset-actor-session-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("session-not-found-resume-btn"));
    expect(onResume).toHaveBeenCalledWith("dwfrun-owner-ui-1");
  });

  it("closes G2-11 & P2-01: preserves search, selected target, and handoff toggles across parent re-renders with new inline callbacks, and keeps POSIX directory case sensitivity", async () => {
    const loadSpy = vi.fn().mockResolvedValue({
      bridges: [],
      sessions: [
        {
          hostKind: "codex",
          sessionId: "cx-alpha-upper",
          title: "Upper Alpha Session",
          cwd: "/work/Alpha",
          projectName: "Alpha",
          reachability: "metadata_only",
          updatedAt: Date.now() - 1_000,
        },
        {
          hostKind: "claude",
          sessionId: "cl-alpha-lower",
          title: "Lower alpha Session",
          cwd: "/work/alpha",
          projectName: "alpha",
          reachability: "metadata_only",
          updatedAt: Date.now() - 2_000,
        },
      ],
    });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const currentOwner = {
      host: "kettu" as const,
      sessionId: "kt-orig-1",
      label: "Original Kettu",
      bridgeStatus: "online" as const,
    };

    const { rerender } = render(
      <WorkflowOwnerRebindModal
        open={true}
        currentOwner={currentOwner}
        workflowCwd="/work/Alpha"
        registeredHarnesses={["codex", "claude", "kettu"]}
        onLoadHostSessions={(opts) => loadSpy(opts)}
        onLoadHostSessionPreview={async (hostKind, sessionId) => ({
          hostKind,
          sessionId,
          available: true,
        })}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

    // P2-01: Current directory filter on Linux `/work/Alpha` MUST NOT match `/work/alpha`!
    fireEvent.click(screen.getByTestId("owner-scope-current"));
    expect(screen.getByTestId("owner-session-option-codex-cx-alpha-upper")).toBeInTheDocument();
    expect(screen.queryByTestId("owner-session-option-claude-cl-alpha-lower")).toBeNull();

    // User types search, selects codex session, and checks notifyNewOwner
    const searchInput = screen.getByTestId("owner-search-input") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Upper" } });
    fireEvent.click(screen.getByTestId("owner-session-option-codex-cx-alpha-upper"));
    const notifyCheckbox = screen.getByTestId("owner-notify-checkbox") as HTMLInputElement;
    fireEvent.click(notifyCheckbox);
    expect(notifyCheckbox.checked).toBe(true);

    // G2-11: Simulate parent re-render with brand-new inline callbacks (e.g. from bus events)
    rerender(
      <WorkflowOwnerRebindModal
        open={true}
        currentOwner={{ ...currentOwner }}
        workflowCwd="/work/Alpha"
        registeredHarnesses={["codex", "claude", "kettu"]}
        onLoadHostSessions={(opts) => loadSpy(opts)}
        onLoadHostSessionPreview={async (hostKind, sessionId) => ({
          hostKind,
          sessionId,
          available: true,
        })}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    // User draft state MUST survive intact with ZERO redundant discovery fetches!
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(searchInput.value).toBe("Upper");
    expect(notifyCheckbox.checked).toBe(true);

    fireEvent.click(screen.getByTestId("owner-confirm-btn"));
    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerHost: "codex",
          ownerSessionId: "cx-alpha-upper",
          notifyNewOwner: true,
        }),
      ),
    );
  });
});
