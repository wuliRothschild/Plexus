import React, { useMemo, useState } from "react";
import type { RuntimeModelCatalogEntry } from "@plexus/protocol";
import type {
  CreateWorkflowCausalityGraph,
  WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import {
  BookmarkPlus,
  GripVertical,
  Layers,
  LayoutGrid,
  Play,
  Plus,
  Trash2,
  Workflow,
} from "lucide-react";
import {
  ContextMenu,
  WorkflowHubView,
  WorkflowPauseButton,
  WorkflowRunDigest,
  getEffectiveWorkflowStatus,
  getMessages,
  getWorkflowRunControlFlags,
  reorderById,
  usePlexusStore,
  useSortableGroups,
  type SavedWorkflowHubItem,
  type WorkflowMetaItem,
  type WorkflowRunSettingsUpdate,
  type WorkflowSubView,
} from "@plexus/ui";
import { InlineRenameInput, buildWorkflowCardMenuItems } from "./workflow-card-menu.js";
import {
  enrichAndFilterWorkflows,
  formatRelativeTimestamp,
  formatShortCwd,
  formatTokensCompact,
} from "./workflow-grouping.js";

export interface WorkflowWorkbenchViewProps {
  subView: WorkflowSubView;
  workflowRuns: WorkflowRunState[];
  workflowGraphs: Record<string, CreateWorkflowCausalityGraph>;
  workflowMeta: Record<string, WorkflowMetaItem>;
  savedWorkflows: SavedWorkflowHubItem[];
  selectedRunId?: string;
  selectedProjectCwd: string | null;
  workflowSearch: string;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  busyRunActions: Record<string, "pause" | "resume">;
  composerOpen: boolean;
  quickScriptText: string;
  onChangeSubView: (view: WorkflowSubView) => void;
  onToggleComposer: () => void;
  onChangeQuickScript: (text: string) => void;
  onPrepareQuickScript: () => void;
  onOpenSaveComposerAsTemplate: () => void;
  onSelectRunCanvas: (runId: string) => void;
  onStopRun: (runId: string, source?: string) => void;
  onResumeRun: (runId: string) => void;
  onDeleteRun: (runId: string) => void;
  onReorderRuns?: (orderedRunIds: string[]) => void;
  onAssignGroup?: (runId: string, groupName: string | null) => void;
  onRenameRun?: (runId: string, title: string) => void;
  onCopyRunId?: (runId: string) => void;
  onUpdateSettings: (runId: string, next: WorkflowRunSettingsUpdate) => void;
  onInspectSidePane: (runId: string) => void;
  onOpenArtifact: (artifactId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenWorkspace: (phaseId: string) => void;
  onSelectPhase: (phaseId: string) => void;
  onSaveRunAsTemplate: (runId: string) => void;
  onPrepareTemplate: (item: SavedWorkflowHubItem) => void;
  onDeleteTemplate: (item: SavedWorkflowHubItem) => void;
  onCreateTemplate: () => void;
}

const OVERVIEW_DRAG_SCOPE = "overview-workflow-cards";

export function WorkflowWorkbenchView({
  subView,
  workflowRuns,
  workflowGraphs,
  workflowMeta,
  savedWorkflows,
  selectedRunId,
  selectedProjectCwd,
  workflowSearch,
  runtimeCatalog,
  availableModels,
  catalogLoading,
  onRefreshCatalog,
  busyRunActions,
  composerOpen,
  quickScriptText,
  onChangeSubView,
  onToggleComposer,
  onChangeQuickScript,
  onPrepareQuickScript,
  onOpenSaveComposerAsTemplate,
  onSelectRunCanvas,
  onStopRun,
  onResumeRun,
  onDeleteRun,
  onReorderRuns,
  onAssignGroup,
  onRenameRun,
  onCopyRunId,
  onUpdateSettings,
  onInspectSidePane,
  onOpenArtifact,
  onOpenSession,
  onOpenWorkspace,
  onSelectPhase,
  onSaveRunAsTemplate,
  onPrepareTemplate,
  onDeleteTemplate,
  onCreateTemplate,
}: WorkflowWorkbenchViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale);

  const [confirmOverviewDeleteId, setConfirmOverviewDeleteId] = useState<string | null>(null);
  const [renamingRunId, setRenamingRunId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [editingGroupRunId, setEditingGroupRunId] = useState<string | null>(null);
  const [groupDraft, setGroupDraft] = useState("");
  const [contextMenu, setContextMenu] = useState<{ runId: string; x: number; y: number } | null>(null);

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

  const allRunIds = useMemo(() => grouped.allItems.map((i) => i.runId), [grouped.allItems]);

  const metrics = useMemo(() => {
    let runningCount = 0;
    let subagentCount = 0;
    let totalTokens = 0;
    for (const item of grouped.filteredItems) {
      if (item.run.status === "running") runningCount += 1;
      subagentCount += item.run.actors.length;
      totalTokens += item.spentTokens;
    }
    return {
      runsCount: grouped.filteredItems.length,
      runningCount,
      subagentCount,
      totalTokens,
    };
  }, [grouped.filteredItems]);

  const overviewSortable = useSortableGroups({
    scope: OVERVIEW_DRAG_SCOPE,
    ids: allRunIds,
    axis: "grid",
    disabled: (!onReorderRuns && !onAssignGroup) || renamingRunId !== null || editingGroupRunId !== null,
    onDropItem: ({ sourceId, targetId, targetGroup, edge }) => {
      const sourceItem = grouped.allItems.find((r) => r.runId === sourceId);
      const targetBucket = targetGroup
        ? grouped.groups.find((b) => b.key === targetGroup)
        : undefined;
      const targetGroupName =
        targetGroup === undefined
          ? undefined
          : targetGroup === "ungrouped"
            ? null
            : (targetBucket?.items[0]?.groupName ?? targetGroup.replace(/^g:/, ""));
      if (targetId && targetId !== sourceId && edge) {
        const nextOrder = reorderById(allRunIds, sourceId, targetId, edge);
        if (sourceItem && targetGroup !== undefined && sourceItem.groupName !== targetGroupName) {
          onAssignGroup?.(sourceId, targetGroupName ?? null);
        }
        onReorderRuns?.(nextOrder);
      } else if (sourceItem && targetGroup !== undefined && sourceItem.groupName !== targetGroupName) {
        onAssignGroup?.(sourceId, targetGroupName ?? null);
      }
    },
    onKeyboardReorder: (nextIds) => onReorderRuns?.(nextIds),
  });

  const selectedRun = selectedRunId
    ? workflowRuns.find((r) => r.runId === selectedRunId)
    : undefined;
  const selectedGraph = selectedRunId ? workflowGraphs[selectedRunId] : undefined;
  const selectedMeta = selectedRunId ? workflowMeta[selectedRunId] : undefined;

  return (
    <div className="wf-workbench-root plexus-view-enter">
      {/* Recessed Segmented Control Bar (container-responsive, zero vertical text wrap) */}
      <div className="wf-subview-bar" data-testid="workflow-subview-bar">
        <div
          className="wf-subview-seg"
          role="tablist"
          aria-label={msg.app.tabs.workflow}
          data-no-overlay-scrollbar="true"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === "overview"}
            title={msg.workflow.subViewOverview}
            className={`wf-subview-btn${subView === "overview" ? " is-active" : ""}`}
            onClick={() => onChangeSubView("overview")}
            data-testid="subview-tab-overview"
          >
            <LayoutGrid size={13} />
            <span>{msg.workflow.subViewOverview}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === "canvas"}
            title={msg.workflow.subViewCanvas}
            className={`wf-subview-btn${subView === "canvas" ? " is-active" : ""}`}
            onClick={() => onChangeSubView("canvas")}
            data-testid="subview-tab-canvas"
          >
            <Workflow size={13} />
            <span>{msg.workflow.subViewCanvas}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === "templates"}
            title={msg.workflow.subViewTemplates}
            className={`wf-subview-btn${subView === "templates" ? " is-active" : ""}`}
            onClick={() => onChangeSubView("templates")}
            data-testid="subview-tab-templates"
          >
            <Layers size={13} />
            <span>{msg.workflow.subViewTemplates}</span>
          </button>
        </div>

        <div className="wf-subview-actions">
          {subView === "canvas" && selectedRun ? (
            <button
              type="button"
              className="plexus-btn-xs"
              style={{ height: 28, padding: "0 10px" }}
              title={msg.workflow.saveAsTemplateBtn}
              onClick={() => onSaveRunAsTemplate(selectedRun.runId)}
              data-testid="canvas-save-template-btn"
            >
              <BookmarkPlus size={12} />
              <span className="wf-action-label">{msg.workflow.saveAsTemplateBtn}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="plexus-btn-primary"
            style={{ height: 28, padding: "0 11px", fontSize: 12 }}
            title={msg.app.newWorkflowBtn}
            onClick={onToggleComposer}
            data-testid="toggle-quick-composer"
          >
            <Plus size={13} />
            <span className="wf-action-label">{msg.app.newWorkflowBtn}</span>
          </button>
        </div>
      </div>

      {/* Collapsible Quick Workflow Composer */}
      {composerOpen ? (
        <div className="plexus-panel plexus-view-enter" data-testid="workflow-quick-composer">
          <div className="plexus-row-between" style={{ marginBottom: 8, gap: 8 }}>
            <strong style={{ fontSize: 13 }}>{msg.workflow.quickLauncherTitle}</strong>
            <button
              type="button"
              className="plexus-btn-xs"
              onClick={onOpenSaveComposerAsTemplate}
              disabled={!quickScriptText.trim()}
              data-testid="composer-save-template-btn"
            >
              <BookmarkPlus size={12} />
              <span>{msg.workflow.saveAsTemplateBtn}</span>
            </button>
          </div>
          <textarea
            className="plexus-textarea"
            rows={5}
            value={quickScriptText}
            onChange={(e) => onChangeQuickScript(e.target.value)}
            placeholder={msg.workflow.quickScriptPlaceholder}
          />
          <div className="plexus-row-between" style={{ justifyContent: "flex-end", marginTop: 8 }}>
            <button
              type="button"
              className="plexus-btn plexus-btn-primary"
              disabled={!quickScriptText.trim()}
              onClick={onPrepareQuickScript}
              data-testid="composer-launch-btn"
            >
              {msg.workflow.quickLaunchBtn}
            </button>
          </div>
        </div>
      ) : null}

      {/* Sub-view 1: Overview */}
      {subView === "overview" ? (
        <div
          key="subview-overview"
          className="plexus-view-enter"
          style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}
          data-testid="workflow-overview-view"
        >
          <div className="wf-kpi-strip">
            <div className="wf-kpi-tile">
              <div className="wf-kpi-label">{msg.workflow.kpiRuns}</div>
              <div className="wf-kpi-value">{metrics.runsCount}</div>
            </div>
            <div className={`wf-kpi-tile${metrics.runningCount > 0 ? " is-accent" : ""}`}>
              <div className="wf-kpi-label">{msg.workflow.kpiRunning}</div>
              <div className="wf-kpi-value">{metrics.runningCount}</div>
            </div>
            <div className="wf-kpi-tile">
              <div className="wf-kpi-label">{msg.workflow.kpiSubagents}</div>
              <div className="wf-kpi-value">{metrics.subagentCount}</div>
            </div>
            <div className="wf-kpi-tile">
              <div className="wf-kpi-label">{msg.workflow.kpiTokens}</div>
              <div
                className="wf-kpi-value"
                title={metrics.totalTokens.toLocaleString()}
              >
                {formatTokensCompact(metrics.totalTokens)}
              </div>
            </div>
          </div>

          {grouped.groups.length === 0 ? (
            <div className="plexus-panel" style={{ padding: 28, textAlign: "center" }}>
              <p className="plexus-mono-muted" style={{ margin: "0 0 12px" }}>
                {msg.workflow.emptyRunHint}
              </p>
              <button
                type="button"
                className="plexus-btn plexus-btn-primary"
                onClick={() => onChangeSubView("templates")}
              >
                {msg.workflow.goTemplatesBtn}
              </button>
            </div>
          ) : (
            grouped.groups.map((bucket) => {
              return (
                <div
                  key={bucket.key}
                  style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
                >
                  <div
                    className="wf-overview-group-head"
                    {...overviewSortable.getGroupProps(bucket.key)}
                  >
                    <span className="plexus-section-label">{bucket.label}</span>
                    <span className="plexus-badge">{bucket.items.length}</span>
                  </div>

                  <div className="wf-overview-grid">
                    {bucket.items.map((item, idx) => {
                      const controls = getWorkflowRunControlFlags(item.run);
                      const effectiveStatus = getEffectiveWorkflowStatus(item.run);
                      const busy = busyRunActions[item.runId];
                      const isDeleting = confirmOverviewDeleteId === item.runId;
                      const isRenaming = renamingRunId === item.runId;
                      const isEditingGroup = editingGroupRunId === item.runId;
                      const isSelected = selectedRunId === item.runId;
                      return (
                        <div
                          key={item.runId}
                          className={`wf-overview-card plexus-sortable-item${isSelected ? " is-selected" : ""}`}
                          style={{ "--stagger-i": idx } as React.CSSProperties}
                          onClick={() => {
                            if (!isRenaming && !isEditingGroup) onSelectRunCanvas(item.runId);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setContextMenu({ runId: item.runId, x: e.clientX, y: e.clientY });
                          }}
                          data-testid={`overview-card-${item.runId}`}
                          {...overviewSortable.getItemProps(item.runId, bucket.key)}
                        >
                          <div className="wf-overview-card-head">
                            <span className="wf-overview-card-title-wrap">
                              <GripVertical
                                size={12}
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
                                <strong className="wf-overview-card-title" title={item.title}>
                                  {item.title}
                                </strong>
                              )}
                            </span>
                            <span className="plexus-badge" data-status={effectiveStatus}>
                              {msg.workflow.statusLabel[effectiveStatus]}
                            </span>
                          </div>

                          <div className="wf-overview-card-meta plexus-mono-muted">
                            <span title={item.cwd}>{formatShortCwd(item.cwd) || item.runId}</span>
                            <span>
                              {formatRelativeTimestamp(item.updatedAt || item.createdAt, msg)}
                            </span>
                          </div>

                          {isEditingGroup ? (
                            <form
                              className="plexus-row-gap"
                              style={{ gap: 4 }}
                              onClick={(e) => e.stopPropagation()}
                              onSubmit={(e) => {
                                e.preventDefault();
                                onAssignGroup?.(item.runId, groupDraft.trim() || null);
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

                          <div className="wf-overview-card-foot">
                            <span className="plexus-mono-muted plexus-row-title-ellipsis">
                              {item.run.phases?.length ?? 0} {msg.workflow.phasesUnit} ·{" "}
                              {formatTokensCompact(item.spentTokens)} tokens
                            </span>

                            <div
                              className="wf-overview-card-actions"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <WorkflowPauseButton
                                runId={item.runId}
                                source="ui:workbench-overview"
                                variant="card-icon"
                                iconSize={12}
                                canPause={controls.canPause}
                                disabled={busy !== undefined}
                                onConfirmStop={(id, source) => onStopRun(id, source)}
                              />
                              <button
                                type="button"
                                className="plexus-run-action-btn"
                                disabled={!controls.canResume || busy !== undefined}
                                aria-label={msg.workflow.resumeBtn}
                                title={msg.workflow.resumeBtn}
                                onClick={() => onResumeRun(item.runId)}
                              >
                                <Play size={12} />
                              </button>
                              <button
                                type="button"
                                className="plexus-run-action-btn"
                                aria-label={msg.workflow.saveAsTemplateBtn}
                                title={msg.workflow.saveAsTemplateBtn}
                                onClick={() => onSaveRunAsTemplate(item.runId)}
                              >
                                <BookmarkPlus size={12} />
                              </button>
                              {isDeleting ? (
                                <>
                                  <button
                                    type="button"
                                    className="plexus-btn-danger-xs"
                                    onClick={() => {
                                      setConfirmOverviewDeleteId(null);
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
                                    onClick={() => setConfirmOverviewDeleteId(null)}
                                  >
                                    {msg.workflow.cancelDeleteBtn}
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="plexus-run-action-btn is-danger"
                                  aria-label={msg.workflow.deleteBtn}
                                  title={msg.workflow.deleteBtn}
                                  onClick={() => setConfirmOverviewDeleteId(item.runId)}
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          </div>

                          {effectiveStatus === "running" ? (
                            <span className="plexus-run-shimmer" aria-hidden="true" />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : subView === "canvas" ? (
        <div key="subview-canvas" className="plexus-view-enter" data-testid="workflow-canvas-view">
          {selectedRun && selectedGraph ? (
            <WorkflowRunDigest
              run={selectedRun}
              graph={selectedGraph}
              title={selectedMeta?.name?.trim() || msg.workflow.defaultTitle}
              maxConcurrency={selectedMeta?.maxConcurrency}
              runtimeCatalog={runtimeCatalog}
              availableModels={availableModels}
              catalogLoading={catalogLoading}
              onRefreshCatalog={onRefreshCatalog}
              busyAction={busyRunActions[selectedRun.runId]}
              onStop={onStopRun}
              onResume={onResumeRun}
              onDelete={onDeleteRun}
              onUpdateSettings={onUpdateSettings}
              onInspectSidePane={onInspectSidePane}
              onOpenArtifact={onOpenArtifact}
              onOpenSession={onOpenSession}
              onOpenWorkspace={onOpenWorkspace}
              onSelectPhase={onSelectPhase}
            />
          ) : (
            <div className="plexus-panel" style={{ padding: 28, textAlign: "center" }}>
              <h3 style={{ margin: "0 0 6px", fontSize: 14 }}>{msg.workflow.noRunCanvasTitle}</h3>
              <p className="plexus-mono-muted" style={{ margin: "0 0 14px" }}>
                {msg.workflow.noRunCanvasHint}
              </p>
              <div className="plexus-row-gap" style={{ justifyContent: "center", gap: 8 }}>
                <button
                  type="button"
                  className="plexus-btn"
                  onClick={() => onChangeSubView("overview")}
                >
                  {msg.workflow.goOverviewBtn}
                </button>
                <button
                  type="button"
                  className="plexus-btn plexus-btn-primary"
                  onClick={() => onChangeSubView("templates")}
                >
                  {msg.workflow.goTemplatesBtn}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          key="subview-templates"
          className="plexus-view-enter"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
          data-testid="workflow-templates-view"
        >
          <WorkflowHubView
            items={savedWorkflows}
            onPrepareLaunch={onPrepareTemplate}
            onDeleteTemplate={onDeleteTemplate}
            onCreateTemplate={onCreateTemplate}
          />
        </div>
      )}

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
              onOpenCanvas: () => onSelectRunCanvas(target.runId),
              onStartRename: onRenameRun
                ? () => {
                    setEditingGroupRunId(null);
                    setRenamingRunId(target.runId);
                    setRenameDraft(target.meta.name ?? target.title);
                  }
                : undefined,
              onStartGroup: onAssignGroup
                ? () => {
                    setRenamingRunId(null);
                    setEditingGroupRunId(target.runId);
                    setGroupDraft(target.groupName ?? "");
                  }
                : undefined,
              onStop: () => onStopRun(target.runId, "ui:workbench-context-menu"),
              onResume: () => onResumeRun(target.runId),
              onSaveAsTemplate: () => onSaveRunAsTemplate(target.runId),
              onCopyId: onCopyRunId ? () => onCopyRunId(target.runId) : undefined,
              onRequestDelete: () => setConfirmOverviewDeleteId(target.runId),
            })}
          />
        );
      })() : null}
    </div>
  );
}
