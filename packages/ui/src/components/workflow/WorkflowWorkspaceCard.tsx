import React, {
  memo,
  useCallback,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { ChevronRight, FileText, GitBranch, Search, SquareTerminal, Terminal } from "lucide-react";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import type { LoadWorkflowNodeResultFn } from "./workflowWorkspaceData.js";
import {
  formatAgo,
  formatOffset,
  rememberedOpen,
  setRememberedOpen,
} from "./workflowWorkspaceLogbook.js";
import {
  formatWorkflowMessage,
  formatWorkspaceBytes,
  formatWorkspaceDuration,
  isTimeoutError,
  workspaceCardStatus,
  type WorkspaceCardKind,
  type WorkspaceCardModel,
} from "./workflowWorkspaceTranscript.js";
import { WorkspaceCardBody } from "./WorkflowWorkspaceCardBody.js";
import { WorkspacePeek } from "./WorkflowWorkspacePeek.js";

const KIND_ICON: Record<WorkspaceCardKind, ReactNode> = {
  read: <FileText size={14} />,
  search: <Search size={14} />,
  git: <GitBranch size={14} />,
  terminal: <SquareTerminal size={14} />,
  step: <Terminal size={14} />,
};

interface WorkflowWorkspaceCardProps {
  card: WorkspaceCardModel;
  runId: string;
  run: WorkflowRunState | undefined;
  origin: number | undefined;
  now: number;
  enterDelayMs?: number;
  landed?: boolean;
  onLoadNodeResult?: LoadWorkflowNodeResultFn;
}

function fileBasename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : path;
}

function joined(parts: readonly ReactNode[]): ReactNode[] {
  const out: ReactNode[] = [];
  parts.forEach((part, index) => {
    if (part === null || part === undefined) return;
    if (out.length > 0) {
      out.push(<span aria-hidden="true" className="wf-ws-dot" key={`sep-${index}`} />);
    }
    out.push(<span key={index}>{part}</span>);
  });
  return out;
}

export const WorkflowWorkspaceCard = memo(function WorkflowWorkspaceCard({
  card,
  enterDelayMs,
  landed = false,
  now,
  onLoadNodeResult,
  origin,
  run,
  runId,
}: WorkflowWorkspaceCardProps) {
  const locale = usePlexusStore((s) => s.locale);
  const s = getMessages(locale).workflow.script;
  const { node, kind } = card;
  const { status, replayed } = workspaceCardStatus(node, run);
  const isRunning = status === "running";
  const exitCode = node.summary?.exitCode;
  const failed = status === "failed" || (exitCode !== undefined && exitCode !== 0);
  const durationMs = Math.max(0, node.updatedAt - node.createdAt);

  const expandable = kind !== "read";
  const persistKey = `${runId}:${card.key}`;
  const [open, setOpen] = useState(() => rememberedOpen(persistKey));

  const toggle = useCallback(() => {
    setOpen((previous) => {
      setRememberedOpen(persistKey, !previous);
      return !previous;
    });
  }, [persistKey]);

  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest("[data-ws-body],button,a") !== null) return;
      toggle();
    },
    [toggle],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    },
    [toggle],
  );

  const verb =
    kind === "read"
      ? s.verbRead
      : kind === "search"
        ? s.verbSearched
        : kind === "git"
          ? "git"
          : kind === "terminal"
            ? isRunning
              ? s.verbRunning
              : s.verbRan
            : s.verbStep;

  const object: ReactNode =
    kind === "read" ? (
      <span className="wf-ws-file-chip" title={card.primary}>
        <FileText size={11} />
        <span>{fileBasename(card.primary)}</span>
      </span>
    ) : kind === "search" ? (
      <span className="wf-ws-search-obj">
        <code className="wf-ws-code">{card.primary}</code>
        {card.secondary ? (
          <>
            <span className="wf-ws-search-in">{s.searchIn}</span>
            <code className="wf-ws-code">{card.secondary}</code>
          </>
        ) : null}
      </span>
    ) : kind === "git" ? (
      <code className="wf-ws-code">{card.primary.replace(/^git /, "")}</code>
    ) : kind === "terminal" ? (
      <code className="wf-ws-code">{card.command ?? card.primary}</code>
    ) : (
      <span className="wf-ws-step-obj">{card.primary}</span>
    );

  const statusWord =
    status === "failed"
      ? isTimeoutError(node.error)
        ? s.timedOut
        : (node.error?.code ?? s.failedStatus)
      : exitCode !== undefined
        ? formatWorkflowMessage(s.exitCodePrefix, { code: exitCode })
        : undefined;

  const statusNode =
    statusWord === undefined ? null : (
      <span
        className={`wf-swap wf-ws-status ${failed ? "is-failed" : "is-ok"}`}
        data-failed={failed ? "true" : undefined}
        data-testid="workflow-workspace-status"
        key={statusWord}
        title={
          status === "failed"
            ? (node.error?.message ?? node.error?.code)
            : failed
              ? card.command
              : undefined
        }
      >
        {statusWord}
      </span>
    );

  const replayedNode = replayed ? (
    <span
      className="wf-ws-replayed"
      data-testid="workflow-workspace-replayed"
      title={s.replayedHint}
    >
      {s.replayed}
    </span>
  ) : null;

  const bytes = node.summary?.resultBytes;
  const count = node.summary?.resultCount;
  const countNode =
    count === undefined ? null : (
      <b className="wf-ws-count">
        {formatWorkflowMessage(card.op === "grep" ? s.resultMatches : s.resultFiles, {
          count,
        })}
      </b>
    );

  const resultParts: ReactNode[] = isRunning
    ? [formatWorkflowMessage(s.startedAgo, { ago: formatAgo(now - node.createdAt) })]
    : status === "failed"
      ? [statusNode, formatWorkspaceDuration(durationMs)]
      : kind === "read"
        ? [
            <span className="wf-ws-path-inline" key="path">
              {card.primary}
            </span>,
            bytes === undefined ? null : formatWorkspaceBytes(bytes),
            replayedNode,
          ]
        : kind === "search"
          ? [countNode, formatWorkspaceDuration(durationMs), replayedNode]
          : kind === "terminal"
            ? [
                statusNode,
                formatWorkspaceDuration(durationMs),
                formatWorkspaceBytes(node.summary?.stdoutBytes ?? bytes ?? 0),
                replayedNode,
              ]
            : [
                countNode,
                bytes === undefined ? null : formatWorkspaceBytes(bytes),
                formatWorkspaceDuration(durationMs),
                replayedNode,
              ];

  if (node.inputTruncated) {
    resultParts.push(<span title={s.argsTruncated}>…</span>);
  }

  const style: CSSProperties | undefined =
    enterDelayMs !== undefined && enterDelayMs > 0
      ? { animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" }
      : undefined;

  const entryCls = [
    "wf-ws-entry wf-arrive",
    expandable ? "is-expandable" : "",
    landed ? "wf-ws-landed" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      aria-expanded={expandable ? open : undefined}
      className={entryCls}
      data-card-key={card.key}
      data-open={open ? "true" : undefined}
      data-ordinal={node.ordinal}
      data-phase-id={card.phase?.id}
      data-site-id={node.siteId}
      data-status={status}
      data-testid="workflow-workspace-card"
      onClick={expandable ? onClick : undefined}
      onKeyDown={expandable ? onKeyDown : undefined}
      role={expandable ? "button" : undefined}
      style={style}
      tabIndex={expandable ? 0 : undefined}
    >
      <span
        aria-hidden="true"
        className={`wf-ws-kind-tile ${failed ? "is-failed" : isRunning ? "is-running" : ""}`}
      >
        {KIND_ICON[kind]}
      </span>
      <div className="wf-ws-entry-main">
        <div className="wf-ws-entry-head">
          <span className={`wf-ws-verb ${isRunning ? "wf-ws-shine" : ""}`}>{verb}</span>
          {object}
          {expandable ? (
            <ChevronRight
              size={13}
              className={`wf-ws-chevron ${open ? "is-open" : ""}`}
            />
          ) : null}
        </div>
        <div className="wf-ws-entry-sub" data-testid="workflow-workspace-result">
          {joined(resultParts)}
        </div>
        {kind === "terminal" && !open && status === "completed" ? (
          <WorkspacePeek node={node} runId={runId} onLoadNodeResult={onLoadNodeResult} />
        ) : null}
        {expandable && open ? (
          <WorkspaceCardBody card={card} runId={runId} onLoadNodeResult={onLoadNodeResult} />
        ) : null}
      </div>
      <span className="wf-ws-when" data-testid="workflow-workspace-when">
        {isRunning ? (
          <>
            <span aria-hidden="true" className="wf-lamp-running wf-ws-live-dot" />
            <span>{s.now}</span>
          </>
        ) : origin === undefined ? null : (
          formatOffset(node.createdAt - origin)
        )}
      </span>
    </div>
  );
});
