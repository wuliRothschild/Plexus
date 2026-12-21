import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Check, GitBranch, GripVertical, ShieldCheck, Trash2, Users } from "lucide-react";
import {
  DEFAULT_TEAMWORK_STAGE_SPECS,
  resolveTeamStages,
  type TeamRun,
  type TeamworkStage,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";

export interface TeamworkViewProps {
  runs: TeamRun[];
  activeRunId?: string;
  onSelectRun?: (runId: string) => void;
  onRenameRun?: (runId: string, title: string) => void;
  onDeleteRun?: (runId: string) => void;
  onAdvanceStage?: (runId: string, nextStage: TeamworkStage) => void;
  onLoopBack?: (runId: string, targetStage: TeamworkStage) => void;
  onDelegateWorkflow?: (runId: string) => void;
  onDelegateKanban?: (runId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

/**
 * Large-Project Teamwork coordinator view supporting open N-stage pipelines,
 * connected metro-rail stage stepper, custom domain roles, drag-to-reorder roster & gates,
 * and configurable loopBackTo transitions.
 *
 * Strictly hides every OpenSpec badge, label, or control unless
 * `activeRun.specProvider === "openspec"`.
 */
export function TeamworkView({
  runs,
  activeRunId,
  onSelectRun,
  onRenameRun: _onRenameRun,
  onDeleteRun,
  onAdvanceStage,
  onLoopBack,
  onDelegateWorkflow,
  onDelegateKanban,
  onOpenSession,
}: TeamworkViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const allMsg = getMessages(locale);
  const msg = allMsg.teamwork;
  const activeRun = runs.find((r) => r.id === activeRunId) ?? runs[0];
  const [confirmDeleteRun, setConfirmDeleteRun] = useState(false);

  useEffect(() => {
    setConfirmDeleteRun(false);
  }, [activeRun?.id]);

  const getRosterId = useCallback((m: TeamRun["roster"][number]) => m.id, []);
  const getGateId = useCallback((g: TeamRun["gates"][number]) => g.id, []);
  const rosterSource = useMemo(() => activeRun?.roster ?? [], [activeRun?.roster]);
  const gatesSource = useMemo(() => activeRun?.gates ?? [], [activeRun?.gates]);
  const [orderedRoster, setRosterOrder] = usePersistedOrder(
    activeRun ? `team-roster.${activeRun.id}` : "team-roster.default",
    rosterSource,
    getRosterId,
  );
  const [orderedGates, setGatesOrder] = usePersistedOrder(
    activeRun ? `team-gates.${activeRun.id}` : "team-gates.default",
    gatesSource,
    getGateId,
  );
  const rosterSortable = useSortableList({
    scope: `team-roster:${activeRun?.id ?? "none"}`,
    ids: useMemo(() => orderedRoster.map((m) => m.id), [orderedRoster]),
    onReorder: (nextIds) => setRosterOrder(nextIds),
  });
  const gatesSortable = useSortableList({
    scope: `team-gates:${activeRun?.id ?? "none"}`,
    ids: useMemo(() => orderedGates.map((g) => g.id), [orderedGates]),
    onReorder: (nextIds) => setGatesOrder(nextIds),
  });

  if (!activeRun) {
    return (
      <section className="plexus-stage-root plexus-view-enter" aria-label={msg.title}>
        <WorkbenchViewHeader icon={<Users size={15} />} title={msg.title} />
        <div className="plexus-panel">
          <p className="plexus-mono-muted" style={{ margin: 0 }}>
            {msg.emptyHint}
          </p>
        </div>
      </section>
    );
  }

  const stages = resolveTeamStages(activeRun) ?? DEFAULT_TEAMWORK_STAGE_SPECS;
  const stageIdx = stages.findIndex((s) => s.id === activeRun.currentStage);
  const currentSpec = stageIdx >= 0 ? stages[stageIdx] : undefined;
  const nextStage =
    stageIdx >= 0 && stageIdx + 1 < stages.length ? stages[stageIdx + 1] : undefined;
  const loopBackTargets = currentSpec?.loopBackTo ?? [];

  const statusText =
    activeRun.status === "active"
      ? allMsg.sessions.runningStatus
      : activeRun.status === "completed"
        ? allMsg.sessions.completedStatus
        : activeRun.status === "blocked"
          ? allMsg.sessions.waitingStatus
          : allMsg.sessions.cancelledStatus;
  const semanticStatus =
    activeRun.status === "active"
      ? "running"
      : activeRun.status === "blocked"
        ? "waiting"
        : activeRun.status;

  return (
    <section className="plexus-stage-root plexus-view-enter" aria-label={msg.title}>
      <WorkbenchViewHeader
        icon={<Users size={15} />}
        title={activeRun.title}
        badge={
          <span className="plexus-badge" data-status={semanticStatus}>
            {statusText}
          </span>
        }
        meta={
          <>
            <span className="plexus-chip" data-spec-mode={activeRun.specProvider}>
              {msg.specBadges[activeRun.specProvider]}
            </span>
            {activeRun.specProvider === "openspec" && activeRun.specChangeId ? (
              <span className="plexus-chip">
                {msg.openspecChangePrefix}
                {activeRun.specChangeId}
              </span>
            ) : null}
            {activeRun.specProvider === "markdown" && activeRun.specChangeId ? (
              <span className="plexus-chip">
                {msg.markdownDocPrefix}
                {activeRun.specChangeId}
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            {runs.length > 1 && onSelectRun ? (
              <select
                aria-label={msg.title}
                className="plexus-select"
                value={activeRun.id}
                onChange={(e) => onSelectRun(e.target.value)}
              >
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title}
                  </option>
                ))}
              </select>
            ) : null}
            {nextStage && onAdvanceStage ? (
              <button
                type="button"
                className="plexus-btn-primary"
                onClick={() => onAdvanceStage(activeRun.id, nextStage.id)}
              >
                {msg.advanceToPrefix}
                {nextStage.label ?? nextStage.id}
              </button>
            ) : null}
            {onLoopBack
              ? loopBackTargets.map((targetId) => (
                  <button
                    key={targetId}
                    type="button"
                    className="plexus-btn-xs"
                    onClick={() => onLoopBack(activeRun.id, targetId)}
                  >
                    {msg.loopBackPrefix}
                    {stages.find((s) => s.id === targetId)?.label ?? targetId}
                  </button>
                ))
              : null}
            {onDelegateWorkflow ? (
              <button
                type="button"
                className="plexus-btn-xs"
                onClick={() => onDelegateWorkflow(activeRun.id)}
              >
                {msg.delegateWorkflowBtn}
              </button>
            ) : null}
            {onDelegateKanban ? (
              <button
                type="button"
                className="plexus-btn-xs"
                onClick={() => onDelegateKanban(activeRun.id)}
              >
                {msg.dispatchKanbanBtn}
              </button>
            ) : null}
            {onDeleteRun ? (
              confirmDeleteRun ? (
                <>
                  <button
                    type="button"
                    className="plexus-btn-danger-xs"
                    data-testid="team-confirm-delete-run-btn"
                    onClick={() => {
                      setConfirmDeleteRun(false);
                      onDeleteRun(activeRun.id);
                    }}
                  >
                    <Trash2 size={11} />
                    <span>{msg.confirmDeleteTeamBtn}</span>
                  </button>
                  <button
                    type="button"
                    className="plexus-btn-xs"
                    aria-label="Cancel delete team run"
                    onClick={() => setConfirmDeleteRun(false)}
                  >
                    ×
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="plexus-btn-xs"
                  data-testid="team-delete-run-btn"
                  aria-label={msg.deleteTeamAction}
                  title={msg.deleteTeamAction}
                  onClick={() => setConfirmDeleteRun(true)}
                >
                  <Trash2 size={11} />
                  <span>{msg.deleteTeamAction}</span>
                </button>
              )
            ) : null}
          </>
        }
      />

      <CollapsiblePanel
        title={msg.stagePipeline}
        icon={<GitBranch size={14} style={{ color: "var(--plexus-accent)" }} />}
        badge={stages.length}
        ariaLabel={msg.stagePipeline}
      >
        <div className="plexus-stage-stepper">
          {stages.map((stage, idx) => {
            const isCurrent = stage.id === activeRun.currentStage;
            const isDone = stageIdx >= 0 && idx < stageIdx;
            return (
              <React.Fragment key={stage.id}>
                <span
                  className="plexus-stage-pill"
                  data-active={isCurrent ? "true" : "false"}
                  data-state={isDone ? "done" : isCurrent ? "active" : "pending"}
                  title={stage.description ?? stage.mode}
                >
                  {isDone ? <Check size={10} aria-hidden="true" /> : null}
                  {isCurrent ? (
                    <span
                      className="plexus-status-dot"
                      data-status={semanticStatus}
                      data-running={activeRun.status === "active" ? "true" : "false"}
                      aria-hidden="true"
                    />
                  ) : null}
                  <span>{stage.label ?? stage.id}</span>
                </span>
                {idx < stages.length - 1 ? (
                  <span
                    className={`plexus-stage-connector${isDone ? " is-done" : ""}`}
                    aria-hidden="true"
                  />
                ) : null}
              </React.Fragment>
            );
          })}
        </div>
      </CollapsiblePanel>

      <CollapsiblePanel
        title={msg.roleRoster}
        icon={<Users size={14} style={{ color: "var(--plexus-slate)" }} />}
        badge={orderedRoster.length}
        ariaLabel={msg.roleRoster}
      >
        <ResizableViewport
          storageKey="teamwork-roster"
          defaultHeight={320}
          minHeight={160}
          className="plexus-table-viewport"
        >
          <div className="plexus-table-wrap">
            <table className="plexus-table">
              <tbody>
                {orderedRoster.map((member) => (
                  <tr
                    key={member.id}
                    className="plexus-sortable-item"
                    {...rosterSortable.getItemProps(member.id)}
                  >
                    <td>
                      <span className="plexus-row-nowrap" style={{ gap: 6 }}>
                        <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                        <strong className="plexus-row-title-ellipsis">{member.role}</strong>
                      </span>
                    </td>
                    <td>{member.name}</td>
                    <td>
                      {member.target ? (
                        <span className="plexus-chip">
                          {member.target.providerId}/{member.target.modelId}
                        </span>
                      ) : null}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {member.sessionId && onOpenSession ? (
                        <button
                          type="button"
                          className="plexus-btn-xs"
                          onClick={() => onOpenSession(member.sessionId!)}
                        >
                          {msg.sessionBtn}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ResizableViewport>
      </CollapsiblePanel>

      <CollapsiblePanel
        title={msg.verificationGates}
        icon={<ShieldCheck size={14} style={{ color: "var(--plexus-green)" }} />}
        badge={orderedGates.length}
        ariaLabel={msg.verificationGates}
      >
        <ResizableViewport
          storageKey="teamwork-gates"
          defaultHeight={320}
          minHeight={160}
          className="plexus-table-viewport"
        >
          <div className="plexus-table-wrap">
            <table className="plexus-table">
              <tbody>
                {orderedGates.map((gate) => (
                  <tr
                    key={gate.id}
                    className="plexus-sortable-item"
                    {...gatesSortable.getItemProps(gate.id)}
                  >
                    <td>
                      <span className="plexus-row-nowrap" style={{ gap: 6 }}>
                        <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                        <span className="plexus-chip">{gate.stage}</span>
                      </span>
                    </td>
                    <td>{gate.description}</td>
                    <td>
                      <span
                        className="plexus-badge"
                        data-status={gate.passed ? "passed" : "pending"}
                      >
                        {gate.passed ? msg.passed : msg.pending}
                      </span>
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {gate.verifierSessionId ? (
                        <span className="plexus-mono-muted">
                          {msg.verifierPrefix}
                          {gate.verifierSessionId}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ResizableViewport>
      </CollapsiblePanel>
    </section>
  );
}
