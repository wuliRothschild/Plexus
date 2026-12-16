import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GroupRoom, KanbanBoard, SessionRecord, TeamRun } from "@plexus/protocol";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import {
  ChevronDown,
  ChevronRight,
  FolderPlus,
  GripVertical,
  Pause,
  Play,
  Plus,
  Search,
  Settings,
  Trash2,
} from "lucide-react";
import {
  ContextMenu,
  HoverPreviewCard,
  getActivePlexusDrag,
  getEffectiveWorkflowStatus,
  getMessages,
  getWorkflowRunControlFlags,
  reorderById,
  usePersistedOrder,
  usePlexusStore,
  useSortableGroups,
  useSortableList,
  type HoverPreviewCardProps,
  type WorkflowMetaItem,
} from "@plexus/ui";
import { InlineRenameInput, buildWorkflowCardMenuItems } from "./workflow-card-menu.js";
import {
  enrichAndFilterWorkflows,
  formatRelativeTimestamp,
  formatShortCwd,
  formatTokensCompact,
  type EnrichedWorkflowItem,
} from "./workflow-grouping.js";

export type WorkbenchTabId =
  | "workflow"
  | "inbox"
  | "kanban"
  | "groups"
  | "teamwork"
  | "sessions"
  | "providers"
  | "settings";

export interface WorkbenchSidebarProps {
  activeTab: WorkbenchTabId;
  width: number;
  navItems: Array<{ id: WorkbenchTabId; label: string; icon: React.ReactNode }>;
  selectedRunId?: string;
  selectedBoardId?: string;
  selectedGroupId?: string;
  selectedTeamId?: string;
  selectedSessionId?: string;
  selectedProjectCwd: string | null;
  workflowSearch: string;
  inboxPendingCount: number;
  workflowRuns: WorkflowRunState[];
  workflowMeta: Record<string, WorkflowMetaItem>;
  kanbanBoards: KanbanBoard[];
  groups?: GroupRoom[];
  teamRuns: TeamRun[];
  sessions: SessionRecord[];
  busyRunActions: Record<string, "pause" | "resume">;
  confirmDeleteSidebarRunId?: string;
  onNavigateTab: (tab: WorkbenchTabId) => void;
  onNewWorkflow: () => void;
  onNewGroup?: () => void;
  onSelectRun: (runId: string) => void;
  onSelectBoard: (boardId: string) => void;
  onSelectGroup?: (groupId: string) => void;
  onRenameGroup?: (groupId: string, name: string) => void;
  onPauseGroup?: (groupId: string) => void;
  onResumeGroup?: (groupId: string) => void;
  onDeleteGroup?: (groupId: string) => void;
  onSelectTeam: (teamId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onCancelSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onCopySessionId?: (sessionId: string) => void;
  onSelectProjectCwd: (cwd: string | null) => void;
  onChangeSearch: (q: string) => void;
  onStopRun: (runId: string) => void;
  onResumeRun: (runId: string) => void;
  onRequestDeleteRun: (runId?: string) => void;
  onDeleteRun: (runId: string) => void;
  onReorderRuns: (orderedRunIds: string[]) => void;
  onAssignGroup: (runId: string, groupName: string | null) => void;
  onRenameRun?: (runId: string, title: string) => void;
  onSaveRunAsTemplate?: (runId: string) => void;
  onCopyRunId?: (runId: string) => void;
}

type PreviewPayload = Omit<HoverPreviewCardProps, "visible">;

const WF_DRAG_SCOPE = "sidebar-workflow-runs";

function useDelayedHoverPreview() {
  const [preview, setPreview] = useState<PreviewPayload | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hidePreview = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setPreview(null);
  }, []);

  const schedulePreview = useCallback(
    (el: HTMLElement, build: (rect: DOMRect) => Omit<PreviewPayload, "anchorRect">) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (getActivePlexusDrag()) return;
        const rect = el.getBoundingClientRect();
        setPreview({
          anchorRect: {
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            left: rect.left,
          },
          ...build(rect),
        });
      }, 240);
    },
    [],
  );

  useEffect(() => hidePreview, [hidePreview]);

  return { preview, schedulePreview, hidePreview };
}

export function WorkbenchSidebar({
  activeTab,
  width,
  navItems,
  selectedRunId,
  selectedBoardId,
  selectedGroupId,
  selectedTeamId,
  selectedSessionId,
  selectedProjectCwd,
  workflowSearch,
  inboxPendingCount,
  workflowRuns,
  workflowMeta,
  kanbanBoards,
  groups = [],
  teamRuns,
  sessions,
  busyRunActions,
  confirmDeleteSidebarRunId,
  onNavigateTab,
  onNewWorkflow,
  onNewGroup,
  onSelectRun,
  onSelectBoard,
  onSelectGroup,
  onRenameGroup,
  onPauseGroup,
  onResumeGroup,
  onDeleteGroup,
  onSelectTeam,
  onSelectSession,
  onCancelSession,
  onDeleteSession,
  onCopySessionId,
  onSelectProjectCwd,
  onChangeSearch,
  onStopRun,
  onResumeRun,
  onRequestDeleteRun,
  onDeleteRun,
  onReorderRuns,
  onAssignGroup,
  onRenameRun,
  onSaveRunAsTemplate,
  onCopyRunId,
}: WorkbenchSidebarProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale);

  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [editingGroupRunId, setEditingGroupRunId] = useState<string | null>(null);
  const [groupDraft, setGroupDraft] = useState("");
  const [renamingRunId, setRenamingRunId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [contextMenu, setContextMenu] = useState<{ runId: string; x: number; y: number } | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [groupRenameDraft, setGroupRenameDraft] = useState("");
  const [groupContextMenu, setGroupContextMenu] = useState<{
    groupId: string;
    x: number;
    y: number;
  } | null>(null);
  const { preview, schedulePreview, hidePreview } = useDelayedHoverPreview();

  const getBoardId = useCallback((b: KanbanBoard) => b.id, []);
  const [orderedBoards, setBoardOrder] = usePersistedOrder("kanban-boards", kanbanBoards, getBoardId);
  const boardSortable = useSortableList({
    scope: "sidebar-kanban-boards",
    ids: useMemo(() => orderedBoards.map((b) => b.id), [orderedBoards]),
    onReorder: (nextIds) => setBoardOrder(nextIds),
  });

  const getGroupId = useCallback((g: GroupRoom) => g.id, []);
  const [orderedGroups, setGroupOrder] = usePersistedOrder("plexus-groups", groups, getGroupId);
  const groupSortable = useSortableList({
    scope: "sidebar-plexus-groups",
    ids: useMemo(() => orderedGroups.map((g) => g.id), [orderedGroups]),
    disabled: renamingGroupId !== null,
    onReorder: (nextIds) => setGroupOrder(nextIds),
  });

  const getTeamId = useCallback((t: TeamRun) => t.id, []);
  const [orderedTeams, setTeamOrder] = usePersistedOrder("team-runs", teamRuns, getTeamId);
  const teamSortable = useSortableList({
    scope: "sidebar-team-runs",
    ids: useMemo(() => orderedTeams.map((t) => t.id), [orderedTeams]),
    onReorder: (nextIds) => setTeamOrder(nextIds),
  });

  const grouped = useMemo(
    () =>
      enrichAndFilterWorkflows({
        runs: workflowRuns,
        workflowMeta,
        selectedProjectCwd,
        searchQuery: workflowSearch,
        msg,
      }),
    [workflowRuns, workflowMeta, selectedProjectCwd, workflowSearch, msg],
  );

  const allRunIds = useMemo(() => grouped.allItems.map((item) => item.runId), [grouped.allItems]);
  const activeWorkflowCount = useMemo(
    () => grouped.allItems.filter((item) => item.run.status === "running").length,
    [grouped.allItems],
  );

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const resolveBucketGroupName = (bucketKey: string, items: EnrichedWorkflowItem[]): string | null =>
    bucketKey === "ungrouped" ? null : (items[0]?.groupName ?? bucketKey.replace(/^g:/, ""));

  const workflowSortable = useSortableGroups({
    scope: WF_DRAG_SCOPE,
    ids: allRunIds,
    axis: "vertical",
    disabled: editingGroupRunId !== null || renamingRunId !== null,
    onDropItem: ({ sourceId, targetId, targetGroup, edge }) => {
      const sourceItem = grouped.allItems.find((r) => r.runId === sourceId);
      const targetBucket = targetGroup
        ? grouped.groups.find((b) => b.key === targetGroup)
        : undefined;
      const targetGroupName = targetGroup
        ? resolveBucketGroupName(targetGroup, targetBucket?.items ?? [])
        : undefined;
      if (targetId && targetId !== sourceId && edge) {
        const nextOrder = reorderById(allRunIds, sourceId, targetId, edge);
        if (sourceItem && targetGroup !== undefined && sourceItem.groupName !== targetGroupName) {
          onAssignGroup(sourceId, targetGroupName ?? null);
        }
        onReorderRuns(nextOrder);
      } else if (sourceItem && targetGroup !== undefined && sourceItem.groupName !== targetGroupName) {
        onAssignGroup(sourceId, targetGroupName ?? null);
      }
    },
    onKeyboardReorder: (nextIds) => onReorderRuns(nextIds),
    onDragStateChange: (id) => {
      if (id) hidePreview();
    },
  });

  return (
    <aside
      className="plexus-agy-sidebar"
      style={{ width }}
      aria-label="Primary Navigation"
      data-testid="workbench-sidebar"
      onMouseLeave={hidePreview}
    >
      <button
        type="button"
        className="plexus-agy-new-btn"
        onClick={onNewWorkflow}
        data-testid="sidebar-new-workflow"
      >
        <span className="plexus-agy-new-btn-dot" aria-hidden="true">
          <Plus size={14} />
        </span>
        <span>{msg.app.newWorkflowBtn}</span>
      </button>

      <nav className="plexus-agy-nav" aria-label={msg.app.tabs.workflow}>
        {navItems.map((item) => {
          const isSelected = activeTab === item.id;
          let countBadge: number | undefined;
          if (item.id === "workflow" && activeWorkflowCount > 0) countBadge = activeWorkflowCount;
          if (item.id === "inbox" && inboxPendingCount > 0) countBadge = inboxPendingCount;
          if (item.id === "groups" && groups.length > 0) countBadge = groups.length;
          if (item.id === "sessions" && sessions.length > 0) countBadge = sessions.length;

          return (
            <button
              key={item.id}
              type="button"
              className="plexus-agy-nav-item"
              aria-selected={isSelected}
              data-testid={`nav-tab-${item.id}`}
              onClick={() => onNavigateTab(item.id)}
            >
              <span className="plexus-agy-nav-label">
                {item.icon}
                <span className="plexus-row-title-ellipsis">{item.label}</span>
              </span>
              {countBadge !== undefined ? (
                <span className="plexus-badge" style={{ fontSize: 10, padding: "1px 6px" }}>
                  {countBadge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Context-aware section strictly scoped to activeTab */}
      {activeTab === "workflow" ? (
        <div className="plexus-agy-sidebar-section" data-testid="sidebar-workflow-context">
          <div className="plexus-sidebar-tools">
            <select
              aria-label={msg.app.projectAll}
              data-testid="sidebar-project-filter"
              className="plexus-select"
              style={{ height: 28, fontSize: 11.5 }}
              value={selectedProjectCwd ?? ""}
              onChange={(e) => onSelectProjectCwd(e.target.value || null)}
            >
              <option value="">{msg.app.projectAll}</option>
              {grouped.projectCwds.map((cwd) => (
                <option key={cwd} value={cwd}>
                  {formatShortCwd(cwd) || cwd}
                </option>
              ))}
            </select>
            <div style={{ position: "relative" }}>
              <Search
                size={11}
                style={{
                  position: "absolute",
                  left: 8,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--plexus-muted)",
                  pointerEvents: "none",
                }}
              />
              <input
                type="search"
                data-testid="sidebar-workflow-search"
                className="plexus-input"
                style={{ height: 27, fontSize: 11.5, paddingLeft: 25 }}
                placeholder={msg.app.searchRunsPlaceholder}
                value={workflowSearch}
                onChange={(e) => onChangeSearch(e.target.value)}
              />
            </div>
          </div>

          <div className="plexus-agy-sidebar-list" onScroll={hidePreview}>
            {grouped.groups.length === 0 ? (
              <div className="plexus-mono-muted" style={{ padding: "10px 8px", fontSize: 11.5 }}>
                {msg.workflow.emptyRunHint}
              </div>
            ) : (
              grouped.groups.map((bucket) => {
                const isCollapsed = collapsedGroups[bucket.key] === true;
                return (
                  <div
                    key={bucket.key}
                    style={{ display: "flex", flexDirection: "column", gap: 2, marginBottom: 4 }}
                  >
                    <button
                      type="button"
                      className="plexus-agy-sidebar-section-head plexus-group-drop-target"
                      aria-expanded={!isCollapsed}
                      {...workflowSortable.getGroupProps(bucket.key)}
                      onClick={() => toggleGroup(bucket.key)}
                    >
                      <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                        {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                        <span className="plexus-row-title-ellipsis">{bucket.label}</span>
                      </span>
                      <span className="plexus-badge" style={{ fontSize: 10, padding: "0 5px" }}>
                        {bucket.items.length}
                      </span>
                    </button>

                    {!isCollapsed
                      ? bucket.items.map((item) => {
                          const isCurrent = selectedRunId === item.runId;
                          const controls = getWorkflowRunControlFlags(item.run);
                          const busy = busyRunActions[item.runId];
                          const confirmingDelete = confirmDeleteSidebarRunId === item.runId;
                          const editingGroup = editingGroupRunId === item.runId;
                          const effectiveStatus = getEffectiveWorkflowStatus(item.run);
                          const isRenaming = renamingRunId === item.runId;
                          const runItemProps = workflowSortable.getItemProps(item.runId, bucket.key);

                          return (
                            <div
                              key={item.runId}
                              role="button"
                              tabIndex={0}
                              className="plexus-run-item plexus-sortable-item"
                              aria-current={isCurrent ? "true" : undefined}
                              {...runItemProps}
                              onClick={() => {
                                if (!isRenaming) onSelectRun(item.runId);
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                hidePreview();
                                setContextMenu({ runId: item.runId, x: e.clientX, y: e.clientY });
                              }}
                              onKeyDown={(e) => {
                                runItemProps.onKeyDown(e);
                                if (e.defaultPrevented) return;
                                if (e.key === "Enter" || e.key === " ") {
                                  const t = e.target as HTMLElement;
                                  if (t.tagName === "INPUT" || t.tagName === "BUTTON") return;
                                  e.preventDefault();
                                  onSelectRun(item.runId);
                                }
                              }}
                              onMouseEnter={(e) => {
                                if (isRenaming) return;
                                const el = e.currentTarget;
                                schedulePreview(el, () => ({
                                  title: item.title,
                                  badge: msg.workflow.statusLabel[effectiveStatus],
                                  badgeStatus: effectiveStatus,
                                  subtitle: item.cwd || item.runId,
                                  rows: [
                                    {
                                      label: msg.workflow.phasesUnit,
                                      value: `${item.run.phases?.length ?? 0}`,
                                    },
                                    {
                                      label: "Tokens",
                                      value: item.spentTokens.toLocaleString(),
                                    },
                                    {
                                      label: msg.workflow.kpiSubagents,
                                      value: `${item.run.actors.length}`,
                                    },
                                    {
                                      label: msg.app.updatedLabel,
                                      value: formatRelativeTimestamp(
                                        item.updatedAt || item.createdAt,
                                        msg,
                                      ),
                                    },
                                  ],
                                  footer: msg.app.dragReorderHint,
                                }));
                              }}
                              onMouseLeave={hidePreview}
                            >
                              <div className="plexus-row-between" style={{ gap: 6, minWidth: 0 }}>
                                <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                                  <GripVertical
                                    size={11}
                                    className="plexus-drag-grip"
                                    aria-hidden="true"
                                  />
                                  <span
                                    className="plexus-status-dot"
                                    data-status={effectiveStatus}
                                    data-running={effectiveStatus === "running" ? "true" : "false"}
                                    aria-hidden="true"
                                  />
                                  {isRenaming ? (
                                    <InlineRenameInput
                                      value={renameDraft}
                                      placeholder={msg.app.renamePlaceholder}
                                      ariaLabel={msg.app.rename}
                                      onChange={setRenameDraft}
                                      onCommit={() => {
                                        const trimmed = renameDraft.trim();
                                        setRenamingRunId(null);
                                        if (trimmed && trimmed !== item.title) {
                                          onRenameRun?.(item.runId, trimmed);
                                        }
                                      }}
                                      onCancel={() => setRenamingRunId(null)}
                                    />
                                  ) : (
                                    <span
                                      className="plexus-row-title-ellipsis"
                                      style={{ fontSize: 12.2, fontWeight: 500 }}
                                    >
                                      {item.title}
                                    </span>
                                  )}
                                </span>
                                <span
                                  className="plexus-mono-muted"
                                  style={{ fontSize: 10, flexShrink: 0, whiteSpace: "nowrap" }}
                                >
                                  {formatRelativeTimestamp(item.updatedAt || item.createdAt, msg)}
                                </span>
                              </div>

                              <div
                                className="plexus-row-between"
                                style={{ gap: 6, marginTop: 2, minHeight: 22 }}
                              >
                                <span
                                  className="plexus-mono-muted plexus-row-title-ellipsis"
                                  style={{ fontSize: 10.5 }}
                                >
                                  {formatShortCwd(item.cwd) || item.runId.slice(0, 12)} ·{" "}
                                  {formatTokensCompact(item.spentTokens)} tok
                                </span>

                                <div
                                  className={`plexus-run-actions${confirmingDelete || editingGroup ? " is-pinned" : ""}`}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {confirmingDelete ? (
                                    <>
                                      <button
                                        type="button"
                                        className="plexus-btn-danger-xs"
                                        style={{ padding: "1px 6px", fontSize: 10 }}
                                        onClick={() => {
                                          onRequestDeleteRun(undefined);
                                          onDeleteRun(item.runId);
                                        }}
                                      >
                                        {controls.canPause
                                          ? msg.workflow.stopAndDeleteBtn
                                          : msg.workflow.confirmDeleteBtn}
                                      </button>
                                      <button
                                        type="button"
                                        className="plexus-btn-xs"
                                        style={{ padding: "1px 5px", fontSize: 10 }}
                                        onClick={() => onRequestDeleteRun(undefined)}
                                      >
                                        ×
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      {controls.canPause ? (
                                        <button
                                          type="button"
                                          className="plexus-run-action-btn"
                                          disabled={busy !== undefined}
                                          aria-label={msg.workflow.pauseBtn}
                                          title={msg.workflow.pauseBtn}
                                          onClick={() => onStopRun(item.runId)}
                                        >
                                          <Pause size={11} />
                                        </button>
                                      ) : controls.canResume ? (
                                        <button
                                          type="button"
                                          className="plexus-run-action-btn"
                                          disabled={busy !== undefined}
                                          aria-label={msg.workflow.resumeBtn}
                                          title={msg.workflow.resumeBtn}
                                          onClick={() => onResumeRun(item.runId)}
                                        >
                                          <Play size={11} />
                                        </button>
                                      ) : null}
                                      <button
                                        type="button"
                                        className="plexus-run-action-btn"
                                        aria-label={msg.app.groupAssign}
                                        title={msg.app.groupAssign}
                                        onClick={() => {
                                          setEditingGroupRunId(item.runId);
                                          setGroupDraft(item.groupName ?? "");
                                        }}
                                      >
                                        <FolderPlus size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        className="plexus-run-action-btn is-danger"
                                        aria-label={msg.workflow.deleteBtn}
                                        title={msg.workflow.deleteBtn}
                                        onClick={() => onRequestDeleteRun(item.runId)}
                                      >
                                        <Trash2 size={11} />
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>

                              {editingGroup ? (
                                <form
                                  className="plexus-row-gap"
                                  style={{ gap: 4, marginTop: 4 }}
                                  onClick={(e) => e.stopPropagation()}
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    onAssignGroup(item.runId, groupDraft.trim() || null);
                                    setEditingGroupRunId(null);
                                  }}
                                >
                                  <input
                                    type="text"
                                    className="plexus-input"
                                    style={{ height: 24, fontSize: 11, padding: "2px 6px" }}
                                    placeholder={msg.app.groupPlaceholder}
                                    value={groupDraft}
                                    onChange={(e) => setGroupDraft(e.target.value)}
                                    autoFocus
                                  />
                                  <button type="submit" className="plexus-btn-xs">
                                    ✓
                                  </button>
                                  <button
                                    type="button"
                                    className="plexus-btn-xs"
                                    onClick={() => setEditingGroupRunId(null)}
                                  >
                                    ×
                                  </button>
                                </form>
                              ) : null}

                              {effectiveStatus === "running" ? (
                                <span className="plexus-run-shimmer" aria-hidden="true" />
                              ) : null}
                            </div>
                          );
                        })
                      : null}
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : activeTab === "kanban" ? (
        <div className="plexus-agy-sidebar-section" data-testid="sidebar-kanban-context">
          <div className="plexus-agy-sidebar-section-head">
            <span>{msg.kanban.title}</span>
            <span className="plexus-badge">{orderedBoards.length}</span>
          </div>
          <div className="plexus-agy-sidebar-list">
            {orderedBoards.map((board) => (
              <button
                key={board.id}
                type="button"
                className="plexus-run-item plexus-sortable-item"
                aria-current={selectedBoardId === board.id ? "true" : undefined}
                {...boardSortable.getItemProps(board.id)}
                onClick={() => onSelectBoard(board.id)}
              >
                <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                  <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                  <span
                    className="plexus-row-title-ellipsis"
                    style={{ fontSize: 12.5, fontWeight: 500 }}
                  >
                    {board.name}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : activeTab === "groups" ? (
        <div className="plexus-agy-sidebar-section" data-testid="sidebar-groups-context">
          <div className="plexus-agy-sidebar-section-head">
            <span>{msg.group.title}</span>
            <div className="plexus-row-gap" style={{ gap: 4 }}>
              <span className="plexus-badge">{orderedGroups.length}</span>
              {onNewGroup ? (
                <button
                  type="button"
                  className="plexus-btn-xs"
                  title={msg.group.newGroupBtn}
                  data-testid="sidebar-new-group"
                  onClick={onNewGroup}
                >
                  <Plus size={11} />
                </button>
              ) : null}
            </div>
          </div>
          <div className="plexus-agy-sidebar-list" onScroll={hidePreview}>
            {orderedGroups.length === 0 ? (
              <div className="plexus-mono-muted" style={{ padding: "10px 8px", fontSize: 11.5 }}>
                {msg.group.emptyTitle}
              </div>
            ) : (
              orderedGroups.map((grp) => {
                const workingCount = grp.members.filter((m) => m.state === "working").length;
                const isRenaming = renamingGroupId === grp.id;
                const grpItemProps = groupSortable.getItemProps(grp.id);
                return (
                  <div
                    key={grp.id}
                    role="button"
                    tabIndex={0}
                    className="plexus-run-item plexus-sortable-item"
                    aria-current={selectedGroupId === grp.id ? "true" : undefined}
                    {...grpItemProps}
                    onClick={() => {
                      if (!isRenaming) onSelectGroup?.(grp.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      hidePreview();
                      setGroupContextMenu({ groupId: grp.id, x: e.clientX, y: e.clientY });
                    }}
                    onKeyDown={(e) => {
                      grpItemProps.onKeyDown(e);
                      if (e.defaultPrevented) return;
                      if (e.key === "Enter" || e.key === " ") {
                        const t = e.target as HTMLElement;
                        if (t.tagName === "INPUT" || t.tagName === "BUTTON") return;
                        e.preventDefault();
                        onSelectGroup?.(grp.id);
                      }
                    }}
                    onMouseEnter={(e) => {
                      if (isRenaming) return;
                      const el = e.currentTarget;
                      schedulePreview(el, () => ({
                        title: grp.name,
                        badge: grp.paused
                          ? msg.group.pausedBadge
                          : workingCount > 0
                            ? `${workingCount} ${msg.group.memberStates.working}`
                            : `${grp.members.length} ${msg.group.membersUnit}`,
                        badgeStatus: grp.paused ? "stopped" : workingCount > 0 ? "running" : "completed",
                        subtitle: grp.cwd,
                        rows: [
                          {
                            label: msg.group.dockMembersTab,
                            value: grp.members.map((m) => `@${m.alias}`).join(", ") || "—",
                          },
                          {
                            label: msg.group.channelsTitle,
                            value: grp.channels.map((c) => `#${c.name}`).join(" "),
                          },
                        ],
                        footer: msg.app.contextMenuHint,
                      }));
                    }}
                    onMouseLeave={hidePreview}
                  >
                    <div className="plexus-row-between" style={{ gap: 6, minWidth: 0 }}>
                      <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                        <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                        <span
                          className="plexus-status-dot"
                          data-status={grp.paused ? "stopped" : workingCount > 0 ? "running" : "completed"}
                          data-running={!grp.paused && workingCount > 0 ? "true" : "false"}
                          aria-hidden="true"
                        />
                        {isRenaming ? (
                          <InlineRenameInput
                            value={groupRenameDraft}
                            placeholder={msg.app.renamePlaceholder}
                            ariaLabel={msg.group.renameAction}
                            onChange={setGroupRenameDraft}
                            onCommit={() => {
                              const trimmed = groupRenameDraft.trim();
                              setRenamingGroupId(null);
                              if (trimmed && trimmed !== grp.name) {
                                onRenameGroup?.(grp.id, trimmed);
                              }
                            }}
                            onCancel={() => setRenamingGroupId(null)}
                          />
                        ) : (
                          <span
                            className="plexus-row-title-ellipsis"
                            style={{ fontSize: 12.5, fontWeight: 500 }}
                          >
                            {grp.name}
                          </span>
                        )}
                      </span>
                    </div>
                    <span
                      className="plexus-mono-muted plexus-row-title-ellipsis"
                      style={{ fontSize: 10.5, paddingLeft: 16 }}
                    >
                      {grp.members.length} {msg.group.membersUnit} · {grp.channels.length} #
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : activeTab === "teamwork" ? (
        <div className="plexus-agy-sidebar-section" data-testid="sidebar-teamwork-context">
          <div className="plexus-agy-sidebar-section-head">
            <span>{msg.teamwork.title}</span>
            <span className="plexus-badge">{orderedTeams.length}</span>
          </div>
          <div className="plexus-agy-sidebar-list">
            {orderedTeams.map((team) => (
              <button
                key={team.id}
                type="button"
                className="plexus-run-item plexus-sortable-item"
                aria-current={selectedTeamId === team.id ? "true" : undefined}
                {...teamSortable.getItemProps(team.id)}
                onClick={() => onSelectTeam(team.id)}
              >
                <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                  <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                  <span
                    className="plexus-row-title-ellipsis"
                    style={{ fontSize: 12.5, fontWeight: 500 }}
                  >
                    {team.title}
                  </span>
                </span>
                <span
                  className="plexus-mono-muted plexus-row-title-ellipsis"
                  style={{ fontSize: 11, paddingLeft: 16 }}
                >
                  {team.currentStage}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : activeTab === "sessions" ? (
        <SidebarSessionsSection
          sessions={sessions}
          selectedSessionId={selectedSessionId}
          msg={msg}
          locale={locale}
          onSelectSession={onSelectSession}
          onCancelSession={onCancelSession}
          onDeleteSession={onDeleteSession}
          onCopySessionId={onCopySessionId}
          schedulePreview={schedulePreview}
          hidePreview={hidePreview}
        />
      ) : null}

      <div className="plexus-agy-sidebar-footer">
        <button
          type="button"
          className="plexus-agy-nav-item"
          aria-selected={activeTab === "settings"}
          onClick={() => onNavigateTab("settings")}
          data-testid="nav-tab-settings"
        >
          <span className="plexus-agy-nav-label">
            <Settings size={14} />
            <span>{msg.app.settings}</span>
          </span>
        </button>
      </div>

      {preview ? <HoverPreviewCard visible {...preview} /> : null}
      {contextMenu ? (() => {
        const target = grouped.allItems.find((r) => r.runId === contextMenu.runId);
        if (!target) return null;
        return (
          <ContextMenu
            open
            x={contextMenu.x}
            y={contextMenu.y}
            ariaLabel={target.title}
            onClose={() => setContextMenu(null)}
            items={buildWorkflowCardMenuItems({
              run: target.run,
              msg,
              busy: busyRunActions[target.runId],
              onOpenCanvas: () => onSelectRun(target.runId),
              onStartRename: onRenameRun
                ? () => {
                    setEditingGroupRunId(null);
                    setRenamingRunId(target.runId);
                    setRenameDraft(target.meta.name ?? target.title);
                  }
                : undefined,
              onStartGroup: () => {
                setRenamingRunId(null);
                setEditingGroupRunId(target.runId);
                setGroupDraft(target.groupName ?? "");
              },
              onStop: () => onStopRun(target.runId),
              onResume: () => onResumeRun(target.runId),
              onSaveAsTemplate: onSaveRunAsTemplate
                ? () => onSaveRunAsTemplate(target.runId)
                : undefined,
              onCopyId: onCopyRunId ? () => onCopyRunId(target.runId) : undefined,
              onRequestDelete: () => onRequestDeleteRun(target.runId),
            })}
          />
        );
      })() : null}
      {groupContextMenu ? (() => {
        const target = groups.find((g) => g.id === groupContextMenu.groupId);
        if (!target) return null;
        return (
          <ContextMenu
            open
            x={groupContextMenu.x}
            y={groupContextMenu.y}
            ariaLabel={target.name}
            onClose={() => setGroupContextMenu(null)}
            items={[
              {
                id: "rename",
                label: msg.group.renameAction,
                onSelect: () => {
                  setRenamingGroupId(target.id);
                  setGroupRenameDraft(target.name);
                },
              },
              target.paused
                ? {
                    id: "resume",
                    label: msg.group.resumeBtn,
                    onSelect: () => onResumeGroup?.(target.id),
                  }
                : {
                    id: "pause",
                    label: msg.group.pauseBtn,
                    onSelect: () => onPauseGroup?.(target.id),
                  },
              {
                id: "delete",
                label: msg.group.deleteAction,
                danger: true,
                onSelect: () => onDeleteGroup?.(target.id),
              },
            ]}
          />
        );
      })() : null}
    </aside>
  );
}

function SidebarSessionsSection({
  sessions,
  selectedSessionId,
  msg,
  locale,
  onSelectSession,
  onCancelSession,
  onDeleteSession,
  onCopySessionId,
  schedulePreview,
  hidePreview,
}: {
  sessions: SessionRecord[];
  selectedSessionId?: string;
  msg: ReturnType<typeof getMessages>;
  locale: string;
  onSelectSession: (sessionId: string) => void;
  onCancelSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onCopySessionId?: (sessionId: string) => void;
  schedulePreview: (
    el: HTMLElement,
    build: (rect: DOMRect) => Omit<PreviewPayload, "anchorRect">,
  ) => void;
  hidePreview: () => void;
}) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "running" | "idle">("all");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [sessionContextMenu, setSessionContextMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
  } | null>(null);

  const getSessionId = useCallback((s: SessionRecord) => s.sessionId, []);
  const [orderedSessions, setSessionOrder] = usePersistedOrder("sessions", sessions, getSessionId);

  const sessionStatusLabel = (st: SessionRecord["status"]) => {
    if (st === "running") return msg.sessions.runningStatus;
    if (st === "waiting") return msg.sessions.waitingStatus;
    if (st === "completed") return msg.sessions.completedStatus;
    if (st === "failed") return msg.sessions.failedStatus;
    if (st === "cancelled") return msg.sessions.cancelledStatus;
    return msg.sessions.idleStatus;
  };

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orderedSessions.filter((sess) => {
      if (statusFilter === "running" && sess.status !== "running") return false;
      if (statusFilter === "idle" && sess.status === "running") return false;
      if (!q) return true;
      const haystack =
        `${sess.role ?? ""} ${sess.harnessId} ${sess.modelTarget.providerId} ${sess.modelTarget.modelId} ${sess.sessionId}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [orderedSessions, search, statusFilter]);

  const sessionSortable = useSortableList({
    scope: "sidebar-sessions",
    ids: useMemo(() => filteredSessions.map((s) => s.sessionId), [filteredSessions]),
    onReorder: (nextVisibleIds) => {
      const visibleSet = new Set(nextVisibleIds);
      const hidden = orderedSessions.map((s) => s.sessionId).filter((id) => !visibleSet.has(id));
      setSessionOrder([...nextVisibleIds, ...hidden]);
    },
    onDragStateChange: (id) => {
      if (id) hidePreview();
    },
  });

  return (
    <div className="plexus-agy-sidebar-section" data-testid="sidebar-sessions-context">
      <div className="plexus-agy-sidebar-section-head">
        <span>{msg.sessions.title}</span>
        <span className="plexus-badge">{filteredSessions.length}</span>
      </div>
      <div className="plexus-sidebar-tools">
        <div style={{ position: "relative" }}>
          <Search
            size={11}
            style={{
              position: "absolute",
              left: 8,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--plexus-muted)",
              pointerEvents: "none",
            }}
          />
          <input
            type="search"
            className="plexus-input"
            style={{ height: 27, fontSize: 11.5, paddingLeft: 25 }}
            placeholder={msg.sessions.searchPlaceholder}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="plexus-filter-pills">
          <button
            type="button"
            className={`plexus-filter-pill ${statusFilter === "all" ? "is-active" : ""}`}
            onClick={() => setStatusFilter("all")}
          >
            {msg.sessions.filterAll}
          </button>
          <button
            type="button"
            className={`plexus-filter-pill ${statusFilter === "running" ? "is-active" : ""}`}
            onClick={() => setStatusFilter("running")}
          >
            {msg.sessions.runningStatus}
          </button>
          <button
            type="button"
            className={`plexus-filter-pill ${statusFilter === "idle" ? "is-active" : ""}`}
            onClick={() => setStatusFilter("idle")}
          >
            {msg.sessions.idleStatus}
          </button>
        </div>
      </div>
      <div className="plexus-agy-sidebar-list" onScroll={hidePreview}>
        {filteredSessions.map((sess) => {
          const confirmingDelete = confirmDeleteId === sess.sessionId;
          return (
            <div
              key={sess.sessionId}
              role="button"
              tabIndex={0}
              className="plexus-run-item plexus-sortable-item"
              aria-current={selectedSessionId === sess.sessionId ? "true" : undefined}
              {...sessionSortable.getItemProps(sess.sessionId)}
              onClick={() => onSelectSession(sess.sessionId)}
              onKeyDown={(e) => {
                sessionSortable.getItemProps(sess.sessionId).onKeyDown(e);
                if (!e.defaultPrevented && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  onSelectSession(sess.sessionId);
                }
              }}
              onContextMenu={(e) => {
                if (!onDeleteSession && !onCancelSession && !onCopySessionId) return;
                e.preventDefault();
                hidePreview();
                setSessionContextMenu({
                  sessionId: sess.sessionId,
                  x: e.clientX,
                  y: e.clientY,
                });
              }}
              onMouseEnter={(e) => {
                const el = e.currentTarget;
                schedulePreview(el, () => ({
                  title: sess.role || sess.harnessId,
                  badge: sessionStatusLabel(sess.status),
                  badgeStatus: sess.status,
                  subtitle: sess.cwd || sess.sessionId,
                  rows: [
                    { label: "Harness", value: sess.harnessId },
                    {
                      label: msg.app.modelLabel,
                      value: `${sess.modelTarget.providerId}/${sess.modelTarget.modelId}`,
                    },
                    {
                      label: msg.app.sessionIdLabel,
                      value: sess.sessionId.slice(0, 18),
                    },
                    {
                      label: msg.app.updatedLabel,
                      value: formatRelativeTimestamp(sess.updatedAt, msg),
                    },
                  ],
                  footer: msg.sessions.reorderHint,
                }));
              }}
              onMouseLeave={hidePreview}
            >
              <div className="plexus-row-between" style={{ gap: 6, minWidth: 0 }}>
                <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                  <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                  <span
                    className="plexus-status-dot"
                    data-status={sess.status}
                    data-running={sess.status === "running" ? "true" : "false"}
                    aria-hidden="true"
                  />
                  <span
                    className="plexus-row-title-ellipsis"
                    style={{ fontSize: 12.2, fontWeight: 500 }}
                  >
                    {sess.role || sess.harnessId}
                  </span>
                </span>
                <span
                  className="plexus-badge"
                  data-status={sess.status}
                  style={{ fontSize: 10, padding: "1px 6px" }}
                >
                  {sessionStatusLabel(sess.status)}
                </span>
              </div>
              <div
                className="plexus-row-between"
                style={{ gap: 6, marginTop: 1, minHeight: 22 }}
              >
                <span
                  className="plexus-mono-muted plexus-row-title-ellipsis"
                  style={{ fontSize: 10.5, paddingLeft: 16 }}
                >
                  {sess.modelTarget.modelId}
                </span>
                <div
                  className="plexus-row-gap"
                  style={{ gap: 4, flexShrink: 0 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {!confirmingDelete ? (
                    <span
                      className="plexus-mono-muted"
                      style={{ fontSize: 10, flexShrink: 0, whiteSpace: "nowrap" }}
                    >
                      {formatRelativeTimestamp(sess.updatedAt, msg)}
                    </span>
                  ) : null}
                  {onDeleteSession ? (
                    <div
                      className={`plexus-run-actions${confirmingDelete ? " is-pinned" : ""}`}
                    >
                      {confirmingDelete ? (
                        <>
                          <button
                            type="button"
                            className="plexus-btn-danger-xs"
                            style={{ padding: "1px 6px", fontSize: 10 }}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              onDeleteSession(sess.sessionId);
                            }}
                          >
                            {sess.status === "running"
                              ? msg.sessions.stopAndDeleteBtn
                              : msg.sessions.confirmDeleteBtn}
                          </button>
                          <button
                            type="button"
                            className="plexus-btn-xs"
                            style={{ padding: "1px 5px", fontSize: 10 }}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            ×
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="plexus-run-action-btn is-danger"
                          aria-label={msg.sessions.deleteBtn}
                          title={msg.sessions.deleteBtn}
                          onClick={() => setConfirmDeleteId(sess.sessionId)}
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
              {sess.status === "running" ? (
                <span className="plexus-run-shimmer" aria-hidden="true" />
              ) : null}
            </div>
          );
        })}
      </div>
      {sessionContextMenu
        ? (() => {
            const target = sessions.find((s) => s.sessionId === sessionContextMenu.sessionId);
            if (!target) return null;
            return (
              <ContextMenu
                open
                x={sessionContextMenu.x}
                y={sessionContextMenu.y}
                ariaLabel={target.role || target.sessionId}
                onClose={() => setSessionContextMenu(null)}
                items={[
                  ...(target.status === "running" && onCancelSession
                    ? [
                        {
                          id: "cancel",
                          label: msg.sessions.cancelBtn,
                          onSelect: () => onCancelSession(target.sessionId),
                        },
                      ]
                    : []),
                  ...(onCopySessionId
                    ? [
                        {
                          id: "copy-id",
                          label: msg.sessions.copySessionId,
                          onSelect: () => onCopySessionId(target.sessionId),
                        },
                      ]
                    : []),
                  ...(onDeleteSession
                    ? [
                        {
                          id: "delete",
                          label:
                            target.status === "running"
                              ? msg.sessions.stopAndDeleteBtn
                              : msg.sessions.deleteBtn,
                          danger: true,
                          onSelect: () => setConfirmDeleteId(target.sessionId),
                        },
                      ]
                    : []),
                ]}
              />
            );
          })()
        : null}
    </div>
  );
}
