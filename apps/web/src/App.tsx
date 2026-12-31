import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isInteractionActionableForHuman,
  type AdapterCapabilities,
  type AppearanceSettings,
  type BridgeRuntimeSettings,
  type GatewayTimeoutSettings,
  type HandoffPolicy,
  type HarnessProfile,
  type InteractionDecision,
  type InteractionRequest,
  type OwnerHostKind,
  type RebindWorkflowOwnerRequest,
  type RuntimeModelCatalogEntry,
  type SkillCatalogItem,
  type SubagentRoutingPolicy,
} from "@plexus/protocol";
import {
  WORKFLOW_RUNS_LIMITS,
  type WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Inbox,
  Kanban,
  MessagesSquare,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Terminal,
  Users,
  Workflow,
  X,
  Copy,
  Minus,
  Square,
} from "lucide-react";
import {
  CreateSessionModal,
  GlobalOverlayScrollbars,
  GroupView,
  KanbanBoardView,
  ModalShell,
  ModelSwitchModal,
  NativeSessionPickerModal,
  NeedsYouView,
  PlexusLogo,
  ProvidersView,
  ResizableSplitter,
  SessionInspectorView,
  SettingsView,
  TeamworkView,
  ViewportWidthResizeProvider,
  WorkflowConfirmModal,
  WorkflowRunSidePane,
  getMessages,
  type HostIntegrationStatusItem,
  persistLocale,
  usePlexusStore,
  type HostMcpImportPreview,
  type PendingConfirmWorkflow,
  type SavedWorkflowHubItem,
  type ViewportWidthResizeContextValue,
  type WorkflowMetaItem,
  type WorkflowRunSettingsUpdate,
} from "@plexus/ui";
import { PlexusApiError, createPlexusClient } from "./api/plexus-client.js";
import { SaveTemplateModal } from "./components/SaveTemplateModal.js";
import { WorkbenchSidebar, type WorkbenchTabId } from "./components/WorkbenchSidebar.js";
import { WorkflowWorkbenchView } from "./components/WorkflowWorkbenchView.js";
import {
  FALLBACK_WORKSPACE_WIDTH,
  computePaneBounds,
  resizeRightPaneWidth,
  resizeSidebarWidth,
} from "./components/pane-layout.js";
import { formatTokensCompact } from "./components/workflow-grouping.js";

export type WorkbenchTab = WorkbenchTabId;

export interface AppProps {
  initialBaseUrl?: string;
  initialToken?: string;
  initialTab?: WorkbenchTab;
}

interface LayoutState {
  sidebarOpen: boolean;
  rightPaneOpen: boolean;
  sidebarWidth: number;
  rightPaneWidth: number;
  rightPaneExpanded: boolean;
}

const DEFAULT_LAYOUT: LayoutState = {
  sidebarOpen: true,
  rightPaneOpen: true,
  sidebarWidth: 256,
  rightPaneWidth: 560,
  rightPaneExpanded: false,
};

const LAYOUT_STORAGE_KEY = "plexus.layout.v1";
const APPEARANCE_STORAGE_KEY = "plexus.appearance.v1";

const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: "slate",
  motion: "full",
  density: "comfortable",
};

function readInitialAppearance(): AppearanceSettings {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  try {
    const raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearanceSettings>;
    return {
      theme:
        parsed.theme === "slate" || parsed.theme === "obsidian" || parsed.theme === "light"
          ? parsed.theme
          : DEFAULT_APPEARANCE.theme,
      motion:
        parsed.motion === "full" || parsed.motion === "subtle" || parsed.motion === "reduced"
          ? parsed.motion
          : DEFAULT_APPEARANCE.motion,
      density:
        parsed.density === "comfortable" || parsed.density === "compact"
          ? parsed.density
          : DEFAULT_APPEARANCE.density,
    };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

function persistAppearance(next: AppearanceSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage frames.
  }
}

function readInitialLayout(): LayoutState {
  if (typeof window === "undefined") return DEFAULT_LAYOUT;
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return DEFAULT_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<LayoutState>;
    return {
      sidebarOpen: typeof parsed.sidebarOpen === "boolean" ? parsed.sidebarOpen : DEFAULT_LAYOUT.sidebarOpen,
      rightPaneOpen: typeof parsed.rightPaneOpen === "boolean" ? parsed.rightPaneOpen : DEFAULT_LAYOUT.rightPaneOpen,
      sidebarWidth:
        typeof parsed.sidebarWidth === "number" && Number.isFinite(parsed.sidebarWidth)
          ? Math.min(2400, Math.max(140, Math.round(parsed.sidebarWidth)))
          : DEFAULT_LAYOUT.sidebarWidth,
      rightPaneWidth:
        typeof parsed.rightPaneWidth === "number" && Number.isFinite(parsed.rightPaneWidth)
          ? Math.min(2400, Math.max(140, Math.round(parsed.rightPaneWidth)))
          : DEFAULT_LAYOUT.rightPaneWidth,
      rightPaneExpanded:
        typeof parsed.rightPaneExpanded === "boolean"
          ? parsed.rightPaneExpanded
          : DEFAULT_LAYOUT.rightPaneExpanded,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function persistLayout(next: LayoutState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage frames.
  }
}

function detectInitialConnection(): { baseUrl: string; token: string } {
  if (typeof window === "undefined") {
    return { baseUrl: "http://127.0.0.1:4242", token: "" };
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const paramUrl = params.get("url");
    const paramToken = params.get("token");
    if (getTauriInvoke() && !paramUrl && !paramToken) {
      // Desktop Tauri shell resolves the live loopback port & token via `ensure_daemon`.
      return { baseUrl: "", token: "" };
    }
    const storedToken = window.localStorage.getItem("plexus.token") ?? "";
    const rawOrigin = window.location.origin ?? "";
    const isTauriOrigin =
      !rawOrigin ||
      rawOrigin.startsWith("tauri://") ||
      /^https?:\/\/tauri\.localhost(?::\d+)?$/i.test(rawOrigin);
    const origin = !isTauriOrigin ? rawOrigin : "http://127.0.0.1:4242";
    return {
      baseUrl: paramUrl || origin,
      token: paramToken || storedToken,
    };
  } catch {
    return { baseUrl: "http://127.0.0.1:4242", token: "" };
  }
}

type TauriInvoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getTauriInvoke(): TauriInvoke | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __TAURI__?: { core?: { invoke?: TauriInvoke } } }).__TAURI__
    ?.core?.invoke;
}

function mapRawApproval(raw: Record<string, unknown>): PendingConfirmWorkflow | undefined {
  const scriptHash = typeof raw.scriptHash === "string" ? raw.scriptHash : "";
  const scriptText = typeof raw.scriptText === "string" ? raw.scriptText : "";
  if (!scriptHash || !scriptText) return undefined;
  return {
    approvalId: typeof raw.approvalId === "string" ? raw.approvalId : undefined,
    scriptHash,
    scriptText,
    name: typeof raw.name === "string" ? raw.name : undefined,
    cwd: typeof raw.cwd === "string" ? raw.cwd : ".",
    ownerHost: typeof raw.ownerHost === "string" ? (raw.ownerHost as OwnerHostKind) : undefined,
    ownerLabel: typeof raw.ownerLabel === "string" ? raw.ownerLabel : undefined,
    parentSessionId: typeof raw.parentSessionId === "string" ? raw.parentSessionId : undefined,
    graph: raw.graph as PendingConfirmWorkflow["graph"],
    phaseNames: Array.isArray(raw.phaseNames) ? raw.phaseNames.map(String) : [],
    modelBindings:
      raw.modelBindings && typeof raw.modelBindings === "object"
        ? (raw.modelBindings as Record<string, string>)
        : {},
    declaredArtifacts: Array.isArray(raw.declaredArtifacts)
      ? (raw.declaredArtifacts as Array<{ id: string; kind: string }>)
      : [],
    worldRunCommands: Array.isArray(raw.worldRunCommands) ? raw.worldRunCommands.map(String) : [],
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : undefined,
  };
}

export function TopbarRunningSessionsPill({
  count,
  label,
  title,
  onClick,
}: {
  count: number;
  label: string;
  title: string;
  onClick?: () => void;
}) {
  const active = count > 0;
  return (
    <button
      type="button"
      className="plexus-telemetry-pill plexus-topbar-sessions-pill"
      data-active={active ? "true" : "false"}
      data-testid="topbar-running-sessions-pill"
      title={title}
      onClick={onClick}
    >
      <span
        className="plexus-status-dot"
        data-status={active ? "running" : "idle"}
        data-running={active ? "true" : "false"}
        aria-hidden="true"
      />
      <span>{label}</span>
    </button>
  );
}

export function TopbarConnectionPill({
  connected,
  working,
  connectedLabel,
  connectingLabel,
  onReconnect,
}: {
  connected: boolean;
  working: boolean;
  connectedLabel: string;
  connectingLabel: string;
  onReconnect?: () => void;
}) {
  const clickable = !connected && Boolean(onReconnect);
  return (
    <span
      className="plexus-telemetry-pill plexus-connection-pill"
      data-connected={connected ? "true" : "false"}
      data-working={working ? "true" : "false"}
      data-testid="topbar-connection-pill"
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      style={clickable ? { cursor: "pointer" } : undefined}
      onClick={clickable ? onReconnect : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onReconnect?.();
              }
            }
          : undefined
      }
    >
      <span
        className="plexus-status-dot"
        data-connected={connected ? "true" : "false"}
        data-running={working || !connected ? "true" : "false"}
      />
      <span className={working ? "plexus-shimmer-text" : undefined}>
        {connected ? connectedLabel : connectingLabel}
      </span>
    </span>
  );
}

export function App({ initialBaseUrl, initialToken, initialTab = "workflow" }: AppProps) {
  const detected = useMemo(() => detectInitialConnection(), []);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl ?? detected.baseUrl);
  const [token, setToken] = useState(initialToken ?? detected.token);
  const [manualToken, setManualToken] = useState(initialToken ?? detected.token);

  const [navHistory, setNavHistory] = useState<{ stack: WorkbenchTab[]; index: number }>({
    stack: [initialTab],
    index: 0,
  });
  const activeTab = navHistory.stack[navHistory.index] ?? initialTab;

  const navigateTab = useCallback((nextTab: WorkbenchTab) => {
    setStatusNote(undefined);
    setNavHistory((prev) => {
      if (prev.stack[prev.index] === nextTab) return prev;
      const sliced = prev.stack.slice(0, prev.index + 1);
      sliced.push(nextTab);
      return { stack: sliced, index: sliced.length - 1 };
    });
  }, []);

  const canGoBack = navHistory.index > 0;
  const canGoForward = navHistory.index < navHistory.stack.length - 1;
  const goBack = () => setNavHistory((p) => (p.index > 0 ? { ...p, index: p.index - 1 } : p));
  const goForward = () =>
    setNavHistory((p) => (p.index < p.stack.length - 1 ? { ...p, index: p.index + 1 } : p));

  const [layout, setLayout] = useState<LayoutState>(() => readInitialLayout());
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState<number>(() =>
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : FALLBACK_WORKSPACE_WIDTH,
  );
  const updateLayout = useCallback((patch: Partial<LayoutState>) => {
    setLayout((prev) => {
      const next = { ...prev, ...patch };
      persistLayout(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const measure = () => {
      const elWidth = workspaceRef.current?.clientWidth ?? 0;
      const measured = elWidth > 0 ? elWidth : window.innerWidth;
      if (measured > 0) setWorkspaceWidth(measured);
    };
    measure();
    if (typeof ResizeObserver === "function" && workspaceRef.current) {
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width ?? 0;
        if (w > 0) setWorkspaceWidth(Math.round(w));
      });
      ro.observe(workspaceRef.current);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const paneBounds = useMemo(() => computePaneBounds(workspaceWidth), [workspaceWidth]);

  const activeRightWidth = Math.min(
    paneBounds.maxRight,
    Math.max(
      paneBounds.minRight,
      layout.rightPaneExpanded
        ? Math.max(layout.rightPaneWidth, paneBounds.expandedRight)
        : layout.rightPaneWidth,
    ),
  );
  const latestPaneParamsRef = useRef({
    activeRightWidth,
    sidebarWidth: layout.sidebarWidth,
    sidebarOpen: layout.sidebarOpen,
    workspaceWidth,
    defaultRight: paneBounds.defaultRight,
  });
  latestPaneParamsRef.current = {
    activeRightWidth,
    sidebarWidth: layout.sidebarWidth,
    sidebarOpen: layout.sidebarOpen,
    workspaceWidth,
    defaultRight: paneBounds.defaultRight,
  };
  const viewportWidthResize = useMemo<ViewportWidthResizeContextValue>(
    () => ({
      horizontalSign: -1,
      beginWidthResize: () => {
        const baseRight = latestPaneParamsRef.current.activeRightWidth;
        return (widthDeltaPx: number) => {
          const cur = latestPaneParamsRef.current;
          const resized = resizeRightPaneWidth(
            baseRight + widthDeltaPx,
            cur.sidebarWidth,
            cur.sidebarOpen,
            cur.workspaceWidth,
          );
          updateLayout({
            sidebarWidth: resized.sidebarWidth,
            rightPaneWidth: resized.rightPaneWidth,
            rightPaneExpanded: false,
          });
        };
      },
      resetWidth: () => {
        updateLayout({
          rightPaneWidth: latestPaneParamsRef.current.defaultRight,
          rightPaneExpanded: false,
        });
      },
    }),
    [updateLayout],
  );

  const [appearance, setAppearance] = useState<AppearanceSettings>(() => readInitialAppearance());
  const handleChangeAppearance = useCallback((next: AppearanceSettings) => {
    setAppearance(next);
    persistAppearance(next);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.theme = appearance.theme;
    document.documentElement.dataset.motion = appearance.motion;
    document.documentElement.dataset.density = appearance.density;
  }, [appearance]);

  const [selectedRunId, setSelectedRunId] = useState<string | undefined>();
  const [workspaceLanding, setWorkspaceLanding] = useState<
    { runId: string; phaseId?: string; openedAt: number } | undefined
  >();
  const [phaseLanding, setPhaseLanding] = useState<
    { runId: string; phaseId: string; openedAt: number } | undefined
  >();
  const [selectedBoardId, setSelectedBoardId] = useState<string | undefined>();
  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>();
  const [selectedTeamId, setSelectedTeamId] = useState<string | undefined>();
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>();
  const [sessionStatusFilter, setSessionStatusFilter] = useState<"all" | "running" | "idle">("all");
  const [createSessionModalOpen, setCreateSessionModalOpen] = useState(false);
  const [createEntityModal, setCreateEntityModal] = useState<"kanban" | "team" | null>(null);
  const [createEntityName, setCreateEntityName] = useState("");
  const [groupPickerModal, setGroupPickerModal] = useState<
    { mode: "create" } | { mode: "add"; groupId: string } | null
  >(null);
  const [adapters, setAdapters] = useState<AdapterCapabilities[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessProfile[]>([]);
  const [runtimeCatalog, setRuntimeCatalog] = useState<RuntimeModelCatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [gatewayBaseUrl, setGatewayBaseUrl] = useState<string>("");
  const [handoffPolicy, setHandoffPolicy] = useState<HandoffPolicy | undefined>();
  const [bridgeSettings, setBridgeSettings] = useState<BridgeRuntimeSettings | undefined>();
  const [gatewaySettings, setGatewaySettings] = useState<GatewayTimeoutSettings | undefined>();
  const [subagentRouting, setSubagentRouting] = useState<SubagentRoutingPolicy | undefined>();
  const [hostIntegrations, setHostIntegrations] = useState<HostIntegrationStatusItem[]>([]);
  const [mcpPreview, setMcpPreview] = useState<HostMcpImportPreview | undefined>();
  const [mcpLoading, setMcpLoading] = useState(false);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [quickBoardName, setQuickBoardName] = useState("");
  const [quickTeamTitle, setQuickTeamTitle] = useState("");
  const [quickScriptText, setQuickScriptText] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);
  const [selectedInboxKey, setSelectedInboxKey] = useState<string | undefined>();
  const [confirmDeleteSidebarRunId, setConfirmDeleteSidebarRunId] = useState<string | undefined>();
  const [busyRunActions, setBusyRunActions] = useState<Record<string, "pause" | "resume">>({});
  const [dismissedApprovalNoticeId, setDismissedApprovalNoticeId] = useState<string | undefined>();
  const [activeModalApprovalId, setActiveModalApprovalId] = useState<string | undefined>();
  const [statusNote, setStatusNoteState] = useState<
    { text: string; tone: "info" | "error" } | undefined
  >();
  const setStatusNote = useCallback((text: string | undefined, tone: "info" | "error" = "info") => {
    setStatusNoteState(text ? { text, tone } : undefined);
  }, []);
  const showErrorNote = useCallback(
    (err: unknown) => {
      const text = err instanceof Error ? err.message : String(err);
      setStatusNoteState({ text, tone: "error" });
    },
    [],
  );
  useEffect(() => {
    if (!statusNote) return;
    const durationMs = statusNote.tone === "error" ? 10_000 : 3_500;
    const timer = setTimeout(() => {
      setStatusNoteState((prev) => (prev === statusNote ? undefined : prev));
    }, durationMs);
    return () => clearTimeout(timer);
  }, [statusNote]);
  const [isMaximized, setIsMaximized] = useState(false);
  const [saveTemplateModal, setSaveTemplateModal] = useState<{
    runId?: string;
    initialName?: string;
    initialScriptText: string;
    defaultCwd?: string;
  } | null>(null);
  const [actorSwitchModal, setActorSwitchModal] = useState<{
    runId: string;
    siteId: string;
    ordinal: number;
    actorName?: string;
    currentModel?: string;
    isRunning: boolean;
  } | null>(null);

  const store = usePlexusStore();
  const msg = getMessages(store.locale);

  const baseUrlRef = useRef(baseUrl);
  baseUrlRef.current = baseUrl;
  const tokenRef = useRef(store.token ?? token);
  tokenRef.current = store.token ?? token;

  const client = useMemo(
    () =>
      createPlexusClient(
        () => baseUrlRef.current,
        () => tokenRef.current,
      ),
    [],
  );

  const handleLoadHostSessions = useCallback(
    (opts?: Parameters<typeof client.getHostSessions>[0]) => client.getHostSessions(opts),
    [client],
  );
  const handleLoadHostSessionPreview = useCallback(
    (hostKind: string, sessionId: string) => client.getHostSessionPreview(hostKind, sessionId),
    [client],
  );

  const hydrateAll = useCallback(async () => {
    const snap = await client.hydrateSnapshot();
    const currentStore = usePlexusStore.getState();
    currentStore.setHydratedSeq(snap.latestSequence);

    // Hydrate workflows from batched single round-trip
    const projectedRuns: WorkflowRunState[] = [];
    const detailsMap = snap.workflows.detailsByRunId ?? {};
    const summaryById = new Map((snap.workflows.summaries ?? []).map((s) => [s.runId, s]));

    for (const runRow of snap.workflows.runs.slice(0, WORKFLOW_RUNS_LIMITS.maxRuns)) {
      const detail = detailsMap[runRow.runId];
      const summary = summaryById.get(runRow.runId);
      if (detail?.projection) {
        projectedRuns.push(detail.projection);
      } else {
        projectedRuns.push({
          runId: runRow.runId,
          status:
            runRow.status === "queued"
              ? "pending"
              : runRow.status === "paused" || runRow.status === "waiting"
                ? "stopped"
                : (runRow.status as WorkflowRunState["status"]),
          usage: { spentTokens: runRow.spentTokens ?? 0, nodesUsed: 0 },
          actors: [],
          nodes: [],
          lastEventSequence: 0,
        });
      }
      if (detail?.graph) {
        currentStore.setWorkflowGraph(runRow.runId, detail.graph);
      }
      const metaPatch: Partial<WorkflowMetaItem> = {
        name: summary?.title ?? detail?.meta?.title ?? detail?.run.name ?? runRow.name,
        scriptText: detail?.run.scriptText ?? runRow.scriptText,
        cwd: summary?.cwd ?? detail?.run.cwd ?? runRow.cwd,
        groupName: summary?.groupName ?? detail?.meta?.groupName ?? null,
        sortOrder: summary?.sortOrder ?? detail?.meta?.sortOrder ?? 0,
        maxConcurrency: summary?.maxConcurrency ?? detail?.meta?.maxConcurrency ?? detail?.run.maxConcurrency,
        subagentModel: summary?.subagentModel ?? detail?.meta?.subagentModel ?? detail?.run.subagentModel,
        createdAt: summary?.createdAt ?? detail?.run.createdAt ?? runRow.createdAt,
        updatedAt: summary?.updatedAt ?? detail?.run.updatedAt ?? runRow.updatedAt,
        spentTokens: summary?.spentTokens ?? detail?.run.spentTokens ?? runRow.spentTokens,
        nodesSettled: summary?.nodesSettled,
        nodesTotal: summary?.nodesTotal,
        actorsTotal: summary?.actorsTotal,
        ...(detail?.owner ? { owner: detail.owner } : {}),
        ...(detail?.lastWakeupStatus ? { lastWakeupStatus: detail.lastWakeupStatus } : {}),
      };
      currentStore.setWorkflowMeta(runRow.runId, metaPatch);
    }

    currentStore.setWorkflowRuns({
      revision: (currentStore.workflowRuns.revision ?? 0) + 1,
      runs: projectedRuns,
    });

    currentStore.setPendingApprovals(
      snap.approvals.approvals
        .map(mapRawApproval)
        .filter((x): x is PendingConfirmWorkflow => Boolean(x)),
    );
    currentStore.setSavedWorkflows(snap.hub.workflows ?? []);
    currentStore.setKanbanBoards(snap.boards.boards ?? []);
    if (snap.boards.boards[0]?.id) {
      const boardId = snap.boards.boards[0].id;
      setSelectedBoardId((prev) => prev ?? boardId);
      const boardRes = await client.getKanbanCards(boardId).catch(() => ({ cards: [] }));
      currentStore.setKanbanCards(boardId, boardRes.cards ?? []);
    }
    currentStore.setGroups(snap.groups.groups ?? []);
    if (snap.groups.groups[0]?.id) {
      setSelectedGroupId((prev) => prev ?? snap.groups.groups[0]!.id);
    }
    currentStore.setTeamRuns(snap.teamwork.runs ?? []);
    if (snap.teamwork.runs[0]?.id) {
      setSelectedTeamId((prev) => prev ?? snap.teamwork.runs[0]!.id);
    }
    currentStore.setSessions(snap.sessions.sessions ?? []);
    if (snap.sessions.sessions[0]?.sessionId) {
      setSelectedSessionId((prev) => prev ?? snap.sessions.sessions[0]!.sessionId);
    }
    currentStore.setProviders(snap.providers.providers ?? []);
    currentStore.setInteractions(
      snap.interactions.interactions ?? [],
      snap.interactions.latestSequence ?? snap.latestSequence,
    );
    setAdapters(snap.adapters.adapters ?? []);
    setHarnesses(snap.harnesses.harnesses ?? []);
    if (snap.harnesses.gatewayBaseUrl) setGatewayBaseUrl(snap.harnesses.gatewayBaseUrl);
    setHandoffPolicy(snap.handoff.handoff);
    setBridgeSettings(snap.bridgeSettings.bridge);
    setGatewaySettings(snap.gatewaySettings.gateway);
    setSubagentRouting(snap.subagentRouting.subagentRouting);
    setHostIntegrations(snap.hostIntegrations.hosts ?? []);
    setMcpPreview(snap.mcp);
    setSkills(snap.skills.skills ?? []);

    if (projectedRuns[0]?.runId) {
      setSelectedRunId((prev) => prev ?? projectedRuns[0]!.runId);
    }
  }, [client]);

  const refreshModelCatalog = useCallback(
    async (forceRefresh = false) => {
      setCatalogLoading(true);
      try {
        const res = await client.getModelCatalog(forceRefresh ? { refresh: true } : undefined);
        setRuntimeCatalog(res.runtimes ?? []);
      } catch {
        // Fallback synthesis from store.providers remains active when daemon catalog is unavailable.
      } finally {
        setCatalogLoading(false);
      }
    },
    [client],
  );

  const rediscoverDaemonInFlightRef = useRef<Promise<boolean> | null>(null);
  const rediscoverDaemon = useCallback(async (): Promise<boolean> => {
    const tauriInvoke = getTauriInvoke();
    if (!tauriInvoke || initialBaseUrl || initialToken) return false;
    if (rediscoverDaemonInFlightRef.current) {
      return rediscoverDaemonInFlightRef.current;
    }
    const task = tauriInvoke<{ url: string; token: string }>("ensure_daemon")
      .then((info) => {
        if (!info?.url || !info?.token) return false;
        const cleanUrl = info.url.replace(/\/+$/, "");
        const changed = cleanUrl !== baseUrlRef.current || info.token !== tokenRef.current;
        baseUrlRef.current = cleanUrl;
        tokenRef.current = info.token;
        setBaseUrl(cleanUrl);
        setToken(info.token);
        setManualToken(info.token);
        if (changed) {
          usePlexusStore.getState().setConnection(cleanUrl, info.token);
        }
        return true;
      })
      .catch(() => false)
      .finally(() => {
        rediscoverDaemonInFlightRef.current = null;
      });
    rediscoverDaemonInFlightRef.current = task;
    return task;
  }, [initialBaseUrl, initialToken]);

  const handleRefreshWorkspace = useCallback(async () => {
    if (!usePlexusStore.getState().connected && getTauriInvoke() && !initialBaseUrl && !initialToken) {
      await rediscoverDaemon();
    }
    try {
      await hydrateAll();
    } catch {
      const recovered = await rediscoverDaemon();
      if (recovered) {
        await hydrateAll().catch(() => {});
      }
    }
  }, [hydrateAll, initialBaseUrl, initialToken, rediscoverDaemon]);

  useEffect(() => {
    const tauriInvoke = getTauriInvoke();
    if (!tauriInvoke) return;
    let disposed = false;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const syncMaximized = () => {
      void tauriInvoke<boolean>("window_is_maximized")
        .then((m) => {
          if (!disposed) setIsMaximized(Boolean(m));
        })
        .catch(() => {});
    };
    syncMaximized();
    if (!initialBaseUrl && !initialToken) {
      void rediscoverDaemon();
    }
    const onResize = () => {
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncMaximized, 80);
    };
    window.addEventListener("resize", onResize);
    const tauriListen = (
      window as unknown as {
        __TAURI__?: {
          event?: {
            listen?: (
              event: string,
              handler: (evt: { payload?: unknown }) => void,
            ) => Promise<() => void>;
          };
        };
      }
    ).__TAURI__?.event?.listen;
    let unlisten: (() => void) | undefined;
    if (typeof tauriListen === "function") {
      void tauriListen("plexus:window-maximized", (evt) => {
        if (!disposed && typeof evt.payload === "boolean") {
          setIsMaximized(evt.payload);
        }
      })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      unlisten?.();
    };
  }, [initialBaseUrl, initialToken, rediscoverDaemon]);

  // Self-healing desktop daemon re-discovery when the daemon restarts on a new ephemeral port.
  useEffect(() => {
    if (!getTauriInvoke() || initialBaseUrl || initialToken || store.connected) return;
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleProbe = () => {
      if (cancelled) return;
      const delayMs = Math.min(4_000, 1_200 * Math.pow(1.5, Math.min(attempt, 3)));
      attempt += 1;
      timer = setTimeout(async () => {
        if (cancelled || usePlexusStore.getState().connected) return;
        const ok = await rediscoverDaemon();
        if (cancelled) return;
        if (ok && baseUrlRef.current && tokenRef.current) {
          void hydrateAll().catch(() => {});
        }
        if (!usePlexusStore.getState().connected) {
          scheduleProbe();
        }
      }, delayMs);
    };

    const onWake = () => {
      if (cancelled || usePlexusStore.getState().connected) return;
      void rediscoverDaemon().then((ok) => {
        if (ok && !cancelled) void hydrateAll().catch(() => {});
      });
    };

    scheduleProbe();
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
    };
  }, [store.connected, initialBaseUrl, initialToken, rediscoverDaemon, hydrateAll]);

  useEffect(() => {
    if (!baseUrl || !token) return;
    let cancelled = false;
    let disconnect: (() => void) | undefined;
    // Hydrate snapshots first (recording `/api/health.latestSequence`) before opening the live
    // bus stream so startup never replays thousands of historical bus events from sequence 0.
    void hydrateAll()
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          disconnect = usePlexusStore.getState().connectStream({ baseUrl, token });
        }
      });
    void refreshModelCatalog(false);
    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, [baseUrl, token, hydrateAll, refreshModelCatalog]);

  useEffect(() => {
    if (!token || !actorSwitchModal || runtimeCatalog.length > 0) return;
    void refreshModelCatalog(false);
  }, [token, actorSwitchModal, runtimeCatalog.length, refreshModelCatalog]);

  const lastInboxSyncRef = useRef<number>(0);
  const prevConnectedRef = useRef<boolean>(false);

  const reconcileInbox = useCallback(
    async (force = false) => {
      if (!token) return;
      const now = Date.now();
      if (!force && now - lastInboxSyncRef.current < 1_500) return;
      lastInboxSyncRef.current = now;
      const [intRes, apprRes] = await Promise.all([
        client.listInteractions().catch(() => null),
        client.listPendingApprovals().catch(() => null),
      ]);
      const st = usePlexusStore.getState();
      if (intRes) {
        st.setInteractions(intRes.interactions ?? [], intRes.latestSequence);
      }
      if (apprRes) {
        st.setPendingApprovals(
          (apprRes.approvals ?? [])
            .map(mapRawApproval)
            .filter((x): x is PendingConfirmWorkflow => Boolean(x)),
        );
      }
    },
    [client, token],
  );

  // Refresh inbox queue cleanly whenever the user navigates to Needs You
  useEffect(() => {
    if (activeTab !== "inbox" || !token) return;
    void reconcileInbox(true);
  }, [activeTab, token, reconcileInbox]);

  // Keep the Needs You badge authoritative across SSE reconnects and window wake/focus
  // so main-agent auto-resolutions never leave a stale phantom notification badge.
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = store.connected;
    if (!wasConnected && store.connected && token) {
      void reconcileInbox(true);
    }
  }, [store.connected, token, reconcileInbox]);

  useEffect(() => {
    if (!token) return;
    const onFocusOrVisible = () => {
      if (document.visibilityState === "hidden") return;
      void reconcileInbox(false);
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [token, reconcileInbox]);

  // Refresh template library whenever selected project scope changes
  useEffect(() => {
    if (!token) return;
    void client
      .listWorkflowHub(store.selectedProjectCwd ?? undefined)
      .then((res) => usePlexusStore.getState().setSavedWorkflows(res.workflows))
      .catch(() => {});
  }, [client, token, store.selectedProjectCwd]);

  // Auto-fetch workspace skills whenever the user enters Groups view
  const activeGroupCwd = useMemo(() => {
    if (!selectedGroupId) return store.groups[0]?.cwd;
    return store.groups.find((g) => g.id === selectedGroupId)?.cwd ?? store.groups[0]?.cwd;
  }, [selectedGroupId, store.groups]);

  useEffect(() => {
    if (activeTab !== "groups" || !token) return;
    let active = true;
    void client
      .listSkills(activeGroupCwd ?? store.selectedProjectCwd ?? undefined)
      .then((res) => {
        if (active) setSkills(res.skills);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeTab, activeGroupCwd, token, client, store.selectedProjectCwd]);

  // Auto-fetch session list, transcript & workspace skills whenever user inspects a session
  const effectiveSessionId = selectedSessionId ?? store.sessions[0]?.sessionId;
  useEffect(() => {
    if (activeTab !== "sessions" || !token) return;
    let active = true;
    void client
      .listSessions()
      .then((res) => {
        if (active) usePlexusStore.getState().setSessions(res.sessions ?? []);
      })
      .catch(() => {});
    if (!effectiveSessionId) {
      return () => {
        active = false;
      };
    }
    const targetSess = store.sessions.find((s) => s.sessionId === effectiveSessionId);
    void client
      .getSessionTranscript(effectiveSessionId)
      .then((res) => {
        if (active) usePlexusStore.getState().setSessionTranscript(effectiveSessionId, res.entries);
      })
      .catch(() => {});
    void client
      .listSkills(targetSess?.cwd ?? store.selectedProjectCwd ?? undefined)
      .then((res) => {
        if (active) setSkills(res.skills);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeTab, effectiveSessionId, token, client, store.selectedProjectCwd]);

  const availableModels = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rt of runtimeCatalog) {
      if (!rt.available) continue;
      for (const m of rt.models) {
        if (!seen.has(m.value)) {
          seen.add(m.value);
          out.push(m.value);
        }
      }
    }
    for (const p of store.providers) {
      const entries = p.models?.filter((m) => m.enabled !== false) ?? [];
      if (entries.length === 0 && p.defaultModel) {
        const key = `${p.id}/${p.defaultModel}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      } else {
        for (const m of entries) {
          const key = `${p.id}/${m.id}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push(key);
          }
        }
      }
    }
    return out;
  }, [runtimeCatalog, store.providers]);

  const workflowRuns = store.workflowRuns.runs;
  const activeRunId =
    selectedRunId && workflowRuns.some((r) => r.runId === selectedRunId)
      ? selectedRunId
      : workflowRuns[0]?.runId;
  const activeRun = activeRunId ? workflowRuns.find((r) => r.runId === activeRunId) : undefined;
  const activeGraph = activeRunId ? store.workflowGraphs[activeRunId] : undefined;
  const activeMeta = activeRunId ? store.workflowMeta[activeRunId] : undefined;

  const activeBoardId = selectedBoardId ?? store.kanbanBoards[0]?.id;
  const activeGroupId =
    selectedGroupId && store.groups.some((g) => g.id === selectedGroupId)
      ? selectedGroupId
      : store.groups[0]?.id;
  const activeGroup = activeGroupId
    ? store.groups.find((g) => g.id === activeGroupId)
    : undefined;
  const activeTeamId = selectedTeamId ?? store.teamRuns[0]?.id;

  useEffect(() => {
    if (activeTab !== "groups" || !token || !activeGroupId) return;
    let active = true;
    void client
      .getGroup(activeGroupId)
      .then((res) => {
        if (!active) return;
        const st = usePlexusStore.getState();
        st.upsertGroup(res.group);
        st.setGroupMessages(res.group.id, res.messages ?? []);
        return client.getKanbanCards(res.group.boardId).then((cardsRes) => {
          if (active) usePlexusStore.getState().setKanbanCards(res.group.boardId, cardsRes.cards ?? []);
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeTab, activeGroupId, token, client]);

  const workflowNamesById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const [runId, meta] of Object.entries(store.workflowMeta)) {
      if (meta?.name?.trim()) {
        map[runId] = meta.name.trim();
      }
    }
    return map;
  }, [store.workflowMeta]);

  const pendingInboxCount =
    store.interactions.filter((i) => isInteractionActionableForHuman(i)).length +
    store.pendingApprovals.length;

  const navItems: Array<{ id: WorkbenchTabId; label: string; icon: React.ReactNode }> = [
    { id: "workflow", label: msg.app.tabs.workflow, icon: <Workflow size={14} /> },
    { id: "inbox", label: msg.app.tabs.inbox, icon: <Inbox size={14} /> },
    { id: "kanban", label: msg.app.tabs.kanban, icon: <Kanban size={14} /> },
    { id: "groups", label: msg.app.tabs.groups, icon: <MessagesSquare size={14} /> },
    { id: "teamwork", label: msg.app.tabs.teamwork, icon: <Users size={14} /> },
    { id: "sessions", label: msg.app.tabs.sessions, icon: <Terminal size={14} /> },
    { id: "providers", label: msg.app.tabs.providers, icon: <Cpu size={14} /> },
  ];

  const handleRespondInteraction = useCallback(
    async (interactionId: string, decision: InteractionDecision) => {
      try {
        const res = await client.respondInteraction(interactionId, decision);
        if (res?.interaction) {
          usePlexusStore.getState().upsertInteraction(res.interaction);
        }
        await hydrateAll();
      } catch (err) {
        const alreadyResolved =
          err instanceof PlexusApiError &&
          (err.code === "already_resolved" || err.status === 409);
        const authoritative =
          err instanceof PlexusApiError &&
          err.data?.interaction &&
          typeof err.data.interaction === "object"
            ? (err.data.interaction as InteractionRequest)
            : undefined;
        if (authoritative) {
          usePlexusStore.getState().upsertInteraction(authoritative);
        }
        // Always reconcile authoritative queue from daemon so stale items never stick.
        void client
          .listInteractions()
          .then((res) => {
            usePlexusStore.getState().setInteractions(res.interactions ?? [], res.latestSequence);
          })
          .catch(() => {});
        if (
          alreadyResolved &&
          decision.outcome === "cancelled" &&
          authoritative?.status === "cancelled"
        ) {
          // User asked to cancel/dismiss an interaction that was already cancelled on the server.
          return;
        }
        showErrorNote(err);
      }
    },
    [client, hydrateAll, showErrorNote],
  );

  const handleStopRun = async (runId: string, source = "ui:workbench") => {
    setBusyRunActions((p) => ({ ...p, [runId]: "pause" }));
    try {
      await client.stopWorkflow(runId, { reason: "user", source });
    } catch (err) {
      showErrorNote(err);
    } finally {
      setBusyRunActions((p) => {
        const next = { ...p };
        delete next[runId];
        return next;
      });
    }
  };

  const handleResumeRun = async (runId: string) => {
    setBusyRunActions((p) => ({ ...p, [runId]: "resume" }));
    try {
      await client.resumeWorkflow(runId);
    } catch (err) {
      showErrorNote(err);
    } finally {
      setBusyRunActions((p) => {
        const next = { ...p };
        delete next[runId];
        return next;
      });
    }
  };

  const handleAmendRun = async (runId: string, scriptText: string) => {
    try {
      const res = await client.amendWorkflow(runId, scriptText);
      if (res.runId) {
        setSelectedRunId(res.runId);
      }
      await hydrateAll();
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleFillHole = async (runId: string, siteId: string, body: string) => {
    try {
      await client.fillWorkflowHole(runId, siteId, body);
      await hydrateAll();
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleDeleteRun = async (runId: string) => {
    try {
      await client.deleteWorkflow(runId);
      setConfirmDeleteSidebarRunId(undefined);
      usePlexusStore.getState().removeWorkflowRun(runId);
      if (selectedRunId === runId) {
        const remaining = usePlexusStore.getState().workflowRuns.runs;
        setSelectedRunId(remaining[0]?.runId);
      }
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleUpdateRunSettings = async (runId: string, next: WorkflowRunSettingsUpdate) => {
    try {
      const res = await client.updateWorkflowSettings(runId, next);
      const st = usePlexusStore.getState();
      if (res.projection) {
        st.upsertWorkflowRunProjection(res.projection);
      }
      st.setWorkflowMeta(runId, {
        ...next,
        ...(typeof res.maxConcurrency === "number" ? { maxConcurrency: res.maxConcurrency } : {}),
        ...(res.subagentModel !== undefined ? { subagentModel: res.subagentModel } : {}),
      });
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleReorderRuns = async (orderedIds: string[]) => {
    if (orderedIds.length === 0) return;
    orderedIds.forEach((id, pos) =>
      usePlexusStore.getState().setWorkflowMeta(id, { sortOrder: pos }),
    );
    await client.reorderWorkflows(orderedIds).catch(showErrorNote);
  };

  const handleAssignGroup = async (runId: string, groupName: string | null) => {
    usePlexusStore.getState().setWorkflowMeta(runId, { groupName });
    await client.updateWorkflowMetadata(runId, { groupName }).catch(showErrorNote);
  };

  const handleRenameRun = async (runId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const prevName = usePlexusStore.getState().workflowMeta[runId]?.name;
    usePlexusStore.getState().setWorkflowMeta(runId, { name: trimmed });
    try {
      await client.updateWorkflowMetadata(runId, { title: trimmed });
    } catch (err) {
      usePlexusStore.getState().setWorkflowMeta(runId, { name: prevName });
      showErrorNote(err);
    }
  };

  const handleCopyRunId = async (runId: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(runId);
      }
      setStatusNote(msg.app.runIdCopied);
    } catch {
      setStatusNote(runId);
    }
  };

  const handlePrepare = async (input: { scriptText?: string; savedWorkflowId?: string; name?: string; maxConcurrency?: number }) => {
    try {
      const res = await client.prepareWorkflow({
        ...input,
        cwd: store.selectedProjectCwd ?? activeMeta?.cwd ?? ".",
      });
      if (!res.prepared.ok) {
        setStatusNote(res.prepared.error ?? "Workflow validation failed", "error");
        return;
      }
      const approval: PendingConfirmWorkflow = {
        approvalId: res.approvalId ?? res.prepared.scriptHash,
        scriptHash: res.prepared.scriptHash,
        scriptText: res.prepared.scriptText,
        name: input.name,
        cwd: store.selectedProjectCwd ?? activeMeta?.cwd ?? ".",
        graph: res.prepared.boundedGraph,
        phaseNames: res.prepared.phaseNames,
        modelBindings: res.prepared.modelBindings,
        declaredArtifacts: res.prepared.declaredArtifacts,
        worldRunCommands: res.prepared.worldRunCommands,
        createdAt: Date.now(),
      };
      usePlexusStore.getState().upsertPendingApproval(approval);
      setActiveModalApprovalId(approval.approvalId);
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleOpenSaveRunAsTemplate = async (runId: string) => {
    let meta = store.workflowMeta[runId];
    if (!meta?.scriptText) {
      try {
        const detail = await client.getWorkflow(runId);
        meta = {
          ...meta,
          name: detail.run.name ?? meta?.name,
          scriptText: detail.run.scriptText,
          cwd: detail.run.cwd ?? meta?.cwd,
        };
      } catch {
        // Ignore if run script unavailable
      }
    }
    setSaveTemplateModal({
      runId,
      initialName: meta?.name ?? runId,
      initialScriptText: meta?.scriptText ?? "",
      defaultCwd: meta?.cwd ?? store.selectedProjectCwd ?? ".",
    });
  };

  const handleDeleteTemplate = async (item: SavedWorkflowHubItem) => {
    try {
      const res = await client.deleteWorkflowTemplate(
        item.source,
        item.name,
        store.selectedProjectCwd ?? undefined,
      );
      usePlexusStore.getState().setSavedWorkflows(res.workflows);
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleNudgeHole = async (runId: string, holeSiteId: string) => {
    try {
      await client.nudgeWorkflowHole(runId, holeSiteId);
      setStatusNote(msg.workflow.holeNudgeSent);
    } catch (err) {
      showErrorNote(err);
    }
  };

  const handleMinimizeWindow = () => void getTauriInvoke()?.("window_minimize").catch(() => {});
  const handleToggleMaximizeWindow = () =>
    void getTauriInvoke()?.<boolean>("window_toggle_maximize")
      .then((m) => setIsMaximized(Boolean(m)))
      .catch(() => {});
  const handleCloseWindow = () => void getTauriInvoke()?.("window_close").catch(() => {});
  const handleTopbarMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    const tauriInvoke = getTauriInvoke();
    if (!tauriInvoke || e.button !== 0 || e.detail >= 2) return;
    if ((e.target as HTMLElement).closest("button,input,select,a")) return;
    void tauriInvoke("window_start_dragging").catch(() => {});
  };
  const handleTopbarDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!getTauriInvoke()) return;
    if ((e.target as HTMLElement).closest("button,input,select,a")) return;
    handleToggleMaximizeWindow();
  };

  const supportsRightPane = activeTab === "workflow";
  const isTauri = Boolean(getTauriInvoke());
  const totalSpentTokens = useMemo(
    () => workflowRuns.reduce((sum, r) => sum + (r.usage.spentTokens ?? 0), 0),
    [workflowRuns],
  );
  const runningWorkflowsCount = useMemo(
    () => workflowRuns.filter((r) => r.status === "running").length,
    [workflowRuns],
  );
  const workingGroupMembersCount = useMemo(
    () =>
      store.groups.reduce(
        (sum, g) => sum + g.members.filter((m) => m.state === "working").length,
        0,
      ),
    [store.groups],
  );
  const runningSessionsCount = useMemo(
    () => store.sessions.filter((s) => s.status === "running").length,
    [store.sessions],
  );

  const handleCreateSession = useCallback(
    async (input: { model?: string; title?: string; cwd?: string; systemPrompt?: string }) => {
      const res = await client.createSession(input);
      usePlexusStore.getState().upsertSession(res.session);
      setSelectedSessionId(res.session.sessionId);
      setSessionStatusFilter("all");
      navigateTab("sessions");
      setStatusNote(msg.sessions.createdNotice);
    },
    [client, msg.sessions.createdNotice, navigateTab],
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      try {
        const res = await client.renameSession(sessionId, title);
        usePlexusStore.getState().upsertSession(res.session);
        setStatusNote(msg.sessions.renamedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.sessions.renamedNotice],
  );

  const handleBranchSession = useCallback(
    async (sessionId: string, opts?: { upToTurnIndex?: number; upToSeq?: number }) => {
      try {
        const res = await client.branchSession(sessionId, opts);
        usePlexusStore.getState().upsertSession(res.session);
        usePlexusStore.getState().setSessionTranscript(res.session.sessionId, res.entries ?? []);
        setSelectedSessionId(res.session.sessionId);
        setSessionStatusFilter("all");
        navigateTab("sessions");
        setStatusNote(msg.sessions.branchedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.sessions.branchedNotice, navigateTab],
  );

  const handleRenameBoard = useCallback(
    async (boardId: string, name: string) => {
      try {
        const res = await client.renameKanbanBoard(boardId, name);
        usePlexusStore.getState().upsertKanbanBoard(res.board);
        setStatusNote(msg.kanban.boardRenamedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.kanban.boardRenamedNotice],
  );

  const handleDeleteBoard = useCallback(
    async (boardId: string) => {
      try {
        await client.deleteKanbanBoard(boardId);
        const remaining = usePlexusStore
          .getState()
          .kanbanBoards.filter((b) => b.id !== boardId);
        usePlexusStore.getState().removeKanbanBoard(boardId);
        setSelectedBoardId((prev) => (prev === boardId ? remaining[0]?.id : prev));
        setStatusNote(msg.kanban.boardDeletedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.kanban.boardDeletedNotice],
  );

  const handleRenameTeamRun = useCallback(
    async (teamRunId: string, title: string) => {
      try {
        const res = await client.renameTeamRun(teamRunId, title);
        usePlexusStore.getState().upsertTeamRun(res.run);
        setStatusNote(msg.teamwork.teamRenamedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.teamwork.teamRenamedNotice],
  );

  const handleDeleteTeamRun = useCallback(
    async (teamRunId: string) => {
      try {
        await client.deleteTeamRun(teamRunId);
        const remaining = usePlexusStore
          .getState()
          .teamRuns.filter((r) => r.id !== teamRunId);
        usePlexusStore.getState().removeTeamRun(teamRunId);
        setSelectedTeamId((prev) => (prev === teamRunId ? remaining[0]?.id : prev));
        setStatusNote(msg.teamwork.teamDeletedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.teamwork.teamDeletedNotice],
  );

  const handleDuplicateSession = useCallback(
    async (sessionId: string) => {
      try {
        const res = await client.duplicateSession(sessionId);
        usePlexusStore.getState().upsertSession(res.session);
        usePlexusStore.getState().setSessionTranscript(res.session.sessionId, res.entries ?? []);
        setSelectedSessionId(res.session.sessionId);
        setSessionStatusFilter("all");
        navigateTab("sessions");
        setStatusNote(msg.sessions.duplicatedNotice);
      } catch (err) {
        showErrorNote(err);
      }
    },
    [client, msg.sessions.duplicatedNotice, navigateTab],
  );

  const modalApproval = activeModalApprovalId
    ? store.pendingApprovals.find((a) => (a.approvalId ?? a.scriptHash) === activeModalApprovalId)
    : undefined;
  const latestPendingApproval = store.pendingApprovals[store.pendingApprovals.length - 1];
  const latestBannerId = latestPendingApproval?.approvalId ?? latestPendingApproval?.scriptHash;
  const showApprovalBanner =
    Boolean(latestPendingApproval) &&
    activeTab !== "inbox" &&
    latestBannerId !== dismissedApprovalNoticeId &&
    !modalApproval;

  const currentTabLabel =
    activeTab === "settings"
      ? msg.app.settings
      : navItems.find((n) => n.id === activeTab)?.label ?? msg.app.tabs.workflow;

  return (
    <div
      className="plexus-agy-shell"
      data-theme={appearance.theme}
      data-motion={appearance.motion}
      data-density={appearance.density}
      data-frameless={isTauri ? "true" : undefined}
      data-maximized={isMaximized ? "true" : undefined}
    >
      {/* Top Bar */}
      <header
        className="plexus-agy-topbar"
        data-tauri-drag-region=""
        onMouseDown={handleTopbarMouseDown}
        onDoubleClick={handleTopbarDoubleClick}
      >
        <div className="plexus-agy-topbar-left" data-tauri-drag-region="">
          <div className="plexus-brand-lockup" data-tauri-drag-region="">
            <PlexusLogo size={18} />
            <strong className="plexus-brand-name" data-tauri-drag-region="">
              {msg.app.brand}
            </strong>
          </div>

          <button
            type="button"
            className="plexus-btn-xs"
            aria-label={msg.app.navBack}
            disabled={!canGoBack}
            onClick={goBack}
          >
            <ChevronLeft size={13} />
          </button>
          <button
            type="button"
            className="plexus-btn-xs"
            aria-label={msg.app.navForward}
            disabled={!canGoForward}
            onClick={goForward}
          >
            <ChevronRight size={13} />
          </button>
          <button
            type="button"
            className="plexus-btn-xs"
            aria-label={msg.app.toggleSidebar}
            title={msg.app.toggleSidebar}
            onClick={() => updateLayout({ sidebarOpen: !layout.sidebarOpen })}
          >
            <PanelLeft size={13} />
          </button>

          <span className="plexus-topbar-breadcrumb" data-tauri-drag-region="">
            {currentTabLabel}
            {activeTab === "workflow" && activeRunId
              ? ` / ${activeMeta?.name?.trim() || msg.workflow.defaultTitle}`
              : ""}
          </span>
        </div>

        <div className="plexus-agy-topbar-drag" data-tauri-drag-region="" />

        <div className="plexus-agy-topbar-right">
          <TopbarConnectionPill
            connected={store.connected}
            working={runningWorkflowsCount > 0 || workingGroupMembersCount > 0 || runningSessionsCount > 0}
            connectedLabel={msg.app.liveBus}
            connectingLabel={msg.app.connecting}
            onReconnect={isTauri ? () => void handleRefreshWorkspace() : undefined}
          />
          <TopbarRunningSessionsPill
            count={runningSessionsCount}
            label={msg.app.runningSessionsLabel.replace("{count}", String(runningSessionsCount))}
            title={msg.app.runningSessionsTitle}
            onClick={() => {
              setSessionStatusFilter("running");
              navigateTab("sessions");
            }}
          />
          <span
            className="plexus-mono-muted"
            style={{ fontSize: 11.5 }}
            title={`${totalSpentTokens.toLocaleString()} ${msg.app.statusTokens}`}
          >
            {formatTokensCompact(totalSpentTokens)} {msg.app.statusTokens} · {store.providers.length}{" "}
            {msg.app.statusProviders}
          </span>

          {!store.connected && !isTauri ? (
            <div className="plexus-row-gap" style={{ gap: 4 }}>
              <input
                type="password"
                className="plexus-input"
                style={{ width: 110, fontSize: 11, padding: "2px 6px" }}
                value={manualToken}
                placeholder={msg.app.tokenPlaceholder}
                onChange={(e) => setManualToken(e.target.value)}
              />
              <button
                type="button"
                className="plexus-btn-xs"
                onClick={() => {
                  setToken(manualToken);
                  if (typeof window !== "undefined") {
                    window.localStorage.setItem("plexus.token", manualToken);
                  }
                }}
              >
                {msg.app.connectBtn}
              </button>
            </div>
          ) : null}

          <button
            type="button"
            className="plexus-btn-xs"
            aria-label={msg.app.refreshBtn}
            onClick={() => void handleRefreshWorkspace()}
          >
            <RefreshCw size={12} />
          </button>

          {supportsRightPane ? (
            <button
              type="button"
              className="plexus-btn-xs"
              aria-label={msg.app.toggleRightPane}
              title={msg.app.toggleRightPane}
              onClick={() => updateLayout({ rightPaneOpen: !layout.rightPaneOpen })}
            >
              <PanelRight size={13} />
            </button>
          ) : null}

          {isTauri ? (
            <div className="plexus-win-controls">
              <button
                type="button"
                className="plexus-win-btn"
                aria-label="Minimize"
                onClick={handleMinimizeWindow}
              >
                <Minus size={12} />
              </button>
              <button
                type="button"
                className="plexus-win-btn"
                aria-label={isMaximized ? "Restore" : "Maximize"}
                onClick={handleToggleMaximizeWindow}
              >
                {isMaximized ? <Copy size={11} /> : <Square size={11} />}
              </button>
              <button
                type="button"
                className="plexus-win-btn is-close"
                aria-label="Close"
                onClick={handleCloseWindow}
              >
                <X size={14} />
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {/* Main Workspace */}
      <div className="plexus-agy-workspace" ref={workspaceRef}>
        {layout.sidebarOpen ? (
          <>
            <WorkbenchSidebar
              activeTab={activeTab}
              width={Math.min(paneBounds.maxSidebar, Math.max(paneBounds.minSidebar, layout.sidebarWidth))}
              navItems={navItems}
              selectedRunId={activeRunId}
              selectedBoardId={activeBoardId}
              selectedGroupId={activeGroupId}
              selectedTeamId={activeTeamId}
              selectedSessionId={effectiveSessionId}
              sessionStatusFilter={sessionStatusFilter}
              selectedProjectCwd={store.selectedProjectCwd}
              workflowSearch={store.workflowSearch}
              inboxPendingCount={pendingInboxCount}
              workflowRuns={workflowRuns}
              workflowMeta={store.workflowMeta}
              kanbanBoards={store.kanbanBoards}
              groups={store.groups}
              teamRuns={store.teamRuns}
              sessions={store.sessions}
              busyRunActions={busyRunActions}
              confirmDeleteSidebarRunId={confirmDeleteSidebarRunId}
              onNavigateTab={navigateTab}
              onNewWorkflow={() => {
                navigateTab("workflow");
                setComposerOpen(true);
              }}
              onNewSession={() => {
                if (runtimeCatalog.length === 0) void refreshModelCatalog(false);
                setCreateSessionModalOpen(true);
              }}
              onNewGroup={() => setGroupPickerModal({ mode: "create" })}
              onNewKanban={() => {
                setCreateEntityName("");
                setCreateEntityModal("kanban");
              }}
              onNewTeam={() => {
                setCreateEntityName("");
                setCreateEntityModal("team");
              }}
              onSelectRun={(runId) => {
                setSelectedRunId(runId);
                store.setWorkflowSubView("canvas");
                updateLayout({ rightPaneOpen: true });
              }}
              onSelectBoard={(boardId) => {
                setSelectedBoardId(boardId);
                void client
                  .getKanbanCards(boardId)
                  .then((res) => usePlexusStore.getState().setKanbanCards(boardId, res.cards))
                  .catch(() => {});
              }}
              onRenameBoard={(boardId, name) => void handleRenameBoard(boardId, name)}
              onDeleteBoard={(boardId) => void handleDeleteBoard(boardId)}
              onCopyBoardId={(boardId) => {
                void navigator.clipboard?.writeText(boardId).catch(() => {});
                setStatusNote(msg.kanban.copiedBoardId);
              }}
              onSelectGroup={(groupId) => setSelectedGroupId(groupId)}
              onRenameGroup={(groupId, name) =>
                void client
                  .renameGroup(groupId, name)
                  .then((r) => usePlexusStore.getState().upsertGroup(r.group))
                  .catch(showErrorNote)
              }
              onPauseGroup={(groupId) =>
                void client
                  .pauseGroup(groupId)
                  .then((r) => usePlexusStore.getState().upsertGroup(r.group))
                  .catch(showErrorNote)
              }
              onResumeGroup={(groupId) =>
                void client
                  .resumeGroup(groupId)
                  .then((r) => usePlexusStore.getState().upsertGroup(r.group))
                  .catch(showErrorNote)
              }
              onDeleteGroup={(groupId) =>
                void client
                  .deleteGroup(groupId)
                  .then((res) => {
                    const st = usePlexusStore.getState();
                    const remainingGroups = st.groups.filter((g) => g.id !== groupId);
                    st.removeGroup(groupId, { deletedBoardId: res.deletedBoardId });
                    setSelectedGroupId((prev) =>
                      prev === groupId ? remainingGroups[0]?.id : prev,
                    );
                    if (res.deletedBoardId) {
                      const remainingBoards = usePlexusStore.getState().kanbanBoards;
                      setSelectedBoardId((prev) =>
                        prev === res.deletedBoardId ? remainingBoards[0]?.id : prev,
                      );
                    }
                  })
                  .catch(showErrorNote)
              }
              onSelectTeam={(teamId) => setSelectedTeamId(teamId)}
              onRenameTeam={(teamId, title) => void handleRenameTeamRun(teamId, title)}
              onDeleteTeam={(teamId) => void handleDeleteTeamRun(teamId)}
              onCopyTeamId={(teamId) => {
                void navigator.clipboard?.writeText(teamId).catch(() => {});
                setStatusNote(msg.teamwork.copiedTeamId);
              }}
              onSelectSession={(sessionId) => {
                setStatusNote(undefined);
                setSelectedSessionId(sessionId);
              }}
              onChangeSessionStatusFilter={(filter) => setSessionStatusFilter(filter)}
              onRenameSession={(sessionId, title) => void handleRenameSession(sessionId, title)}
              onDuplicateSession={(sessionId) => void handleDuplicateSession(sessionId)}
              onCancelSession={(sessionId) =>
                void client
                  .cancelSession(sessionId)
                  .then(() => hydrateAll())
                  .catch(showErrorNote)
              }
              onDeleteSession={(sessionId) =>
                void client
                  .deleteSession(sessionId)
                  .then(() => {
                    const remaining = usePlexusStore
                      .getState()
                      .sessions.filter((s) => s.sessionId !== sessionId);
                    usePlexusStore.getState().removeSession(sessionId);
                    setSelectedSessionId((prev) =>
                      prev === sessionId ? remaining[0]?.sessionId : prev,
                    );
                    setStatusNote(msg.sessions.deletedNotice);
                  })
                  .catch(showErrorNote)
              }
              onCopySessionId={(sessionId) => {
                void navigator.clipboard?.writeText(sessionId).catch(() => {});
                setStatusNote(msg.sessions.copiedSessionId);
              }}
              onSelectProjectCwd={(cwd) => store.setSelectedProjectCwd(cwd)}
              onChangeSearch={(q) => store.setWorkflowSearch(q)}
              onStopRun={(runId) => void handleStopRun(runId)}
              onResumeRun={(runId) => void handleResumeRun(runId)}
              onRequestDeleteRun={(runId) => setConfirmDeleteSidebarRunId(runId)}
              onDeleteRun={(runId) => void handleDeleteRun(runId)}
              onReorderRuns={(orderedIds) => void handleReorderRuns(orderedIds)}
              onAssignGroup={(runId, g) => void handleAssignGroup(runId, g)}
              onRenameRun={(runId, title) => void handleRenameRun(runId, title)}
              onSaveRunAsTemplate={(runId) => void handleOpenSaveRunAsTemplate(runId)}
              onCopyRunId={(runId) => void handleCopyRunId(runId)}
            />
            <ResizableSplitter
              ariaLabel="Resize sidebar"
              value={Math.min(paneBounds.maxSidebar, Math.max(paneBounds.minSidebar, layout.sidebarWidth))}
              min={paneBounds.minSidebar}
              max={paneBounds.maxSidebar}
              direction="left"
              tooltip={msg.app.splitterTooltip}
              onChange={(w) => {
                const resized = resizeSidebarWidth(
                  w,
                  layout.rightPaneExpanded
                    ? Math.max(layout.rightPaneWidth, paneBounds.expandedRight)
                    : layout.rightPaneWidth,
                  supportsRightPane && layout.rightPaneOpen,
                  workspaceWidth,
                );
                updateLayout({
                  sidebarWidth: resized.sidebarWidth,
                  rightPaneWidth: resized.rightPaneWidth,
                  ...(resized.rightPaneWidth !== layout.rightPaneWidth
                    ? { rightPaneExpanded: false }
                    : {}),
                });
              }}
              onReset={() => updateLayout({ sidebarWidth: paneBounds.defaultSidebar })}
            />
          </>
        ) : null}

        {/* Center Main Pane */}
        <section className="plexus-agy-pane plexus-agy-pane-main" aria-label={currentTabLabel}>
          <div className="plexus-agy-pane-body">
            {statusNote ? (
              <div className="plexus-status-toast-dock">
                <div
                  className={`plexus-status-toast${statusNote.tone === "error" ? " is-error" : ""}`}
                  role={statusNote.tone === "error" ? "alert" : "status"}
                  aria-live={statusNote.tone === "error" ? "assertive" : "polite"}
                >
                  <div className="plexus-status-toast-body">
                    {statusNote.tone === "error" ? (
                      <AlertTriangle size={14} className="plexus-status-toast-icon" />
                    ) : null}
                    <span>{statusNote.text}</span>
                  </div>
                  <button
                    type="button"
                    className="plexus-btn-xs"
                    aria-label="Dismiss status"
                    onClick={() => setStatusNote(undefined)}
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            ) : null}

            <main
              className={
                activeTab === "sessions" || activeTab === "groups"
                  ? "plexus-agy-main-scroll is-viewport-locked"
                  : "plexus-agy-main-scroll"
              }
            >

              {showApprovalBanner && latestPendingApproval ? (
                <div className="plexus-approval-banner">
                  <div className="plexus-row-gap" style={{ gap: 8, minWidth: 0 }}>
                    <Inbox size={13} style={{ color: "var(--plexus-accent)", flexShrink: 0 }} />
                    <span className="plexus-station-title" style={{ fontSize: 12.5 }}>
                      {msg.inbox.newApprovalNotice}:{" "}
                      <strong>{latestPendingApproval.name?.trim() || msg.workflow.defaultTitle}</strong>
                      {store.pendingApprovals.length > 1
                        ? ` (+${store.pendingApprovals.length - 1})`
                        : ""}
                    </span>
                  </div>
                  <div className="plexus-row-gap" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="plexus-btn-xs plexus-btn-primary"
                      onClick={() => navigateTab("inbox")}
                    >
                      {msg.inbox.goToInboxBtn}
                    </button>
                    <button
                      type="button"
                      className="plexus-btn-xs"
                      onClick={() => setDismissedApprovalNoticeId(latestBannerId)}
                    >
                      {msg.inbox.dismissNoticeBtn}
                    </button>
                  </div>
                </div>
              ) : null}

              {activeTab === "workflow" ? (
                <WorkflowWorkbenchView
                  subView={store.workflowSubView}
                  workflowRuns={workflowRuns}
                  workflowGraphs={store.workflowGraphs}
                  workflowMeta={store.workflowMeta}
                  savedWorkflows={store.savedWorkflows}
                  selectedRunId={activeRunId}
                  selectedProjectCwd={store.selectedProjectCwd}
                  workflowSearch={store.workflowSearch}
                  runtimeCatalog={runtimeCatalog}
                  availableModels={availableModels}
                  catalogLoading={catalogLoading}
                  onRefreshCatalog={() => refreshModelCatalog(true)}
                  busyRunActions={busyRunActions}
                  composerOpen={composerOpen}
                  quickScriptText={quickScriptText}
                  onChangeSubView={(v) => store.setWorkflowSubView(v)}
                  onToggleComposer={() => setComposerOpen((v) => !v)}
                  onChangeQuickScript={(t) => setQuickScriptText(t)}
                  onPrepareQuickScript={() => void handlePrepare({ scriptText: quickScriptText })}
                  onOpenSaveComposerAsTemplate={() =>
                    setSaveTemplateModal({
                      initialScriptText: quickScriptText,
                      defaultCwd: store.selectedProjectCwd ?? ".",
                    })
                  }
                  onSelectRunCanvas={(runId) => {
                    setSelectedRunId(runId);
                    store.setWorkflowSubView("canvas");
                    updateLayout({ rightPaneOpen: true });
                  }}
                  onStopRun={(runId) => void handleStopRun(runId)}
                  onResumeRun={(runId) => void handleResumeRun(runId)}
                  onDeleteRun={(runId) => void handleDeleteRun(runId)}
                  onReorderRuns={(orderedIds) => void handleReorderRuns(orderedIds)}
                  onAssignGroup={(runId, g) => void handleAssignGroup(runId, g)}
                  onRenameRun={(runId, title) => void handleRenameRun(runId, title)}
                  onCopyRunId={(runId) => void handleCopyRunId(runId)}
                  onUpdateSettings={(runId, next) => void handleUpdateRunSettings(runId, next)}
                  onInspectSidePane={(runId) => {
                    setSelectedRunId(runId);
                    updateLayout({ rightPaneOpen: true });
                  }}
                  onOpenArtifact={(artifactId) => {
                    if (!activeRunId) return;
                    const existing = store.openedArtifactsByRunId[activeRunId] ?? [];
                    if (!existing.includes(artifactId)) {
                      store.setOpenedArtifactsForRun(activeRunId, [...existing, artifactId]);
                    }
                    store.setRightTabForRun(activeRunId, `artifact:${artifactId}`);
                    updateLayout({ rightPaneOpen: true });
                  }}
                  onOpenSession={(sessionId) => {
                    setSelectedSessionId(sessionId);
                    navigateTab("sessions");
                  }}
                  onOpenWorkspace={(phaseId) => {
                    if (!activeRunId) return;
                    setWorkspaceLanding({ runId: activeRunId, phaseId, openedAt: Date.now() });
                    updateLayout({ rightPaneOpen: true });
                  }}
                  onSelectPhase={(phaseId) => {
                    if (!activeRunId) return;
                    setPhaseLanding({ runId: activeRunId, phaseId, openedAt: Date.now() });
                    updateLayout({ rightPaneOpen: true });
                  }}
                  onSaveRunAsTemplate={(runId) => void handleOpenSaveRunAsTemplate(runId)}
                  onPrepareTemplate={(item) =>
                    void handlePrepare({
                      savedWorkflowId: item.id,
                      name: item.name,
                      maxConcurrency: item.defaultConcurrency,
                    })
                  }
                  onDeleteTemplate={(item) => void handleDeleteTemplate(item)}
                  onCreateTemplate={() =>
                    setSaveTemplateModal({
                      initialScriptText: quickScriptText,
                      defaultCwd: store.selectedProjectCwd ?? ".",
                    })
                  }
                />
              ) : activeTab === "inbox" ? (
                <NeedsYouView
                  interactions={store.interactions}
                  pendingApprovals={store.pendingApprovals}
                  workflowNamesById={workflowNamesById}
                  runtimeCatalog={runtimeCatalog}
                  availableModels={availableModels}
                  catalogLoading={catalogLoading}
                  onRefreshCatalog={() => refreshModelCatalog(true)}
                  initialSelectedKey={selectedInboxKey}
                  locale={store.locale}
                  onRespond={(interactionId, decision) =>
                    void handleRespondInteraction(interactionId, decision)
                  }
                  onNudgeHole={(id, siteId) => handleNudgeHole(id, siteId)}
                  onOpenWorkflowRun={(runId) => {
                    setSelectedRunId(runId);
                    store.setWorkflowSubView("canvas");
                    navigateTab("workflow");
                  }}
                  onOpenSession={(sessionId) => {
                    setSelectedSessionId(sessionId);
                    navigateTab("sessions");
                  }}
                  onApproveWorkflow={(approval, opts) => {
                    const id = approval.approvalId;
                    if (!id) return;
                    void client
                      .approvePendingWorkflow(id, {
                        ...opts,
                        maxConcurrency: opts.maxConcurrency,
                      })
                      .then(async (res) => {
                        usePlexusStore.getState().removePendingApproval(id, approval.scriptHash);
                        if (res.runId) {
                          setSelectedRunId(res.runId);
                          store.setWorkflowSubView("canvas");
                          navigateTab("workflow");
                        }
                        await hydrateAll();
                      })
                      .catch(showErrorNote);
                  }}
                  onRejectWorkflow={(approval, reason) => {
                    if (!approval.approvalId) return;
                    void client
                      .rejectPendingWorkflow(approval.approvalId, reason)
                      .then(() => {
                        usePlexusStore
                          .getState()
                          .removePendingApproval(approval.approvalId, approval.scriptHash);
                      })
                      .catch(showErrorNote);
                  }}
                  registeredHarnesses={harnesses.map((h) => h.id)}
                  onLoadHostSessions={handleLoadHostSessions}
                  onLoadHostSessionPreview={handleLoadHostSessionPreview}
                  onRebindApprovalOwner={async (approvalId, req: RebindWorkflowOwnerRequest) => {
                    await client.rebindPendingApprovalOwner(approvalId, {
                      ownerHost: req.ownerHost,
                      ownerSessionId: req.ownerSessionId,
                      ...(req.ownerLabel ? { ownerLabel: req.ownerLabel } : {}),
                    });
                    setStatusNote(msg.workflow.ownerReboundNotice);
                    await hydrateAll();
                  }}
                />
              ) : activeTab === "kanban" ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <form
                    className="plexus-row-gap"
                    style={{ gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!quickBoardName.trim()) return;
                      void client.createKanbanBoard(quickBoardName.trim()).then(async (res) => {
                        setQuickBoardName("");
                        setSelectedBoardId(res.board.id);
                        await hydrateAll();
                      });
                    }}
                  >
                    <input
                      type="text"
                      className="plexus-input"
                      placeholder={msg.kanban.newBoardPlaceholder}
                      value={quickBoardName}
                      onChange={(e) => setQuickBoardName(e.target.value)}
                    />
                    <button type="submit" className="plexus-btn plexus-btn-primary">
                      {msg.kanban.createBoardBtn}
                    </button>
                  </form>

                  <KanbanBoardView
                    boards={store.kanbanBoards}
                    activeBoardId={activeBoardId}
                    cards={activeBoardId ? (store.kanbanCards[activeBoardId] ?? []) : []}
                    leases={store.kanbanLeases}
                    onSelectBoard={(id) => {
                      setSelectedBoardId(id);
                      void client
                        .getKanbanCards(id)
                        .then((r) => usePlexusStore.getState().setKanbanCards(id, r.cards));
                    }}
                    onRenameBoard={(boardId, name) => void handleRenameBoard(boardId, name)}
                    onDeleteBoard={(boardId) => void handleDeleteBoard(boardId)}
                    onCreateCard={(input) =>
                      void client
                        .createKanbanCard(input.boardId, input)
                        .then(() => client.getKanbanCards(input.boardId))
                        .then((r) => usePlexusStore.getState().setKanbanCards(input.boardId, r.cards))
                    }
                    onMoveCard={(cardId, col) =>
                      void client.moveKanbanCard(cardId, col).then(() => hydrateAll())
                    }
                    onClaimCard={(cardId) =>
                      void client.claimKanbanCard(cardId).then(() => hydrateAll())
                    }
                    onOpenSession={(sid) => {
                      setSelectedSessionId(sid);
                      navigateTab("sessions");
                    }}
                  />
                </div>
              ) : activeTab === "groups" ? (
                <GroupView
                  group={activeGroup}
                  messages={activeGroup ? (store.groupMessages[activeGroup.id] ?? []) : []}
                  liveStreams={activeGroup ? (store.groupStreams[activeGroup.id] ?? {}) : {}}
                  skills={skills}
                  board={
                    activeGroup
                      ? store.kanbanBoards.find((b) => b.id === activeGroup.boardId)
                      : undefined
                  }
                  boardCards={
                    activeGroup ? (store.kanbanCards[activeGroup.boardId] ?? []) : []
                  }
                  kanbanLeases={store.kanbanLeases}
                  onCreateGroupClick={() => setGroupPickerModal({ mode: "create" })}
                  onAddMembersClick={() => {
                    if (activeGroup) {
                      setGroupPickerModal({ mode: "add", groupId: activeGroup.id });
                    }
                  }}
                  onRenameMember={async (groupId, oldAlias, input) => {
                    const exec = async () => {
                      const res = await client.renameGroupMember(groupId, oldAlias, input);
                      usePlexusStore.getState().upsertGroup(res.group);
                    };
                    try {
                      await exec();
                    } catch (err) {
                      if (err instanceof TypeError && (await rediscoverDaemon())) {
                        await exec();
                        return;
                      }
                      const message = err instanceof Error ? err.message : String(err);
                      setStatusNote(message);
                      throw err;
                    }
                  }}
                  onRemoveMember={async (groupId, alias) => {
                    const exec = async () => {
                      const res = await client.removeGroupMember(groupId, alias);
                      usePlexusStore.getState().upsertGroup(res.group);
                    };
                    try {
                      await exec();
                    } catch (err) {
                      if (err instanceof TypeError && (await rediscoverDaemon())) {
                        await exec();
                        return;
                      }
                      const message = err instanceof Error ? err.message : String(err);
                      setStatusNote(message);
                      throw err;
                    }
                  }}
                  onPostMessage={async (groupId, input) => {
                    const exec = async () => {
                      const res = await client.postGroupMessage(groupId, {
                        channel: input.channel,
                        body: input.body,
                        fromKind: "user",
                        ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
                        ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
                        ...(input.skills && input.skills.length > 0 ? { skills: input.skills } : {}),
                      });
                      usePlexusStore.getState().appendGroupMessage(groupId, res.message);
                    };
                    try {
                      await exec();
                    } catch (err) {
                      if (err instanceof TypeError && (await rediscoverDaemon())) {
                        await exec();
                        return;
                      }
                      const message = err instanceof Error ? err.message : String(err);
                      setStatusNote(message);
                      throw err;
                    }
                  }}
                  onPauseGroup={async (groupId) => {
                    try {
                      const res = await client.pauseGroup(groupId);
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      if (err instanceof TypeError && (await rediscoverDaemon())) {
                        const res = await client.pauseGroup(groupId);
                        usePlexusStore.getState().upsertGroup(res.group);
                        return;
                      }
                      showErrorNote(err);
                    }
                  }}
                  onResumeGroup={async (groupId) => {
                    try {
                      const res = await client.resumeGroup(groupId);
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      if (err instanceof TypeError && (await rediscoverDaemon())) {
                        const res = await client.resumeGroup(groupId);
                        usePlexusStore.getState().upsertGroup(res.group);
                        return;
                      }
                      showErrorNote(err);
                    }
                  }}
                  onCreateChannel={async (groupId, channel, topic) => {
                    try {
                      const res = await client.manageGroupChannel(groupId, {
                        op: "create",
                        channel,
                        ...(topic ? { topic } : {}),
                      });
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      showErrorNote(err);
                    }
                  }}
                  onArchiveChannel={async (groupId, channel) => {
                    try {
                      const res = await client.manageGroupChannel(groupId, {
                        op: "archive",
                        channel,
                      });
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      showErrorNote(err);
                    }
                  }}
                  onToggleMemberChannel={async (groupId, alias, channel, subscribed) => {
                    try {
                      const res = await client.manageGroupChannel(groupId, {
                        op: subscribed ? "subscribe" : "unsubscribe",
                        channel,
                        alias,
                      });
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      showErrorNote(err);
                    }
                  }}
                  onUpdateLoopGuard={async (groupId, patch) => {
                    try {
                      const res = await client.updateGroupLoopGuard(groupId, patch);
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      showErrorNote(err);
                    }
                  }}
                  onResetLoopGuard={async (groupId) => {
                    try {
                      const res = await client.resetGroupLoopGuard(groupId);
                      usePlexusStore.getState().upsertGroup(res.group);
                    } catch (err) {
                      showErrorNote(err);
                    }
                  }}
                  onDispatchCard={async (groupId, cardId, memberAlias) => {
                    const res = await client.dispatchGroupCard(groupId, { cardId, memberAlias });
                    usePlexusStore.getState().appendGroupMessage(groupId, res.message);
                    setStatusNote(msg.group.dispatchCardSuccess.replace("{alias}", memberAlias));
                    if (activeGroup) {
                      const cardsRes = await client.getKanbanCards(activeGroup.boardId).catch(() => null);
                      if (cardsRes) {
                        usePlexusStore.getState().setKanbanCards(activeGroup.boardId, cardsRes.cards ?? []);
                      }
                    }
                  }}
                  onCreateCard={async (input) => {
                    await client.createKanbanCard(input.boardId, input);
                    const r = await client.getKanbanCards(input.boardId);
                    usePlexusStore.getState().setKanbanCards(input.boardId, r.cards ?? []);
                  }}
                  onMoveCard={async (cardId, col) => {
                    await client.moveKanbanCard(cardId, col);
                    if (activeGroup) {
                      const r = await client.getKanbanCards(activeGroup.boardId);
                      usePlexusStore.getState().setKanbanCards(activeGroup.boardId, r.cards ?? []);
                    }
                  }}
                  onOpenSession={(sid) => {
                    setSelectedSessionId(sid);
                    navigateTab("sessions");
                  }}
                />
              ) : activeTab === "teamwork" ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <form
                    className="plexus-row-gap"
                    style={{ gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!quickTeamTitle.trim()) return;
                      void client.createTeamRun(quickTeamTitle.trim()).then(async (res) => {
                        setQuickTeamTitle("");
                        setSelectedTeamId(res.run.id);
                        await hydrateAll();
                      });
                    }}
                  >
                    <input
                      type="text"
                      className="plexus-input"
                      placeholder={msg.teamwork.newTeamPlaceholder}
                      value={quickTeamTitle}
                      onChange={(e) => setQuickTeamTitle(e.target.value)}
                    />
                    <button type="submit" className="plexus-btn plexus-btn-primary">
                      {msg.teamwork.startTeamBtn}
                    </button>
                  </form>

                  <TeamworkView
                    runs={store.teamRuns}
                    activeRunId={activeTeamId}
                    onSelectRun={(id) => setSelectedTeamId(id)}
                    onRenameRun={(id, title) => void handleRenameTeamRun(id, title)}
                    onDeleteRun={(id) => void handleDeleteTeamRun(id)}
                    onAdvanceStage={(id, stage) =>
                      void client.advanceTeamRun(id, stage).then(() => hydrateAll())
                    }
                    onLoopBack={(id, targetStage) =>
                      void client.loopBackTeamRun(id, targetStage).then(() => hydrateAll())
                    }
                    onOpenSession={(sid) => {
                      setSelectedSessionId(sid);
                      navigateTab("sessions");
                    }}
                  />
                </div>
              ) : activeTab === "sessions" ? (
                <SessionInspectorView
                  sessions={store.sessions}
                  activeSessionId={effectiveSessionId}
                  sessionStreams={store.sessionStreams}
                  transcripts={store.sessionTranscripts}
                  skills={skills}
                  runtimeCatalog={runtimeCatalog}
                  availableModels={availableModels}
                  catalogLoading={catalogLoading}
                  onRefreshCatalog={() => refreshModelCatalog(true)}
                  messages={store.messages}
                  hideSessionRail
                  onSelectSession={(sid) => setSelectedSessionId(sid)}
                  onCreateSession={() => {
                    if (runtimeCatalog.length === 0) void refreshModelCatalog(false);
                    setCreateSessionModalOpen(true);
                  }}
                  onRenameSession={handleRenameSession}
                  onBranchSession={handleBranchSession}
                  onDuplicateSession={handleDuplicateSession}
                  onOpenSessionNative={(sess) => {
                    void client
                      .openNativeSession(sess.nativeSessionId ?? sess.sessionId, sess.harnessId, {
                        sessionId: sess.sessionId,
                      })
                      .then((res) => {
                        if (!res.ok) {
                          setStatusNote(
                            res.error ?? `Failed to open native window for ${sess.harnessId}`,
                          );
                          return;
                        }
                        if (res.supportsExactSession) {
                          setStatusNote(
                            msg.sessions.openedNativeExact.replace(
                              "{target}",
                              res.target ?? sess.sessionId,
                            ),
                          );
                          return;
                        }
                        const copiedHint = res.copiedSessionId
                          ? msg.sessions.openedNativeCopiedHint.replace(
                              "{sessionId}",
                              res.clipboardSessionId ?? "",
                            )
                          : res.note
                            ? ` — ${res.note}`
                            : "";
                        setStatusNote(
                          msg.sessions.openedNativeWindow
                            .replace("{harness}", sess.harnessId)
                            .replace("{label}", res.label ?? msg.sessions.openNativeBtn)
                            .replace("{hint}", copiedHint),
                        );
                      })
                      .catch((err) => {
                        showErrorNote(err);
                      });
                  }}
                  onOpenNativeSession={(nid, hid) => {
                    const matched = store.sessions.find((s) => s.nativeSessionId === nid);
                    void client
                      .openNativeSession(nid, hid, { sessionId: matched?.sessionId ?? nid })
                      .then((res) => {
                        setStatusNote(
                          res.ok
                            ? `${res.label ?? msg.sessions.openNativeBtn}${res.target ? `: ${res.target}` : ""}`
                            : (res.error ?? `Failed to open native session for ${hid}`),
                        );
                      })
                      .catch((err) => {
                        showErrorNote(err);
                      });
                  }}
                  onCancelSession={(sid) =>
                    void client.cancelSession(sid).then(() => hydrateAll())
                  }
                  onDeleteSession={async (sid) => {
                    try {
                      await client.deleteSession(sid);
                      const remaining = usePlexusStore
                        .getState()
                        .sessions.filter((s) => s.sessionId !== sid);
                      usePlexusStore.getState().removeSession(sid);
                      setSelectedSessionId((prev) =>
                        prev === sid ? remaining[0]?.sessionId : prev,
                      );
                      setStatusNote(msg.sessions.deletedNotice);
                    } catch (err) {
                      showErrorNote(err);
                    }
                  }}
                  onSendMessage={(to, body) =>
                    void client.sendMessage(to, body).then(() => hydrateAll())
                  }
                  workflowRuns={store.workflowRuns.runs.map((r) => ({
                    runId: r.runId,
                    name: store.workflowMeta[r.runId]?.name,
                    status: r.status,
                  }))}
                  onOpenWorkflowRun={(runId) => {
                    setSelectedRunId(runId);
                    navigateTab("workflow");
                  }}
                  onResumeWorkflowRun={async (runId) => {
                    await handleResumeRun(runId);
                    await hydrateAll();
                  }}
                  onSendTurn={async (sid, req) => {
                    try {
                      const res = await client.sendSessionTurn(sid, req);
                      if (res.session) {
                        usePlexusStore.getState().upsertSession(res.session);
                      }
                      if (Array.isArray(res.entries)) {
                        usePlexusStore.getState().setSessionTranscript(sid, res.entries);
                      } else {
                        const tr = await client.getSessionTranscript(sid).catch(() => null);
                        if (tr) {
                          usePlexusStore.getState().setSessionTranscript(sid, tr.entries);
                        }
                      }
                    } catch (err) {
                      showErrorNote(err);
                      void client
                        .getSessionTranscript(sid)
                        .then((tr) => usePlexusStore.getState().setSessionTranscript(sid, tr.entries))
                        .catch(() => {});
                      void hydrateAll();
                    }
                  }}
                  onSwitchModel={async (sid, target) => {
                    await client.switchSessionModel(sid, target);
                    const tr = await client.getSessionTranscript(sid);
                    usePlexusStore.getState().setSessionTranscript(sid, tr.entries);
                    await hydrateAll();
                  }}
                />
              ) : activeTab === "providers" ? (
                <ProvidersView
                  adapters={adapters}
                  providers={store.providers}
                  harnesses={harnesses}
                  gatewayBaseUrl={gatewayBaseUrl}
                  mcpPreview={mcpPreview}
                  mcpLoading={mcpLoading}
                  subagentRouting={subagentRouting}
                  onSaveSubagentRouting={async (policy) => {
                    const res = await client.saveSubagentRouting(policy);
                    setSubagentRouting(res.subagentRouting);
                  }}
                  runtimeCatalog={runtimeCatalog}
                  availableModels={availableModels}
                  catalogLoading={catalogLoading}
                  onRefreshCatalog={() => refreshModelCatalog(true)}
                  hostIntegrations={hostIntegrations}
                  onSyncHostIntegrations={async () => {
                    const res = await client.syncHostIntegrations("all");
                    setHostIntegrations(res.hosts ?? []);
                  }}
                  onDisableHostIntegrations={async () => {
                    const res = await client.disableHostIntegrations("all");
                    setHostIntegrations(res.hosts ?? []);
                  }}
                  onSaveProvider={(p) =>
                    void client
                      .saveProvider(p)
                      .then(() => Promise.all([hydrateAll(), refreshModelCatalog(true)]))
                  }
                  onRemoveProvider={(id) =>
                    void client
                      .deleteProvider(id)
                      .then(() => Promise.all([hydrateAll(), refreshModelCatalog(true)]))
                  }
                  onSaveHarness={(h) =>
                    void client
                      .saveHarness(h)
                      .then(() => Promise.all([hydrateAll(), refreshModelCatalog(true)]))
                  }
                  onRemoveHarness={(id) =>
                    void client
                      .deleteHarness(id)
                      .then(() => Promise.all([hydrateAll(), refreshModelCatalog(true)]))
                  }
                  onProbeHarness={(id) => client.probeHarness(id)}
                  onScanHostMcp={() => {
                    setMcpLoading(true);
                    void client
                      .rescanMcp()
                      .then((res) => setMcpPreview(res))
                      .finally(() => setMcpLoading(false));
                  }}
                />
              ) : (
                <SettingsView
                  appearance={appearance}
                  onChangeAppearance={handleChangeAppearance}
                  locale={store.locale}
                  onChangeLocale={(loc) => {
                    store.setLocale(loc);
                    persistLocale(loc);
                  }}
                  handoffPolicy={handoffPolicy}
                  onSaveHandoffPolicy={async (policy) => {
                    const res = await client.saveHandoffPolicy(policy);
                    setHandoffPolicy(res.handoff);
                  }}
                  bridgeSettings={bridgeSettings}
                  onSaveBridgeSettings={async (next) => {
                    const res = await client.saveBridgeSettings(next);
                    setBridgeSettings(res.bridge);
                  }}
                  gatewaySettings={gatewaySettings}
                  onSaveGatewaySettings={async (next) => {
                    const res = await client.saveGatewaySettings(next);
                    setGatewaySettings(res.gateway);
                  }}
                  onResetLayout={() => {
                    setLayout(DEFAULT_LAYOUT);
                    persistLayout(DEFAULT_LAYOUT);
                  }}
                />
              )}
            </main>
          </div>
        </section>

        {/* Right Split Pane — strictly only on Workflow tab */}
        {supportsRightPane && layout.rightPaneOpen ? (
          (() => {
            const effectiveRightWidth = activeRightWidth;
            return (
              <>
                <ResizableSplitter
                  ariaLabel="Resize split pane"
                  value={effectiveRightWidth}
                  min={paneBounds.minRight}
                  max={paneBounds.maxRight}
                  direction="right"
                  tooltip={msg.app.splitterTooltip}
                  onChange={(w) => {
                    const resized = resizeRightPaneWidth(
                      w,
                      layout.sidebarWidth,
                      layout.sidebarOpen,
                      workspaceWidth,
                    );
                    updateLayout({
                      sidebarWidth: resized.sidebarWidth,
                      rightPaneWidth: resized.rightPaneWidth,
                      rightPaneExpanded: false,
                    });
                  }}
                  onReset={() =>
                    updateLayout({
                      rightPaneWidth: paneBounds.defaultRight,
                      rightPaneExpanded: false,
                    })
                  }
                />
                <aside
                  className="plexus-agy-pane plexus-agy-right-pane"
                  style={{ width: effectiveRightWidth }}
                  aria-label={msg.app.splitPaneTitle}
                >
              <div className="plexus-agy-pane-header">
                <strong style={{ fontSize: 12.5 }}>{msg.app.splitPaneTitle}</strong>
                <div className="plexus-row-gap" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className="plexus-btn-xs"
                    onClick={() => updateLayout({ rightPaneExpanded: !layout.rightPaneExpanded })}
                  >
                    {layout.rightPaneExpanded
                      ? msg.app.restorePaneWidth
                      : msg.app.expandPaneWidth}
                  </button>
                  <button
                    type="button"
                    className="plexus-btn-xs"
                    aria-label={msg.app.toggleRightPane}
                    onClick={() => updateLayout({ rightPaneOpen: false })}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>

              <div className="plexus-agy-right-scroll">
                {activeRun && activeGraph ? (
                  <ViewportWidthResizeProvider value={viewportWidthResize}>
                    <WorkflowRunSidePane
                      run={activeRun}
                      graph={activeGraph}
                      scriptText={activeMeta?.scriptText}
                      cwd={activeMeta?.cwd}
                      title={activeMeta?.name}
                      maxConcurrency={activeMeta?.maxConcurrency}
                      owner={activeMeta?.owner}
                      lastWakeupStatus={activeMeta?.lastWakeupStatus}
                      registeredHarnesses={harnesses.map((h) => h.id)}
                      onLoadHostSessions={handleLoadHostSessions}
                      onLoadHostSessionPreview={handleLoadHostSessionPreview}
                      onRebindOwner={async (id, req) => {
                        const res = await client.rebindWorkflowOwner(id, req);
                        usePlexusStore.getState().setWorkflowMeta(id, {
                          owner: res.owner,
                          lastWakeupStatus: undefined,
                        });
                        setStatusNote(msg.workflow.ownerReboundNotice);
                      }}
                      onResetActorSession={async (input) => {
                        const res = await client.resetWorkflowActorSession(
                          input.runId,
                          input.siteId,
                          input.ordinal,
                          {
                            expectedStopToken: input.expectedStopToken,
                            ...(input.expectedNativeSessionId
                              ? { expectedNativeSessionId: input.expectedNativeSessionId }
                              : {}),
                            autoResume: input.autoResume,
                          },
                        );
                        setStatusNote(
                          res.resumeError
                            ? `${msg.workflow.sessionNotFoundResetSuccessNotice} (${res.resumeError})`
                            : msg.workflow.sessionNotFoundResetSuccessNotice,
                        );
                        await hydrateAll();
                      }}
                      runtimeCatalog={runtimeCatalog}
                      availableModels={availableModels}
                      catalogLoading={catalogLoading}
                      onRefreshCatalog={() => refreshModelCatalog(true)}
                      busyAction={busyRunActions[activeRun.runId]}
                      onStop={(id) => void handleStopRun(id)}
                      onResume={(id) => void handleResumeRun(id)}
                      onDelete={(id) => void handleDeleteRun(id)}
                      onAmend={(id, txt) => void handleAmendRun(id, txt)}
                      onFillHole={(id, siteId, body) => void handleFillHole(id, siteId, body)}
                      onSendHoleDecision={(id, siteId, decision) =>
                        void client.sendWorkflowHoleDecision(id, siteId, decision).catch(showErrorNote)
                      }
                      onNudgeHole={(id, siteId) => handleNudgeHole(id, siteId)}
                      onOpenNeedsYou={(siteId) => {
                        const matched = store.interactions.find(
                          (i) =>
                            i.sourceKind === "workflow_hole" &&
                            (i.status === "pending" || i.status === "escalated") &&
                            i.runId === activeRun.runId &&
                            i.holeSiteId === siteId,
                        );
                        setSelectedInboxKey(matched ? `interaction:${matched.interactionId}` : undefined);
                        navigateTab("inbox");
                      }}
                      onReplyEscalation={(qid, answer) =>
                        void client.replyEscalation(qid, answer).catch(showErrorNote)
                      }
                      onDismissEscalation={(qid) =>
                        void client
                          .dismissEscalation(qid, { runId: activeRun.runId })
                          .catch(showErrorNote)
                      }
                      onUpdateSettings={(id, next) => void handleUpdateRunSettings(id, next)}
                      onOpenArtifact={(artifactId) => {
                        const existing = store.openedArtifactsByRunId[activeRun.runId] ?? [];
                        if (!existing.includes(artifactId)) {
                          store.setOpenedArtifactsForRun(activeRun.runId, [...existing, artifactId]);
                        }
                      }}
                      onOpenSession={(sid) => {
                        setSelectedSessionId(sid);
                        navigateTab("sessions");
                      }}
                      onLoadArtifactDetail={(id, artifactId) =>
                        client.getWorkflowArtifactDetail(id, artifactId)
                      }
                      onSaveAsTemplate={(id) => void handleOpenSaveRunAsTemplate(id)}
                      onSwitchActorModel={(input) => setActorSwitchModal(input)}
                      workspaceLanding={
                        workspaceLanding?.runId === activeRun.runId ? workspaceLanding : undefined
                      }
                      phaseLanding={
                        phaseLanding?.runId === activeRun.runId ? phaseLanding : undefined
                      }
                      onConsumeWorkspaceLanding={() => setWorkspaceLanding(undefined)}
                      onConsumePhaseLanding={() => setPhaseLanding(undefined)}
                      onLoadWorkspace={(id) => client.loadWorkflowWorkspace(id)}
                      onLoadNodeResult={(id, siteId, ord) =>
                        client.loadWorkflowNodeResult(id, siteId, ord)
                      }
                    />
                  </ViewportWidthResizeProvider>
                ) : (
                  <div className="plexus-mono-muted" style={{ padding: 14, fontSize: 12.5 }}>
                    {msg.workflow.emptyRunHint}
                  </div>
                )}
              </div>
                </aside>
              </>
            );
          })()
        ) : null}
      </div>

      {/* Confirm Workflow Modal */}
      {modalApproval ? (
        <WorkflowConfirmModal
          open
          name={modalApproval.name}
          scriptHash={modalApproval.scriptHash}
          scriptText={modalApproval.scriptText}
          cwd={modalApproval.cwd}
          ownerHost={modalApproval.ownerHost}
          ownerLabel={modalApproval.ownerLabel}
          parentSessionId={modalApproval.parentSessionId}
          graph={modalApproval.graph}
          phaseNames={modalApproval.phaseNames}
          modelBindings={modalApproval.modelBindings}
          declaredArtifacts={modalApproval.declaredArtifacts}
          worldRunCommands={modalApproval.worldRunCommands}
          runtimeCatalog={runtimeCatalog}
          availableModels={availableModels}
          catalogLoading={catalogLoading}
          onRefreshCatalog={() => refreshModelCatalog(true)}
          registeredHarnesses={harnesses.map((h) => h.id)}
          onLoadHostSessions={handleLoadHostSessions}
          onLoadHostSessionPreview={handleLoadHostSessionPreview}
          onRebindOwner={
            modalApproval.approvalId && modalApproval.approvalId !== modalApproval.scriptHash
              ? async (req) => {
                  await client.rebindPendingApprovalOwner(modalApproval.approvalId!, {
                    ownerHost: req.ownerHost,
                    ownerSessionId: req.ownerSessionId,
                    ...(req.ownerLabel ? { ownerLabel: req.ownerLabel } : {}),
                  });
                  setStatusNote(msg.workflow.ownerReboundNotice);
                  await hydrateAll();
                }
              : undefined
          }
          onConfirm={(opts) => {
            const id = modalApproval.approvalId;
            setActiveModalApprovalId(undefined);
            if (id && id !== modalApproval.scriptHash) {
              void client
                .approvePendingWorkflow(id, opts)
                .then(async (res) => {
                  usePlexusStore.getState().removePendingApproval(id, modalApproval.scriptHash);
                  if (res.runId) {
                    setSelectedRunId(res.runId);
                    store.setWorkflowSubView("canvas");
                  }
                  await hydrateAll();
                })
                .catch(showErrorNote);
            } else {
              void client
                .launchWorkflow({
                  scriptText: modalApproval.scriptText,
                  name: modalApproval.name,
                  cwd: modalApproval.cwd,
                  maxConcurrency: opts.maxConcurrency,
                  subagentModel: opts.subagentModel ?? null,
                })
                .then(async (res) => {
                  usePlexusStore.getState().removePendingApproval(id, modalApproval.scriptHash);
                  setSelectedRunId(res.runId);
                  store.setWorkflowSubView("canvas");
                  await hydrateAll();
                })
                .catch(showErrorNote);
            }
          }}
          onCancel={(reason) => {
            setActiveModalApprovalId(undefined);
            if (modalApproval.approvalId && modalApproval.approvalId !== modalApproval.scriptHash) {
              void client.rejectPendingWorkflow(modalApproval.approvalId, reason);
            }
            usePlexusStore
              .getState()
              .removePendingApproval(modalApproval.approvalId, modalApproval.scriptHash);
          }}
        />
      ) : null}

      {/* Save Template Modal */}
      {saveTemplateModal ? (
        <SaveTemplateModal
          open
          runId={saveTemplateModal.runId}
          initialName={saveTemplateModal.initialName}
          initialScriptText={saveTemplateModal.initialScriptText}
          defaultCwd={saveTemplateModal.defaultCwd}
          onSave={async (input) => {
            if (input.runId) {
              const res = await client.saveRunAsTemplate(input.runId, input);
              usePlexusStore.getState().setSavedWorkflows(res.workflows);
            } else {
              const res = await client.saveWorkflowTemplate(input);
              usePlexusStore.getState().setSavedWorkflows(res.workflows);
            }
          }}
          onClose={() => setSaveTemplateModal(null)}
        />
      ) : null}

      {/* Workflow Actor Model Switch Modal */}
      {actorSwitchModal ? (
        <ModelSwitchModal
          open
          subjectLabel={actorSwitchModal.actorName || `${actorSwitchModal.siteId}#${actorSwitchModal.ordinal}`}
          currentModel={actorSwitchModal.currentModel}
          runtimeCatalog={runtimeCatalog}
          availableModels={availableModels}
          catalogLoading={catalogLoading}
          onRefreshCatalog={() => refreshModelCatalog(true)}
          isRunning={actorSwitchModal.isRunning}
          onConfirm={async (target) => {
            await client.switchWorkflowActorModel(
              actorSwitchModal.runId,
              actorSwitchModal.siteId,
              actorSwitchModal.ordinal,
              target,
            );
            await hydrateAll();
          }}
          onClose={() => setActorSwitchModal(null)}
        />
      ) : null}

      {/* Create Standalone Session Modal */}
      {createSessionModalOpen ? (
        <CreateSessionModal
          open
          defaultCwd={store.selectedProjectCwd ?? "."}
          runtimeCatalog={runtimeCatalog}
          availableModels={availableModels}
          catalogLoading={catalogLoading}
          onRefreshCatalog={() => refreshModelCatalog(true)}
          onCreate={handleCreateSession}
          onClose={() => setCreateSessionModalOpen(false)}
        />
      ) : null}

      {/* Create Kanban Board / Team Run Modal */}
      {createEntityModal ? (
        <ModalShell
          open
          onClose={() => setCreateEntityModal(null)}
          ariaLabel={
            createEntityModal === "kanban"
              ? msg.app.createKanbanModalTitle
              : msg.app.createTeamModalTitle
          }
          testId={`create-${createEntityModal}-modal`}
          size="sm"
          icon={
            createEntityModal === "kanban" ? (
              <Kanban size={15} style={{ color: "var(--plexus-accent)" }} />
            ) : (
              <Users size={15} style={{ color: "var(--plexus-accent)" }} />
            )
          }
          title={
            createEntityModal === "kanban"
              ? msg.app.createKanbanModalTitle
              : msg.app.createTeamModalTitle
          }
          closeLabel={msg.workflow.cancelBtn}
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = createEntityName.trim();
            if (!trimmed) return;
            const target = createEntityModal;
            setCreateEntityModal(null);
            setCreateEntityName("");
            if (target === "kanban") {
              void client
                .createKanbanBoard(trimmed)
                .then(async (res) => {
                  setSelectedBoardId(res.board.id);
                  navigateTab("kanban");
                  await hydrateAll();
                })
                .catch(showErrorNote);
            } else {
              void client
                .createTeamRun(trimmed)
                .then(async (res) => {
                  setSelectedTeamId(res.run.id);
                  navigateTab("teamwork");
                  await hydrateAll();
                })
                .catch(showErrorNote);
            }
          }}
          footer={
            <>
              <span />
              <div className="plexus-row-gap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="plexus-btn-secondary"
                  onClick={() => setCreateEntityModal(null)}
                >
                  {msg.workflow.cancelBtn}
                </button>
                <button
                  type="submit"
                  className="plexus-btn-primary"
                  data-testid={`create-${createEntityModal}-submit`}
                  disabled={!createEntityName.trim()}
                >
                  {createEntityModal === "kanban"
                    ? msg.kanban.createBoardBtn
                    : msg.teamwork.startTeamBtn}
                </button>
              </div>
            </>
          }
        >
          <input
            type="text"
            className="plexus-input"
            data-testid={`create-${createEntityModal}-input`}
            autoFocus
            placeholder={
              createEntityModal === "kanban"
                ? msg.kanban.newBoardPlaceholder
                : msg.teamwork.newTeamPlaceholder
            }
            value={createEntityName}
            onChange={(e) => setCreateEntityName(e.target.value)}
          />
        </ModalShell>
      ) : null}

      {/* Native Session Picker Modal (Create Group / Add Native Members) */}
      {groupPickerModal ? (
        <NativeSessionPickerModal
          open
          mode={groupPickerModal.mode}
          defaultCwd={store.selectedProjectCwd ?? activeGroup?.cwd ?? "."}
          existingMembers={
            groupPickerModal.mode === "add"
              ? (store.groups.find((g) => g.id === groupPickerModal.groupId)?.members ?? [])
              : []
          }
          boards={store.kanbanBoards}
          registeredHarnesses={harnesses.map((h) => h.id)}
          onLoadHostSessions={handleLoadHostSessions}
          onLoadHostSessionPreview={handleLoadHostSessionPreview}
          onLoadNativeSessions={async (opts) => {
            const res = await client.discoverNativeSessions(opts);
            return res.sessions ?? [];
          }}
          onCreateGroup={async (input) => {
            const res = await client.createGroup(input);
            usePlexusStore.getState().upsertGroup(res.group);
            setSelectedGroupId(res.group.id);
            navigateTab("groups");
            await hydrateAll();
          }}
          onAddMembers={async (members) => {
            if (groupPickerModal.mode !== "add") return;
            let latestGroup = store.groups.find((g) => g.id === groupPickerModal.groupId);
            for (const m of members) {
              const res = await client.addGroupMember(groupPickerModal.groupId, m);
              latestGroup = res.group;
            }
            if (latestGroup) {
              usePlexusStore.getState().upsertGroup(latestGroup);
            }
          }}
          onClose={() => setGroupPickerModal(null)}
        />
      ) : null}

      <GlobalOverlayScrollbars />
    </div>
  );
}
