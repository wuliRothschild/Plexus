import React, { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Hourglass, Repeat2, Terminal } from "lucide-react";
import type {
  CreateWorkflowCausalityGraph,
  WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { getEffectiveWorkflowStatus } from "./workflow-controls.js";
import { ZCodeLamp } from "./ZCodePrimitives.js";
import {
  useWorkflowRunWorkspace,
  type LoadWorkflowNodeResultFn,
  type LoadWorkflowWorkspaceFn,
} from "./workflowWorkspaceData.js";
import {
  buildWorkspaceChapters,
  transcriptOrigin,
  transcriptSummary,
  type WorkspaceChapter,
} from "./workflowWorkspaceLogbook.js";
import {
  buildWorkspaceCards,
  firstCardIndexOfPhase,
  formatWorkflowMessage,
  formatWorkspaceDuration,
} from "./workflowWorkspaceTranscript.js";
import { WorkflowWorkspaceCard } from "./WorkflowWorkspaceCard.js";

const CARD_STAGGER_MS = 24;
const CARD_STAGGER_CAP_MS = 360;

export interface WorkflowWorkspaceSidePaneProps {
  run: WorkflowRunState;
  graph: CreateWorkflowCausalityGraph | undefined;
  title?: string;
  focusPhaseId?: string;
  openedAt?: number;
  onLoadWorkspace?: LoadWorkflowWorkspaceFn;
  onLoadNodeResult?: LoadWorkflowNodeResultFn;
}

function lampStatusForRun(status: WorkflowRunState["status"]) {
  if (status === "completed") return "done";
  if (status === "running") return "running";
  if (status === "errored") return "failed";
  return "pending";
}

function WorkspaceNotStarted() {
  const locale = usePlexusStore((s) => s.locale);
  const s = getMessages(locale).workflow.script;
  return (
    <div className="wf-ws-empty wf-arrive" data-testid="workflow-workspace-not-started">
      <span className="wf-ws-empty-icon">
        <Hourglass size={22} />
      </span>
      <p className="wf-ws-empty-title">{s.notStartedTitle}</p>
      <p className="wf-ws-empty-body">{s.notStartedBody}</p>
    </div>
  );
}

function WorkspaceNotice({ text, testId }: { text: string; testId: string }) {
  return (
    <div className="wf-ws-empty wf-arrive" data-testid={testId}>
      <AlertTriangle size={26} style={{ color: "var(--plexus-muted)" }} />
      <p className="wf-ws-empty-body">{text}</p>
    </div>
  );
}

function ChapterHeader({ chapter }: { chapter: WorkspaceChapter }) {
  const locale = usePlexusStore((s) => s.locale);
  const s = getMessages(locale).workflow.script;
  if (!chapter.phase) return null;
  const stepsLabel =
    chapter.cards.length === 1
      ? s.stepsCountOne
      : formatWorkflowMessage(s.stepsCount, { count: chapter.cards.length });

  return (
    <div
      className="wf-ws-chapter wf-arrive"
      data-phase-id={chapter.phase.id}
      data-round={chapter.round}
      data-testid="workflow-workspace-chapter"
    >
      <span className="wf-ws-chapter-name">{chapter.phase.name ?? chapter.phase.id}</span>
      {chapter.round > 1 ? (
        <span className="wf-ws-chapter-round">
          <Repeat2 size={10} />
          <span>{chapter.round}</span>
        </span>
      ) : null}
      <span aria-hidden="true" className="wf-ws-rule" />
      <span className="wf-ws-chapter-meta">
        {stepsLabel} · {formatWorkspaceDuration(chapter.endedAt - chapter.startedAt)}
      </span>
    </div>
  );
}

export const WorkflowWorkspaceSidePane = memo(function WorkflowWorkspaceSidePane({
  run,
  graph,
  title,
  focusPhaseId,
  openedAt,
  onLoadWorkspace,
  onLoadNodeResult,
}: WorkflowWorkspaceSidePaneProps) {
  const locale = usePlexusStore((s) => s.locale);
  const wfMsg = getMessages(locale).workflow;
  const s = wfMsg.script;

  const workspace = useWorkflowRunWorkspace({
    runId: run.runId,
    refreshSignal: run.lastEventSequence,
    loader: onLoadWorkspace,
  });

  const cards = useMemo(
    () => buildWorkspaceCards(workspace.nodes, graph),
    [graph, workspace.nodes],
  );
  const chapters = useMemo(() => buildWorkspaceChapters(cards), [cards]);
  const origin = useMemo(() => transcriptOrigin(cards), [cards]);

  const runningCount = cards.filter((card) => card.node.status === "running").length;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (runningCount === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [runningCount]);

  const summary = useMemo(() => transcriptSummary(cards, now), [cards, now]);

  const listRef = useRef<HTMLDivElement>(null);
  const landingKey =
    focusPhaseId !== undefined ? `${focusPhaseId}@${openedAt ?? 0}` : undefined;
  const landedIndex = useMemo(
    () => (focusPhaseId === undefined ? -1 : firstCardIndexOfPhase(cards, focusPhaseId)),
    [cards, focusPhaseId],
  );
  const landedKey = landedIndex < 0 ? undefined : cards[landedIndex]?.key;
  const landedOnceRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (landingKey === undefined || !workspace.loaded) return;
    if (landedOnceRef.current === landingKey) return;
    landedOnceRef.current = landingKey;
    const list = listRef.current;
    if (!list) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reduced ? "auto" : "smooth";
    const target =
      landedKey === undefined
        ? null
        : (Array.from(list.querySelectorAll<HTMLElement>("[data-card-key]")).find(
            (el) => el.dataset.cardKey === landedKey,
          ) ?? null);
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior, block: "start" });
    } else if (typeof list.scrollTo === "function") {
      list.scrollTo({ top: list.scrollHeight, behavior });
    }
  }, [landedKey, landingKey, workspace.loaded]);

  const initialCountRef = useRef<number | null>(null);
  useEffect(() => {
    initialCountRef.current = null;
  }, [run.runId]);
  if (initialCountRef.current === null && workspace.loaded) {
    initialCountRef.current = cards.length;
  }
  const initialCount = initialCountRef.current ?? 0;

  const resolvedTitle = title?.trim() || wfMsg.tabWorkspace;

  let body: ReactNode;
  if (workspace.unavailable) {
    body = <WorkspaceNotice testId="workflow-workspace-unavailable" text={s.unavailable} />;
  } else if (workspace.error !== null && !workspace.loaded) {
    body = (
      <WorkspaceNotice
        testId="workflow-workspace-error"
        text={formatWorkflowMessage(s.loadFailed, { error: workspace.error })}
      />
    );
  } else if (workspace.loaded && cards.length === 0) {
    body = <WorkspaceNotStarted />;
  } else {
    let index = 0;
    body = (
      <div className="wf-ws-list wf-motion" data-testid="workflow-workspace-list" ref={listRef}>
        {chapters.map((chapter) => (
          <Fragment key={chapter.key}>
            <ChapterHeader chapter={chapter} />
            {chapter.cards.map((card) => {
              const position = index;
              index += 1;
              return (
                <WorkflowWorkspaceCard
                  card={card}
                  enterDelayMs={
                    position < initialCount
                      ? Math.min(CARD_STAGGER_MS * position, CARD_STAGGER_CAP_MS)
                      : 0
                  }
                  key={card.key}
                  landed={card.key === landedKey && landingKey !== undefined}
                  now={card.node.status === "running" ? now : 0}
                  onLoadNodeResult={onLoadNodeResult}
                  origin={origin}
                  run={run}
                  runId={run.runId}
                />
              );
            })}
          </Fragment>
        ))}
        {workspace.truncated ? (
          <p className="wf-ws-truncated" data-testid="workflow-workspace-truncated">
            {formatWorkflowMessage(s.listTruncated, { count: cards.length })}
          </p>
        ) : null}
      </div>
    );
  }

  const summaryParts: string[] = [];
  if (workspace.loaded && cards.length > 0) {
    if (summary.phases > 0) {
      summaryParts.push(
        summary.phases === 1
          ? s.phasesCountOne
          : formatWorkflowMessage(s.phasesCount, { count: summary.phases }),
      );
    }
    summaryParts.push(
      summary.steps === 1
        ? s.stepsCountOne
        : formatWorkflowMessage(s.stepsCount, { count: summary.steps }),
    );
    summaryParts.push(formatWorkspaceDuration(summary.durationMs));
  }

  return (
    <div
      className="wf-ws-pane"
      data-testid="workflow-workspace-pane"
      data-workflow-run-id={run.runId}
    >
      <div className="wf-ws-head wf-motion">
        <div className="wf-ws-head-row">
          <span aria-hidden="true" className="wf-ws-head-tile wf-arrive">
            <Terminal size={15} />
          </span>
          <div className="wf-ws-head-titles">
            <span className="wf-ws-eyebrow">{s.eyebrow}</span>
            <span className="wf-ws-title" data-testid="workflow-workspace-title">
              {resolvedTitle}
            </span>
          </div>
          <span className="wf-ws-head-status" data-testid="workflow-workspace-run-status">
            {(() => {
              const effectiveStatus = getEffectiveWorkflowStatus(run);
              return (
                <>
                  <ZCodeLamp
                    status={effectiveStatus === "waiting" ? undefined : lampStatusForRun(run.status)}
                    holeState={effectiveStatus === "waiting" ? "waiting" : undefined}
                  />
                  <span className={`wf-status-text is-${effectiveStatus} wf-swap`} key={effectiveStatus}>
                    {wfMsg.statusLabel[effectiveStatus]}
                  </span>
                </>
              );
            })()}
          </span>
        </div>
        {summaryParts.length > 0 ? (
          <div className="wf-ws-summary" data-testid="workflow-workspace-summary">
            {summaryParts.map((part, idx) => (
              <Fragment key={idx}>
                {idx > 0 ? <span aria-hidden="true" className="wf-ws-dot" /> : null}
                <span className={idx === summaryParts.length - 1 ? "wf-ws-mono-num" : undefined}>
                  {part}
                </span>
              </Fragment>
            ))}
          </div>
        ) : null}
      </div>
      {body}
    </div>
  );
});
