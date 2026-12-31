import type {
  AdapterCapabilities,
  AddGroupMemberInput,
  BotLoopGuardConfig,
  BridgeRuntimeSettings,
  CreateGroupRequest,
  GatewayTimeoutSettings,
  GroupChannelAction,
  GroupMember,
  GroupMessage,
  GroupRoom,
  HandoffPolicy,
  HarnessProbeResult,
  HarnessProfile,
  HostSessionPreviewResponse,
  InteractionDecision,
  InteractionRequest,
  KanbanBoard,
  KanbanCard,
  KanbanColumn,
  NativeHarnessSessionSummary,
  OwnerHostKind,
  ProviderProfile,
  RebindWorkflowOwnerRequest,
  RenameGroupMemberRequest,
  RuntimeModelCatalogResponse,
  SessionRecord,
  SessionTranscriptEntry,
  SessionTurnRequest,
  SkillCatalogItem,
  SubagentRoutingPolicy,
  TeamRun,
  TeamworkStage,
  WakeupStatusSummary,
  WorkflowArtifactDetail,
  WorkflowOwnerView,
  WorkflowRunNodeResult,
  WorkflowRunSummaryMeta,
  WorkflowRunWorkspaceResult,
} from "@plexus/protocol";
import type {
  CreateWorkflowCausalityGraph,
  WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import type {
  HostIntegrationStatusItem,
  HostMcpImportPreview,
  HostSessionsQueryOptions,
  HostSessionsResponse,
  SavedWorkflowHubItem,
  WorkflowRunSettingsUpdate,
} from "@plexus/ui";

export class PlexusApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PlexusApiError";
  }
}

export interface OpenNativeSessionResponse {
  ok: boolean;
  sessionId?: string;
  harnessId?: string;
  nativeSessionId?: string;
  method?: string;
  label?: string;
  uri?: string;
  target?: string;
  supportsExactSession?: boolean;
  clipboardSessionId?: string;
  copiedSessionId?: boolean;
  note?: string;
  error?: string;
}

export interface BatchedWorkflowDetailEntry {
  run: {
    runId: string;
    name?: string;
    scriptText?: string;
    scriptHash?: string;
    cwd?: string;
    status: string;
    maxConcurrency?: number;
    subagentModel?: string | null;
    ownerHost?: OwnerHostKind;
    ownerLabel?: string;
    ownerVersion?: number;
    parentSessionId?: string;
    createdAt?: number;
    updatedAt?: number;
    finishedAt?: number;
    spentTokens?: number;
  };
  projection?: WorkflowRunState;
  graph?: CreateWorkflowCausalityGraph;
  owner?: WorkflowOwnerView;
  lastWakeupStatus?: WakeupStatusSummary;
  meta?: {
    subagentModel?: string | null;
    maxConcurrency?: number | null;
    groupName?: string | null;
    sortOrder?: number | null;
    title?: string | null;
  };
}

export interface BatchedWorkflowsResponse {
  runs: Array<{
    runId: string;
    name?: string;
    scriptText?: string;
    cwd?: string;
    status: string;
    maxConcurrency?: number;
    subagentModel?: string | null;
    createdAt?: number;
    updatedAt?: number;
    spentTokens?: number;
  }>;
  summaries?: WorkflowRunSummaryMeta[];
  detailsByRunId?: Record<string, BatchedWorkflowDetailEntry>;
}

export interface PlexusApiClient {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  listWorkflows(opts?: { includeDetails?: boolean; limit?: number }): Promise<BatchedWorkflowsResponse>;
  getWorkflow(runId: string): Promise<BatchedWorkflowDetailEntry>;
  getWorkflowArtifactDetail(runId: string, artifactId: string): Promise<WorkflowArtifactDetail>;
  updateWorkflowMetadata(
    runId: string,
    patch: { groupName?: string | null; sortOrder?: number; title?: string },
  ): Promise<{ ok: boolean }>;
  reorderWorkflows(runIds: string[]): Promise<{ ok: boolean; summaries?: WorkflowRunSummaryMeta[] }>;
  listWorkflowHub(cwd?: string): Promise<{ workflows: SavedWorkflowHubItem[] }>;
  saveWorkflowTemplate(input: {
    name: string;
    scriptText: string;
    scope: "project" | "global";
    cwd?: string;
    description?: string;
    defaultConcurrency?: number;
    overwrite?: boolean;
  }): Promise<{ workflow: SavedWorkflowHubItem; workflows: SavedWorkflowHubItem[] }>;
  deleteWorkflowTemplate(
    scope: "project" | "global",
    name: string,
    cwd?: string,
  ): Promise<{ ok: boolean; workflows: SavedWorkflowHubItem[] }>;
  saveRunAsTemplate(
    runId: string,
    input: {
      name?: string;
      scope?: "project" | "global";
      cwd?: string;
      description?: string;
      overwrite?: boolean;
    },
  ): Promise<{ workflow: SavedWorkflowHubItem; workflows: SavedWorkflowHubItem[] }>;
  prepareWorkflow(input: {
    scriptText?: string;
    savedWorkflowId?: string;
    name?: string;
    cwd?: string;
    maxConcurrency?: number;
  }): Promise<{
    prepared: {
      ok: boolean;
      error?: string;
      scriptText: string;
      scriptHash: string;
      boundedGraph?: CreateWorkflowCausalityGraph;
      phaseNames: string[];
      modelBindings: Record<string, string>;
      declaredArtifacts: Array<{ id: string; kind: string }>;
      worldRunCommands: string[];
    };
    approvalId?: string;
  }>;
  launchWorkflow(input: {
    scriptText: string;
    name?: string;
    cwd?: string;
    maxConcurrency?: number;
    subagentModel?: string | null;
    confirmed?: boolean;
  }): Promise<{ runId: string }>;
  approvePendingWorkflow(
    approvalId: string,
    input: { maxConcurrency?: number; subagentModel?: string | null },
  ): Promise<{ runId?: string; ok?: boolean }>;
  rejectPendingWorkflow(approvalId: string, reason?: string): Promise<{ ok?: boolean }>;
  getHostSessions(opts?: HostSessionsQueryOptions): Promise<HostSessionsResponse>;
  getHostSessionPreview(
    hostKind: string,
    sessionId: string,
  ): Promise<HostSessionPreviewResponse>;
  resetWorkflowActorSession(
    runId: string,
    siteId: string,
    ordinal: number,
    req: {
      expectedStopToken: string;
      expectedNativeSessionId?: string;
      autoResume?: boolean;
    },
  ): Promise<{
    ok: boolean;
    runId: string;
    siteId: string;
    ordinal: number;
    sessionId: string;
    checkpointDigest: string;
    resumed: boolean;
    resumeError?: string;
    projection?: WorkflowRunState;
  }>;
  rebindWorkflowOwner(
    runId: string,
    req: RebindWorkflowOwnerRequest,
  ): Promise<{
    ok: boolean;
    owner: WorkflowOwnerView;
    replayedCount: number;
    notified: boolean;
  }>;
  rebindPendingApprovalOwner(
    approvalId: string,
    req: Pick<RebindWorkflowOwnerRequest, "ownerHost" | "ownerSessionId" | "ownerLabel">,
  ): Promise<{ ok: boolean; approval: Record<string, unknown> }>;
  stopWorkflow(
    runId: string,
    opts?: { reason?: "user" | "model" | "interrupted"; source?: string },
  ): Promise<{ stopped?: boolean; reason?: string; stopSource?: string }>;
  resumeWorkflow(runId: string): Promise<{ ok?: boolean; runId?: string; resumed?: boolean }>;
  updateWorkflowSettings(
    runId: string,
    next: WorkflowRunSettingsUpdate,
  ): Promise<{
    ok?: boolean;
    maxConcurrency?: number;
    subagentModel?: string | null;
    projection?: WorkflowRunState;
  }>;
  deleteWorkflow(runId: string): Promise<{ ok?: boolean }>;
  amendWorkflow(runId: string, scriptText: string): Promise<{ ok?: boolean; runId?: string }>;
  fillWorkflowHole(runId: string, siteId: string, body: string): Promise<{ ok?: boolean }>;
  sendWorkflowHoleDecision(runId: string, siteId: string, decision: string): Promise<{ ok?: boolean }>;
  nudgeWorkflowHole(runId: string, siteId: string): Promise<{ ok?: boolean; holeName?: string }>;
  switchWorkflowActorModel(
    runId: string,
    siteId: string,
    ordinal: number,
    target: string,
  ): Promise<{
    ok: boolean;
    runId: string;
    siteId: string;
    ordinal: number;
    canonicalModel: string;
    restartedActiveAsk: boolean;
    sessionId?: string;
    projection?: WorkflowRunState;
  }>;
  loadWorkflowWorkspace(runId: string): Promise<WorkflowRunWorkspaceResult>;
  loadWorkflowNodeResult(
    runId: string,
    siteId: string,
    ordinal: number,
  ): Promise<WorkflowRunNodeResult>;
  listSkills(cwd?: string): Promise<{ skills: SkillCatalogItem[] }>;
  listSessions(): Promise<{ sessions: SessionRecord[] }>;
  createSession(input: {
    harnessId?: string;
    model?: string;
    title?: string;
    cwd?: string;
    systemPrompt?: string;
  }): Promise<{ ok: boolean; session: SessionRecord }>;
  renameSession(
    sessionId: string,
    title: string,
  ): Promise<{ ok: boolean; session: SessionRecord }>;
  branchSession(
    sessionId: string,
    opts?: { upToTurnIndex?: number; upToSeq?: number; title?: string; model?: string },
  ): Promise<{ ok: boolean; session: SessionRecord; entries: SessionTranscriptEntry[] }>;
  duplicateSession(
    sessionId: string,
    opts?: { title?: string; includeTranscript?: boolean },
  ): Promise<{ ok: boolean; session: SessionRecord; entries: SessionTranscriptEntry[] }>;
  getSessionTranscript(
    sessionId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<{ session: SessionRecord; entries: SessionTranscriptEntry[] }>;
  sendSessionTurn(
    sessionId: string,
    req: SessionTurnRequest,
  ): Promise<{
    ok: boolean;
    session?: SessionRecord;
    outcome?: unknown;
    steered?: boolean;
    bridgeDelegated?: boolean;
    entries?: SessionTranscriptEntry[];
  }>;
  cancelSession(sessionId: string): Promise<{ ok: boolean; session: SessionRecord }>;
  deleteSession(sessionId: string): Promise<{ ok: boolean; deleted: boolean; sessionId: string }>;
  switchSessionModel(
    sessionId: string,
    target: string,
  ): Promise<{
    ok: boolean;
    session: SessionRecord;
    previousModel: string;
    canonicalModel: string;
    wasRunning: boolean;
    restartedTurn: boolean;
  }>;
  sendMessage(toSessionId: string, body: string, scope?: string): Promise<{ ok?: boolean }>;
  listInteractions(): Promise<{ interactions: InteractionRequest[]; latestSequence?: number }>;
  listPendingApprovals(): Promise<{ approvals: Array<Record<string, unknown>> }>;
  respondInteraction(
    interactionId: string,
    decision: InteractionDecision,
  ): Promise<{ ok?: boolean; interaction?: InteractionRequest }>;
  replyEscalation(qid: string, answer: string): Promise<{ ok?: boolean }>;
  dismissEscalation(
    qid: string,
    opts?: { reason?: string; runId?: string },
  ): Promise<{ ok?: boolean; qid?: string; dismissed?: boolean }>;
  listKanbanBoards(): Promise<{ boards: KanbanBoard[] }>;
  getKanbanCards(boardId: string): Promise<{ cards: KanbanCard[] }>;
  createKanbanBoard(name: string): Promise<{ board: KanbanBoard }>;
  renameKanbanBoard(boardId: string, name: string): Promise<{ ok: boolean; board: KanbanBoard }>;
  deleteKanbanBoard(boardId: string): Promise<{ ok: boolean; deleted: boolean; boardId: string }>;
  createKanbanCard(
    boardId: string,
    input: {
      title: string;
      column: KanbanColumn;
      acceptanceCriteria: string[];
      description?: string;
      modelTargetSpec?: string;
    },
  ): Promise<{ card?: KanbanCard }>;
  moveKanbanCard(cardId: string, column: KanbanColumn): Promise<{ ok?: boolean }>;
  claimKanbanCard(cardId: string): Promise<{ ok?: boolean }>;
  createTeamRun(goal: string): Promise<{ run: TeamRun }>;
  renameTeamRun(runId: string, title: string): Promise<{ ok: boolean; run: TeamRun }>;
  deleteTeamRun(runId: string): Promise<{ ok: boolean; deleted: boolean; teamRunId: string }>;
  advanceTeamRun(runId: string, nextStage?: TeamworkStage): Promise<{ run: TeamRun }>;
  loopBackTeamRun(runId: string, targetStage: TeamworkStage): Promise<{ run: TeamRun }>;
  discoverNativeSessions(opts?: {
    harnessId?: string;
    query?: string;
    limit?: number;
  }): Promise<{ sessions: NativeHarnessSessionSummary[] }>;
  listGroups(): Promise<{ groups: GroupRoom[] }>;
  getGroup(
    groupId: string,
    opts?: { afterSeq?: number; channel?: string; limit?: number },
  ): Promise<{ group: GroupRoom; messages: GroupMessage[] }>;
  createGroup(input: CreateGroupRequest): Promise<{ group: GroupRoom }>;
  renameGroup(groupId: string, name: string): Promise<{ group: GroupRoom }>;
  deleteGroup(
    groupId: string,
  ): Promise<{ ok: boolean; deleted: boolean; groupId: string; deletedBoardId?: string }>;
  addGroupMember(
    groupId: string,
    input: AddGroupMemberInput,
  ): Promise<{ group: GroupRoom; member: GroupMember }>;
  renameGroupMember(
    groupId: string,
    alias: string,
    input: RenameGroupMemberRequest,
  ): Promise<{ group: GroupRoom; member: GroupMember }>;
  removeGroupMember(groupId: string, alias: string): Promise<{ group: GroupRoom }>;
  postGroupMessage(
    groupId: string,
    input: {
      channel?: string;
      body: string;
      fromKind?: "user" | "member";
      fromAlias?: string;
      images?: SessionTurnRequest["images"];
      files?: SessionTurnRequest["files"];
      skills?: SessionTurnRequest["skills"];
    },
  ): Promise<{
    message: GroupMessage;
    dispatchedAliases: string[];
    guardState?: string;
    cooldownUntil?: number;
  }>;
  pauseGroup(groupId: string): Promise<{ group: GroupRoom }>;
  resumeGroup(groupId: string): Promise<{ group: GroupRoom }>;
  manageGroupChannel(groupId: string, action: GroupChannelAction): Promise<{ group: GroupRoom }>;
  dispatchGroupCard(
    groupId: string,
    input: { cardId: string; memberAlias: string; note?: string },
  ): Promise<{ message: GroupMessage; dispatchedAliases: string[] }>;
  updateGroupLoopGuard(
    groupId: string,
    patch: Partial<BotLoopGuardConfig>,
  ): Promise<{ group: GroupRoom }>;
  resetGroupLoopGuard(groupId: string): Promise<{ group: GroupRoom }>;
  saveProvider(profile: ProviderProfile): Promise<{ provider?: ProviderProfile }>;
  deleteProvider(id: string): Promise<{ ok?: boolean }>;
  getModelCatalog(opts?: { refresh?: boolean }): Promise<RuntimeModelCatalogResponse>;
  saveHarness(profile: HarnessProfile): Promise<{ harness?: HarnessProfile }>;
  deleteHarness(id: string): Promise<{ ok?: boolean }>;
  probeHarness(id: string): Promise<HarnessProbeResult>;
  rescanMcp(): Promise<HostMcpImportPreview>;
  saveHandoffPolicy(policy: HandoffPolicy): Promise<{ handoff: HandoffPolicy }>;
  saveBridgeSettings(
    settings: BridgeRuntimeSettings,
  ): Promise<{ bridge: BridgeRuntimeSettings; effective?: BridgeRuntimeSettings }>;
  saveGatewaySettings(
    settings: GatewayTimeoutSettings,
  ): Promise<{ gateway: GatewayTimeoutSettings; effective?: GatewayTimeoutSettings }>;
  saveSubagentRouting(policy: SubagentRoutingPolicy): Promise<{ subagentRouting: SubagentRoutingPolicy }>;
  syncHostIntegrations(target?: string): Promise<{ ok: boolean; hosts: HostIntegrationStatusItem[] }>;
  disableHostIntegrations(target?: string): Promise<{ ok: boolean; hosts: HostIntegrationStatusItem[] }>;
  openNativeSession(
    nativeSessionId: string,
    harnessId: string,
    opts?: { sessionId?: string },
  ): Promise<OpenNativeSessionResponse>;
  hydrateSnapshot(): Promise<{
    latestSequence: number;
    workflows: BatchedWorkflowsResponse;
    approvals: { approvals: Array<Record<string, unknown>> };
    hub: { workflows: SavedWorkflowHubItem[] };
    boards: { boards: KanbanBoard[] };
    groups: { groups: GroupRoom[] };
    teamwork: { runs: TeamRun[] };
    sessions: { sessions: SessionRecord[] };
    providers: { providers: ProviderProfile[] };
    adapters: { adapters: AdapterCapabilities[] };
    harnesses: { harnesses: HarnessProfile[]; gatewayBaseUrl?: string };
    handoff: { handoff: HandoffPolicy };
    bridgeSettings: { bridge: BridgeRuntimeSettings };
    gatewaySettings: { gateway: GatewayTimeoutSettings };
    subagentRouting: { subagentRouting: SubagentRoutingPolicy };
    hostIntegrations: { hosts: HostIntegrationStatusItem[] };
    mcp: HostMcpImportPreview;
    interactions: { interactions: InteractionRequest[]; latestSequence?: number };
    skills: { skills: SkillCatalogItem[] };
  }>;
}

export function createPlexusClient(
  getBaseUrl: () => string,
  getToken: () => string,
): PlexusApiClient {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = getToken();
    const res = await fetch(`${getBaseUrl()}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.trim();
      let code: string | undefined;
      let data: Record<string, unknown> | undefined;
      if (detail) {
        try {
          const parsed = JSON.parse(detail) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            data = parsed;
            if (typeof parsed.code === "string" && parsed.code.trim().length > 0) {
              code = parsed.code.trim();
            }
            const extracted =
              typeof parsed.message === "string" && parsed.message.trim().length > 0
                ? parsed.message.trim()
                : typeof parsed.error === "string" && parsed.error.trim().length > 0
                  ? parsed.error.trim()
                  : undefined;
            if (extracted) {
              detail = extracted;
            }
          }
        } catch {
          // Non-JSON response body; preserve raw text.
        }
      }
      throw new PlexusApiError(
        res.status,
        detail ? `${res.status}: ${detail}` : `HTTP ${res.status}`,
        code,
        data,
      );
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async function safeJson<T>(path: string, fallback: T): Promise<T> {
    try {
      return await request<T>(path);
    } catch {
      return fallback;
    }
  }

  return {
    request,
    listWorkflows(opts) {
      const params = new URLSearchParams();
      if (opts?.includeDetails !== false) params.set("includeDetails", "1");
      params.set("limit", String(opts?.limit ?? 50));
      return request<BatchedWorkflowsResponse>(`/api/workflows?${params.toString()}`);
    },
    getWorkflow(runId) {
      return request<BatchedWorkflowDetailEntry>(`/api/workflows/${encodeURIComponent(runId)}`);
    },
    getWorkflowArtifactDetail(runId, artifactId) {
      return request<WorkflowArtifactDetail>(
        `/api/workflows/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`,
      );
    },
    updateWorkflowMetadata(runId, patch) {
      return request<{ ok: boolean }>(`/api/workflows/${encodeURIComponent(runId)}/metadata`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    reorderWorkflows(runIds) {
      return request<{ ok: boolean; summaries?: WorkflowRunSummaryMeta[] }>("/api/workflows/reorder", {
        method: "POST",
        body: JSON.stringify({ runIds }),
      });
    },
    listWorkflowHub(cwd) {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      return request<{ workflows: SavedWorkflowHubItem[] }>(`/api/workflows/hub${qs}`);
    },
    saveWorkflowTemplate(input) {
      return request<{ workflow: SavedWorkflowHubItem; workflows: SavedWorkflowHubItem[] }>(
        "/api/workflows/hub",
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },
    deleteWorkflowTemplate(scope, name, cwd) {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      return request<{ ok: boolean; workflows: SavedWorkflowHubItem[] }>(
        `/api/workflows/hub/${encodeURIComponent(scope)}/${encodeURIComponent(name)}${qs}`,
        { method: "DELETE" },
      );
    },
    saveRunAsTemplate(runId, input) {
      return request<{ workflow: SavedWorkflowHubItem; workflows: SavedWorkflowHubItem[] }>(
        `/api/workflows/${encodeURIComponent(runId)}/save-template`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },
    prepareWorkflow(input) {
      return request("/api/workflows/prepare", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    launchWorkflow(input) {
      return request<{ runId: string }>("/api/workflows/launch", {
        method: "POST",
        body: JSON.stringify({ ...input, confirmed: true }),
      });
    },
    approvePendingWorkflow(approvalId, input) {
      return request<{ runId?: string; ok?: boolean }>(
        `/api/workflows/pending-approvals/${encodeURIComponent(approvalId)}/approve`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },
    rejectPendingWorkflow(approvalId, reason) {
      return request<{ ok?: boolean }>(
        `/api/workflows/pending-approvals/${encodeURIComponent(approvalId)}/reject`,
        {
          method: "POST",
          body: JSON.stringify({ reason }),
        },
      );
    },
    getHostSessions(opts) {
      const qs = new URLSearchParams();
      if (opts?.host) qs.set("host", opts.host);
      if (opts?.cwd) qs.set("cwd", opts.cwd);
      if (opts?.cwdScope) qs.set("cwdScope", opts.cwdScope);
      if (opts?.originScope) qs.set("originScope", opts.originScope);
      if (opts?.q) qs.set("q", opts.q);
      if (opts?.includeNative === false) qs.set("includeNative", "0");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request<HostSessionsResponse>(`/api/host/sessions${suffix}`);
    },
    getHostSessionPreview(hostKind, sessionId) {
      const qs = new URLSearchParams();
      qs.set("hostKind", hostKind);
      qs.set("sessionId", sessionId);
      return request<HostSessionPreviewResponse>(`/api/host/sessions/preview?${qs.toString()}`);
    },
    resetWorkflowActorSession(runId, siteId, ordinal, req) {
      return request(
        `/api/workflows/${encodeURIComponent(runId)}/actors/${encodeURIComponent(siteId)}/${ordinal}/reset-session`,
        {
          method: "POST",
          body: JSON.stringify(req),
        },
      );
    },
    rebindWorkflowOwner(runId, req) {
      return request<{
        ok: boolean;
        owner: WorkflowOwnerView;
        replayedCount: number;
        notified: boolean;
      }>(`/api/workflows/${encodeURIComponent(runId)}/owner`, {
        method: "PATCH",
        body: JSON.stringify(req),
      });
    },
    rebindPendingApprovalOwner(approvalId, req) {
      return request<{ ok: boolean; approval: Record<string, unknown> }>(
        `/api/workflows/pending-approvals/${encodeURIComponent(approvalId)}/owner`,
        {
          method: "PATCH",
          body: JSON.stringify(req),
        },
      );
    },
    stopWorkflow(runId, opts) {
      return request<{ stopped?: boolean; reason?: string; stopSource?: string }>(
        `/api/workflows/${encodeURIComponent(runId)}/stop`,
        {
          method: "POST",
          body: JSON.stringify({
            reason: opts?.reason ?? "user",
            source: opts?.source ?? "ui:workbench",
          }),
        },
      );
    },
    resumeWorkflow(runId) {
      return request<{ ok?: boolean; runId?: string; resumed?: boolean }>(
        `/api/workflows/${encodeURIComponent(runId)}/resume`,
        {
          method: "POST",
        },
      );
    },
    updateWorkflowSettings(runId, next) {
      return request(`/api/workflows/${encodeURIComponent(runId)}/settings`, {
        method: "PATCH",
        body: JSON.stringify(next),
      });
    },
    deleteWorkflow(runId) {
      return request<{ ok?: boolean }>(`/api/workflows/${encodeURIComponent(runId)}`, {
        method: "DELETE",
      });
    },
    amendWorkflow(runId, scriptText) {
      return request<{ ok?: boolean; runId?: string }>(
        `/api/workflows/${encodeURIComponent(runId)}/amend`,
        {
          method: "POST",
          body: JSON.stringify({ scriptText }),
        },
      );
    },
    fillWorkflowHole(runId, siteId, body) {
      return request<{ ok?: boolean }>(
        `/api/workflows/${encodeURIComponent(runId)}/holes/${encodeURIComponent(siteId)}/fill`,
        {
          method: "POST",
          body: JSON.stringify({ body }),
        },
      );
    },
    sendWorkflowHoleDecision(runId, siteId, decision) {
      return request<{ ok?: boolean }>(
        `/api/workflows/${encodeURIComponent(runId)}/holes/${encodeURIComponent(siteId)}/decision`,
        {
          method: "POST",
          body: JSON.stringify({ decision }),
        },
      );
    },
    nudgeWorkflowHole(runId, siteId) {
      return request<{ ok?: boolean; holeName?: string }>(
        `/api/workflows/${encodeURIComponent(runId)}/holes/${encodeURIComponent(siteId)}/nudge`,
        {
          method: "POST",
        },
      );
    },
    switchWorkflowActorModel(runId, siteId, ordinal, target) {
      return request(
        `/api/workflows/${encodeURIComponent(runId)}/actors/${encodeURIComponent(siteId)}/${ordinal}/switch-model`,
        {
          method: "POST",
          body: JSON.stringify({ target }),
        },
      );
    },
    loadWorkflowWorkspace(runId) {
      return request<WorkflowRunWorkspaceResult>(
        `/api/workflows/${encodeURIComponent(runId)}/workspace`,
      );
    },
    loadWorkflowNodeResult(runId, siteId, ordinal) {
      return request<WorkflowRunNodeResult>(
        `/api/workflows/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(siteId)}/${ordinal}/result`,
      );
    },
    listSkills(cwd) {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      return request<{ skills: SkillCatalogItem[] }>(`/api/skills${qs}`);
    },
    listSessions() {
      return request<{ sessions: SessionRecord[] }>("/api/sessions");
    },
    createSession(input) {
      return request<{ ok: boolean; session: SessionRecord }>("/api/sessions/create", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    renameSession(sessionId, title) {
      return request<{ ok: boolean; session: SessionRecord }>(
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ title }),
        },
      );
    },
    branchSession(sessionId, opts = {}) {
      return request<{ ok: boolean; session: SessionRecord; entries: SessionTranscriptEntry[] }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/branch`,
        {
          method: "POST",
          body: JSON.stringify(opts),
        },
      );
    },
    duplicateSession(sessionId, opts = {}) {
      return request<{ ok: boolean; session: SessionRecord; entries: SessionTranscriptEntry[] }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/duplicate`,
        {
          method: "POST",
          body: JSON.stringify(opts),
        },
      );
    },
    getSessionTranscript(sessionId, opts) {
      const params = new URLSearchParams();
      if (opts?.afterSeq !== undefined) params.set("afterSeq", String(opts.afterSeq));
      params.set("limit", String(opts?.limit ?? 400));
      return request<{ session: SessionRecord; entries: SessionTranscriptEntry[] }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/transcript?${params.toString()}`,
      );
    },
    sendSessionTurn(sessionId, req) {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}/turn`, {
        method: "POST",
        body: JSON.stringify(req),
      });
    },
    cancelSession(sessionId) {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: "POST",
      });
    },
    deleteSession(sessionId) {
      return request<{ ok: boolean; deleted: boolean; sessionId: string }>(
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" },
      );
    },
    switchSessionModel(sessionId, target) {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}/switch-model`, {
        method: "POST",
        body: JSON.stringify({ target }),
      });
    },
    sendMessage(toSessionId, body, scope = "global") {
      return request("/api/messages", {
        method: "POST",
        body: JSON.stringify({
          scope,
          kind: "direct",
          fromSessionId: "human:user",
          toSessionId,
          body,
        }),
      });
    },
    listInteractions() {
      return request<{ interactions: InteractionRequest[]; latestSequence?: number }>(
        "/api/interactions",
      );
    },
    listPendingApprovals() {
      return request<{ approvals: Array<Record<string, unknown>> }>(
        "/api/workflows/pending-approvals",
      );
    },
    respondInteraction(interactionId, decision) {
      return request(`/api/interactions/${encodeURIComponent(interactionId)}/respond`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
    },
    replyEscalation(qid, answer) {
      return request(`/api/escalations/${encodeURIComponent(qid)}/reply`, {
        method: "POST",
        body: JSON.stringify({ answer }),
      });
    },
    dismissEscalation(qid, opts) {
      return request(`/api/escalations/${encodeURIComponent(qid)}/dismiss`, {
        method: "POST",
        body: JSON.stringify({
          ...(opts?.reason ? { reason: opts.reason } : {}),
          ...(opts?.runId ? { runId: opts.runId } : {}),
        }),
      });
    },
    listKanbanBoards() {
      return request("/api/kanban/boards");
    },
    getKanbanCards(boardId) {
      return request(`/api/kanban/boards/${encodeURIComponent(boardId)}`);
    },
    createKanbanBoard(name) {
      return request("/api/kanban/boards", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
    },
    renameKanbanBoard(boardId, name) {
      return request(`/api/kanban/boards/${encodeURIComponent(boardId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name }),
      });
    },
    deleteKanbanBoard(boardId) {
      return request(`/api/kanban/boards/${encodeURIComponent(boardId)}`, {
        method: "DELETE",
      });
    },
    createKanbanCard(boardId, input) {
      return request(`/api/kanban/boards/${encodeURIComponent(boardId)}/cards`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    moveKanbanCard(cardId, column) {
      return request(`/api/kanban/cards/${encodeURIComponent(cardId)}/move`, {
        method: "POST",
        body: JSON.stringify({ column }),
      });
    },
    claimKanbanCard(cardId) {
      return request(`/api/kanban/cards/${encodeURIComponent(cardId)}/claim`, {
        method: "POST",
        body: JSON.stringify({ workerSessionId: "human:user" }),
      });
    },
    createTeamRun(goal) {
      return request("/api/teamwork/runs", {
        method: "POST",
        body: JSON.stringify({ goal }),
      });
    },
    renameTeamRun(runId, title) {
      return request(`/api/teamwork/runs/${encodeURIComponent(runId)}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      });
    },
    deleteTeamRun(runId) {
      return request(`/api/teamwork/runs/${encodeURIComponent(runId)}`, {
        method: "DELETE",
      });
    },
    advanceTeamRun(runId) {
      return request(`/api/teamwork/runs/${encodeURIComponent(runId)}/advance`, {
        method: "POST",
      });
    },
    loopBackTeamRun(runId, targetStage) {
      return request(`/api/teamwork/runs/${encodeURIComponent(runId)}/loop-back`, {
        method: "POST",
        body: JSON.stringify({ targetStage }),
      });
    },
    discoverNativeSessions(opts) {
      const qs = new URLSearchParams();
      if (opts?.harnessId) qs.set("harnessId", opts.harnessId);
      if (opts?.query) qs.set("q", opts.query);
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request<{ sessions: NativeHarnessSessionSummary[] }>(
        `/api/groups/native-sessions${suffix}`,
      );
    },
    listGroups() {
      return request<{ groups: GroupRoom[] }>("/api/groups");
    },
    getGroup(groupId, opts) {
      const qs = new URLSearchParams();
      if (opts?.afterSeq !== undefined) qs.set("afterSeq", String(opts.afterSeq));
      if (opts?.channel) qs.set("channel", opts.channel);
      if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return request<{ group: GroupRoom; messages: GroupMessage[] }>(
        `/api/groups/${encodeURIComponent(groupId)}${suffix}`,
      );
    },
    createGroup(input) {
      return request<{ group: GroupRoom }>("/api/groups", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    renameGroup(groupId, name) {
      return request<{ group: GroupRoom }>(`/api/groups/${encodeURIComponent(groupId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name }),
      });
    },
    deleteGroup(groupId) {
      return request(`/api/groups/${encodeURIComponent(groupId)}`, { method: "DELETE" });
    },
    addGroupMember(groupId, input) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/members`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    renameGroupMember(groupId, alias, input) {
      return request(
        `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(alias)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      );
    },
    removeGroupMember(groupId, alias) {
      return request(
        `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(alias)}`,
        { method: "DELETE" },
      );
    },
    postGroupMessage(groupId, input) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/messages`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    pauseGroup(groupId) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/pause`, { method: "POST" });
    },
    resumeGroup(groupId) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/resume`, { method: "POST" });
    },
    manageGroupChannel(groupId, action) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/channels`, {
        method: "POST",
        body: JSON.stringify(action),
      });
    },
    dispatchGroupCard(groupId, input) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/dispatch-card`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    updateGroupLoopGuard(groupId, patch) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/loop-guard`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    resetGroupLoopGuard(groupId) {
      return request(`/api/groups/${encodeURIComponent(groupId)}/loop-guard/reset`, {
        method: "POST",
      });
    },
    saveProvider(profile) {
      return request(`/api/providers/${encodeURIComponent(profile.id)}`, {
        method: "PUT",
        body: JSON.stringify(profile),
      });
    },
    deleteProvider(id) {
      return request(`/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    getModelCatalog(opts) {
      const path = opts?.refresh ? "/api/models/catalog?refresh=1" : "/api/models/catalog";
      return request<RuntimeModelCatalogResponse>(path);
    },
    saveHarness(profile) {
      return request(`/api/harnesses/${encodeURIComponent(profile.id)}`, {
        method: "PUT",
        body: JSON.stringify(profile),
      });
    },
    deleteHarness(id) {
      return request(`/api/harnesses/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    async probeHarness(id) {
      const res = await request<{ result: HarnessProbeResult }>(
        `/api/harnesses/${encodeURIComponent(id)}/probe`,
        { method: "POST" },
      );
      return res.result;
    },
    rescanMcp() {
      return request<HostMcpImportPreview>("/api/mcp/import-preview");
    },
    saveHandoffPolicy(handoff) {
      return request<{ handoff: HandoffPolicy }>("/api/settings/handoff", {
        method: "PUT",
        body: JSON.stringify(handoff),
      });
    },
    saveBridgeSettings(settings) {
      return request<{ bridge: BridgeRuntimeSettings; effective?: BridgeRuntimeSettings }>(
        "/api/settings/bridge",
        {
          method: "PUT",
          body: JSON.stringify(settings),
        },
      );
    },
    saveGatewaySettings(settings) {
      return request<{ gateway: GatewayTimeoutSettings; effective?: GatewayTimeoutSettings }>(
        "/api/settings/gateway",
        {
          method: "PUT",
          body: JSON.stringify(settings),
        },
      );
    },
    saveSubagentRouting(policy) {
      return request<{ subagentRouting: SubagentRoutingPolicy }>("/api/settings/subagent-routing", {
        method: "PUT",
        body: JSON.stringify(policy),
      });
    },
    syncHostIntegrations(target = "all") {
      return request<{ ok: boolean; hosts: HostIntegrationStatusItem[] }>(
        "/api/settings/host-integrations/sync",
        {
          method: "POST",
          body: JSON.stringify({ target }),
        },
      );
    },
    disableHostIntegrations(target = "all") {
      return request<{ ok: boolean; hosts: HostIntegrationStatusItem[] }>(
        "/api/settings/host-integrations/disable",
        {
          method: "POST",
          body: JSON.stringify({ target }),
        },
      );
    },
    async openNativeSession(nativeSessionId, harnessId, opts) {
      if (harnessId.toLowerCase() === "antigravity" && nativeSessionId && typeof window !== "undefined") {
        const sidecar = (
          window as { sidecar?: { ui?: { toggleConversation?: (id: string) => void } } }
        ).sidecar;
        if (typeof sidecar?.ui?.toggleConversation === "function") {
          sidecar.ui.toggleConversation(nativeSessionId);
          return {
            ok: true,
            harnessId,
            nativeSessionId,
            method: "sidecar_ui",
            label: "Open Antigravity conversation",
            target: nativeSessionId,
            supportsExactSession: true,
          };
        }
      }
      const targetSessionId = opts?.sessionId ?? nativeSessionId;
      if (!targetSessionId) {
        return { ok: false, harnessId, error: "Missing session ID" };
      }
      const tauriInvoke =
        typeof window !== "undefined"
          ? (
              window as unknown as {
                __TAURI__?: {
                  core?: {
                    invoke?: <T = unknown>(
                      cmd: string,
                      args?: Record<string, unknown>,
                    ) => Promise<T>;
                  };
                };
              }
            ).__TAURI__?.core?.invoke
          : undefined;
      const clientCanOpenUri = typeof tauriInvoke === "function";
      const token = getToken();
      const res = await fetch(
        `${getBaseUrl()}/api/sessions/${encodeURIComponent(targetSessionId)}/open-native`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ clientCanOpenUri }),
        },
      );
      const rawText = await res.text();
      let parsed: Partial<OpenNativeSessionResponse> = {};
      if (rawText) {
        try {
          parsed = JSON.parse(rawText) as Partial<OpenNativeSessionResponse>;
        } catch {
          parsed = { error: rawText };
        }
      }
      let ok = Boolean(parsed.ok && res.ok);
      let error = !res.ok && !parsed.error ? `HTTP ${res.status}` : parsed.error;

      // Invoke OS protocol directly from the foreground Tauri window (ShellExecuteW, zero console flash).
      if (ok && clientCanOpenUri && parsed.uri) {
        try {
          await tauriInvoke("open_external_uri", { uri: parsed.uri });
        } catch (err) {
          if (parsed.method !== "sidecar_bus") {
            ok = false;
            error = err instanceof Error ? err.message : String(err);
          }
        }
      }

      // Copy native session ID automatically when the target app's URI scheme lacks exact session routing.
      let copiedSessionId = false;
      if (
        ok &&
        !parsed.supportsExactSession &&
        parsed.clipboardSessionId &&
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.writeText === "function"
      ) {
        try {
          await navigator.clipboard.writeText(parsed.clipboardSessionId);
          copiedSessionId = true;
        } catch {
          // Clipboard access may be restricted in headless contexts.
        }
      }

      return {
        ...parsed,
        ok,
        ...(copiedSessionId ? { copiedSessionId: true } : {}),
        ...(error ? { error } : {}),
      };
    },
    async hydrateSnapshot() {
      // Probe health first so an unreachable or restarted daemon throws cleanly instead of
      // overwriting active UI state with empty fallback arrays, and capture the bus watermark
      // before reading snapshots so live stream subscription starts gaplessly without replay.
      const health = await request<{ ok?: boolean; latestSequence?: number }>("/api/health");
      if (health && health.ok === false) {
        throw new Error("Plexus daemon reported unhealthy status");
      }
      const latestSequence =
        typeof health?.latestSequence === "number" && Number.isFinite(health.latestSequence)
          ? Math.max(0, Math.floor(health.latestSequence))
          : 0;
      const [
        workflows,
        approvals,
        hub,
        boards,
        groups,
        teamwork,
        sessions,
        providers,
        adapters,
        harnesses,
        handoff,
        bridgeSettings,
        gatewaySettings,
        subagentRouting,
        hostIntegrations,
        mcp,
        interactions,
        skills,
      ] = await Promise.all([
        safeJson<BatchedWorkflowsResponse>("/api/workflows?includeDetails=1&limit=50", { runs: [] }),
        safeJson<{ approvals: Array<Record<string, unknown>> }>("/api/workflows/pending-approvals", {
          approvals: [],
        }),
        safeJson<{ workflows: SavedWorkflowHubItem[] }>("/api/workflows/hub", { workflows: [] }),
        safeJson<{ boards: KanbanBoard[] }>("/api/kanban/boards", { boards: [] }),
        safeJson<{ groups: GroupRoom[] }>("/api/groups", { groups: [] }),
        safeJson<{ runs: TeamRun[] }>("/api/teamwork/runs", { runs: [] }),
        safeJson<{ sessions: SessionRecord[] }>("/api/sessions", { sessions: [] }),
        safeJson<{ providers: ProviderProfile[] }>("/api/providers", { providers: [] }),
        safeJson<{ adapters: AdapterCapabilities[] }>("/api/adapters", { adapters: [] }),
        safeJson<{ harnesses: HarnessProfile[]; gatewayBaseUrl?: string }>("/api/harnesses", {
          harnesses: [],
        }),
        safeJson<{ handoff: HandoffPolicy }>("/api/settings/handoff", {
          handoff: {
            mode: "ratio",
            ratio: 0.25,
          },
        }),
        safeJson<{ bridge: BridgeRuntimeSettings }>("/api/settings/bridge", {
          bridge: {
            maxConcurrentPerCaller: 65535,
            maxActivePerCaller: 0,
            defaultTimeoutMs: 0,
          },
        }),
        safeJson<{ gateway: GatewayTimeoutSettings }>("/api/settings/gateway", {
          gateway: {
            firstByteTimeoutMs: 0,
            streamIdleTimeoutMs: 0,
            nonStreamTimeoutMs: 0,
          },
        }),
        safeJson<{ subagentRouting: SubagentRoutingPolicy }>("/api/settings/subagent-routing", {
          subagentRouting: {
            mode: "native",
            defaultTier: "work",
            strictIntercept: true,
            exemptBuiltins: ["browser", "image-generator"],
          },
        }),
        safeJson<{ hosts: HostIntegrationStatusItem[] }>("/api/settings/host-integrations", {
          hosts: [],
        }),
        safeJson<HostMcpImportPreview>("/api/mcp/import-preview", {
          sourcesChecked: [],
          servers: [],
          warnings: [],
        }),
        safeJson<{ interactions: InteractionRequest[]; latestSequence?: number }>(
          "/api/interactions",
          { interactions: [] },
        ),
        safeJson<{ skills: SkillCatalogItem[] }>("/api/skills", { skills: [] }),
      ]);
      return {
        latestSequence,
        workflows,
        approvals,
        hub,
        boards,
        groups,
        teamwork,
        sessions,
        providers,
        adapters,
        harnesses,
        handoff,
        bridgeSettings,
        gatewaySettings,
        subagentRouting,
        hostIntegrations,
        mcp,
        interactions,
        skills,
      };
    },
  };
}
