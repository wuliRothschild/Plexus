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

    // Matching cwd session MUST be pinned above non-matching session despite older updatedAt
    const matchBtn = await screen.findByText("Matching Repo Lead");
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
    const sessionInput = await screen.findByPlaceholderText(/session/i);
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
});
