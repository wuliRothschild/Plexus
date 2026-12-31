import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  ExternalLink,
  Folder,
  GitBranch,
  GripVertical,
  Pencil,
  Play,
  Plus,
  Shield,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  AgentMessage,
  RuntimeModelCatalogEntry,
  SessionRecord,
  SessionTranscriptEntry,
  SessionTurnRequest,
  SkillCatalogItem,
} from "@plexus/protocol";

export interface SessionOwnerWorkflowSummary {
  runId: string;
  name?: string;
  status: string;
}
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ContextMenu } from "../layout/ContextMenu.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";
import { ModelSwitchModal } from "./ModelSwitchModal.js";
import { SessionComposer } from "./SessionComposer.js";
import { SessionTranscriptList } from "./SessionTranscriptList.js";
import { buildSessionTree, flattenSessionTree } from "./session-tree.js";
import { formatSessionUsageCount, summarizeSessionUsage } from "./session-usage.js";

export interface SessionInspectorViewProps {
  sessions: SessionRecord[];
  activeSessionId?: string;
  sessionStreams: Record<string, string>;
  transcripts?: Record<string, SessionTranscriptEntry[]>;
  skills?: SkillCatalogItem[];
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  messages?: AgentMessage[];
  /** Hide outer heading & inner session rail when left sidebar already lists sessions. */
  hideSessionRail?: boolean;
  onSelectSession?: (sessionId: string) => void;
  onCreateSession?: () => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<void> | void;
  onBranchSession?: (
    sessionId: string,
    opts?: { upToTurnIndex?: number; upToSeq?: number },
  ) => Promise<void> | void;
  onDuplicateSession?: (sessionId: string) => Promise<void> | void;
  onOpenNativeSession?: (nativeSessionId: string, harnessId: string) => void;
  onOpenSessionNative?: (session: SessionRecord) => Promise<void> | void;
  onCancelSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => Promise<void> | void;
  onSendMessage?: (toSessionId: string, body: string) => void;
  onSendTurn?: (sessionId: string, req: SessionTurnRequest) => Promise<void> | void;
  onSwitchModel?: (sessionId: string, targetModel: string) => Promise<void> | void;
  workflowRuns?: readonly SessionOwnerWorkflowSummary[];
  onOpenWorkflowRun?: (runId: string) => void;
  onResumeWorkflowRun?: (runId: string) => Promise<void> | void;
}

function effortSuffix(s: SessionRecord): string {
  return s.modelTarget.thinking?.mode === "effort" && s.modelTarget.thinking.effort
    ? `$${s.modelTarget.thinking.effort}`
    : "";
}

function modelLabel(s: SessionRecord): string {
  return `${s.harnessId}:${s.modelTarget.providerId}/${s.modelTarget.modelId}${effortSuffix(s)}`;
}

function compactModelLabel(s: SessionRecord): string {
  const model = s.modelTarget.modelId;
  const prov = s.modelTarget.providerId;
  return `${s.harnessId} · ${prov}/${model}${effortSuffix(s)}`;
}

function cwdBasename(cwd: string): string {
  const clean = cwd.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

function supportsNativeOpen(
  session: SessionRecord,
  onOpenNativeSession?: (nativeSessionId: string, harnessId: string) => void,
  onOpenSessionNative?: (session: SessionRecord) => Promise<void> | void,
): boolean {
  if (onOpenSessionNative) {
    if (session.nativeSessionId?.trim()) return true;
    const h = session.harnessId.toLowerCase();
    return h === "zcode" || h === "antigravity" || h === "dsh" || h === "kimi-code";
  }
  return Boolean(session.nativeSessionId && onOpenNativeSession);
}

/**
 * ZCode-faithful multi-harness Session Inspector displaying distinct actor roles,
 * structured transcripts (thinking, merged tool cards, Markdown), whole-session
 * header token telemetry popover, multimodal composer (`/skill`, images, files),
 * and zero-garbage model switching.
 */
export function SessionInspectorView({
  sessions,
  activeSessionId,
  sessionStreams,
  transcripts = {},
  skills = [],
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  messages = [],
  hideSessionRail = false,
  onSelectSession,
  onCreateSession,
  onRenameSession,
  onBranchSession,
  onDuplicateSession,
  onOpenNativeSession,
  onOpenSessionNative,
  onCancelSession,
  onDeleteSession,
  onSendMessage,
  onSendTurn,
  onSwitchModel,
  workflowRuns = [],
  onOpenWorkflowRun,
  onResumeWorkflowRun,
}: SessionInspectorViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const appMsg = getMessages(locale).app;
  const msg = getMessages(locale).sessions;
  const [switchModalOpen, setSwitchModalOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [railMenu, setRailMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [busyOp, setBusyOp] = useState<"duplicate" | null>(null);
  const [collapsedParents, setCollapsedParents] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setConfirmDeleteId(null);
    setEditingTitle(false);
  }, [activeSessionId]);

  const runningSessionsCount = useMemo(
    () => sessions.filter((s) => s.status === "running").length,
    [sessions],
  );

  const getSessionId = useCallback((s: SessionRecord) => s.sessionId, []);
  const [orderedSessions, setOrderedSessionIds] = usePersistedOrder(
    "sessions",
    sessions,
    getSessionId,
  );
  const sessionTreeRows = useMemo(
    () => flattenSessionTree(buildSessionTree(orderedSessions), collapsedParents),
    [orderedSessions, collapsedParents],
  );
  const railSortable = useSortableList({
    scope: "sessions-rail",
    ids: useMemo(() => orderedSessions.map((s) => s.sessionId), [orderedSessions]),
    onReorder: (nextIds) => setOrderedSessionIds(nextIds),
  });

  const toggleParentExpanded = useCallback((sessionId: string) => {
    setCollapsedParents((prev) => ({ ...prev, [sessionId]: !prev[sessionId] }));
  }, []);

  const selected =
    orderedSessions.find((s) => s.sessionId === activeSessionId) ?? orderedSessions[0];

  const statusLabel = (st: SessionRecord["status"]) => {
    if (st === "running") return msg.runningStatus;
    if (st === "waiting") return msg.waitingStatus;
    if (st === "completed") return msg.completedStatus;
    if (st === "failed") return msg.failedStatus;
    if (st === "cancelled") return msg.cancelledStatus;
    return msg.idleStatus;
  };

  const sessionTranscript = selected ? transcripts[selected.sessionId] ?? [] : [];
  const usageSummary = useMemo(
    () => summarizeSessionUsage(sessionTranscript),
    [sessionTranscript],
  );
  const fallbackStream = selected ? sessionStreams[selected.sessionId] ?? "" : "";
  const scopedMessages = selected
    ? messages.filter(
        (m) =>
          m.fromSessionId === selected.sessionId || m.toSessionId === selected.sessionId,
      )
    : [];

  const handleOpenNativeClick = () => {
    if (!selected) return;
    if (onOpenSessionNative) {
      void onOpenSessionNative(selected);
      return;
    }
    if (selected.nativeSessionId && onOpenNativeSession) {
      onOpenNativeSession(selected.nativeSessionId, selected.harnessId);
    }
  };

  return (
    <section
      className={hideSessionRail ? "sc-root is-embedded plexus-view-enter" : "sc-root plexus-view-enter"}
      aria-label={msg.title}
    >
      {!hideSessionRail ? (
        <WorkbenchViewHeader
          icon={<Terminal size={15} />}
          title={msg.title}
          badge={orderedSessions.length}
          actions={
            <div className="plexus-row-gap" style={{ gap: 6 }}>
              <span
                className="plexus-badge"
                data-status={runningSessionsCount > 0 ? "running" : "idle"}
                data-testid="sessions-running-count"
              >
                {msg.runningCountLabel.replace("{count}", String(runningSessionsCount))}
              </span>
              {onCreateSession ? (
                <button
                  type="button"
                  className="plexus-btn-xs plexus-btn-primary"
                  data-testid="sessions-new-btn"
                  onClick={onCreateSession}
                >
                  <Plus size={11} />
                  <span>{msg.newSessionBtn}</span>
                </button>
              ) : null}
            </div>
          }
        />
      ) : null}

      {orderedSessions.length === 0 ? (
        <div className="sc-empty-state">
          <div className="plexus-panel sc-empty-card">
            <Terminal size={18} style={{ color: "var(--plexus-muted)" }} />
            <p className="plexus-mono-muted" style={{ margin: 0 }}>
              {msg.emptyHint}
            </p>
            {onCreateSession ? (
              <button
                type="button"
                className="plexus-btn plexus-btn-primary"
                style={{ marginTop: 10 }}
                data-testid="sessions-empty-new-btn"
                onClick={onCreateSession}
              >
                <Plus size={13} />
                <span>{msg.newSessionBtn}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className={`sc-shell ${hideSessionRail ? "is-rail-hidden" : ""}`}>
          {!hideSessionRail ? (
            <aside className="sc-session-rail" aria-label={msg.title} data-testid="sessions-tree-rail">
              {sessionTreeRows.map((row) => {
                const s = row.session;
                const isSelected = selected?.sessionId === s.sessionId;
                const title = s.role?.trim() || s.sessionId;
                const isBridge = s.mode === "bridge" || Boolean(s.bridgeTaskId);
                const isGroupMirror = s.mode === "group";
                return (
                  <div
                    key={s.sessionId}
                    className={`sc-session-tree-row${row.depth > 0 ? " is-child" : ""}`}
                    style={
                      row.depth > 0
                        ? { paddingLeft: Math.min(row.depth, 4) * 16 }
                        : undefined
                    }
                    data-testid={`session-tree-row-${s.sessionId}`}
                    data-depth={row.depth}
                  >
                    {row.depth > 0 ? (
                      <span
                        className={`sc-session-tree-connector${row.isLastChild ? " is-last" : ""}`}
                        aria-hidden="true"
                      />
                    ) : null}
                    <div
                      role="button"
                      tabIndex={0}
                      className={`sc-session-item plexus-sortable-item ${isSelected ? "is-active" : ""}`}
                      {...railSortable.getItemProps(s.sessionId)}
                      onClick={() => onSelectSession?.(s.sessionId)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectSession?.(s.sessionId);
                        }
                      }}
                      onContextMenu={(e) => {
                        if (
                          !onDeleteSession &&
                          !onCancelSession &&
                          !onRenameSession &&
                          !onDuplicateSession
                        ) {
                          return;
                        }
                        e.preventDefault();
                        setRailMenu({ sessionId: s.sessionId, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <div className="plexus-row-between" style={{ gap: 6 }}>
                        <span className="plexus-row-nowrap" style={{ gap: 4, flex: 1 }}>
                          {row.hasChildren ? (
                            <button
                              type="button"
                              className="sc-session-tree-toggle"
                              aria-expanded={row.isExpanded}
                              aria-label={row.isExpanded ? msg.collapseSubagents : msg.expandSubagents}
                              data-testid={`session-tree-toggle-${s.sessionId}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleParentExpanded(s.sessionId);
                              }}
                            >
                              {row.isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                            </button>
                          ) : (
                            <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                          )}
                          <strong
                            className="plexus-row-title-ellipsis"
                            style={{ fontSize: 12.5 }}
                          >
                            {title}
                          </strong>
                          {row.hasChildren ? (
                            <span
                              className="plexus-badge sc-session-child-count"
                              title={msg.subagentCountBadge.replace("{count}", String(row.descendantCount))}
                            >
                              {row.descendantCount}
                            </span>
                          ) : null}
                          {isBridge ? (
                            <span className="plexus-badge" style={{ fontSize: 9.5, padding: "0 5px" }}>
                              {msg.bridgeSubagentBadge}
                            </span>
                          ) : isGroupMirror ? (
                            <span
                              className="plexus-badge"
                              data-variant="native"
                              style={{ fontSize: 9.5, padding: "0 5px" }}
                            >
                              {msg.groupManagedBadge}
                            </span>
                          ) : null}
                        </span>
                        <span
                          className="plexus-badge"
                          data-status={s.status}
                          style={{ flexShrink: 0 }}
                        >
                          {statusLabel(s.status)}
                        </span>
                      </div>
                      <div className="plexus-row-between" style={{ gap: 6 }}>
                        <span
                          className="plexus-mono-muted plexus-row-title-ellipsis"
                          style={{ fontSize: 11 }}
                        >
                          {modelLabel(s)}
                        </span>
                      </div>
                      <span
                        className="plexus-mono-muted plexus-row-title-ellipsis"
                        style={{ fontSize: 10.5, minHeight: 15, lineHeight: "15px" }}
                      >
                        {s.parentSessionId ? s.parentSessionId.slice(0, 18) : "\u00A0"}
                      </span>
                    </div>
                  </div>
                );
              })}
            </aside>
          ) : null}

          {selected ? (
            <div className="sc-main">
              <div className="sc-head">
                <div className="sc-head-meta">
                  <div className="plexus-row-gap" style={{ gap: 8, flexWrap: "wrap" }}>
                    <span
                      className="plexus-status-dot"
                      data-status={selected.status}
                      data-running={selected.status === "running" ? "true" : "false"}
                      aria-hidden="true"
                    />
                    {editingTitle && onRenameSession ? (
                      <form
                        className="plexus-row-gap"
                        style={{ gap: 4 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = titleDraft.trim();
                          setEditingTitle(false);
                          if (trimmed && trimmed !== (selected.role?.trim() || selected.sessionId)) {
                            void onRenameSession(selected.sessionId, trimmed);
                          }
                        }}
                      >
                        <input
                          type="text"
                          className="plexus-input sc-head-rename-input"
                          data-testid="session-rename-input"
                          aria-label={msg.renameBtn}
                          placeholder={appMsg.renamePlaceholder}
                          value={titleDraft}
                          autoFocus
                          onChange={(e) => setTitleDraft(e.target.value)}
                          onBlur={() => {
                            const trimmed = titleDraft.trim();
                            setEditingTitle(false);
                            if (trimmed && trimmed !== (selected.role?.trim() || selected.sessionId)) {
                              void onRenameSession(selected.sessionId, trimmed);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setEditingTitle(false);
                            }
                          }}
                        />
                      </form>
                    ) : (
                      <>
                        <strong
                          className="sc-head-title"
                          data-testid="session-head-title"
                          onDoubleClick={() => {
                            if (!onRenameSession || selected.mode === "group") return;
                            setTitleDraft(selected.role?.trim() || selected.sessionId);
                            setEditingTitle(true);
                          }}
                        >
                          {selected.role?.trim() || selected.sessionId}
                        </strong>
                        {selected.mode === "group" ? (
                          <span
                            className="plexus-badge"
                            data-variant="native"
                            title={msg.groupManagedHint}
                            data-testid="session-group-managed-badge"
                          >
                            <Shield size={10} />
                            <span>{msg.groupManagedBadge}</span>
                          </span>
                        ) : selected.mode === "bridge" || selected.bridgeTaskId ? (
                          <span className="plexus-badge" data-testid="session-bridge-badge">
                            {msg.bridgeSubagentBadge}
                          </span>
                        ) : null}
                        {onRenameSession ? (
                          <button
                            type="button"
                            className="plexus-icon-btn"
                            style={{ width: 22, height: 22 }}
                            data-testid="session-rename-btn"
                            aria-label={msg.renameBtn}
                            disabled={selected.mode === "group"}
                            title={selected.mode === "group" ? msg.groupManagedHint : msg.renameBtn}
                            onClick={() => {
                              if (selected.mode === "group") return;
                              setTitleDraft(selected.role?.trim() || selected.sessionId);
                              setEditingTitle(true);
                            }}
                          >
                            <Pencil size={11} />
                          </button>
                        ) : null}
                      </>
                    )}
                    <span className="plexus-chip" title={modelLabel(selected)}>
                      {compactModelLabel(selected)}
                    </span>
                    <span className="plexus-badge" data-status={selected.status}>
                      {statusLabel(selected.status)}
                    </span>
                    {hideSessionRail ? (
                      <span
                        className="plexus-badge"
                        data-status={runningSessionsCount > 0 ? "running" : "idle"}
                        data-testid="sessions-running-count"
                        title={appMsg.runningSessionsTitle}
                      >
                        {msg.runningCountLabel.replace("{count}", String(runningSessionsCount))}
                      </span>
                    ) : null}
                    {usageSummary && usageSummary.totalTokens > 0 ? (
                      <div
                        className="sc-usage-summary"
                        tabIndex={0}
                        data-testid="session-usage-pill"
                        title={`${msg.usageInput}: ${usageSummary.inputTokens.toLocaleString()} · ${msg.usageOutput}: ${usageSummary.outputTokens.toLocaleString()}${usageSummary.cachedReadTokens > 0 ? ` · ${msg.usageCached}: ${usageSummary.cachedReadTokens.toLocaleString()}` : ""} · ${msg.usageTotal}: ${usageSummary.totalTokens.toLocaleString()}`}
                      >
                        <Activity size={11} aria-hidden="true" />
                        <span className="sc-usage-total">
                          {formatSessionUsageCount(usageSummary.totalTokens)}
                        </span>
                        <span className="sc-usage-unit">tok</span>
                        <div className="sc-usage-popover" role="tooltip">
                          <div className="sc-usage-popover-title">
                            {msg.usageSummaryTitle.replace("{turns}", String(usageSummary.turnCount))}
                          </div>
                          <div className="sc-usage-popover-row">
                            <span>{msg.usageInput}</span>
                            <strong>{usageSummary.inputTokens.toLocaleString()}</strong>
                          </div>
                          <div className="sc-usage-popover-row">
                            <span>{msg.usageOutput}</span>
                            <strong>{usageSummary.outputTokens.toLocaleString()}</strong>
                          </div>
                          {usageSummary.cachedReadTokens > 0 ? (
                            <div className="sc-usage-popover-row">
                              <span>{msg.usageCached}</span>
                              <strong>{usageSummary.cachedReadTokens.toLocaleString()}</strong>
                            </div>
                          ) : null}
                          {usageSummary.thoughtTokens > 0 ? (
                            <div className="sc-usage-popover-row">
                              <span>{msg.usageThought}</span>
                              <strong>{usageSummary.thoughtTokens.toLocaleString()}</strong>
                            </div>
                          ) : null}
                          <div className="sc-usage-popover-row is-total">
                            <span>{msg.usageTotal}</span>
                            <strong>{usageSummary.totalTokens.toLocaleString()}</strong>
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div className="sc-head-sub">
                    <span className="sc-head-cwd" title={selected.cwd}>
                      <Folder size={11} />
                      <span>{cwdBasename(selected.cwd)}</span>
                    </span>
                    <span className="sc-head-sep" aria-hidden="true">
                      ·
                    </span>
                    <code className="plexus-mono-muted" title={selected.sessionId}>
                      {selected.sessionId}
                    </code>
                  </div>
                </div>

                <div className="plexus-row-gap" style={{ gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                  {onDuplicateSession ? (
                    <button
                      type="button"
                      className="plexus-btn-xs"
                      data-testid="session-duplicate-btn"
                      disabled={busyOp !== null}
                      title={msg.duplicateBtn}
                      onClick={() => {
                        setBusyOp("duplicate");
                        void Promise.resolve(onDuplicateSession(selected.sessionId)).finally(() =>
                          setBusyOp(null),
                        );
                      }}
                    >
                      <Copy size={11} />
                      <span>{msg.duplicateBtn}</span>
                    </button>
                  ) : null}
                  {onSwitchModel ? (
                    <button
                      type="button"
                      className="plexus-btn-xs"
                      data-testid="session-switch-model-btn"
                      disabled={selected.mode === "group"}
                      title={selected.mode === "group" ? msg.groupManagedHint : msg.switchModelBtn}
                      onClick={() => {
                        if (selected.mode === "group") return;
                        setSwitchModalOpen(true);
                      }}
                    >
                      <Cpu size={11} />
                      <span>{msg.switchModelBtn}</span>
                    </button>
                  ) : null}
                  {supportsNativeOpen(selected, onOpenNativeSession, onOpenSessionNative) ? (
                    <button
                      type="button"
                      className="plexus-btn-xs"
                      onClick={handleOpenNativeClick}
                    >
                      <ExternalLink size={11} />
                      <span>{msg.openNativeBtn}</span>
                    </button>
                  ) : null}
                  {selected.status === "running" && onCancelSession ? (
                    <button
                      type="button"
                      className="plexus-btn-danger-xs"
                      onClick={() => onCancelSession(selected.sessionId)}
                    >
                      <Square size={10} />
                      <span>{msg.cancelBtn}</span>
                    </button>
                  ) : null}
                  {onDeleteSession ? (
                    confirmDeleteId === selected.sessionId ? (
                      <>
                        <button
                          type="button"
                          className="plexus-btn-danger-xs"
                          data-testid="session-confirm-delete-btn"
                          onClick={() => {
                            setConfirmDeleteId(null);
                            void onDeleteSession(selected.sessionId);
                          }}
                        >
                          <Trash2 size={11} />
                          <span>
                            {selected.status === "running"
                              ? msg.stopAndDeleteBtn
                              : msg.confirmDeleteBtn}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="plexus-btn-xs"
                          aria-label="Cancel delete"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          ×
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="plexus-btn-xs"
                        data-testid="session-delete-btn"
                        aria-label={msg.deleteBtn}
                        disabled={selected.mode === "group"}
                        title={selected.mode === "group" ? msg.groupManagedHint : msg.deleteBtn}
                        onClick={() => {
                          if (selected.mode === "group") return;
                          setConfirmDeleteId(selected.sessionId);
                        }}
                      >
                        <Trash2 size={11} />
                        <span>{msg.deleteBtn}</span>
                      </button>
                    )
                  ) : null}
                </div>
              </div>

              <SessionTranscriptList
                entries={sessionTranscript}
                fallbackStreamText={fallbackStream}
                isRunning={selected.status === "running"}
                onBranchFromSeq={
                  onBranchSession
                    ? (seq) => onBranchSession(selected.sessionId, { upToSeq: seq })
                    : undefined
                }
              />

              {scopedMessages.length > 0 ? (
                <div className="sc-peer-bar">
                  <span className="plexus-section-label">
                    {msg.peerMessages} ({scopedMessages.length})
                  </span>
                </div>
              ) : null}

              {(() => {
                const ownerRunId =
                  selected.mode === "workflow"
                    ? (selected.parentSessionId?.startsWith("dwfrun_")
                        ? selected.parentSessionId
                        : selected.scopeId?.startsWith("run:")
                          ? selected.scopeId.slice(4)
                          : undefined)
                    : selected.scopeId?.startsWith("run:dwfrun_")
                      ? selected.scopeId.slice(4)
                      : undefined;
                const isWorkflowManaged = selected.mode === "workflow" || ownerRunId !== undefined;
                const ownerRun = ownerRunId
                  ? workflowRuns.find((r) => r.runId === ownerRunId)
                  : undefined;
                const canResumeOwner = Boolean(
                  ownerRunId &&
                    onResumeWorkflowRun &&
                    (ownerRun?.status === "stopped" || ownerRun?.status === "errored"),
                );
                const ownerStatusClass =
                  ownerRun?.status === "errored"
                    ? "is-errored"
                    : ownerRun?.status === "stopped"
                      ? "is-stopped"
                      : "";
                return (
                  <>
                    {isWorkflowManaged ? (
                      <div
                        className={`sc-workflow-owner-bar ${ownerStatusClass}`}
                        data-testid="workflow-session-owner-bar"
                      >
                        <div className="sc-workflow-owner-copy">
                          <div className="sc-workflow-owner-head">
                            <GitBranch size={12} />
                            <span>{msg.workflowOwnedBadge}</span>
                            {ownerRun?.name || ownerRunId ? (
                              <span className="plexus-badge">
                                {ownerRun?.name ?? ownerRunId}
                              </span>
                            ) : null}
                            {ownerRun ? (
                              <span className={`plexus-pill ${ownerRun.status}`}>
                                {ownerRun.status}
                              </span>
                            ) : null}
                          </div>
                          <div className="sc-workflow-owner-hint">{msg.workflowOwnedHint}</div>
                        </div>
                        <div className="sc-workflow-owner-actions">
                          {canResumeOwner && ownerRunId && onResumeWorkflowRun ? (
                            <button
                              type="button"
                              className="plexus-btn-xs plexus-btn-primary"
                              data-testid="workflow-session-resume-btn"
                              onClick={() => void onResumeWorkflowRun(ownerRunId)}
                            >
                              <Play size={11} />
                              <span>{msg.resumeWorkflowBtn}</span>
                            </button>
                          ) : null}
                          {ownerRunId && onOpenWorkflowRun ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              data-testid="workflow-session-open-btn"
                              onClick={() => onOpenWorkflowRun(ownerRunId)}
                            >
                              <ExternalLink size={11} />
                              <span>{msg.openWorkflowBtn}</span>
                            </button>
                          ) : null}
                          {onDuplicateSession ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              data-testid="workflow-session-duplicate-btn"
                              onClick={() => void onDuplicateSession(selected.sessionId)}
                            >
                              <Copy size={11} />
                              <span>{msg.duplicateStandaloneBtn}</span>
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}

                    <SessionComposer
                      disabled={isWorkflowManaged}
                      placeholder={isWorkflowManaged ? msg.workflowComposerLocked : undefined}
                      isRunning={selected.status === "running"}
                      skills={skills}
                      onCancel={
                        selected.status === "running" && onCancelSession
                          ? () => onCancelSession(selected.sessionId)
                          : undefined
                      }
                      onSend={async (req) => {
                        if (isWorkflowManaged) return;
                        if (onSendTurn) {
                          await onSendTurn(selected.sessionId, req);
                        } else if (onSendMessage && req.prompt.trim()) {
                          onSendMessage(selected.sessionId, req.prompt.trim());
                        }
                      }}
                    />
                  </>
                );
              })()}
            </div>
          ) : null}
        </div>
      )}

      {selected && onSwitchModel ? (
        <ModelSwitchModal
          open={switchModalOpen}
          subjectLabel={selected.role?.trim() || selected.sessionId}
          currentModel={modelLabel(selected)}
          runtimeCatalog={runtimeCatalog}
          availableModels={availableModels}
          catalogLoading={catalogLoading}
          onRefreshCatalog={onRefreshCatalog}
          isRunning={selected.status === "running"}
          onConfirm={(target) => onSwitchModel(selected.sessionId, target)}
          onClose={() => setSwitchModalOpen(false)}
        />
      ) : null}

      {railMenu
        ? (() => {
            const target = orderedSessions.find((s) => s.sessionId === railMenu.sessionId);
            if (!target) return null;
            return (
              <ContextMenu
                open
                x={railMenu.x}
                y={railMenu.y}
                ariaLabel={target.role || target.sessionId}
                onClose={() => setRailMenu(null)}
                items={[
                  ...(onRenameSession && target.mode !== "group"
                    ? [
                        {
                          id: "rename",
                          label: msg.renameBtn,
                          onSelect: () => {
                            onSelectSession?.(target.sessionId);
                            setTitleDraft(target.role?.trim() || target.sessionId);
                            setEditingTitle(true);
                          },
                        },
                      ]
                    : []),
                  ...(onDuplicateSession
                    ? [
                        {
                          id: "duplicate",
                          label: msg.duplicateBtn,
                          onSelect: () => void onDuplicateSession(target.sessionId),
                        },
                      ]
                    : []),
                  ...(target.status === "running" && onCancelSession
                    ? [
                        {
                          id: "cancel",
                          label: msg.cancelBtn,
                          onSelect: () => onCancelSession(target.sessionId),
                        },
                      ]
                    : []),
                  ...(onDeleteSession && target.mode !== "group"
                    ? [
                        {
                          id: "delete",
                          label:
                            target.status === "running" ? msg.stopAndDeleteBtn : msg.deleteBtn,
                          danger: true,
                          onSelect: () => void onDeleteSession(target.sessionId),
                        },
                      ]
                    : []),
                ]}
              />
            );
          })()
        : null}
    </section>
  );
}
