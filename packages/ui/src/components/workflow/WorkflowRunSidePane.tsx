import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  HostSessionPreviewResponse,
  RebindWorkflowOwnerRequest,
  RuntimeModelCatalogEntry,
  WakeupStatusSummary,
  WorkflowArtifactDetail,
  WorkflowOwnerView,
} from "@plexus/protocol";
import {
  Activity,
  AlertTriangle,
  Bell,
  BookmarkPlus,
  ChevronRight,
  Cpu,
  FileCode2,
  GitBranch,
  Inbox,
  IterationCw,
  Link2,
  PenLine,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  buildWorkflowTimeline,
  SPINE_JOINT_PX,
  SPINE_TRACK_X,
  spineLayout,
  workflowRunStepCounts,
  type CreateWorkflowCausalityGraph,
  type SpineJoint,
  type SpineSection,
  type TimelineInk,
  type TimelineStation,
  type WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";
import { WorkflowAgentFace } from "../workflow-timeline/WorkflowAgentFace.js";
import { WorkflowCompletionCard } from "./WorkflowCompletionCard.js";
import { WorkflowArtifactsDock } from "./WorkflowArtifactsDock.js";
import { WorkflowArtifactViewer } from "./WorkflowArtifactViewer.js";
import { WorkflowPauseButton } from "./WorkflowPauseButton.js";
import {
  WorkflowOwnerRebindModal,
  formatOwnerHostDisplay,
  shortSessionId,
  type HostSessionsQueryOptions,
  type HostSessionsResponse,
} from "./WorkflowOwnerRebindModal.js";
import { WorkflowRunSettingsPopover } from "./WorkflowRunSettingsPopover.js";
import { WorkflowScriptTranscriptTab } from "./WorkflowScriptTranscriptTab.js";
import { WorkflowWorkspaceSidePane } from "./WorkflowWorkspaceSidePane.js";
import type {
  LoadWorkflowNodeResultFn,
  LoadWorkflowWorkspaceFn,
} from "./workflowWorkspaceData.js";
import {
  canEditWorkflowRunSettings,
  getEffectiveWorkflowStatus,
  getWorkflowRunConcurrency,
  getWorkflowRunControlFlags,
  type WorkflowRunSettingsUpdate,
} from "./workflow-controls.js";
import {
  ZCodeAgentPill,
  ZCodeHoleFillMark,
  ZCodeLamp,
  ZCodeMarchLight,
  ZCodeMoreRow,
  ZCodeStreamChevronsBox,
} from "./ZCodePrimitives.js";
import { partitionStationPills, shortModelName } from "./zcode-geometry.js";

export interface ResetWorkflowActorSessionInput {
  runId: string;
  siteId: string;
  ordinal: number;
  expectedStopToken: string;
  expectedNativeSessionId?: string;
  autoResume?: boolean;
}

export interface WorkflowRunSidePaneProps {
  run: WorkflowRunState;
  graph: CreateWorkflowCausalityGraph;
  scriptText?: string;
  cwd?: string;
  durationMs?: number;
  title?: string;
  maxConcurrency?: number;
  owner?: WorkflowOwnerView;
  lastWakeupStatus?: WakeupStatusSummary;
  registeredHarnesses?: readonly string[];
  onLoadHostSessions?: (opts?: HostSessionsQueryOptions) => Promise<HostSessionsResponse>;
  onLoadHostSessionPreview?: (
    hostKind: string,
    sessionId: string,
  ) => Promise<HostSessionPreviewResponse>;
  onRebindOwner?: (runId: string, req: RebindWorkflowOwnerRequest) => Promise<void> | void;
  onResetActorSession?: (input: ResetWorkflowActorSessionInput) => Promise<void> | void;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  busyAction?: "pause" | "resume";
  onStop?: (runId: string, source?: string) => void;
  onResume?: (runId: string) => void;
  onDelete?: (runId: string) => void;
  onAmend?: (runId: string, scriptText: string) => void;
  onFillHole?: (runId: string, holeSiteId: string, body: string) => void;
  onSendHoleDecision?: (runId: string, holeSiteId: string, decision: string) => void;
  onOpenNeedsYou?: (holeSiteId: string) => void;
  onNudgeHole?: (runId: string, holeSiteId: string) => Promise<void> | void;
  onReplyEscalation?: (qid: string, answer: string) => void;
  onDismissEscalation?: (qid: string) => void;
  onUpdateSettings?: (runId: string, next: WorkflowRunSettingsUpdate) => void;
  onOpenArtifact?: (artifactId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onLoadArtifactDetail?: (runId: string, artifactId: string) => Promise<WorkflowArtifactDetail>;
  onSaveAsTemplate?: (runId: string) => void;
  onSwitchActorModel?: (input: {
    runId: string;
    siteId: string;
    ordinal: number;
    actorName?: string;
    currentModel?: string;
    isRunning: boolean;
  }) => void;
  workspaceLanding?: { phaseId?: string; openedAt: number };
  phaseLanding?: { phaseId: string; openedAt: number };
  onConsumeWorkspaceLanding?: () => void;
  onConsumePhaseLanding?: () => void;
  onLoadWorkspace?: LoadWorkflowWorkspaceFn;
  onLoadNodeResult?: LoadWorkflowNodeResultFn;
}

function isCollapsedByDefault(station: TimelineStation): boolean {
  if (station.hole?.state === "waiting") return false;
  if (station.pills.some((p) => p.asking)) return false;
  return station.status === "done";
}

function lampStatusForRun(status: WorkflowRunState["status"]) {
  if (status === "completed") return "done";
  if (status === "running") return "running";
  if (status === "errored") return "failed";
  return "pending";
}

function SpineRailPieceView({
  ink,
  pitch,
  position,
  stream,
  track,
  overhang,
}: {
  ink: TimelineInk;
  pitch: number;
  position: "above" | "below" | "full";
  stream?: true;
  track: number;
  overhang?: "top" | "bottom";
}) {
  const xCenter = SPINE_TRACK_X + pitch * track;
  const isMarch = ink === "march" && stream !== true;
  const style: React.CSSProperties = {
    left: isMarch ? xCenter - 0.75 : xCenter - 0.5,
  };
  if (stream && position === "below") style.bottom = 7;
  if (stream && position === "above") {
    style.top = 7;
    style.height = 5;
  }
  if (overhang === "top") style.top = -4;
  if (overhang === "bottom") style.bottom = -4;

  return (
    <span
      aria-hidden="true"
      className={`wf-ink wf-spine-rail is-${position} ${isMarch ? "wf-spine-march" : ""}`}
      data-rail-ink={ink}
      data-rail-position={position}
      data-rail-track={track}
      data-testid="workflow-run-spine-rail"
      style={style}
    />
  );
}

function SpineJointView({
  joint,
  kind,
  pitch,
  markerId,
}: {
  joint: SpineJoint | undefined;
  kind: "fork" | "merge";
  pitch: number;
  markerId: string;
}) {
  if (!joint) return null;
  const x0 = SPINE_TRACK_X - 0.5;
  const radius = Math.min(6, pitch / 2);
  const maxTrack = Math.max(1, ...joint.branches.map((b) => b.track));
  const width = x0 + pitch * maxTrack + 8;

  const curves = joint.branches.map((b) => {
    const rx = x0 + pitch * b.track;
    const d =
      kind === "fork"
        ? `M${x0},0 V${8 - radius} Q${x0},8 ${x0 + radius},8 H${rx - radius} Q${rx},8 ${rx},${8 + radius} V${SPINE_JOINT_PX}`
        : `M${rx},0 V${8 - radius} Q${rx},8 ${rx - radius},8 H${x0 + radius} Q${x0},8 ${x0},${8 + radius} V${SPINE_JOINT_PX}`;
    return {
      ...b,
      d,
      from: kind === "fork" ? { x: x0, y: 0 } : { x: rx, y: 0 },
      to: kind === "fork" ? { x: rx, y: SPINE_JOINT_PX } : { x: x0, y: SPINE_JOINT_PX },
    };
  });

  return (
    <div
      aria-hidden="true"
      className="wf-spine-joint"
      data-joint-kind={kind}
      data-testid="workflow-run-spine-joint"
      style={{ height: SPINE_JOINT_PX }}
    >
      <SpineRailPieceView
        ink={joint.main}
        pitch={pitch}
        position="full"
        track={0}
        overhang={joint.open ? (kind === "fork" ? "top" : "bottom") : undefined}
      />
      <svg
        width={width}
        height={SPINE_JOINT_PX}
        viewBox={`0 0 ${width} ${SPINE_JOINT_PX}`}
        style={{ position: "absolute", top: 0, left: 0, overflow: "visible", pointerEvents: "none" }}
      >
        {curves.map((c) => (
          <path
            key={`c-${c.track}`}
            className="wf-ink"
            d={c.d}
            fill="none"
            stroke={c.ink === "strong" || c.ink === "march" ? "var(--wf-trace-strong)" : "var(--wf-trace)"}
            strokeLinecap="round"
            strokeWidth={1}
          />
        ))}
        {curves.map((c) =>
          c.ink === "march" ? (
            <ZCodeMarchLight
              key={`lit-${c.track}`}
              d={c.d}
              from={c.from}
              id={`${markerId}-${kind}-${c.track}`}
              to={c.to}
            />
          ) : null,
        )}
      </svg>
    </div>
  );
}

function SpineMiniMeter({ pills }: { pills: TimelineStation["pills"] }) {
  const counts = { done: 0, failed: 0, running: 0, pending: 0 };
  for (const p of pills) {
    counts[p.status ?? "pending"] += 1;
  }
  const order = ["done", "failed", "running", "pending"] as const;
  return (
    <span className="wf-mini-meter" role="img" aria-label={order.map((k) => `${k}:${counts[k]}`).join(", ")}>
      {order
        .filter((k) => counts[k] > 0)
        .map((k) => (
          <span
            key={k}
            className={`wf-meter-seg is-${k}`}
            style={{ flexGrow: counts[k] }}
          />
        ))}
    </span>
  );
}

/**
 * 1:1 ZCode v4 right side pane (`进度` | `脚本与记录` | artifact viewer tabs)
 * featuring ZCode's borderless continuous vertical spine (`SPINE_TRACK_X=21`),
 * glowing station lamps directly on rail, mini avatar clusters / segmented meter when
 * collapsed, sleek rounded-full actor capsules when expanded, inline holes & escalations,
 * completion card, and docked 16:10 artifact sheet tiles.
 */
export function WorkflowRunSidePane({
  run,
  graph,
  scriptText,
  cwd,
  durationMs,
  title,
  maxConcurrency = 4,
  owner,
  lastWakeupStatus,
  registeredHarnesses,
  onLoadHostSessions,
  onLoadHostSessionPreview,
  onRebindOwner,
  onResetActorSession,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  busyAction,
  onStop,
  onResume,
  onDelete,
  onAmend,
  onFillHole,
  onSendHoleDecision,
  onOpenNeedsYou,
  onNudgeHole,
  onReplyEscalation,
  onDismissEscalation,
  onUpdateSettings,
  onOpenArtifact,
  onOpenSession,
  onLoadArtifactDetail,
  onSaveAsTemplate,
  onSwitchActorModel,
  workspaceLanding,
  phaseLanding,
  onConsumeWorkspaceLanding,
  onConsumePhaseLanding,
  onLoadWorkspace,
  onLoadNodeResult,
}: WorkflowRunSidePaneProps) {
  const locale = usePlexusStore((s) => s.locale);
  const storedRightTab = usePlexusStore((s) => s.rightTabByRunId[run.runId]);
  const setRightTabForRun = usePlexusStore((s) => s.setRightTabForRun);
  const storedWorkspaceOpen = usePlexusStore((s) => s.workspaceTabOpenByRunId[run.runId]);
  const setWorkspaceTabOpenForRun = usePlexusStore((s) => s.setWorkspaceTabOpenForRun);
  const storedOpenedArtifacts = usePlexusStore((s) => s.openedArtifactsByRunId[run.runId]);
  const setOpenedArtifactsForRun = usePlexusStore((s) => s.setOpenedArtifactsForRun);
  const msg = getMessages(locale).workflow;
  const markerId = useId().replace(/:/g, "");

  const activeTab = storedRightTab ?? "progress";
  const setActiveTab = (tab: string) => setRightTabForRun(run.runId, tab);
  const workspaceTabOpen = storedWorkspaceOpen === true;
  const setWorkspaceTabOpen = (open: boolean) => setWorkspaceTabOpenForRun(run.runId, open);
  const openedArtifactIds = storedOpenedArtifacts ?? [];
  const setOpenedArtifactIds = (updater: string[] | ((prev: string[]) => string[])) => {
    const next = typeof updater === "function" ? updater(openedArtifactIds) : updater;
    setOpenedArtifactsForRun(run.runId, next);
  };

  const [localWorkspaceLanding, setLocalWorkspaceLanding] = useState<
    { phaseId?: string; openedAt: number } | undefined
  >();
  const [landedPhaseId, setLandedPhaseId] = useState<string | undefined>();
  const lastWorkspaceLandingAtRef = useRef<number | undefined>(undefined);
  const lastPhaseLandingAtRef = useRef<number | undefined>(undefined);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ownerModalOpen, setOwnerModalOpen] = useState(false);
  const [resettingActorSession, setResettingActorSession] = useState(false);
  const [resetActorError, setResetActorError] = useState<string | undefined>();
  const [expandOverrides, setExpandOverrides] = useState<Record<string, boolean>>({});
  const [moreOpenMap, setMoreOpenMap] = useState<Record<string, boolean>>({});
  const [holeDrafts, setHoleDrafts] = useState<Record<string, string>>({});
  const [decisionDrafts, setDecisionDrafts] = useState<Record<string, string>>({});
  const [decisionSentMap, setDecisionSentMap] = useState<Record<string, boolean>>({});
  const [nudgedHoleMap, setNudgedHoleMap] = useState<Record<string, boolean>>({});
  const [escalationDrafts, setEscalationDrafts] = useState<Record<string, string>>({});
  const interactions = usePlexusStore((s) => s.interactions);
  const [amendDraft, setAmendDraft] = useState<string>(scriptText ?? "");
  const [amendOpen, setAmendOpen] = useState(false);
  const [confirmDeleteRunId, setConfirmDeleteRunId] = useState<string | undefined>();
  const confirmDelete = confirmDeleteRunId === run.runId;
  const paneRootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    setLocalWorkspaceLanding(undefined);
    setLandedPhaseId(undefined);
  }, [run.runId]);

  useEffect(() => {
    if (!workspaceLanding) return;
    if (lastWorkspaceLandingAtRef.current === workspaceLanding.openedAt) return;
    lastWorkspaceLandingAtRef.current = workspaceLanding.openedAt;
    setWorkspaceTabOpenForRun(run.runId, true);
    setLocalWorkspaceLanding(workspaceLanding);
    setRightTabForRun(run.runId, "workspace");
    onConsumeWorkspaceLanding?.();
  }, [workspaceLanding, run.runId, onConsumeWorkspaceLanding, setRightTabForRun, setWorkspaceTabOpenForRun]);

  useEffect(() => {
    if (!phaseLanding) return;
    if (lastPhaseLandingAtRef.current === phaseLanding.openedAt) return;
    lastPhaseLandingAtRef.current = phaseLanding.openedAt;
    setRightTabForRun(run.runId, "progress");
    setExpandOverrides((prev) => ({ ...prev, [phaseLanding.phaseId]: true }));
    setLandedPhaseId(phaseLanding.phaseId);
    onConsumePhaseLanding?.();
    const scrollTarget = Array.from(
      paneRootRef.current?.querySelectorAll<HTMLElement>("[data-phase-id]") ?? [],
    ).find((el) => el.dataset.phaseId === phaseLanding.phaseId);
    scrollTarget?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    const timer = window.setTimeout(() => {
      setLandedPhaseId((cur) => (cur === phaseLanding.phaseId ? undefined : cur));
    }, 1300);
    return () => window.clearTimeout(timer);
  }, [phaseLanding, run.runId, onConsumePhaseLanding, setRightTabForRun]);

  const openWorkspaceTab = (phaseId?: string) => {
    setWorkspaceTabOpen(true);
    setLocalWorkspaceLanding({ phaseId, openedAt: Date.now() });
    setActiveTab("workspace");
  };

  const closeWorkspaceTab = () => {
    setWorkspaceTabOpen(false);
    if (activeTab === "workspace") {
      setActiveTab("progress");
    }
  };

  const model = buildWorkflowTimeline(graph, run);
  const spine = spineLayout(model);
  const counts = workflowRunStepCounts(run);
  const waitingHoles = (run.holes ?? []).filter((h) => h.state === "waiting");
  const pendingQuestions = run.pendingQuestions ?? [];
  const artifacts = run.artifacts ?? [];
  const reports = run.reports ?? [];
  const workingActors = run.actors.filter((a) => a.status === "running").length;
  const resolvedTitle = title?.trim() || msg.defaultTitle;
  const effectiveStatus = getEffectiveWorkflowStatus(run);
  const controls = getWorkflowRunControlFlags(run);
  const textLeft = 39 + spine.gutter;
  const fillsByStation = new Map<number, NonNullable<typeof model.fills>>();
  for (const f of model.fills ?? []) {
    const arr = fillsByStation.get(f.from) ?? [];
    arr.push(f);
    fillsByStation.set(f.from, arr);
  }

  const openArtifactTab = (artifactId: string) => {
    if (!openedArtifactIds.includes(artifactId)) {
      setOpenedArtifactIds((prev) => [...prev, artifactId]);
    }
    setActiveTab(`artifact:${artifactId}`);
    onOpenArtifact?.(artifactId);
  };

  const closeArtifactTab = (artifactId: string) => {
    setOpenedArtifactIds((prev) => prev.filter((id) => id !== artifactId));
    if (activeTab === `artifact:${artifactId}`) {
      setActiveTab("progress");
    }
  };

  const togglePhase = (station: TimelineStation) => {
    const currentlyCollapsed =
      expandOverrides[station.id] !== undefined
        ? !expandOverrides[station.id]
        : isCollapsedByDefault(station);
    setExpandOverrides((prev) => ({
      ...prev,
      [station.id]: currentlyCollapsed,
    }));
  };

  const telemetryItems = [
    `${msg.subagentPrefix} ${shortModelName(run.subagentModel) ?? msg.scriptSessionDefault}`,
    `${workingActors} ${msg.workingSubagents}`,
    `${counts.settled}/${counts.total} ${msg.stepsUnit}`,
    `${run.usage.spentTokens.toLocaleString()} tokens`,
    ...(artifacts.length > 0 ? [`${artifacts.length} ${msg.artifactsUnit}`] : []),
  ];

  const rawSideTabs = useMemo(
    () => [
      { key: "progress", kind: "progress" as const },
      { key: "transcript", kind: "transcript" as const },
      ...(workspaceTabOpen ? [{ key: "workspace", kind: "workspace" as const }] : []),
      ...openedArtifactIds.map((artId) => ({
        key: `artifact:${artId}`,
        kind: "artifact" as const,
        artId,
      })),
    ],
    [openedArtifactIds, workspaceTabOpen],
  );
  const getSideTabKey = useCallback((t: { key: string }) => t.key, []);
  const [orderedSideTabs, setSideTabOrder] = usePersistedOrder(
    `sidepane-tabs.${run.runId}`,
    rawSideTabs,
    getSideTabKey,
  );
  const sideTabsSortable = useSortableList({
    scope: `sidepane-tabs:${run.runId}`,
    axis: "horizontal",
    ids: useMemo(() => orderedSideTabs.map((t) => t.key), [orderedSideTabs]),
    onReorder: (nextIds) => setSideTabOrder(nextIds),
  });

  return (
    <aside className="plexus-side-pane wf-motion" aria-label={msg.tabProgress} ref={paneRootRef}>
      <div className="wf-side-tabs">
        <div className="plexus-row-gap" style={{ gap: 2, flexWrap: "wrap" }}>
          {orderedSideTabs.map((tab) => {
            if (tab.kind === "progress") {
              return (
                <button
                  key={tab.key}
                  type="button"
                  className={`wf-side-tab plexus-sortable-item ${activeTab === "progress" ? "is-active" : ""}`}
                  {...sideTabsSortable.getItemProps(tab.key)}
                  onClick={() => setActiveTab("progress")}
                >
                  <GitBranch size={12} />
                  <span>{msg.tabProgress}</span>
                </button>
              );
            }
            if (tab.kind === "transcript") {
              return (
                <button
                  key={tab.key}
                  type="button"
                  className={`wf-side-tab plexus-sortable-item ${activeTab === "transcript" ? "is-active" : ""}`}
                  {...sideTabsSortable.getItemProps(tab.key)}
                  onClick={() => setActiveTab("transcript")}
                >
                  <Terminal size={12} />
                  <span>{msg.tabTranscript}</span>
                </button>
              );
            }
            if (tab.kind === "workspace") {
              return (
                <span
                  key={tab.key}
                  className={`wf-side-tab plexus-sortable-item ${activeTab === "workspace" ? "is-active" : ""}`}
                  {...sideTabsSortable.getItemProps(tab.key)}
                >
                  <button
                    type="button"
                    data-drag-handle="true"
                    style={{
                      all: "unset",
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                    }}
                    onClick={() => setActiveTab("workspace")}
                  >
                    <Terminal size={12} />
                    <span>{msg.tabWorkspace}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Close ${msg.tabWorkspace}`}
                    style={{ all: "unset", cursor: "pointer", marginLeft: 5, opacity: 0.7 }}
                    onClick={closeWorkspaceTab}
                  >
                    ×
                  </button>
                </span>
              );
            }
            const artId = tab.artId;
            const art = artifacts.find((a) => a.id === artId);
            return (
              <span
                key={tab.key}
                className={`wf-side-tab plexus-sortable-item ${activeTab === tab.key ? "is-active" : ""}`}
                {...sideTabsSortable.getItemProps(tab.key)}
              >
                <button
                  type="button"
                  data-drag-handle="true"
                  style={{ all: "unset", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 4 }}
                  onClick={() => setActiveTab(tab.key)}
                >
                  <FileCode2 size={12} />
                  <span>{art?.title ?? (artId === "__reports__" ? msg.reportsFallbackCardTitle : artId)}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Close ${artId}`}
                  style={{ all: "unset", cursor: "pointer", marginLeft: 5, opacity: 0.7 }}
                  onClick={() => closeArtifactTab(artId)}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>

        <div className="plexus-row-gap" style={{ position: "relative", gap: 4 }}>
          <button
            type="button"
            className="plexus-btn-xs"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <SlidersHorizontal size={11} />
            <span>{msg.configBtn}</span>
          </button>
          {onStop ? (
            <WorkflowPauseButton
              runId={run.runId}
              source="ui:sidepane"
              variant="compact"
              iconSize={11}
              canPause={controls.canPause}
              disabled={busyAction !== undefined}
              onConfirmStop={(id, source) => onStop(id, source)}
            />
          ) : null}
          {onResume ? (
            <button
              type="button"
              className="plexus-btn-xs"
              aria-label={msg.resumeBtn}
              title={
                run.status === "errored"
                  ? msg.resumeFromErrorHint
                  : controls.canResume
                    ? msg.resumeBtn
                    : msg.resumeDisabledHint
              }
              disabled={!controls.canResume || busyAction !== undefined}
              onClick={() => onResume(run.runId)}
            >
              <Play size={11} />
              <span>{msg.resumeBtn}</span>
            </button>
          ) : null}
          {onAmend ? (
            <button
              type="button"
              className="plexus-btn-xs"
              onClick={() => setAmendOpen((v) => !v)}
            >
              <Sparkles size={11} />
              <span>{msg.amendBtn}</span>
            </button>
          ) : null}
          {onSaveAsTemplate && scriptText ? (
            <button
              type="button"
              className="plexus-btn-xs"
              onClick={() => onSaveAsTemplate(run.runId)}
            >
              <BookmarkPlus size={11} />
              <span>{msg.saveAsTemplateBtn}</span>
            </button>
          ) : null}
          {onDelete ? (
            confirmDelete ? (
              <span className="plexus-row-gap" style={{ gap: 4 }}>
                <button
                  type="button"
                  className="plexus-btn-danger-xs"
                  onClick={() => {
                    setConfirmDeleteRunId(undefined);
                    onDelete(run.runId);
                  }}
                >
                  {run.status === "running" ? msg.stopAndDeleteBtn : msg.confirmDeleteBtn}
                </button>
                <button
                  type="button"
                  className="plexus-btn-xs"
                  onClick={() => setConfirmDeleteRunId(undefined)}
                >
                  {msg.cancelDeleteBtn}
                </button>
              </span>
            ) : (
              <button
                type="button"
                aria-label={msg.deleteBtn}
                title={msg.deleteBtn}
                className="plexus-btn-xs plexus-run-delete-btn"
                onClick={() => setConfirmDeleteRunId(run.runId)}
              >
                <Trash2 size={11} />
                <span>{msg.deleteBtn}</span>
              </button>
            )
          ) : null}
          {(() => {
            const conc = getWorkflowRunConcurrency(run, maxConcurrency);
            return (
              <WorkflowRunSettingsPopover
                open={settingsOpen}
                currentConcurrency={conc.current}
                defaultConcurrency={conc.defaultConcurrency}
                currentSubagentModel={run.subagentModel}
                runtimeCatalog={runtimeCatalog}
                availableModels={availableModels}
                catalogLoading={catalogLoading}
                onRefreshCatalog={onRefreshCatalog}
                disabled={!canEditWorkflowRunSettings(run)}
                onApply={(next) => onUpdateSettings?.(run.runId, next)}
                onClose={() => setSettingsOpen(false)}
              />
            );
          })()}
        </div>
      </div>

      <header className="wf-side-head">
        <div className="wf-side-title">{resolvedTitle}</div>
        <div className="plexus-row-gap" style={{ gap: 8, marginTop: 6 }}>
          <ZCodeLamp
            status={effectiveStatus === "waiting" ? undefined : lampStatusForRun(run.status)}
            holeState={effectiveStatus === "waiting" ? "waiting" : undefined}
          />
          <span className={`wf-status-text is-${effectiveStatus} wf-swap`} key={effectiveStatus}>
            {msg.statusLabel[effectiveStatus]}
            {run.stopReason ? ` · ${run.stopReason}` : ""}
          </span>
          <span className="plexus-concurrency-pill">
            {msg.maxConcurrency} {getWorkflowRunConcurrency(run, maxConcurrency).current}
          </span>
        </div>
        {run.resumedFrom ? (
          <div className="plexus-mono-muted" style={{ marginTop: 4 }}>
            {msg.adjustedFrom} {run.resumedFrom}
          </div>
        ) : null}
        <div className="wf-side-usage">
          <Activity size={12} style={{ color: "var(--plexus-muted)", flexShrink: 0 }} />
          <span>{telemetryItems.join(" · ")}</span>
        </div>
        {owner || onRebindOwner ? (() => {
          const isTerminalOwner = run.status === "completed";
          const wakeState = lastWakeupStatus?.state;
          const wakeLabel =
            wakeState === "delivered"
              ? msg.ownerWakeupDelivered
              : wakeState === "retrying"
                ? msg.ownerWakeupRetrying
                : wakeState === "offline"
                  ? msg.ownerWakeupPending
                  : wakeState === "target_missing"
                    ? msg.ownerWakeupTargetMissing
                    : wakeState === "dead_letter"
                      ? msg.ownerWakeupDeadLetter
                      : undefined;
          const ownerDisplay =
            owner && owner.sessionId
              ? `${formatOwnerHostDisplay(owner.host)} · ${owner.label?.trim() || shortSessionId(owner.sessionId)}`
              : msg.ownerUnboundLabel;
          const dotState =
            wakeState ??
            (owner?.sessionId
              ? owner.bridgeStatus === "offline"
                ? "offline"
                : "idle"
              : "owner_unresolved");
          return (
            <div className="wf-owner-bar" data-testid="workflow-owner-bar">
              <span
                className="wf-owner-pill"
                title={
                  owner?.sessionId
                    ? `${owner.host}:${owner.sessionId}${wakeLabel ? ` (${wakeLabel})` : ""}`
                    : msg.ownerUnboundLabel
                }
                data-testid="workflow-owner-pill"
              >
                <span
                  className="wf-wakeup-dot"
                  data-state={dotState}
                  data-testid="workflow-wakeup-dot"
                  aria-hidden="true"
                />
                <span className="plexus-row-title-ellipsis">
                  {msg.ownerLeadLabel}: {ownerDisplay}
                </span>
              </span>
              {onRebindOwner ? (
                <button
                  type="button"
                  className="plexus-btn-xs"
                  disabled={isTerminalOwner}
                  title={isTerminalOwner ? msg.ownerTerminalReadonlyHint : msg.ownerSwitchBtn}
                  onClick={() => setOwnerModalOpen(true)}
                  data-testid="workflow-switch-owner-btn"
                >
                  <Link2 size={11} />
                  <span>{msg.ownerSwitchBtn}</span>
                </button>
              ) : null}
            </div>
          );
        })() : null}
      </header>

      {lastWakeupStatus &&
      (lastWakeupStatus.state === "target_missing" ||
        lastWakeupStatus.state === "dead_letter") ? (
        <div className="wf-owner-alert wf-arrive" data-testid="workflow-wakeup-alert">
          <div className="plexus-row-gap" style={{ gap: 6, minWidth: 0 }}>
            <AlertTriangle size={13} style={{ color: "var(--wf-danger)", flexShrink: 0 }} />
            <span className="plexus-row-title-ellipsis">
              {lastWakeupStatus.lastError || msg.ownerWakeupFailedHint}
            </span>
          </div>
          {onRebindOwner && run.status !== "completed" ? (
            <button
              type="button"
              className="plexus-btn-xs"
              style={{ flexShrink: 0 }}
              onClick={() => setOwnerModalOpen(true)}
              data-testid="workflow-wakeup-rebind-btn"
            >
              {msg.ownerSwitchBtn}
            </button>
          ) : null}
        </div>
      ) : null}

      {amendOpen && onAmend ? (
        <div className="plexus-inline-box wf-unfold">
          <div className="plexus-section-label">{msg.amendSectionTitle}</div>
          <textarea
            aria-label={msg.amendSectionTitle}
            className="plexus-textarea"
            rows={4}
            value={amendDraft}
            onChange={(e) => setAmendDraft(e.target.value)}
          />
          <div>
            <button
              type="button"
              className="plexus-btn-primary"
              onClick={() => {
                onAmend(run.runId, amendDraft);
                setAmendOpen(false);
              }}
            >
              {msg.launchAmendedBtn}
            </button>
          </div>
        </div>
      ) : null}

      {run.status === "stopped" && run.stopReason === "provider" ? (() => {
        const stopDetails = run.providerStop;
        const isSessionNotFound = stopDetails?.kind === "session_not_found";
        if (isSessionNotFound) {
          const parsedActor = stopDetails?.subagent
            ? /^(.*)@(\d+)$/.exec(stopDetails.subagent)
            : null;
          const siteId = parsedActor?.[1];
          const ordinal = parsedActor ? Number(parsedActor[2]) : undefined;
          const checkpointConsumed = stopDetails?.consumedAt !== undefined;
          const canReset = Boolean(
            onResetActorSession &&
              !checkpointConsumed &&
              siteId &&
              ordinal !== undefined &&
              stopDetails?.stopToken,
          );
          return (
            <div
              className="plexus-hole-banner wf-arrive"
              style={{ borderColor: "var(--wf-warning, #e8913a)" }}
              data-testid="session-not-found-paused-banner"
            >
              <div className="plexus-row-between" style={{ gap: 8, flexWrap: "wrap" }}>
                <strong>
                  {checkpointConsumed
                    ? msg.sessionNotFoundCheckpointReadyTitle
                    : msg.sessionNotFoundPausedTitle}
                </strong>
                {checkpointConsumed && onResume ? (
                  <button
                    type="button"
                    className="plexus-btn-primary"
                    onClick={() => onResume(run.runId)}
                    data-testid="session-not-found-resume-btn"
                  >
                    <RotateCcw size={12} />
                    <span>{msg.resumeRetryBtn}</span>
                  </button>
                ) : canReset && siteId !== undefined && ordinal !== undefined && stopDetails?.stopToken ? (
                  <button
                    type="button"
                    className="plexus-btn-primary"
                    disabled={resettingActorSession}
                    data-testid="reset-actor-session-btn"
                    onClick={() => {
                      setResettingActorSession(true);
                      setResetActorError(undefined);
                      void Promise.resolve(
                        onResetActorSession!({
                          runId: run.runId,
                          siteId,
                          ordinal,
                          expectedStopToken: stopDetails.stopToken!,
                          ...(stopDetails.nativeSessionId
                            ? { expectedNativeSessionId: stopDetails.nativeSessionId }
                            : {}),
                          autoResume: true,
                        }),
                      )
                        .catch((err) => {
                          setResetActorError(err instanceof Error ? err.message : String(err));
                        })
                        .finally(() => {
                          setResettingActorSession(false);
                        });
                    }}
                  >
                    <RotateCcw size={12} className={resettingActorSession ? "plexus-spin" : undefined} />
                    <span>
                      {resettingActorSession
                        ? msg.sessionNotFoundResettingBtn
                        : msg.sessionNotFoundResetBtn}
                    </span>
                  </button>
                ) : null}
              </div>
              {!checkpointConsumed ? (
                <div className="plexus-mono-muted" style={{ marginTop: 4, lineHeight: 1.5 }}>
                  {msg.sessionNotFoundPausedDesc}
                </div>
              ) : null}
              {stopDetails?.subagentName || stopDetails?.subagent ? (
                <div className="plexus-mono-muted" style={{ marginTop: 4, fontSize: 11.5 }}>
                  {[
                    stopDetails.subagentName ?? stopDetails.subagent,
                    stopDetails.nativeSessionId ? `native: ${shortSessionId(stopDetails.nativeSessionId)}` : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              ) : null}
              {run.error ? (
                <div className="plexus-mono-muted" style={{ marginTop: 4 }}>
                  {run.error}
                </div>
              ) : null}
              {resetActorError ? (
                <div
                  className="plexus-mono-muted"
                  style={{ marginTop: 4, color: "var(--plexus-red)" }}
                  data-testid="reset-actor-session-error"
                >
                  {resetActorError}
                </div>
              ) : null}
            </div>
          );
        }

        return (
          <div
            className="plexus-hole-banner wf-arrive"
            style={{ borderColor: "var(--accent, #e8913a)" }}
            data-testid="provider-paused-banner"
          >
            <div className="plexus-row-between">
              <strong>{msg.providerPausedTitle}</strong>
              {onResume ? (
                <button
                  type="button"
                  className="plexus-btn-primary"
                  onClick={() => onResume(run.runId)}
                >
                  <RotateCcw size={12} />
                  <span>{msg.resumeRetryBtn}</span>
                </button>
              ) : null}
            </div>
            {run.error ? (
              <div className="plexus-mono-muted" style={{ marginTop: 4 }}>
                {run.error}
              </div>
            ) : null}
          </div>
        );
      })() : null}

      {pendingQuestions.map((q) => (
        <div key={q.qid} className="plexus-escalation-banner wf-arrive" data-escalation-qid={q.qid}>
          <div className="plexus-row-between">
            <strong>
              {msg.escalationTitle} {q.actorName ? `(${q.actorName})` : ""}
            </strong>
            <div className="plexus-row-gap" style={{ gap: 6 }}>
              <span className="plexus-mono-muted">{q.qid}</span>
              {onDismissEscalation ? (
                <button
                  type="button"
                  className="plexus-btn-xs"
                  aria-label={`${msg.dismissEscalationBtn} ${q.qid}`}
                  title={msg.dismissEscalationBtn}
                  onClick={() => onDismissEscalation(q.qid)}
                >
                  <X size={11} />
                  <span>{msg.dismissEscalationBtn}</span>
                </button>
              ) : null}
            </div>
          </div>
          <p style={{ margin: 0 }}>{q.question}</p>
          {q.context ? <div className="plexus-mono-muted">{q.context}</div> : null}
          {onReplyEscalation ? (
            <div className="plexus-row-gap">
              <input
                aria-label={`Answer for ${q.qid}`}
                className="plexus-input"
                placeholder={msg.escalationPlaceholder}
                value={escalationDrafts[q.qid] ?? ""}
                onChange={(e) =>
                  setEscalationDrafts((d) => ({ ...d, [q.qid]: e.target.value }))
                }
              />
              <button
                type="button"
                className="plexus-btn-primary"
                onClick={() => {
                  const ans = (escalationDrafts[q.qid] ?? "").trim();
                  if (!ans) return;
                  onReplyEscalation(q.qid, ans);
                }}
              >
                {msg.replyEscalationBtn}
              </button>
            </div>
          ) : null}
        </div>
      ))}

      {waitingHoles.map((hole) => {
        const sent = Boolean(decisionSentMap[hole.siteId]);
        const nudged = Boolean(nudgedHoleMap[hole.siteId]);
        const linkedInteraction = interactions.find(
          (item) =>
            item.sourceKind === "workflow_hole" &&
            (item.status === "pending" || item.status === "escalated") &&
            item.runId === run.runId &&
            item.holeSiteId === hole.siteId,
        );
        const briefReady = linkedInteraction?.briefState === "ready";
        return (
          <div key={hole.siteId} className="plexus-hole-banner wf-arrive">
            <div className="plexus-row-between" style={{ gap: 8 }}>
              <strong>
                {msg.waitingReviewTitle}：{hole.name}
              </strong>
              <span className="plexus-badge">
                {briefReady ? msg.briefReadyBadge : msg.waitingAgentBriefBadge}
              </span>
            </div>
            <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5 }}>
              {briefReady ? msg.briefReadyNotice : msg.waitingAgentBriefNotice}
            </p>
            <div className="plexus-row-gap" style={{ gap: 8, flexWrap: "wrap", marginTop: 4 }}>
              {onOpenNeedsYou ? (
                <button
                  type="button"
                  className="plexus-btn-primary"
                  onClick={() => onOpenNeedsYou(hole.siteId)}
                >
                  <Inbox size={12} />
                  <span>{msg.openNeedsYouBtn}</span>
                </button>
              ) : null}
              {onNudgeHole && !briefReady ? (
                <button
                  type="button"
                  className="plexus-btn"
                  onClick={() => {
                    setNudgedHoleMap((m) => ({ ...m, [hole.siteId]: true }));
                    void onNudgeHole(run.runId, hole.siteId);
                  }}
                >
                  <Bell size={12} />
                  <span>{msg.nudgeMainAgentBtn}</span>
                </button>
              ) : null}
              {nudged && !briefReady ? (
                <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                  {msg.holeNudgeSent}
                </span>
              ) : null}
            </div>

            {hole.prompt || onSendHoleDecision || onFillHole ? (
              <CollapsiblePanel title={msg.developerOptionsToggle} defaultOpen={false}>
                <div className="plexus-confirm-section" style={{ gap: 8 }}>
                  <div className="plexus-row-between" style={{ gap: 8 }}>
                    <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                      {msg.holeIdLabel}: <code>{hole.siteId}</code>
                    </span>
                    {hole.type ? <span className="plexus-badge">{hole.type}</span> : null}
                  </div>
                  {hole.prompt ? (
                    <div className="plexus-confirm-section" style={{ gap: 4 }}>
                      <div className="plexus-section-label">{msg.internalPromptLabel}</div>
                      <p className="plexus-mono-muted" style={{ margin: 0, whiteSpace: "pre-wrap" }}>
                        {hole.prompt}
                      </p>
                    </div>
                  ) : null}
                  {onSendHoleDecision ? (
                    <div className="plexus-confirm-section" style={{ gap: 6 }}>
                      <div className="plexus-section-label">{msg.holeDecisionLabel}</div>
                      <textarea
                        aria-label={`Decision for ${hole.siteId}`}
                        className="plexus-textarea"
                        rows={2}
                        placeholder={msg.holeDecisionPlaceholder}
                        value={decisionDrafts[hole.siteId] ?? ""}
                        onChange={(e) => {
                          setDecisionDrafts((d) => ({ ...d, [hole.siteId]: e.target.value }));
                          if (sent) setDecisionSentMap((m) => ({ ...m, [hole.siteId]: false }));
                        }}
                      />
                      <div>
                        <button
                          type="button"
                          className="plexus-btn-primary"
                          onClick={() => {
                            const decision = (decisionDrafts[hole.siteId] ?? "").trim();
                            if (!decision) return;
                            onSendHoleDecision(run.runId, hole.siteId, decision);
                            setDecisionSentMap((m) => ({ ...m, [hole.siteId]: true }));
                          }}
                        >
                          {msg.sendHoleDecisionBtn}
                        </button>
                      </div>
                      {sent ? (
                        <div className="plexus-mono-muted" style={{ color: "var(--green, #7aae66)" }}>
                          {msg.holeDecisionSent}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {onFillHole ? (
                    <div className="plexus-confirm-section" style={{ gap: 6 }}>
                      <textarea
                        aria-label={`Fill code for ${hole.siteId}`}
                        className="plexus-textarea"
                        rows={3}
                        placeholder={msg.fillHolePlaceholder}
                        value={holeDrafts[hole.siteId] ?? ""}
                        onChange={(e) =>
                          setHoleDrafts((d) => ({ ...d, [hole.siteId]: e.target.value }))
                        }
                      />
                      <div>
                        <button
                          type="button"
                          className="plexus-btn-primary"
                          onClick={() => {
                            const code = (holeDrafts[hole.siteId] ?? "").trim();
                            if (!code) return;
                            onFillHole(run.runId, hole.siteId, code);
                          }}
                        >
                          {msg.fillHoleBtn}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </CollapsiblePanel>
            ) : null}
          </div>
        );
      })}

      {activeTab === "progress" ? (
        <div className="wf-spine-list" data-testid="workflow-run-phases">
          {model.truncated ? (
            <div className="wf-truncated-banner" data-testid="workflow-truncated-banner">
              <span>{msg.truncatedGraphNotice}</span>
            </div>
          ) : null}
          {model.stations.map((station, idx) => {
            const collapsed =
              expandOverrides[station.id] !== undefined
                ? !expandOverrides[station.id]
                : isCollapsedByDefault(station);
            const section: SpineSection = spine.sections[idx] ?? { rails: [] };
            const part = partitionStationPills(station);
            const moreOpen = Boolean(moreOpenMap[station.id]);
            const settledCount =
              station.fraction?.settled ?? station.pills.filter((p) => p.status === "done").length;
            const totalCount = station.fraction?.observed ?? station.pills.length;
            const isPending = (station.status ?? "pending") === "pending";
            const fillHeads = fillsByStation.get(idx) ?? [];
            const moreLabel = msg.moreActorsLabel.replace(
              "{count}",
              String(part?.overflow.length ?? 0),
            );

            const renderActorItem = (
              pill: TimelineStation["pills"][number],
              size: "md" | "row" = "md",
            ) => {
              const actorNodes = pill.instance
                ? run.nodes.filter(
                    (n) =>
                      n.actorSiteId === pill.instance!.siteId &&
                      n.actorOrdinal === pill.instance!.ordinal,
                  )
                : [];
              const activeNode =
                actorNodes.find((n) => n.phase !== "settled" && n.phase !== "queued") ??
                [...actorNodes]
                  .reverse()
                  .find(
                    (n) =>
                      n.lastTool !== undefined ||
                      n.turn !== undefined ||
                      (n.toolCalls ?? 0) > 0,
                  ) ??
                actorNodes[actorNodes.length - 1];
              const actorRec = run.actors.find(
                (a) =>
                  pill.instance &&
                  a.siteId === pill.instance.siteId &&
                  a.ordinal === pill.instance.ordinal,
              );
              const taskCount = pill.stepIds.length || 1;
              const pillName = pill.runtimeName ?? pill.lane.name ?? pill.lane.id;
              const sid = pill.instance?.sessionId ?? actorRec?.sessionId;
              const workspacePhaseId = pill.workspace?.phaseId;
              const modelShort = shortModelName(actorRec?.model);
              const unitLabel = pill.laneClass === "workspace" ? msg.readsUnit : msg.tasksUnit;
              const pillOpenHandler =
                sid && onOpenSession
                  ? () => onOpenSession(sid)
                  : workspacePhaseId !== undefined
                    ? () => openWorkspaceTab(workspacePhaseId)
                    : undefined;
              const hasProgressLine = Boolean(
                activeNode?.lastTool ||
                  activeNode?.turn !== undefined ||
                  (activeNode?.toolCalls ?? 0) > 0,
              );
              const progressSummaryText = activeNode?.lastTool
                ? `${msg.turnToolLabel
                    .replace("{turn}", String(activeNode.turn ?? 1))
                    .replace("{tool}", activeNode.lastTool.name)}${
                    activeNode.lastTool.target ? ` ${activeNode.lastTool.target}` : ""
                  }`
                : activeNode && (activeNode.toolCalls ?? 0) > 0
                  ? msg.turnToolsSummary
                      .replace("{turn}", String(activeNode.turn ?? 1))
                      .replace("{tools}", String(activeNode.toolCalls))
                  : activeNode?.turn !== undefined
                    ? msg.turnOnlyLabel.replace("{turn}", String(activeNode.turn))
                    : undefined;

              return (
                <div key={pill.key} className="wf-spine-actor-wrap">
                  <div className="wf-spine-actor-row">
                    <ZCodeAgentPill
                      pill={pill}
                      name={pillName}
                      size={size}
                      onOpen={pillOpenHandler}
                    >
                      <span className="wf-pill-meta">
                        {taskCount} {unitLabel}
                        {modelShort ? ` · ${modelShort}` : ""}
                      </span>
                    </ZCodeAgentPill>
                    {sid && onOpenSession ? (
                      <button
                        type="button"
                        className="wf-pill-session-btn"
                        onClick={() => onOpenSession(sid)}
                      >
                        {msg.sessionBtn}
                      </button>
                    ) : onOpenSession && pill.laneClass !== "workspace" && pill.status === "done" ? (
                      <span
                        className="wf-pill-cached-badge"
                        title={msg.cachedSessionArchivedHint}
                      >
                        {msg.cachedBadge}
                      </span>
                    ) : null}
                    {onSwitchActorModel && pill.instance ? (
                      <button
                        type="button"
                        className="wf-pill-session-btn"
                        aria-label={`${msg.switchActorModelBtn} ${pillName}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSwitchActorModel({
                            runId: run.runId,
                            siteId: pill.instance!.siteId,
                            ordinal: pill.instance!.ordinal,
                            actorName: pillName,
                            currentModel: actorRec?.model ?? run.subagentModel,
                            isRunning:
                              pill.status === "running" ||
                              actorRec?.status === "running",
                          });
                        }}
                      >
                        <Cpu size={10} />
                      </button>
                    ) : null}
                  </div>
                  {hasProgressLine && progressSummaryText ? (
                    <div className="wf-spine-tool-line">
                      <code className="plexus-last-tool">{progressSummaryText}</code>
                    </div>
                  ) : null}
                </div>
              );
            };

            return (
              <React.Fragment key={station.id}>
                <SpineJointView
                  joint={section.fork}
                  kind="fork"
                  pitch={spine.pitch}
                  markerId={markerId}
                />

                {fillHeads.map((f) => (
                  <div
                    key={f.holeId}
                    className="wf-fill-heading-row"
                    style={{ paddingLeft: textLeft }}
                  >
                    <span className="wf-fill-heading-icon">
                      <PenLine size={12} />
                    </span>
                    <span className="wf-fill-heading-name">{f.name}</span>
                  </div>
                ))}

                <section
                  className={`wf-spine-section ${landedPhaseId === station.id ? "wf-landed" : ""}`}
                  data-phase-id={station.id}
                  data-phase-status={station.status ?? "pending"}
                  data-phase-open={!collapsed ? "true" : "false"}
                  data-rails={section.rails.length}
                >
                  {section.rails.map((piece) => (
                    <SpineRailPieceView
                      key={`${piece.track}:${piece.position}`}
                      ink={piece.ink}
                      pitch={spine.pitch}
                      position={piece.position}
                      stream={piece.stream}
                      track={piece.track}
                    />
                  ))}
                  {section.rails
                    .filter((p) => p.stream && p.position === "below")
                    .map((p) => (
                      <ZCodeStreamChevronsBox
                        key={`stream-${p.track}`}
                        count={2}
                        direction="down"
                        ink={p.ink}
                        style={{
                          left: SPINE_TRACK_X + spine.pitch * p.track,
                          top: "100%",
                          zIndex: 1,
                        }}
                      />
                    ))}

                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    className="wf-spine-toggle wf-station-open"
                    onClick={() => togglePhase(station)}
                    style={{ paddingLeft: textLeft }}
                  >
                    <ZCodeLamp
                      status={station.status}
                      holeState={station.hole?.state}
                      className="wf-spine-lamp"
                      style={{
                        left: 16 + spine.pitch * station.track,
                        top: 13,
                      }}
                    />

                    <span className={`wf-spine-phase-name ${isPending ? "is-pending" : ""}`}>
                      {station.naming.name ?? station.id}
                    </span>

                    {station.hole?.state === "filled" ? (
                      <ZCodeHoleFillMark holeId={station.hole.siteId} />
                    ) : null}

                    <span className="wf-spine-right">
                      {collapsed ? (
                        part ? (
                          <SpineMiniMeter pills={station.pills} />
                        ) : (
                          <span className="wf-phase-cluster">
                            {station.pills.slice(0, 3).map((p) => (
                              <WorkflowAgentFace
                                key={p.key}
                                avatarIndex={p.avatarIndex}
                                status={p.status}
                                size={16}
                                label={p.runtimeName ?? p.lane.name}
                                showBadge={true}
                              />
                            ))}
                            {station.pills.length > 3 ? (
                              <span className="plexus-mono-muted">+{station.pills.length - 3}</span>
                            ) : null}
                          </span>
                        )
                      ) : null}

                      {totalCount > 0 ? (
                        <span className="wf-station-fraction">
                          {settledCount}/{totalCount}
                        </span>
                      ) : null}

                      {station.onLoop && station.rounds > 0 ? (
                        <span className="wf-station-rounds">
                          <IterationCw size={10} />
                          <span>{station.rounds}</span>
                        </span>
                      ) : null}

                      <ChevronRight
                        size={14}
                        style={{
                          color: "var(--plexus-muted)",
                          transform: !collapsed ? "rotate(90deg)" : "none",
                          transition: "transform 160ms var(--wf-ease)",
                        }}
                      />
                    </span>
                  </button>

                  {!collapsed ? (
                    <div
                      className="wf-spine-body wf-unfold"
                      style={{ paddingLeft: textLeft }}
                    >
                      {station.hole?.state === "waiting" ? (
                        <div className="wf-spine-hole-row">
                          <PenLine size={11} />
                          <span>
                            {station.hole.siteId} · {msg.holeHoverSuffix}
                          </span>
                        </div>
                      ) : null}

                      {part === undefined ? (
                        station.pills.map((p) => renderActorItem(p, "md"))
                      ) : (
                        <>
                          {part.pinned.map((p) => renderActorItem(p, "md"))}
                          <ZCodeMoreRow
                            partition={part}
                            label={moreLabel}
                            doorOpen={moreOpen}
                            onToggle={() =>
                              setMoreOpenMap((prev) => ({
                                ...prev,
                                [station.id]: !prev[station.id],
                              }))
                            }
                          />
                          {moreOpen ? (
                            <div className="wf-spine-more-roll wf-unfold">
                              {part.overflow.map((p) => renderActorItem(p, "row"))}
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>
                  ) : null}
                </section>

                <SpineJointView
                  joint={section.merge}
                  kind="merge"
                  pitch={spine.pitch}
                  markerId={markerId}
                />
              </React.Fragment>
            );
          })}

          {run.status === "completed" || run.status === "errored" || run.status === "stopped" ? (
            <WorkflowCompletionCard
              run={run}
              durationMs={durationMs}
              onOpenArtifact={openArtifactTab}
            />
          ) : null}
        </div>
      ) : activeTab === "workspace" ? (
        <WorkflowWorkspaceSidePane
          run={run}
          graph={graph}
          title={resolvedTitle}
          focusPhaseId={localWorkspaceLanding?.phaseId}
          openedAt={localWorkspaceLanding?.openedAt}
          onLoadWorkspace={onLoadWorkspace}
          onLoadNodeResult={onLoadNodeResult}
        />
      ) : activeTab === "transcript" ? (
        <WorkflowScriptTranscriptTab
          run={run}
          scriptText={scriptText}
          onOpenWorkspaceTab={() => openWorkspaceTab()}
        />
      ) : (
        <div className="plexus-transcript-tab">
          <WorkflowArtifactViewer
            runId={run.runId}
            artifactId={activeTab.slice("artifact:".length)}
            run={run}
            onLoadArtifactDetail={onLoadArtifactDetail}
          />
        </div>
      )}

      <WorkflowArtifactsDock run={run} onOpenArtifact={openArtifactTab} />
      {onRebindOwner ? (
        <WorkflowOwnerRebindModal
          open={ownerModalOpen}
          currentOwner={owner}
          lastWakeupStatus={lastWakeupStatus}
          workflowCwd={cwd}
          registeredHarnesses={registeredHarnesses}
          onLoadHostSessions={onLoadHostSessions}
          onLoadHostSessionPreview={onLoadHostSessionPreview}
          onConfirm={(req) => onRebindOwner(run.runId, req)}
          onClose={() => setOwnerModalOpen(false)}
        />
      ) : null}
    </aside>
  );
}
