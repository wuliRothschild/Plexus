import { create } from "zustand";
import type { SessionTranscriptEntry } from "@plexus/protocol";
import {
  isTerminalInteractionStatus,
  type AgentMessage,
  type BusEventEnvelope,
  type CardLease,
  type GroupMember,
  type GroupMemberState,
  type GroupMessage,
  type GroupRoom,
  type InteractionRequest,
  type KanbanBoard,
  type KanbanCard,
  type OwnerHostKind,
  type ProviderProfile,
  type SessionRecord,
  type TeamRun,
  type WakeupStatusSummary,
  type WorkflowOwnerView,
} from "@plexus/protocol";
import {
  reduceWorkflowRunsState,
  type CreateWorkflowCausalityGraph,
  type WorkflowRunProgressEnvelope,
  type WorkflowRunsState,
} from "@plexus/workflow-engine/projections";
import { persistLocale, readInitialLocale, type Locale } from "../i18n/messages.js";

export interface SavedWorkflowHubItem {
  id: string;
  name: string;
  description: string;
  source: "project" | "global";
  filePath: string;
  defaultConcurrency?: number;
}

export interface PendingConfirmWorkflow {
  approvalId?: string;
  scriptText: string;
  scriptHash: string;
  name?: string;
  cwd: string;
  ownerHost?: OwnerHostKind;
  ownerLabel?: string;
  parentSessionId?: string;
  graph?: CreateWorkflowCausalityGraph;
  phaseNames: string[];
  modelBindings: Record<string, string>;
  declaredArtifacts: Array<{ id: string; kind: string }>;
  worldRunCommands: string[];
  createdAt?: number;
}

export interface EscalationItem {
  qid: string;
  scope: string;
  actorId: string;
  actorName?: string;
  question: string;
  context?: string;
  status: "pending" | "resolved";
  answer?: string;
  askedAt: number;
}

export interface WorkflowMetaItem {
  name?: string;
  scriptText?: string;
  cwd?: string;
  groupName?: string | null;
  sortOrder?: number;
  maxConcurrency?: number;
  subagentModel?: string | null;
  createdAt?: number;
  updatedAt?: number;
  spentTokens?: number;
  nodesSettled?: number;
  nodesTotal?: number;
  actorsTotal?: number;
  owner?: WorkflowOwnerView;
  lastWakeupStatus?: WakeupStatusSummary;
}

export type WorkflowSubView = "overview" | "canvas" | "templates";

export interface GroupMemberLiveStreamTool {
  id: string;
  callId: string;
  toolName: string;
  title?: string;
  toolKind?: string;
  target?: string;
  arguments?: unknown;
  status: "running" | "completed" | "failed";
  output?: string;
  error?: string;
  durationMs?: number;
}

export interface GroupMemberLiveStream {
  alias: string;
  memberInstanceId?: string;
  channel: string;
  text: string;
  reasoning: string;
  tools: GroupMemberLiveStreamTool[];
  updatedAt: number;
}

function reconcileGroupStreamsForGroup(
  prevStreams: Record<string, GroupMemberLiveStream> | undefined,
  group: GroupRoom,
  joinedMember?: GroupMember,
): Record<string, GroupMemberLiveStream> | undefined {
  if (!prevStreams) return undefined;
  let changed = false;
  const next: Record<string, GroupMemberLiveStream> = {};
  for (const [alias, stream] of Object.entries(prevStreams)) {
    const member = group.members.find((m) => m.alias === alias && m.state !== "removed");
    const conflictsWithCurrent =
      !member ||
      Boolean(
        stream.memberInstanceId &&
          member.memberInstanceId &&
          stream.memberInstanceId !== member.memberInstanceId,
      ) ||
      Boolean(
        joinedMember &&
          joinedMember.alias === alias &&
          joinedMember.memberInstanceId &&
          stream.memberInstanceId !== joinedMember.memberInstanceId,
      );
    if (conflictsWithCurrent) {
      changed = true;
      continue;
    }
    next[alias] = stream;
  }
  return changed ? next : prevStreams;
}

function readStorageJsonMap<T extends Record<string, unknown>>(key: string): T {
  if (typeof window === "undefined") return {} as T;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {} as T;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as T)
      : ({} as T);
  } catch {
    return {} as T;
  }
}

function writeStorageJsonMap(key: string, map: Record<string, unknown>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // Ignore storage restriction.
  }
}

export interface PlexusUiState {
  locale: Locale;
  baseUrl?: string;
  token?: string;
  connected: boolean;
  lastSeq: number;
  hydratedSeq: number | null;
  hostBridgeRevision: number;
  deletedSessionIds: Record<string, true>;
  deletedRunIds: Record<string, true>;
  deletedBoardIds: Record<string, true>;
  deletedGroupIds: Record<string, true>;
  deletedTeamIds: Record<string, true>;
  workflowRuns: WorkflowRunsState;
  workflowGraphs: Record<string, CreateWorkflowCausalityGraph>;
  workflowMeta: Record<string, WorkflowMetaItem>;
  workflowSubView: WorkflowSubView;
  selectedProjectCwd: string | null;
  workflowSearch: string;
  rightTabByRunId: Record<string, string>;
  workspaceTabOpenByRunId: Record<string, boolean>;
  openedArtifactsByRunId: Record<string, string[]>;
  savedWorkflows: SavedWorkflowHubItem[];
  pendingApprovals: PendingConfirmWorkflow[];
  kanbanBoards: KanbanBoard[];
  kanbanCards: Record<string, KanbanCard[]>;
  kanbanLeases: Record<string, CardLease>;
  groups: GroupRoom[];
  groupMessages: Record<string, GroupMessage[]>;
  groupStreams: Record<string, Record<string, GroupMemberLiveStream>>;
  teamRuns: TeamRun[];
  sessions: SessionRecord[];
  sessionStreams: Record<string, string>;
  sessionTranscripts: Record<string, SessionTranscriptEntry[]>;
  messages: AgentMessage[];
  escalations: EscalationItem[];
  interactions: InteractionRequest[];
  interactionLiveSeqById: Record<string, number>;
  providers: ProviderProfile[];

  setLocale: (locale: Locale) => void;
  setConnection: (baseUrl: string, token: string) => void;
  setHydratedSeq: (seq: number) => void;
  setWorkflowRuns: (state: WorkflowRunsState) => void;
  upsertWorkflowRunProjection: (projection: WorkflowRunsState["runs"][number]) => void;
  setWorkflowGraph: (runId: string, graph: CreateWorkflowCausalityGraph) => void;
  setWorkflowMeta: (runId: string, meta: Partial<WorkflowMetaItem>) => void;
  setWorkflowSubView: (view: WorkflowSubView) => void;
  setSelectedProjectCwd: (cwd: string | null) => void;
  setWorkflowSearch: (query: string) => void;
  setRightTabForRun: (runId: string, tab: string) => void;
  setWorkspaceTabOpenForRun: (runId: string, open: boolean) => void;
  setOpenedArtifactsForRun: (runId: string, artifactIds: string[]) => void;
  setSessionTranscript: (sessionId: string, entries: SessionTranscriptEntry[]) => void;
  upsertSessionTranscriptEntry: (sessionId: string, entry: SessionTranscriptEntry) => void;
  setSavedWorkflows: (items: SavedWorkflowHubItem[]) => void;
  setPendingApprovals: (items: PendingConfirmWorkflow[]) => void;
  upsertPendingApproval: (item: PendingConfirmWorkflow) => void;
  removePendingApproval: (approvalId?: string, scriptHash?: string) => void;
  removeWorkflowRun: (runId: string) => void;
  setKanbanBoards: (boards: KanbanBoard[]) => void;
  upsertKanbanBoard: (board: KanbanBoard) => void;
  removeKanbanBoard: (boardId: string) => void;
  setKanbanCards: (boardId: string, cards: KanbanCard[]) => void;
  setGroups: (groups: GroupRoom[]) => void;
  upsertGroup: (group: GroupRoom) => void;
  removeGroup: (groupId: string, opts?: { deletedBoardId?: string; removedMirrorSessionIds?: string[] }) => void;
  setGroupMessages: (groupId: string, messages: GroupMessage[]) => void;
  appendGroupMessage: (groupId: string, message: GroupMessage) => void;
  setTeamRuns: (runs: TeamRun[]) => void;
  upsertTeamRun: (run: TeamRun) => void;
  removeTeamRun: (teamRunId: string) => void;
  setSessions: (sessions: SessionRecord[]) => void;
  upsertSession: (session: SessionRecord) => void;
  removeSession: (sessionId: string) => void;
  setEscalations: (items: EscalationItem[]) => void;
  setInteractions: (items: InteractionRequest[], snapshotSeq?: number) => void;
  upsertInteraction: (item: InteractionRequest, liveSeq?: number) => void;
  setProviders: (items: ProviderProfile[]) => void;
  applyWorkflowProgress: (env: WorkflowRunProgressEnvelope) => void;
  applyBusEnvelope: (envelope: BusEventEnvelope) => void;
  connectStream: (opts: { baseUrl: string; token: string; scope?: string }) => () => void;
}

function normalizePendingApprovals(items: PendingConfirmWorkflow[]): PendingConfirmWorkflow[] {
  return [...items].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

function isRunScoped(scope: string | undefined, runId: string): boolean {
  return scope === runId || scope === `run:${runId}`;
}

function stripDeletedWorkflowRun(s: PlexusUiState, runId: string): Partial<PlexusUiState> {
  const nextGraphs = { ...s.workflowGraphs };
  delete nextGraphs[runId];
  const nextMeta = { ...s.workflowMeta };
  delete nextMeta[runId];
  const wfSessionPrefix = `wf_${runId}_`;
  const nextRightTab = { ...s.rightTabByRunId };
  delete nextRightTab[runId];
  const nextWsOpen = { ...s.workspaceTabOpenByRunId };
  delete nextWsOpen[runId];
  const nextOpenedArts = { ...s.openedArtifactsByRunId };
  delete nextOpenedArts[runId];
  writeStorageJsonMap("plexus.rightTabByRunId", nextRightTab);
  writeStorageJsonMap("plexus.workspaceTabOpenByRunId", nextWsOpen);
  writeStorageJsonMap("plexus.openedArtifactsByRunId", nextOpenedArts);
  const nextTranscripts = { ...s.sessionTranscripts };
  for (const key of Object.keys(nextTranscripts)) {
    if (key.startsWith(wfSessionPrefix)) delete nextTranscripts[key];
  }
  return {
    deletedRunIds: { ...s.deletedRunIds, [runId]: true },
    workflowRuns: {
      revision: s.workflowRuns.revision + 1,
      runs: s.workflowRuns.runs.filter((r) => r.runId !== runId),
    },
    workflowGraphs: nextGraphs,
    workflowMeta: nextMeta,
    rightTabByRunId: nextRightTab,
    workspaceTabOpenByRunId: nextWsOpen,
    openedArtifactsByRunId: nextOpenedArts,
    sessionTranscripts: nextTranscripts,
    interactions: s.interactions.filter((item) => !isRunScoped(item.scope, runId)),
    escalations: s.escalations.filter((item) => !isRunScoped(item.scope, runId)),
    messages: s.messages.filter((item) => !isRunScoped(item.scope, runId)),
    sessions: s.sessions.filter(
      (sess) => sess.parentSessionId !== runId && !sess.sessionId.startsWith(wfSessionPrefix),
    ),
  };
}

function stripDeletedKanbanBoard(s: PlexusUiState, boardId: string): Partial<PlexusUiState> {
  const nextCards = { ...s.kanbanCards };
  delete nextCards[boardId];
  const removedCardIds = new Set((s.kanbanCards[boardId] ?? []).map((c) => c.id));
  const nextLeases = { ...s.kanbanLeases };
  for (const cardId of removedCardIds) {
    delete nextLeases[cardId];
  }
  return {
    deletedBoardIds: { ...s.deletedBoardIds, [boardId]: true },
    kanbanBoards: s.kanbanBoards.filter((b) => b.id !== boardId),
    kanbanCards: nextCards,
    kanbanLeases: nextLeases,
    interactions: s.interactions.filter((i) => i.scope !== `kanban:${boardId}`),
  };
}

function stripDeletedTeamRun(s: PlexusUiState, teamRunId: string): Partial<PlexusUiState> {
  return {
    deletedTeamIds: { ...s.deletedTeamIds, [teamRunId]: true },
    teamRuns: s.teamRuns.filter((r) => r.id !== teamRunId),
    interactions: s.interactions.filter((i) => i.scope !== `team:${teamRunId}`),
  };
}

function stripDeletedGroup(
  s: PlexusUiState,
  groupId: string,
  opts?: { deletedBoardId?: string; removedMirrorSessionIds?: string[] },
): Partial<PlexusUiState> {
  const nextMsgs = { ...s.groupMessages };
  delete nextMsgs[groupId];
  const nextStreams = { ...s.groupStreams };
  delete nextStreams[groupId];
  const mirrorPrefix = `grp_${groupId}_`;
  const removedSet = new Set(opts?.removedMirrorSessionIds ?? []);
  const nextDeletedSessions = { ...s.deletedSessionIds };
  for (const sid of removedSet) {
    nextDeletedSessions[sid] = true;
  }
  for (const sess of s.sessions) {
    if (sess.sessionId.startsWith(mirrorPrefix) || sess.parentSessionId === groupId) {
      removedSet.add(sess.sessionId);
      nextDeletedSessions[sess.sessionId] = true;
    }
  }
  const nextSessionStreams = { ...s.sessionStreams };
  const nextTranscripts = { ...s.sessionTranscripts };
  for (const sid of removedSet) {
    delete nextSessionStreams[sid];
    delete nextTranscripts[sid];
  }
  const updates: Partial<PlexusUiState> = {
    deletedGroupIds: { ...s.deletedGroupIds, [groupId]: true },
    deletedSessionIds: nextDeletedSessions,
    groups: s.groups.filter((g) => g.id !== groupId),
    groupMessages: nextMsgs,
    groupStreams: nextStreams,
    sessions: s.sessions.filter((sess) => !removedSet.has(sess.sessionId)),
    sessionStreams: nextSessionStreams,
    sessionTranscripts: nextTranscripts,
  };
  if (opts?.deletedBoardId) {
    Object.assign(updates, stripDeletedKanbanBoard(s, opts.deletedBoardId));
  }
  return updates;
}

export const usePlexusStore = create<PlexusUiState>((set, get) => ({
  locale: readInitialLocale(),
  connected: false,
  lastSeq: 0,
  hydratedSeq: null,
  hostBridgeRevision: 0,
  deletedSessionIds: {},
  deletedRunIds: {},
  deletedBoardIds: {},
  deletedGroupIds: {},
  deletedTeamIds: {},
  workflowRuns: { revision: 0, runs: [] },
  workflowGraphs: {},
  workflowMeta: {},
  workflowSubView: "overview",
  selectedProjectCwd: null,
  workflowSearch: "",
  rightTabByRunId: readStorageJsonMap<Record<string, string>>("plexus.rightTabByRunId"),
  workspaceTabOpenByRunId: readStorageJsonMap<Record<string, boolean>>("plexus.workspaceTabOpenByRunId"),
  openedArtifactsByRunId: readStorageJsonMap<Record<string, string[]>>("plexus.openedArtifactsByRunId"),
  savedWorkflows: [],
  pendingApprovals: [],
  kanbanBoards: [],
  kanbanCards: {},
  kanbanLeases: {},
  groups: [],
  groupMessages: {},
  groupStreams: {},
  teamRuns: [],
  sessions: [],
  sessionStreams: {},
  sessionTranscripts: {},
  messages: [],
  escalations: [],
  interactions: [],
  interactionLiveSeqById: {},
  providers: [],

  setLocale: (locale) => {
    persistLocale(locale);
    set({ locale });
  },
  setConnection: (baseUrl, token) => set({ baseUrl, token }),
  setHydratedSeq: (seq) =>
    set((s) => {
      const normalized = Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : 0;
      return {
        hydratedSeq: normalized,
        lastSeq: Math.max(s.lastSeq, normalized),
      };
    }),
  setWorkflowRuns: (workflowRuns) => set({ workflowRuns }),
  upsertWorkflowRunProjection: (projection) =>
    set((s) => {
      if (s.deletedRunIds[projection.runId]) return {};
      const exists = s.workflowRuns.runs.some((r) => r.runId === projection.runId);
      return {
        workflowRuns: {
          revision: s.workflowRuns.revision + 1,
          runs: exists
            ? s.workflowRuns.runs.map((r) => (r.runId === projection.runId ? projection : r))
            : [projection, ...s.workflowRuns.runs],
        },
      };
    }),
  setWorkflowGraph: (runId, graph) =>
    set((s) => ({ workflowGraphs: { ...s.workflowGraphs, [runId]: graph } })),
  setWorkflowMeta: (runId, meta) =>
    set((s) => ({ workflowMeta: { ...s.workflowMeta, [runId]: { ...s.workflowMeta[runId], ...meta } } })),
  setWorkflowSubView: (workflowSubView) => set({ workflowSubView }),
  setSelectedProjectCwd: (selectedProjectCwd) => set({ selectedProjectCwd }),
  setWorkflowSearch: (workflowSearch) => set({ workflowSearch }),
  setRightTabForRun: (runId, tab) =>
    set((s) => {
      const next = { ...s.rightTabByRunId, [runId]: tab };
      writeStorageJsonMap("plexus.rightTabByRunId", next);
      return { rightTabByRunId: next };
    }),
  setWorkspaceTabOpenForRun: (runId, open) =>
    set((s) => {
      const next = { ...s.workspaceTabOpenByRunId, [runId]: open };
      writeStorageJsonMap("plexus.workspaceTabOpenByRunId", next);
      return { workspaceTabOpenByRunId: next };
    }),
  setOpenedArtifactsForRun: (runId, artifactIds) =>
    set((s) => {
      const next = { ...s.openedArtifactsByRunId, [runId]: artifactIds };
      writeStorageJsonMap("plexus.openedArtifactsByRunId", next);
      return { openedArtifactsByRunId: next };
    }),
  setSessionTranscript: (sessionId, entries) =>
    set((s) => ({
      sessionTranscripts: {
        ...s.sessionTranscripts,
        [sessionId]: [...entries].sort((a, b) => a.seq - b.seq),
      },
    })),
  upsertSessionTranscriptEntry: (sessionId, entry) =>
    set((s) => {
      const list = s.sessionTranscripts[sessionId] ?? [];
      const existingIdx = list.findIndex((item) => item.id === entry.id || item.seq === entry.seq);
      const nextList =
        existingIdx >= 0
          ? list.map((item, idx) => (idx === existingIdx ? entry : item))
          : [...list, entry].sort((a, b) => a.seq - b.seq);
      return {
        sessionTranscripts: {
          ...s.sessionTranscripts,
          [sessionId]: nextList,
        },
      };
    }),
  setSavedWorkflows: (savedWorkflows) => set({ savedWorkflows }),
  setPendingApprovals: (items) => set({ pendingApprovals: normalizePendingApprovals(items) }),
  upsertPendingApproval: (item) =>
    set((s) => {
      const rest = s.pendingApprovals.filter(
        (x) =>
          !(
            (item.approvalId && x.approvalId === item.approvalId) ||
            (!item.approvalId && x.scriptHash === item.scriptHash && x.cwd === item.cwd)
          ),
      );
      return { pendingApprovals: normalizePendingApprovals([item, ...rest]) };
    }),
  removePendingApproval: (approvalId, scriptHash) =>
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter(
        (x) =>
          !(
            (approvalId && x.approvalId === approvalId) ||
            (!approvalId && scriptHash && x.scriptHash === scriptHash)
          ),
      ),
    })),
  removeWorkflowRun: (runId) => set((s) => stripDeletedWorkflowRun(s, runId)),
  setKanbanBoards: (kanbanBoards) => set({ kanbanBoards }),
  upsertKanbanBoard: (board) =>
    set((s) => {
      const idx = s.kanbanBoards.findIndex((b) => b.id === board.id);
      const next =
        idx >= 0
          ? s.kanbanBoards.map((b, i) => (i === idx ? board : b))
          : [board, ...s.kanbanBoards];
      return { kanbanBoards: next };
    }),
  removeKanbanBoard: (boardId) => set((s) => stripDeletedKanbanBoard(s, boardId)),
  setKanbanCards: (boardId, cards) =>
    set((s) => ({ kanbanCards: { ...s.kanbanCards, [boardId]: cards } })),
  setGroups: (groups) =>
    set((s) => {
      let nextGroupStreams = s.groupStreams;
      for (const group of groups) {
        const reconciled = reconcileGroupStreamsForGroup(nextGroupStreams[group.id], group);
        if (reconciled !== undefined && reconciled !== nextGroupStreams[group.id]) {
          if (nextGroupStreams === s.groupStreams) nextGroupStreams = { ...s.groupStreams };
          nextGroupStreams[group.id] = reconciled;
        }
      }
      return nextGroupStreams === s.groupStreams ? { groups } : { groups, groupStreams: nextGroupStreams };
    }),
  upsertGroup: (group) =>
    set((s) => {
      const idx = s.groups.findIndex((g) => g.id === group.id);
      const next =
        idx >= 0
          ? s.groups.map((g, i) => (i === idx ? group : g))
          : [group, ...s.groups];
      const reconciled = reconcileGroupStreamsForGroup(s.groupStreams[group.id], group);
      if (reconciled !== undefined && reconciled !== s.groupStreams[group.id]) {
        return { groups: next, groupStreams: { ...s.groupStreams, [group.id]: reconciled } };
      }
      return { groups: next };
    }),
  removeGroup: (groupId, opts) => set((s) => stripDeletedGroup(s, groupId, opts)),
  setGroupMessages: (groupId, messages) =>
    set((s) => ({
      groupMessages: {
        ...s.groupMessages,
        [groupId]: [...messages].sort((a, b) => a.seq - b.seq),
      },
    })),
  appendGroupMessage: (groupId, message) =>
    set((s) => {
      const existing = s.groupMessages[groupId] ?? [];
      const idx = existing.findIndex((m) => m.id === message.id || m.seq === message.seq);
      const next =
        idx >= 0
          ? existing.map((m, i) => (i === idx ? message : m))
          : [...existing, message].sort((a, b) => a.seq - b.seq);
      return {
        groupMessages: {
          ...s.groupMessages,
          [groupId]: next,
        },
      };
    }),
  setTeamRuns: (teamRuns) => set({ teamRuns }),
  upsertTeamRun: (run) =>
    set((s) => {
      const idx = s.teamRuns.findIndex((r) => r.id === run.id);
      const next =
        idx >= 0
          ? s.teamRuns.map((r, i) => (i === idx ? run : r))
          : [run, ...s.teamRuns];
      return { teamRuns: next };
    }),
  removeTeamRun: (teamRunId) => set((s) => stripDeletedTeamRun(s, teamRunId)),
  setSessions: (sessions) => set({ sessions }),
  upsertSession: (session) =>
    set((s) => {
      const idx = s.sessions.findIndex((item) => item.sessionId === session.sessionId);
      return {
        sessions:
          idx >= 0
            ? s.sessions.map((item, i) => (i === idx ? session : item))
            : [session, ...s.sessions],
      };
    }),
  removeSession: (sessionId) =>
    set((s) => {
      const nextStreams = { ...s.sessionStreams };
      delete nextStreams[sessionId];
      const nextTranscripts = { ...s.sessionTranscripts };
      delete nextTranscripts[sessionId];
      return {
        deletedSessionIds: { ...s.deletedSessionIds, [sessionId]: true },
        sessions: s.sessions.filter((item) => item.sessionId !== sessionId),
        sessionStreams: nextStreams,
        sessionTranscripts: nextTranscripts,
      };
    }),
  setEscalations: (escalations) => set({ escalations }),
  setInteractions: (interactions, snapshotSeq) =>
    set((s) => {
      if (snapshotSeq === undefined) {
        return { interactions };
      }
      const existingById = new Map(s.interactions.map((item) => [item.interactionId, item]));
      const incomingIds = new Set<string>();
      const merged: InteractionRequest[] = [];

      for (const incoming of interactions) {
        incomingIds.add(incoming.interactionId);
        const existing = existingById.get(incoming.interactionId);
        const liveSeq = s.interactionLiveSeqById[incoming.interactionId];
        const existingTerminal = existing ? isTerminalInteractionStatus(existing.status) : false;
        const incomingTerminal = isTerminalInteractionStatus(incoming.status);
        // Never allow an older in-flight snapshot to clobber a newer live bus update,
        // and never regress an already-resolved interaction back to pending/escalated.
        if (
          existing &&
          !incomingTerminal &&
          (existingTerminal ||
            (liveSeq !== undefined && liveSeq > snapshotSeq && existing.updatedAt >= incoming.updatedAt))
        ) {
          merged.push(existing);
        } else {
          merged.push(incoming);
        }
      }

      // Preserve brand-new interactions raised over live bus after snapshotSeq.
      for (const existing of s.interactions) {
        if (incomingIds.has(existing.interactionId)) continue;
        const liveSeq = s.interactionLiveSeqById[existing.interactionId];
        if (liveSeq !== undefined && liveSeq > snapshotSeq) {
          merged.unshift(existing);
        }
      }

      return { interactions: merged };
    }),
  upsertInteraction: (item, liveSeq) =>
    set((s) => {
      const idx = s.interactions.findIndex((x) => x.interactionId === item.interactionId);
      const nextInteractions =
        idx === -1
          ? [item, ...s.interactions]
          : s.interactions.map((x, i) => (i === idx ? item : x));
      return {
        interactions: nextInteractions,
        ...(liveSeq !== undefined
          ? {
              interactionLiveSeqById: {
                ...s.interactionLiveSeqById,
                [item.interactionId]: Math.max(
                  s.interactionLiveSeqById[item.interactionId] ?? 0,
                  liveSeq,
                ),
              },
            }
          : {}),
      };
    }),
  setProviders: (providers) => set({ providers }),

  applyWorkflowProgress: (env) =>
    set((s) => {
      const next = reduceWorkflowRunsState(s.workflowRuns, env);
      return next ? { workflowRuns: next } : {};
    }),

  applyBusEnvelope: (envelope) => {
    set((s) => {
      const updates: Partial<PlexusUiState> = {
        lastSeq: Math.max(s.lastSeq, envelope.sequence),
      };

      if (envelope.type === "host.bridge_changed") {
        updates.hostBridgeRevision = s.hostBridgeRevision + 1;
        return updates;
      }

      if (envelope.type === "workflow.approval_pending") {
        const p = envelope.payload as {
          approval?: PendingConfirmWorkflow & {
            boundedGraph?: CreateWorkflowCausalityGraph;
          };
        };
        if (p.approval) {
          const a = p.approval;
          const nextItem: PendingConfirmWorkflow = {
            ...(a.approvalId ? { approvalId: a.approvalId } : {}),
            scriptText: a.scriptText,
            scriptHash: a.scriptHash,
            ...(a.name ? { name: a.name } : {}),
            cwd: a.cwd,
            ...(a.ownerHost ? { ownerHost: a.ownerHost } : {}),
            ...(a.ownerLabel ? { ownerLabel: a.ownerLabel } : {}),
            ...(a.parentSessionId ? { parentSessionId: a.parentSessionId } : {}),
            graph: a.graph ?? a.boundedGraph,
            phaseNames: a.phaseNames ?? [],
            modelBindings: a.modelBindings ?? {},
            declaredArtifacts: a.declaredArtifacts ?? [],
            worldRunCommands: a.worldRunCommands ?? [],
            createdAt: a.createdAt ?? envelope.createdAt,
          };
          const rest = s.pendingApprovals.filter(
            (x) =>
              !(
                (nextItem.approvalId && x.approvalId === nextItem.approvalId) ||
                (!nextItem.approvalId &&
                  x.scriptHash === nextItem.scriptHash &&
                  x.cwd === nextItem.cwd)
              ),
          );
          updates.pendingApprovals = normalizePendingApprovals([nextItem, ...rest]);
        }
      } else if (envelope.type === "workflow.approval_resolved") {
        const p = envelope.payload as { approvalId?: string; scriptHash?: string };
        updates.pendingApprovals = s.pendingApprovals.filter(
          (x) =>
            !(
              (p.approvalId && x.approvalId === p.approvalId) ||
              (p.scriptHash && !p.approvalId && x.scriptHash === p.scriptHash)
            ),
        );
      } else if (envelope.type === "workflow.approval_owner_changed") {
        const p = envelope.payload as {
          approvalId?: string;
          ownerHost?: OwnerHostKind;
          ownerLabel?: string | null;
          ownerSessionId?: string;
          parentSessionId?: string;
          approval?: PendingConfirmWorkflow;
        };
        const resolvedParent = p.ownerSessionId ?? p.parentSessionId ?? p.approval?.parentSessionId;
        const resolvedHost = p.ownerHost ?? p.approval?.ownerHost;
        const hasExplicitLabel =
          typeof p.ownerLabel === "string" && p.ownerLabel.trim().length > 0;
        const hasApprovalLabel =
          typeof p.approval?.ownerLabel === "string" && p.approval.ownerLabel.trim().length > 0;
        const nextLabel =
          p.ownerLabel === null || p.ownerLabel === ""
            ? undefined
            : hasExplicitLabel
              ? p.ownerLabel!.trim()
              : p.approval
                ? hasApprovalLabel
                  ? p.approval.ownerLabel!.trim()
                  : undefined
                : undefined;
        if (p.approvalId) {
          updates.pendingApprovals = s.pendingApprovals.map((item) => {
            if (item.approvalId !== p.approvalId) return item;
            const ownerChanged =
              (resolvedHost !== undefined && resolvedHost !== item.ownerHost) ||
              (resolvedParent !== undefined && resolvedParent !== item.parentSessionId);
            const nextItem: PendingConfirmWorkflow = {
              ...item,
              ...(resolvedHost ? { ownerHost: resolvedHost } : {}),
              ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
            };
            if (nextLabel !== undefined) {
              nextItem.ownerLabel = nextLabel;
            } else if (p.ownerLabel === null || p.ownerLabel === "" || p.approval || ownerChanged) {
              delete nextItem.ownerLabel;
            }
            return nextItem;
          });
        }
      } else if (envelope.type === "workflow.owner_changed") {
        const p = envelope.payload as {
          runId?: string;
          owner?: WorkflowOwnerView;
          toOwner?: WorkflowOwnerView;
          ownerHost?: OwnerHostKind;
          ownerSessionId?: string;
          ownerLabel?: string;
          ownerVersion?: number;
        };
        const nextOwner: WorkflowOwnerView | undefined =
          p.owner ??
          p.toOwner ??
          (p.ownerHost
            ? {
                host: p.ownerHost,
                ...(p.ownerSessionId ? { sessionId: p.ownerSessionId } : {}),
                ...(p.ownerLabel ? { label: p.ownerLabel } : {}),
                ownerVersion: p.ownerVersion ?? 1,
                bridgeStatus: p.ownerHost === "plexus" ? "local" : "online",
              }
            : undefined);
        if (p.runId && nextOwner && !s.deletedRunIds[p.runId]) {
          const prevMeta = s.workflowMeta[p.runId];
          const prevWake = prevMeta?.lastWakeupStatus;
          const nextWake =
            prevWake &&
            (prevWake.state === "target_missing" ||
              prevWake.state === "offline" ||
              prevWake.state === "dead_letter")
              ? undefined
              : prevWake;
          updates.workflowMeta = {
            ...s.workflowMeta,
            [p.runId]: {
              ...prevMeta,
              owner: nextOwner,
              lastWakeupStatus: nextWake,
            },
          };
        }
      } else if (
        envelope.type === "wakeup.delivered" ||
        envelope.type === "wakeup.retrying" ||
        envelope.type === "wakeup.owner_unresolved" ||
        envelope.type === "wakeup.target_missing" ||
        envelope.type === "wakeup.dead_letter"
      ) {
        const p = envelope.payload as {
          runId?: string;
          wakeId?: string;
          attempts?: number;
          error?: string;
          reason?: string;
        };
        const targetRunId =
          p.runId ||
          (envelope.scope.startsWith("run:") ? envelope.scope.slice("run:".length) : undefined);
        if (targetRunId && !s.deletedRunIds[targetRunId]) {
          const stateMap: Record<string, WakeupStatusSummary["state"]> = {
            "wakeup.delivered": "delivered",
            "wakeup.retrying": "retrying",
            "wakeup.owner_unresolved": "offline",
            "wakeup.target_missing": "target_missing",
            "wakeup.dead_letter": "dead_letter",
          };
          const prevMeta = s.workflowMeta[targetRunId];
          const errorDetail = p.error ?? p.reason;
          updates.workflowMeta = {
            ...s.workflowMeta,
            [targetRunId]: {
              ...prevMeta,
              lastWakeupStatus: {
                state: stateMap[envelope.type] ?? "idle",
                ...(p.wakeId ? { lastWakeId: p.wakeId } : {}),
                updatedAt: envelope.createdAt,
                ...(typeof p.attempts === "number" ? { attempts: p.attempts } : {}),
                ...(errorDetail ? { lastError: errorDetail } : {}),
              },
            },
          };
        }
      } else if (envelope.type === "workflow.deleted") {
        const p = envelope.payload as { runId?: string };
        if (p.runId) {
          Object.assign(updates, stripDeletedWorkflowRun(s, p.runId));
        }
      } else if (envelope.type === "workflow.graph") {
        const g = envelope.payload as {
          runId?: string;
          graph?: CreateWorkflowCausalityGraph;
        };
        if (g.runId && g.graph && !s.deletedRunIds[g.runId]) {
          updates.workflowGraphs = { ...s.workflowGraphs, [g.runId]: g.graph };
        }
      } else if (envelope.type === "workflow.settings_updated") {
        const p = envelope.payload as {
          runId?: string;
          maxConcurrency?: number;
          subagentModel?: string | null;
          projection?: PlexusUiState["workflowRuns"]["runs"][number];
        };
        if (p.runId && !s.deletedRunIds[p.runId]) {
          if (typeof p.maxConcurrency === "number" || p.subagentModel !== undefined) {
            updates.workflowMeta = {
              ...s.workflowMeta,
              [p.runId]: {
                ...s.workflowMeta[p.runId],
                ...(typeof p.maxConcurrency === "number" ? { maxConcurrency: p.maxConcurrency } : {}),
                ...(p.subagentModel !== undefined ? { subagentModel: p.subagentModel } : {}),
              },
            };
          }
          if (p.projection) {
            const exists = s.workflowRuns.runs.some((x) => x.runId === p.runId);
            const runs = exists
              ? s.workflowRuns.runs.map((x) => (x.runId === p.runId ? p.projection! : x))
              : [p.projection, ...s.workflowRuns.runs];
            updates.workflowRuns = { revision: s.workflowRuns.revision + 1, runs };
          }
        }
      } else if (envelope.type === "workflow.progress") {
        const p = envelope.payload as {
          runId?: string;
          envelope?: WorkflowRunProgressEnvelope;
        };
        const targetRunId = p.envelope?.runId ?? p.runId;
        if (p.envelope && (!targetRunId || !s.deletedRunIds[targetRunId])) {
          const reduced = reduceWorkflowRunsState(s.workflowRuns, p.envelope);
          if (reduced) updates.workflowRuns = reduced;
        }
      } else if (envelope.type === "workflow.actor_model_switched") {
        const p = envelope.payload as {
          runId?: string;
          projection?: PlexusUiState["workflowRuns"]["runs"][number];
        };
        if (p.runId && p.projection && !s.deletedRunIds[p.runId]) {
          const exists = s.workflowRuns.runs.some((r) => r.runId === p.runId);
          updates.workflowRuns = {
            revision: s.workflowRuns.revision + 1,
            runs: exists
              ? s.workflowRuns.runs.map((r) => (r.runId === p.runId ? p.projection! : r))
              : [p.projection, ...s.workflowRuns.runs],
          };
        }
      } else if (envelope.type === "workflow.metadata_updated") {
        const p = envelope.payload as {
          runId?: string;
          meta?: WorkflowMetaItem & { title?: string | null };
        };
        if (p.runId && p.meta && !s.deletedRunIds[p.runId]) {
          const { title: rawTitle, ...restMeta } = p.meta;
          const hasExplicitName =
            p.meta.name !== undefined || rawTitle !== undefined;
          const normalizedName = (p.meta.name ?? rawTitle ?? undefined)?.trim() || undefined;
          updates.workflowMeta = {
            ...s.workflowMeta,
            [p.runId]: {
              ...s.workflowMeta[p.runId],
              ...restMeta,
              ...(hasExplicitName ? { name: normalizedName } : {}),
            },
          };
        }
      } else if (envelope.type === "workflow.notification") {
        const p = envelope.payload as {
          kind?: string;
          runId?: string;
          name?: string;
          runName?: string;
          cwd?: string;
          maxConcurrency?: number;
          subagentModel?: string;
          scriptText?: string;
          createdAt?: number;
          updatedAt?: number;
          meta?: WorkflowMetaItem & { title?: string };
        };
        if (p.runId && !s.deletedRunIds[p.runId] && p.kind === "started") {
          const existing = s.workflowMeta[p.runId];
          const resolvedName =
            p.name?.trim() ||
            p.runName?.trim() ||
            p.meta?.name?.trim() ||
            p.meta?.title?.trim() ||
            existing?.name;
          const nextMeta: WorkflowMetaItem = {
            ...existing,
            ...(p.meta?.groupName !== undefined ? { groupName: p.meta.groupName } : {}),
            ...(typeof p.meta?.sortOrder === "number" ? { sortOrder: p.meta.sortOrder } : {}),
            ...(p.cwd ?? p.meta?.cwd ? { cwd: p.cwd ?? p.meta?.cwd } : {}),
            ...(typeof (p.maxConcurrency ?? p.meta?.maxConcurrency) === "number"
              ? { maxConcurrency: p.maxConcurrency ?? p.meta?.maxConcurrency }
              : {}),
            ...(p.subagentModel !== undefined || p.meta?.subagentModel !== undefined
              ? { subagentModel: p.subagentModel ?? p.meta?.subagentModel }
              : {}),
            ...(p.scriptText ? { scriptText: p.scriptText } : {}),
            ...(typeof (p.createdAt ?? p.meta?.createdAt) === "number"
              ? { createdAt: p.createdAt ?? p.meta?.createdAt }
              : {}),
            ...(typeof (p.updatedAt ?? p.meta?.updatedAt) === "number"
              ? { updatedAt: p.updatedAt ?? p.meta?.updatedAt }
              : {}),
            ...(resolvedName ? { name: resolvedName } : {}),
          };
          updates.workflowMeta = {
            ...s.workflowMeta,
            [p.runId]: nextMeta,
          };
        } else if (
          p.runId &&
          !s.deletedRunIds[p.runId] &&
          typeof p.runName === "string" &&
          p.runName.trim() &&
          !s.workflowMeta[p.runId]?.name
        ) {
          updates.workflowMeta = {
            ...s.workflowMeta,
            [p.runId]: { ...s.workflowMeta[p.runId], name: p.runName.trim() },
          };
        }
      } else if (
        envelope.type.startsWith("workflow.") &&
        envelope.type !== "workflow.hole_decision"
      ) {
        // Only backfill missing display name from auxiliary workflow.* notifications.
        // Never feed global bus sequence numbers into `reduceWorkflowRunsState`; `workflow.progress`
        // is the single journal-sequenced source of truth for WorkflowRunsState projections.
        const raw = envelope.payload as {
          runId?: string;
          runName?: string;
        };
        if (
          raw.runId &&
          !s.deletedRunIds[raw.runId] &&
          typeof raw.runName === "string" &&
          raw.runName.trim() &&
          !s.workflowMeta[raw.runId]?.name
        ) {
          updates.workflowMeta = {
            ...s.workflowMeta,
            [raw.runId]: { ...s.workflowMeta[raw.runId], name: raw.runName.trim() },
          };
        }
      }

      if (envelope.type === "session.transcript") {
        const p = envelope.payload as {
          sessionId?: string;
          entry?: SessionTranscriptEntry;
        };
        if (p.sessionId && p.entry && !s.deletedSessionIds[p.sessionId]) {
          const list = s.sessionTranscripts[p.sessionId] ?? [];
          const existingIdx = list.findIndex(
            (item) => item.id === p.entry!.id || item.seq === p.entry!.seq,
          );
          const nextList =
            existingIdx >= 0
              ? list.map((item, idx) => (idx === existingIdx ? p.entry! : item))
              : [...list, p.entry].sort((a, b) => a.seq - b.seq);
          updates.sessionTranscripts = {
            ...s.sessionTranscripts,
            [p.sessionId]: nextList,
          };
        }
      }

      if (envelope.type === "session.transcript_pruned") {
        const p = envelope.payload as {
          sessionId?: string;
          removedSeqs?: number[];
          updatedEntry?: SessionTranscriptEntry;
        };
        if (p.sessionId && !s.deletedSessionIds[p.sessionId]) {
          const removedSet = new Set(Array.isArray(p.removedSeqs) ? p.removedSeqs : []);
          const list = s.sessionTranscripts[p.sessionId] ?? [];
          let nextList = list.filter((item) => !removedSet.has(item.seq));
          if (p.updatedEntry) {
            const idx = nextList.findIndex(
              (item) => item.id === p.updatedEntry!.id || item.seq === p.updatedEntry!.seq,
            );
            nextList =
              idx >= 0
                ? nextList.map((item, i) => (i === idx ? p.updatedEntry! : item))
                : [...nextList, p.updatedEntry].sort((a, b) => a.seq - b.seq);
          }
          updates.sessionTranscripts = {
            ...s.sessionTranscripts,
            [p.sessionId]: nextList,
          };
        }
      }

      if (envelope.type === "session.token" || envelope.type === "session.reasoning") {
        const p = envelope.payload as { sessionId?: string; delta?: string };
        if (p.sessionId && typeof p.delta === "string" && !s.deletedSessionIds[p.sessionId]) {
          const prevText = s.sessionStreams[p.sessionId] ?? "";
          updates.sessionStreams = {
            ...s.sessionStreams,
            [p.sessionId]: `${prevText}${p.delta}`,
          };
        }
      }

      if (envelope.type === "session.updated") {
        const p = envelope.payload as { session?: SessionRecord };
        if (p.session && !s.deletedSessionIds[p.session.sessionId]) {
          const idx = s.sessions.findIndex((x) => x.sessionId === p.session!.sessionId);
          updates.sessions =
            idx >= 0
              ? s.sessions.map((x, i) => (i === idx ? p.session! : x))
              : [p.session, ...s.sessions];
        }
      }

      if (envelope.type === "session.deleted") {
        const p = envelope.payload as { sessionId?: string };
        if (p.sessionId) {
          const nextStreams = { ...s.sessionStreams };
          delete nextStreams[p.sessionId];
          const nextTranscripts = { ...s.sessionTranscripts };
          delete nextTranscripts[p.sessionId];
          updates.deletedSessionIds = { ...s.deletedSessionIds, [p.sessionId]: true };
          updates.sessions = s.sessions.filter((item) => item.sessionId !== p.sessionId);
          updates.sessionStreams = nextStreams;
          updates.sessionTranscripts = nextTranscripts;
        }
      }

      if (envelope.type.startsWith("kanban.")) {
        const p = envelope.payload as {
          board?: KanbanBoard;
          card?: KanbanCard;
          lease?: CardLease;
          cardId?: string;
          boardId?: string;
        };
        if (envelope.type === "kanban.board_deleted" && p.boardId) {
          Object.assign(updates, stripDeletedKanbanBoard(s, p.boardId));
        } else {
          if (p.board && !s.deletedBoardIds[p.board.id]) {
            const idx = s.kanbanBoards.findIndex((b) => b.id === p.board!.id);
            updates.kanbanBoards =
              idx >= 0
                ? s.kanbanBoards.map((b, i) => (i === idx ? p.board! : b))
                : [p.board, ...s.kanbanBoards];
          }
          if (p.card && !s.deletedBoardIds[p.card.boardId]) {
            const existing = s.kanbanCards[p.card.boardId] ?? [];
            const nextCards = [...existing.filter((c) => c.id !== p.card!.id), p.card];
            updates.kanbanCards = { ...s.kanbanCards, [p.card.boardId]: nextCards };
          }
          if (p.lease) {
            updates.kanbanLeases = { ...s.kanbanLeases, [p.lease.cardId]: p.lease };
          } else if (envelope.type === "kanban.lease_expired" && p.cardId) {
            const nextLeases = { ...s.kanbanLeases };
            delete nextLeases[p.cardId];
            updates.kanbanLeases = nextLeases;
          }
        }
      }

      if (envelope.type.startsWith("team.")) {
        const p = envelope.payload as { teamRunId?: string; teamRun?: TeamRun };
        if (envelope.type === "team.run_deleted" && p.teamRunId) {
          Object.assign(updates, stripDeletedTeamRun(s, p.teamRunId));
        } else if (p.teamRun && !s.deletedTeamIds[p.teamRun.id]) {
          const idx = s.teamRuns.findIndex((r) => r.id === p.teamRun!.id);
          updates.teamRuns =
            idx >= 0
              ? s.teamRuns.map((r, i) => (i === idx ? p.teamRun! : r))
              : [p.teamRun, ...s.teamRuns];
        }
      }

      if (envelope.type.startsWith("group.")) {
        const p = envelope.payload as {
          groupId?: string;
          group?: GroupRoom;
          member?: GroupMember;
          deletedBoardId?: string;
          removedMirrorSessionIds?: string[];
          message?: GroupMessage;
          alias?: string;
          oldAlias?: string;
          memberInstanceId?: string;
          mirrorSessionId?: string;
          oldMirrorSessionId?: string;
          state?: GroupMemberState;
          updatedAt?: number;
          channel?: string;
          kind?: string;
          data?: Record<string, unknown>;
        };
        if (envelope.type === "group.deleted" && p.groupId) {
          Object.assign(
            updates,
            stripDeletedGroup(s, p.groupId, {
              deletedBoardId: p.deletedBoardId,
              removedMirrorSessionIds: p.removedMirrorSessionIds,
            }),
          );
        } else if (p.groupId && s.deletedGroupIds[p.groupId]) {
          // Ignore stale events for a tombstoned group.
        } else if (
          (envelope.type === "group.created" ||
            envelope.type === "group.updated" ||
            envelope.type === "group.member_joined" ||
            envelope.type === "group.member_renamed" ||
            envelope.type === "group.member_removed") &&
          p.group
        ) {
          const idx = s.groups.findIndex((g) => g.id === p.group!.id);
          updates.groups =
            idx >= 0
              ? s.groups.map((g, i) => (i === idx ? p.group! : g))
              : [p.group, ...s.groups];
          let nextStreamsForGroup = s.groupStreams[p.group.id];
          if (envelope.type === "group.member_removed" && p.groupId) {
            const liveStream = p.alias ? nextStreamsForGroup?.[p.alias] : undefined;
            const aliasReusedByNewMember = Boolean(
              p.alias &&
                p.group?.members.some(
                  (m) =>
                    m.alias === p.alias &&
                    (!p.memberInstanceId || m.memberInstanceId !== p.memberInstanceId),
                ),
            );
            const matchesRemovedInstance =
              !p.memberInstanceId ||
              (liveStream?.memberInstanceId
                ? liveStream.memberInstanceId === p.memberInstanceId
                : !aliasReusedByNewMember);
            if (p.alias && liveStream && matchesRemovedInstance) {
              const nextGroupStream = { ...nextStreamsForGroup };
              delete nextGroupStream[p.alias];
              nextStreamsForGroup = nextGroupStream;
            }
            if (p.mirrorSessionId) {
              updates.deletedSessionIds = {
                ...s.deletedSessionIds,
                [p.mirrorSessionId]: true,
              };
              updates.sessions = s.sessions.filter((sess) => sess.sessionId !== p.mirrorSessionId);
            }
          } else if (
            envelope.type === "group.member_renamed" &&
            p.groupId &&
            p.oldAlias &&
            p.alias &&
            p.oldAlias !== p.alias
          ) {
            if (nextStreamsForGroup && nextStreamsForGroup[p.oldAlias]) {
              const nextGroupStream = { ...nextStreamsForGroup };
              const carried = nextGroupStream[p.oldAlias]!;
              delete nextGroupStream[p.oldAlias];
              nextGroupStream[p.alias] = { ...carried, alias: p.alias };
              nextStreamsForGroup = nextGroupStream;
            }
            if (p.oldMirrorSessionId && p.mirrorSessionId) {
              updates.sessions = s.sessions.map((sess) =>
                sess.sessionId === p.oldMirrorSessionId
                  ? { ...sess, sessionId: p.mirrorSessionId!, role: p.alias }
                  : sess,
              );
            }
          }
          const reconciled = reconcileGroupStreamsForGroup(
            nextStreamsForGroup,
            p.group,
            envelope.type === "group.member_joined" ? p.member : undefined,
          );
          if (reconciled !== undefined && reconciled !== s.groupStreams[p.group.id]) {
            updates.groupStreams = { ...s.groupStreams, [p.group.id]: reconciled };
          }
        } else if (envelope.type === "group.member_state" && p.groupId && p.alias && p.state) {
          updates.groups = s.groups.map((g) => {
            if (g.id !== p.groupId) return g;
            return {
              ...g,
              members: g.members.map((m) =>
                (p.memberInstanceId
                  ? m.memberInstanceId === p.memberInstanceId
                  : m.alias === p.alias)
                  ? { ...m, state: p.state!, updatedAt: p.updatedAt ?? envelope.createdAt }
                  : m,
              ),
            };
          });
          const liveStream = s.groupStreams[p.groupId]?.[p.alias];
          const matchesStreamInstance =
            !p.memberInstanceId ||
            !liveStream?.memberInstanceId ||
            liveStream.memberInstanceId === p.memberInstanceId;
          if (p.state !== "working" && liveStream && matchesStreamInstance) {
            const nextGroupStream = { ...s.groupStreams[p.groupId] };
            delete nextGroupStream[p.alias];
            updates.groupStreams = { ...s.groupStreams, [p.groupId]: nextGroupStream };
          }
        } else if (envelope.type === "group.message" && p.groupId && p.message) {
          const existing = s.groupMessages[p.groupId] ?? [];
          const idx = existing.findIndex(
            (m) => m.id === p.message!.id || m.seq === p.message!.seq,
          );
          const nextList =
            idx >= 0
              ? existing.map((m, i) => (i === idx ? p.message! : m))
              : [...existing, p.message].sort((a, b) => a.seq - b.seq);
          updates.groupMessages = {
            ...s.groupMessages,
            [p.groupId]: nextList,
          };
          if (p.message.fromKind === "member" && s.groupStreams[p.groupId]?.[p.message.fromAlias]) {
            const nextGroupStream = { ...s.groupStreams[p.groupId] };
            delete nextGroupStream[p.message.fromAlias];
            updates.groupStreams = { ...s.groupStreams, [p.groupId]: nextGroupStream };
          }
        } else if (envelope.type === "group.member_stream" && p.groupId && p.alias && p.kind) {
          const prevMap = s.groupStreams[p.groupId] ?? {};
          const existingStream = prevMap[p.alias];
          const isSameInstance =
            !existingStream ||
            !p.memberInstanceId ||
            !existingStream.memberInstanceId ||
            existingStream.memberInstanceId === p.memberInstanceId;
          const prev: GroupMemberLiveStream =
            existingStream && isSameInstance
              ? existingStream
              : {
                  alias: p.alias,
                  ...(p.memberInstanceId ? { memberInstanceId: p.memberInstanceId } : {}),
                  channel: p.channel ?? "main",
                  text: "",
                  reasoning: "",
                  tools: [],
                  updatedAt: envelope.createdAt,
                };
          const data = p.data ?? {};
          let nextStream: GroupMemberLiveStream = {
            ...prev,
            ...(p.memberInstanceId ? { memberInstanceId: p.memberInstanceId } : {}),
            channel: p.channel ?? prev.channel,
            updatedAt: envelope.createdAt,
          };
          if (p.kind === "token" && typeof data.delta === "string") {
            nextStream = { ...nextStream, text: `${prev.text}${data.delta}` };
          } else if (p.kind === "reasoning" && typeof data.delta === "string") {
            nextStream = { ...nextStream, reasoning: `${prev.reasoning}${data.delta}` };
          } else if (p.kind === "tool_start") {
            const toolId = String(data.toolCallId ?? data.id ?? `tool_${prev.tools.length}`);
            const toolName = String(data.toolName ?? data.name ?? "tool");
            const title = typeof data.title === "string" ? data.title : undefined;
            const toolKind = typeof data.toolKind === "string" ? data.toolKind : undefined;
            const target = typeof data.target === "string" ? data.target : undefined;
            const filtered = prev.tools.filter((t) => t.id !== toolId);
            nextStream = {
              ...nextStream,
              tools: [
                ...filtered,
                {
                  id: toolId,
                  callId: toolId,
                  toolName,
                  ...(title ? { title } : {}),
                  ...(toolKind ? { toolKind } : {}),
                  ...(target ? { target } : {}),
                  ...(data.arguments !== undefined ? { arguments: data.arguments } : {}),
                  status: "running",
                },
              ],
            };
          } else if (p.kind === "tool_end") {
            const toolId = String(data.toolCallId ?? data.id ?? "");
            const isError =
              data.ok === false || data.isError === true || typeof data.error === "string";
            const output = typeof data.output === "string" ? data.output : undefined;
            const error = typeof data.error === "string" ? data.error : undefined;
            const durationMs =
              typeof data.durationMs === "number" && Number.isFinite(data.durationMs)
                ? Math.round(data.durationMs)
                : undefined;
            nextStream = {
              ...nextStream,
              tools: prev.tools.map((t) =>
                t.id === toolId
                  ? {
                      ...t,
                      status: isError ? "failed" : "completed",
                      ...(output !== undefined ? { output } : {}),
                      ...(error !== undefined ? { error } : {}),
                      ...(durationMs !== undefined ? { durationMs } : {}),
                    }
                  : t,
              ),
            };
          }
          updates.groupStreams = {
            ...s.groupStreams,
            [p.groupId]: {
              ...prevMap,
              [p.alias]: nextStream,
            },
          };
        }
      }

      if (envelope.type === "escalation.raised") {
        const p = envelope.payload as Omit<EscalationItem, "status">;
        const nextItem: EscalationItem = {
          qid: p.qid,
          scope: envelope.scope,
          actorId: p.actorId,
          actorName: p.actorName,
          question: p.question,
          context: p.context,
          status: "pending",
          askedAt: p.askedAt,
        };
        updates.escalations = [
          ...s.escalations.filter((e) => e.qid !== nextItem.qid),
          nextItem,
        ];
      }

      if (envelope.type === "escalation.resolved") {
        const p = envelope.payload as {
          qid: string;
          answer: string;
          answeredAt?: number;
          cancelled?: boolean;
        };
        updates.escalations = s.escalations.map((e) =>
          e.qid === p.qid ? { ...e, status: "resolved", answer: p.answer } : e,
        );
        const mirroredIdx = s.interactions.findIndex(
          (item) =>
            item.interactionId === p.qid &&
            (item.status === "pending" || item.status === "escalated"),
        );
        if (mirroredIdx >= 0) {
          const prevItem = s.interactions[mirroredIdx]!;
          const resolvedAt =
            typeof p.answeredAt === "number" && Number.isFinite(p.answeredAt)
              ? p.answeredAt
              : envelope.createdAt;
          const nextStatus = p.cancelled ? "cancelled" : "answered";
          const nextItem: InteractionRequest = {
            ...prevItem,
            status: nextStatus,
            decision: p.cancelled
              ? { outcome: "cancelled", ...(p.answer ? { reason: p.answer } : {}) }
              : { outcome: "answered", ...(p.answer ? { text: p.answer } : {}) },
            updatedAt: Math.max(prevItem.updatedAt, resolvedAt),
            resolvedAt,
          };
          updates.interactions = s.interactions.map((x, i) => (i === mirroredIdx ? nextItem : x));
          updates.interactionLiveSeqById = {
            ...(updates.interactionLiveSeqById ?? s.interactionLiveSeqById),
            [p.qid]: Math.max(s.interactionLiveSeqById[p.qid] ?? 0, envelope.sequence),
          };
        }
        const baseWf = updates.workflowRuns ?? s.workflowRuns;
        const scopedRunId = envelope.scope.startsWith("run:")
          ? envelope.scope.slice("run:".length)
          : undefined;
        let nextWf = baseWf;
        for (const run of baseWf.runs) {
          if (scopedRunId !== undefined && run.runId !== scopedRunId) continue;
          if (!run.pendingQuestions?.some((q) => q.qid === p.qid)) continue;
          const reduced = reduceWorkflowRunsState(nextWf, {
            runId: run.runId,
            sequence: run.lastEventSequence,
            eventType: "escalation-resolved",
            payload: { type: "escalation-resolved", qid: p.qid, answer: p.answer },
          });
          if (reduced) nextWf = reduced;
        }
        if (nextWf !== baseWf) {
          updates.workflowRuns = nextWf;
        }
      }

      if (
        envelope.type === "interaction.raised" ||
        envelope.type === "interaction.updated" ||
        envelope.type === "interaction.resolved"
      ) {
        const p = envelope.payload as { interaction?: InteractionRequest };
        if (p.interaction) {
          const item = p.interaction;
          const baseList = updates.interactions ?? s.interactions;
          const baseSeqMap = updates.interactionLiveSeqById ?? s.interactionLiveSeqById;
          const prevSeq = baseSeqMap[item.interactionId] ?? 0;
          const idx = baseList.findIndex((x) => x.interactionId === item.interactionId);
          const existing = idx >= 0 ? baseList[idx] : undefined;
          const existingTerminal = existing ? isTerminalInteractionStatus(existing.status) : false;
          const incomingTerminal = isTerminalInteractionStatus(item.status);
          // Terminal transitions always dominate non-terminal entries; stale non-terminal
          // replays can never revive an already-resolved interaction.
          const shouldApply =
            !existing ||
            (incomingTerminal && !existingTerminal) ||
            (!existingTerminal &&
              (envelope.sequence >= prevSeq || item.updatedAt >= existing.updatedAt)) ||
            (existingTerminal &&
              incomingTerminal &&
              (envelope.sequence >= prevSeq || item.updatedAt >= existing.updatedAt));
          if (shouldApply) {
            updates.interactions =
              idx === -1
                ? [item, ...baseList]
                : baseList.map((x, i) => (i === idx ? item : x));
            updates.interactionLiveSeqById = {
              ...baseSeqMap,
              [item.interactionId]: Math.max(prevSeq, envelope.sequence),
            };
          }
        }
      }

      if (envelope.type.startsWith("message.")) {
        const p = envelope.payload as {
          messageId?: string;
          kind?: AgentMessage["kind"];
          fromSessionId?: string;
          fromName?: string;
          toSessionId?: string;
          mentions?: string[];
          qid?: string;
          body?: string;
        };
        if (p.messageId && typeof p.body === "string") {
          const msg: AgentMessage = {
            id: p.messageId,
            scope: envelope.scope,
            sequence: envelope.sequence,
            kind: p.kind ?? "peer_send",
            fromSessionId: p.fromSessionId ?? "unknown",
            fromName: p.fromName,
            toSessionId: p.toSessionId,
            mentions: p.mentions,
            qid: p.qid,
            body: p.body,
            createdAt: envelope.createdAt,
          };
          updates.messages = [...s.messages.filter((m) => m.id !== msg.id), msg].slice(-200);
        }
      }

      return updates;
    });
  },

  connectStream: ({ baseUrl, token, scope }) => {
    const cleanUrl = baseUrl.replace(/\/+$/, "");
    set({ baseUrl: cleanUrl, token });

    const scopeQuery = scope ? `&scope=${encodeURIComponent(scope)}` : "";
    let es: EventSource | undefined;
    let ws: WebSocket | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectAttempt = 0;
    let closed = false;

    const clearTimer = () => {
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer !== undefined) return;
      const delayMs = Math.min(5_000, 1_200 * Math.pow(1.6, Math.min(reconnectAttempt, 4)));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (!closed) startTransport();
      }, delayMs);
    };

    const resolveAfterSeqQuery = (): string => {
      const state = get();
      if (state.hydratedSeq !== null) {
        return String(Math.max(state.lastSeq, state.hydratedSeq));
      }
      return state.lastSeq > 0 ? String(state.lastSeq) : "latest";
    };

    const connectSse = () => {
      if (closed || typeof EventSource === "undefined") {
        scheduleReconnect();
        return;
      }
      es?.close();
      const afterSeq = resolveAfterSeqQuery();
      const sseUrl = `${cleanUrl}/events?token=${encodeURIComponent(token)}&afterSeq=${afterSeq}${scopeQuery}&client=web-ui`;
      es = new EventSource(sseUrl);
      es.onopen = () => {
        reconnectAttempt = 0;
        set({ connected: true });
      };
      es.addEventListener("bus", (evt) => {
        const parsed = JSON.parse((evt as MessageEvent<string>).data) as BusEventEnvelope;
        get().applyBusEnvelope(parsed);
      });
      es.onerror = () => {
        set({ connected: false });
        es?.close();
        es = undefined;
        scheduleReconnect();
      };
    };

    const startTransport = () => {
      if (closed) return;
      ws?.close();
      ws = undefined;
      es?.close();
      es = undefined;
      if (typeof WebSocket !== "undefined") {
        const wsProto = cleanUrl.startsWith("https://") ? "wss://" : "ws://";
        const hostPart = cleanUrl.replace(/^https?:\/\//, "");
        const afterSeq = resolveAfterSeqQuery();
        const nextWs = new WebSocket(
          `${wsProto}${hostPart}/ws?token=${encodeURIComponent(token)}&afterSeq=${afterSeq}${scopeQuery}`,
        );
        ws = nextWs;
        let fellBack = false;
        nextWs.onopen = () => {
          if (closed || ws !== nextWs) return;
          reconnectAttempt = 0;
          set({ connected: true });
        };
        nextWs.onmessage = (evt) => {
          try {
            const parsed = JSON.parse(String(evt.data)) as { kind?: string; event?: BusEventEnvelope };
            if (parsed.kind === "bus_event" && parsed.event) {
              get().applyBusEnvelope(parsed.event);
            }
          } catch {
            // Ignore malformed frame cleanly.
          }
        };
        nextWs.onerror = () => {
          if (closed || ws !== nextWs || fellBack) return;
          fellBack = true;
          set({ connected: false });
          nextWs.close();
          connectSse();
        };
        nextWs.onclose = () => {
          if (closed || ws !== nextWs || fellBack) return;
          fellBack = true;
          set({ connected: false });
          connectSse();
        };
      } else {
        connectSse();
      }
    };

    startTransport();

    return () => {
      closed = true;
      clearTimer();
      set({ connected: false });
      ws?.close();
      es?.close();
    };
  },
}));
