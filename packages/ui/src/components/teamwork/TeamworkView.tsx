import React, { useCallback, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, GripVertical, Users } from "lucide-react";
import {
  DEFAULT_TEAMWORK_STAGE_SPECS,
  resolveTeamStages,
  type TeamRun,
  type TeamworkStage,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";

export interface TeamworkViewProps {
  runs: TeamRun[];
  activeRunId?: string;
  onSelectRun?: (runId: string) => void;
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

  const [stagesOpen, setStagesOpen] = useState(true);
  const [rosterOpen, setRosterOpen] = useState(true);
  const [gatesOpen, setGatesOpen] = useState(true);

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
      <section className="plexus-panel plexus-view-enter" aria-label={msg.title}>
        <div className="plexus-row-gap" style={{ gap: 8, marginBottom: 6 }}>
          <Users size={15} style={{ color: "var(--plexus-accent)" }} />
          <strong>{msg.title}</strong>
        </div>
        <p className="plexus-mono-muted" style={{ margin: 0 }}>
          {msg.emptyHint}
        </p>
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
    <section className="plexus-panel plexus-view-enter" aria-label={msg.title}>
      <div className="plexus-digest-header">
        <div className="plexus-row-gap" style={{ gap: 8, flexWrap: "wrap" }}>
          <Users size={15} style={{ color: "var(--plexus-accent)" }} />
          <strong>{activeRun.title}</strong>
          <span className="plexus-badge" data-status={semanticStatus}>
            {statusText}
          </span>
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
        </div>

        <div className="plexus-row-gap" style={{ flexWrap: "wrap", gap: 6 }}>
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
        </div>
      </div>

      <div className="plexus-confirm-section" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="plexus-collapsible-toggle"
          aria-expanded={stagesOpen}
          onClick={() => setStagesOpen((v) => !v)}
        >
          {stagesOpen ? (
            <ChevronDown size={13} className="plexus-collapsible-chevron" />
          ) : (
            <ChevronRight size={13} className="plexus-collapsible-chevron" />
          )}
          <span className="plexus-section-label">
            {msg.stagePipeline} ({stages.length})
          </span>
        </button>
        {stagesOpen ? (
          <div className="plexus-stage-stepper plexus-collapsible-body" style={{ marginTop: 6 }}>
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
        ) : null}
      </div>

      <div className="plexus-confirm-section" style={{ marginTop: 14 }}>
        <button
          type="button"
          className="plexus-collapsible-toggle"
          aria-expanded={rosterOpen}
          onClick={() => setRosterOpen((v) => !v)}
        >
          {rosterOpen ? (
            <ChevronDown size={13} className="plexus-collapsible-chevron" />
          ) : (
            <ChevronRight size={13} className="plexus-collapsible-chevron" />
          )}
          <span className="plexus-section-label">
            {msg.roleRoster} ({orderedRoster.length})
          </span>
        </button>
        {rosterOpen ? (
          <div className="plexus-table-wrap plexus-collapsible-body" style={{ marginTop: 6 }}>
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
        ) : null}
      </div>

      <div className="plexus-confirm-section" style={{ marginTop: 14 }}>
        <button
          type="button"
          className="plexus-collapsible-toggle"
          aria-expanded={gatesOpen}
          onClick={() => setGatesOpen((v) => !v)}
        >
          {gatesOpen ? (
            <ChevronDown size={13} className="plexus-collapsible-chevron" />
          ) : (
            <ChevronRight size={13} className="plexus-collapsible-chevron" />
          )}
          <span className="plexus-section-label">
            {msg.verificationGates} ({orderedGates.length})
          </span>
        </button>
        {gatesOpen ? (
          <div className="plexus-table-wrap plexus-collapsible-body" style={{ marginTop: 6 }}>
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
        ) : null}
      </div>
    </section>
  );
}
