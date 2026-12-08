import React from "react";
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  Loader2,
  PenLine,
  Terminal,
  XCircle,
} from "lucide-react";
import type {
  StepRunStatus,
  TimelineInk,
  TimelinePill,
  WorkflowRunArtifactSummary,
} from "@plexus/workflow-engine/projections";
import { WorkflowAgentFace, resolveFaceColor } from "../workflow-timeline/WorkflowAgentFace.js";
import type { PillPartition } from "./zcode-geometry.js";

const INK_STROKE: Record<TimelineInk, string> = {
  faint: "var(--wf-trace)",
  march: "var(--wf-warning)",
  strong: "var(--wf-trace-strong)",
};

export function ZCodeLamp({
  status,
  holeState,
  className,
  style,
}: {
  status?: StepRunStatus;
  holeState?: "open" | "waiting" | "filled";
  className?: string;
  style?: React.CSSProperties;
}) {
  if (holeState !== undefined && holeState !== "filled") {
    return (
      <span
        aria-hidden="true"
        className={`wf-lamp wf-lamp-hole ${holeState === "waiting" ? "wf-lamp-hole-waiting" : ""} ${className ?? ""}`}
        data-lamp={`hole-${holeState}`}
        style={style}
      />
    );
  }
  const st = status ?? "pending";
  return (
    <span
      aria-hidden="true"
      className={`wf-lamp wf-lamp-${st} ${st === "running" ? "wf-lamp-running" : ""} ${className ?? ""}`}
      data-lamp={st}
      style={style}
    />
  );
}

export function ZCodeMarchLight({
  d,
  from,
  id,
  to,
}: {
  d: string;
  from: { x: number; y: number };
  id: string;
  to: { x: number; y: number };
}) {
  const vertical = from.x === to.x;
  return (
    <>
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={id}
          x1={vertical ? 0 : from.x}
          x2={vertical ? 0 : to.x}
          y1={vertical ? from.y : 0}
          y2={vertical ? to.y : 0}
        >
          <stop offset={0} stopColor="var(--wf-warning)" stopOpacity={0} />
          <stop offset={0.8} stopColor="var(--wf-warning)" />
        </linearGradient>
      </defs>
      <path
        className="wf-lit"
        d={d}
        data-testid="workflow-march-light"
        fill="none"
        stroke={`url(#${id})`}
      />
    </>
  );
}

export function ZCodeStreamChevrons({
  count = 3,
  direction = "right",
  ink,
  x,
  y,
}: {
  count?: number;
  direction?: "left" | "right" | "down";
  ink: TimelineInk;
  x: number;
  y: number;
}) {
  const step = 5;
  const spread = 1.3;
  const wing = 3.2;
  const dir = direction === "left" ? -1 : 1;
  const animated = ink === "march";
  const paths = Array.from({ length: count }, (_, idx) => {
    const offset = (idx - (count - 1) / 2) * step * dir;
    if (direction === "down") {
      const cy = y + offset;
      return `M${x - wing},${cy - spread} L${x},${cy + spread} L${x + wing},${cy - spread}`;
    }
    const cx = x + offset;
    return `M${cx - spread * dir},${y - wing} L${cx + spread * dir},${y} L${cx - spread * dir},${y + wing}`;
  });
  return (
    <g aria-hidden="true" data-stream-ink={ink} data-testid="workflow-stream-chevrons">
      {paths.map((d, idx) => (
        <path
          key={d}
          className={`wf-ink ${animated ? "wf-stream-flow" : ""}`}
          d={d}
          fill="none"
          stroke={INK_STROKE[ink]}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.35}
          style={animated ? { animationDelay: `${idx * 0.15}s` } : undefined}
        />
      ))}
    </g>
  );
}

export function ZCodeStreamChevronsBox({
  count = 3,
  direction = "right",
  ink,
  style,
}: {
  count?: number;
  direction?: "left" | "right" | "down";
  ink: TimelineInk;
  style?: React.CSSProperties;
}) {
  const vertical = direction === "down";
  const span = (count - 1) * 5 + 2 * 3.2 + 2;
  const width = vertical ? 2 * 3.2 + 2 : span;
  const height = vertical ? span : 2 * 3.2 + 2;
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`${-width / 2} ${-height / 2} ${width} ${height}`}
      style={{
        position: "absolute",
        pointerEvents: "none",
        overflow: "visible",
        transform: "translate(-50%, -50%)",
        ...style,
      }}
    >
      <ZCodeStreamChevrons count={count} direction={direction} ink={ink} x={0} y={0} />
    </svg>
  );
}

export function ZCodeHoleFillMark({ holeId }: { holeId: string }) {
  return (
    <span className="wf-hole-fill-mark" data-fill-head={holeId} data-testid="workflow-hole-fill-mark">
      <PenLine size={10} />
    </span>
  );
}

export function ZCodeAgentPill({
  pill,
  name,
  size = "md",
  enterDelayMs,
  onOpen,
  children,
  trailing,
}: {
  pill: TimelinePill;
  name: string;
  size?: "md" | "row";
  enterDelayMs?: number;
  onOpen?: () => void;
  children?: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  const isAgent = pill.laneClass === "agent";
  const isDoneAgent = isAgent && pill.status === "done";
  const visited = pill.status !== undefined && pill.status !== "pending";
  const showStatusMark = visited && !isDoneAgent;
  const hasTail = showStatusMark || onOpen !== undefined;
  const avatarColor = isAgent ? resolveFaceColor(pill.avatarIndex, name) : undefined;
  const faceSize = size === "row" ? 14 : 16;

  const pillStyle = {
    ...(avatarColor ? { "--wf-avatar": avatarColor } : {}),
    ...(enterDelayMs && enterDelayMs > 0
      ? { animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" as const }
      : {}),
  } as React.CSSProperties;

  const body = (
    <>
      {isAgent ? (
        <span className="wf-pill-avatar">
          <WorkflowAgentFace
            avatarIndex={pill.avatarIndex}
            status={pill.status}
            size={faceSize}
            label={name}
            showBadge={true}
          />
        </span>
      ) : (
        <span className="wf-pill-avatar is-workspace">
          <Terminal size={faceSize - 1} />
        </span>
      )}
      <span className={`wf-pill-name ${visited ? "is-active" : ""}`}>{name}</span>
      {children}
      {hasTail ? (
        <span className="wf-pill-tail" data-testid="workflow-pill-tail">
          {showStatusMark ? (
            <span className={`wf-mark wf-mark-${pill.status}`} data-testid="workflow-pill-status">
              {pill.status === "running" ? (
                <Loader2 size={13} className="wf-spin" />
              ) : pill.status === "done" ? (
                <CheckCircle2 size={13} />
              ) : (
                <XCircle size={13} />
              )}
            </span>
          ) : null}
          {onOpen ? (
            <span aria-hidden="true" className="wf-pill-go">
              <ArrowUpRight size={13} />
            </span>
          ) : null}
        </span>
      ) : null}
      {trailing}
    </>
  );

  if (onOpen) {
    return (
      <button
        type="button"
        className={`wf-pill wf-agent-pill wf-pill-open wf-arrive ${size === "row" ? "is-row" : "is-md"}`}
        data-agent-open="true"
        data-agent-status={pill.status ?? "pending"}
        data-phase-id={pill.workspace?.phaseId}
        data-pill-size={size}
        data-testid="workflow-agent-pill"
        data-workspace-open={pill.workspace ? "true" : undefined}
        onClick={onOpen}
        style={pillStyle}
        title={name}
      >
        {body}
      </button>
    );
  }

  return (
    <div
      className={`wf-pill wf-agent-pill wf-arrive ${size === "row" ? "is-row" : "is-md"}`}
      data-agent-status={pill.status ?? "pending"}
      data-pill-size={size}
      data-testid="workflow-agent-pill"
      style={pillStyle}
      title={name}
    >
      {body}
    </div>
  );
}

export function ZCodeMoreRow({
  partition,
  label,
  enterDelayMs,
  doorOpen,
  onToggle,
}: {
  partition: PillPartition;
  label: string;
  enterDelayMs?: number;
  doorOpen?: boolean;
  onToggle?: () => void;
}) {
  const deck = partition.overflow.slice(0, 3);
  const style =
    enterDelayMs && enterDelayMs > 0
      ? { animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" as const }
      : undefined;

  const content = (
    <>
      <span className="wf-more-deck" data-testid="workflow-more-deck">
        {deck.map((item) => {
          const itemName = item.runtimeName ?? item.lane.name ?? item.lane.id;
          return (
            <span key={item.key} className="wf-more-face">
              <WorkflowAgentFace
                avatarIndex={item.avatarIndex}
                status={item.status}
                size={16}
                label={itemName}
                showBadge={false}
              />
            </span>
          );
        })}
      </span>
      <span className={`wf-pill-name ${doorOpen ? "is-active" : ""}`}>{label}</span>
      {!doorOpen && partition.counts.failed > 0 ? (
        <span className="wf-more-failed">
          <AlertCircle size={11} />
          <span>{partition.counts.failed}</span>
        </span>
      ) : null}
      <span className="wf-pill-tail" data-testid="workflow-pill-tail">
        <span
          aria-hidden="true"
          className={`wf-pill-go wf-pill-go-rest ${doorOpen ? "is-rotated" : ""}`}
        >
          <ChevronRight size={13} />
        </span>
      </span>
    </>
  );

  if (onToggle) {
    return (
      <button
        type="button"
        aria-expanded={doorOpen}
        className={`wf-pill wf-agent-pill wf-more-row wf-pill-open wf-arrive is-md ${doorOpen ? "is-open" : ""}`}
        data-door={doorOpen === undefined ? undefined : doorOpen ? "open" : "closed"}
        data-more-count={partition.overflow.length}
        data-testid="workflow-roster-more-row"
        onClick={onToggle}
        style={style}
        title={label}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      className="wf-pill wf-agent-pill wf-more-row wf-arrive is-md"
      data-more-count={partition.overflow.length}
      data-testid="workflow-roster-more-row"
      style={style}
      title={label}
    >
      {content}
    </span>
  );
}

export function ZCodeArtifactPill({
  artifact,
  enterDelayMs,
  onOpen,
}: {
  artifact: WorkflowRunArtifactSummary;
  enterDelayMs?: number;
  onOpen?: (id: string) => void;
}) {
  const version = artifact.version ?? 1;
  const label = artifact.title ?? artifact.id;
  const style =
    enterDelayMs && enterDelayMs > 0
      ? { animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" as const }
      : undefined;

  return (
    <button
      type="button"
      className={`wf-pill wf-artifact-pill wf-arrive is-md ${onOpen ? "wf-pill-open" : ""}`}
      data-artifact-id={artifact.id}
      data-artifact-kind={artifact.kind}
      data-artifact-version={String(version)}
      disabled={!onOpen}
      onClick={onOpen ? () => onOpen(artifact.id) : undefined}
      style={style}
      title={`${artifact.kind} · ${label}`}
    >
      <span className="wf-pill-tile">
        <FileCode2 size={14} />
      </span>
      <span className="wf-pill-name is-active">{label}</span>
      <span className="wf-pill-tail" data-testid="workflow-pill-tail">
        {version >= 2 ? (
          <span className="wf-mark wf-version-tag">v{version}</span>
        ) : null}
        {onOpen ? (
          <span aria-hidden="true" className="wf-pill-go">
            <ChevronRight size={13} />
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function ZCodeArtifactSheetPreview({ badge }: { badge?: string }) {
  return (
    <div className="wf-artifact-sheet" data-testid="workflow-artifact-sheet">
      <div className="wf-artifact-sheet-page">
        <i style={{ width: "55%", height: 5 }} />
        <i />
        <i />
        <i style={{ width: "70%" }} />
      </div>
      {badge ? <span className="wf-artifact-sheet-badge">{badge}</span> : null}
    </div>
  );
}
