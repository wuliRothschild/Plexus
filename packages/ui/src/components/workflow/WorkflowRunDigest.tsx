import React, { useId, useMemo, useState } from "react";
import {
  ChevronRight,
  CircleHelp,
  GitBranch,
  Maximize2,
  PenLine,
  Play,
  SlidersHorizontal,
  Trash2,
  IterationCw,
} from "lucide-react";
import {
  buildWorkflowTimeline,
  STATION_PITCH,
  STATION_WIDTH,
  timelineLayout,
  timelineWidth,
  workflowRunStepCounts,
  type CreateWorkflowCausalityGraph,
  type TimelineInk,
  type TimelineStation,
  type WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import type { RuntimeModelCatalogEntry } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { WorkflowPauseButton } from "./WorkflowPauseButton.js";
import { WorkflowRunSettingsPopover } from "./WorkflowRunSettingsPopover.js";
import {
  canEditWorkflowRunSettings,
  getEffectiveWorkflowStatus,
  getWorkflowRunConcurrency,
  getWorkflowRunControlFlags,
  type WorkflowRunSettingsUpdate,
} from "./workflow-controls.js";
import {
  ZCodeAgentPill,
  ZCodeArtifactPill,
  ZCodeHoleFillMark,
  ZCodeLamp,
  ZCodeMarchLight,
  ZCodeMoreRow,
  ZCodeStreamChevrons,
  ZCodeStreamChevronsBox,
} from "./ZCodePrimitives.js";
import {
  ARC_BASE,
  ARC_LANE,
  HEAD_ROW,
  PILL_GAP,
  TAIL_STUB,
  arcTerminalOffsets,
  bandAt,
  bandForkX,
  bandMergeX,
  buildBandRailSegments,
  fillFramePath,
  lampX,
  partitionStationPills,
  shortModelName,
  stationPillsHeight,
  stationX,
  type FillFrameBox,
} from "./zcode-geometry.js";

export interface WorkflowRunDigestProps {
  run: WorkflowRunState;
  graph: CreateWorkflowCausalityGraph;
  title?: string;
  maxConcurrency?: number;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  busyAction?: "pause" | "resume";
  onStop?: (runId: string, source?: string) => void;
  onResume?: (runId: string) => void;
  onDelete?: (runId: string) => void;
  onUpdateSettings?: (runId: string, next: WorkflowRunSettingsUpdate) => void;
  onInspectSidePane?: (runId: string) => void;
  onOpenArtifact?: (artifactId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkspace?: (phaseId: string) => void;
  onSelectPhase?: (phaseId: string) => void;
}

const ARC_STROKE: Record<TimelineInk, string> = {
  faint: "var(--wf-trace)",
  march: "var(--wf-trace-strong)",
  strong: "var(--wf-trace-strong)",
};

/** Reserved vertical room for `.wf-scroller` bottom gap + visible 12px horizontal scrollbar track. */
const DIGEST_SCROLLBAR_ALLOWANCE = 20;

/**
 * 1:1 ZCode v4 horizontal metro-rail timeline digest card (`WorkflowRunDigest`).
 */
export function WorkflowRunDigest({
  run,
  graph,
  title,
  maxConcurrency = 4,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  busyAction,
  onStop,
  onResume,
  onDelete,
  onUpdateSettings,
  onInspectSidePane,
  onOpenArtifact,
  onOpenSession,
  onOpenWorkspace,
  onSelectPhase,
}: WorkflowRunDigestProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmDeleteRunId, setConfirmDeleteRunId] = useState<string | undefined>();
  const confirmDelete = confirmDeleteRunId === run.runId;
  const [expanded, setExpanded] = useState(true);
  const [hoveredFill, setHoveredFill] = useState<string | undefined>();
  const markerPrefix = useId().replace(/:/g, "");
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;

  const model = buildWorkflowTimeline(graph, run);
  const fills = model.fills ?? [];
  const hasFills = fills.length > 0;
  const layout = timelineLayout(model.arcs, model.bands, hasFills);
  const totalWidth = Math.max(
    360,
    timelineWidth(model.stations.length, layout.inset, model.tailStub !== undefined),
  );
  const maxPillsHeight = expanded
    ? Math.max(0, ...model.stations.map(stationPillsHeight))
    : 0;
  const plotHeight = layout.pillsTop + maxPillsHeight + 8;

  const counts = workflowRunStepCounts(run);
  const resolvedTitle = title?.trim() || msg.defaultTitle;
  const effectiveStatus = getEffectiveWorkflowStatus(run);
  const isRunning = effectiveStatus === "running";
  const controls = getWorkflowRunControlFlags(run);
  const openHoleCount = (run.holes ?? []).filter((h) => h.state === "waiting").length;
  const pendingQuestionCount = (run.pendingQuestions ?? []).length;
  const totalHolesCount = Math.max(
    openHoleCount,
    fills.length,
    model.stations.filter((s) => Boolean(s.hole)).length,
  );
  const shortSubModel = shortModelName(run.subagentModel);

  const railMap = useMemo(
    () => new Map(model.rails.map((r) => [`${r.from}>${r.to}`, r])),
    [model.rails],
  );
  const offsets = useMemo(
    () => arcTerminalOffsets(model.arcs, model.bands, model.stations),
    [model.arcs, model.bands, model.stations],
  );
  const bandRailPaths = useMemo(
    () =>
      layout.banded
        ? buildBandRailSegments(model.rails, model.bands, model.stations, layout)
        : [],
    [layout, model.rails, model.bands, model.stations],
  );

  const fillBoxes = useMemo(() => {
    const columnHeight = (idx: number) =>
      expanded ? stationPillsHeight(model.stations[idx]!) : 0;
    const bottomOf = (from: number, to: number) => {
      let maxH = 0;
      for (let i = from; i <= to; i += 1) {
        maxH = Math.max(maxH, columnHeight(i));
      }
      return maxH > 0 ? layout.pillsTop + maxH + 8 : layout.pillsTop - 4;
    };
    const parents = model.holeParents ?? {};
    const boxes: Array<{ holeId: string; box: FillFrameBox }> = fills.map((f) => {
      let depth = 0;
      for (const other of fills) {
        if (other.holeId !== f.holeId && other.from === f.from && parents[f.holeId] === other.holeId) {
          depth += 1;
        }
      }
      const pad = depth * 4;
      return {
        holeId: f.holeId,
        box: {
          x0: Math.max(0, stationX(f.from, layout.inset) - 8 + pad),
          x1: Math.min(totalWidth, stationX(f.to, layout.inset) + STATION_WIDTH + 8 - pad),
          y0: HEAD_ROW / 2,
          y1: Math.min(plotHeight, bottomOf(f.from, f.to) - pad),
          start: stationX(f.from, layout.inset) + 17,
        },
      };
    });
    return boxes;
  }, [fills, model.holeParents, model.stations, expanded, layout.inset, layout.pillsTop, plotHeight, totalWidth]);

  const headerDetails = [
    `${model.stations.length} ${msg.phasesUnit}`,
    ...(totalHolesCount > 0 ? [`${totalHolesCount} ${msg.holesUnit}`] : []),
    `${run.actors.length} ${msg.subagentsUnit}`,
    ...(shortSubModel ? [shortSubModel] : []),
  ].join(" · ");

  const footerSummary = [
    `${counts.settled} / ${counts.total} ${msg.stepsUnit}`,
    ...(run.usage?.spentTokens ? [`${run.usage.spentTokens.toLocaleString()} tokens`] : []),
  ].join(" · ");

  let pillOrder = 0;
  const nextDelay = () => {
    const d = 30 * pillOrder;
    pillOrder += 1;
    return d;
  };

  const handleHeaderClick = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as Element | null;
    if (target?.closest("button, a, input, textarea, select, [role='dialog']")) return;
    setExpanded((v) => !v);
  };

  const handleStationSelect = (st: TimelineStation) => {
    if (onSelectPhase) onSelectPhase(st.id);
    else onInspectSidePane?.(run.runId);
  };

  const railTop = (layout.rowY[0] ?? 18) - 12;

  return (
    <section
      className="plexus-digest-card wf-motion wf-arrive"
      aria-label={resolvedTitle}
      data-run-id={run.runId}
      data-status={run.status}
      data-expanded={String(expanded)}
      data-workflow-run-digest="true"
    >
      <div className="wf-card-header" onClick={handleHeaderClick}>
        <GitBranch size={15} className="wf-card-icon" />
        <span className="wf-card-kind">
          <span className={isRunning ? "plexus-shimmer-text" : "wf-swap"} key={effectiveStatus}>
            {msg.statusLabel[effectiveStatus]}
          </span>
        </span>
        <span className="wf-card-name" title={resolvedTitle}>
          {resolvedTitle}
        </span>

        <div className="wf-card-actions" style={{ position: "relative" }}>
          {pendingQuestionCount > 0 ? (
            <button
              type="button"
              className="wf-warning-pill wf-arrive"
              onClick={() => onInspectSidePane?.(run.runId)}
            >
              <CircleHelp size={11} />
              <span>{pendingQuestionCount} {msg.escalationTitle}</span>
            </button>
          ) : null}

          {openHoleCount > 0 ? (
            <button
              type="button"
              className="wf-warning-pill wf-arrive"
              onClick={() => onInspectSidePane?.(run.runId)}
            >
              <PenLine size={11} />
              <span>{openHoleCount} {msg.holesUnit}</span>
            </button>
          ) : null}

          <span className="wf-card-detail" title={run.subagentModel}>
            {headerDetails}
          </span>

          <button
            type="button"
            aria-label={msg.configBtn}
            title={msg.configBtn}
            className="wf-header-icon-btn"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} />
          </button>

          {onStop ? (
            <WorkflowPauseButton
              runId={run.runId}
              source="ui:digest"
              variant="header-icon"
              iconSize={12}
              canPause={controls.canPause}
              disabled={busyAction !== undefined}
              onConfirmStop={(id, source) => onStop(id, source)}
            />
          ) : null}

          {onResume ? (
            <button
              type="button"
              aria-label={msg.resumeBtn}
              title={
                run.status === "errored"
                  ? msg.resumeFromErrorHint
                  : controls.canResume
                    ? msg.resumeBtn
                    : msg.resumeDisabledHint
              }
              className="wf-header-icon-btn"
              disabled={!controls.canResume || busyAction !== undefined}
              onClick={() => onResume(run.runId)}
            >
              <Play size={12} />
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
                  {controls.canPause ? msg.stopAndDeleteBtn : msg.confirmDeleteBtn}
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
                className="wf-header-icon-btn plexus-run-delete-btn"
                onClick={() => setConfirmDeleteRunId(run.runId)}
              >
                <Trash2 size={13} />
              </button>
            )
          ) : null}

          {onInspectSidePane ? (
            <button
              type="button"
              aria-label={msg.expandPaneBtn}
              title={msg.expandPaneBtn}
              className="wf-header-icon-btn"
              onClick={() => onInspectSidePane(run.runId)}
            >
              <Maximize2 size={13} />
            </button>
          ) : null}

          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? msg.statusLabel.completed : msg.expandPaneBtn}
            className="wf-header-icon-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            <ChevronRight
              size={14}
              style={{
                transform: expanded ? "rotate(90deg)" : "none",
                transition: "transform 160ms var(--wf-ease)",
              }}
            />
          </button>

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

      {model.stations.length > 0 ? (
        <div
          className="wf-digest-plot"
          data-testid="workflow-digest-plot"
          style={{ height: plotHeight + DIGEST_SCROLLBAR_ALLOWANCE }}
        >
          <div className="wf-timeline">
            <div
              className="wf-scroller"
              data-testid="workflow-digest-scroller"
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey) return;
                const el = e.currentTarget;
                if (el.scrollWidth <= el.clientWidth + 1) return;
                if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
                const canScrollRight = e.deltaY > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
                const canScrollLeft = e.deltaY < 0 && el.scrollLeft > 1;
                if (canScrollRight || canScrollLeft) {
                  e.preventDefault();
                  el.scrollLeft += e.deltaY;
                }
              }}
            >
              <div style={{ position: "relative", height: plotHeight, width: totalWidth }}>
                {/* Hole fill highlight trace frames */}
                {fillBoxes.length > 0 ? (
                  <>
                    <svg
                      aria-hidden="true"
                      width={totalWidth}
                      height={plotHeight}
                      style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "visible" }}
                    >
                      {fillBoxes.map((fb) => (
                        <path
                          key={fb.holeId}
                          className="wf-fill-frame"
                          d={fillFramePath(fb.box)}
                          data-fill-on={hoveredFill === fb.holeId ? "true" : undefined}
                          pathLength={1}
                        />
                      ))}
                    </svg>
                    {fills.map((f) => (
                      <button
                        key={f.holeId}
                        type="button"
                        className="wf-fill-head"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: stationX(f.from, layout.inset) + 11,
                          height: HEAD_ROW,
                        }}
                        onMouseEnter={() => setHoveredFill(f.holeId)}
                        onMouseLeave={() => setHoveredFill(undefined)}
                        onClick={() => onInspectSidePane?.(run.runId)}
                      >
                        <PenLine size={11} />
                        <span>{f.name}</span>
                      </button>
                    ))}
                  </>
                ) : null}

                {/* Dependency arcs & multi-track fork/merge SVG layer */}
                <svg
                  aria-hidden="true"
                  width={totalWidth}
                  height={plotHeight}
                  viewBox={`0 0 ${totalWidth} ${plotHeight}`}
                  style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "visible" }}
                >
                  <defs>
                    {(["faint", "strong"] as const).map((inkKey) => (
                      <marker
                        key={inkKey}
                        id={`${markerPrefix}-${inkKey}`}
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                        refX="7"
                        refY="4"
                        viewBox="0 0 8 8"
                      >
                        <path d="M0,0.5 L7,4 L0,7.5 Z" fill={ARC_STROKE[inkKey]} />
                      </marker>
                    ))}
                  </defs>

                  {/* Multi-track rails & fork/merge curves */}
                  {bandRailPaths.map((seg) => (
                    <g key={seg.key}>
                      <path
                        className="wf-ink"
                        d={seg.d}
                        fill="none"
                        stroke={seg.ink === "strong" || seg.ink === "march" ? "var(--wf-trace-strong)" : "var(--wf-trace)"}
                        strokeWidth={1}
                      />
                      {seg.chevrons ? (
                        <ZCodeStreamChevrons
                          ink={seg.ink}
                          x={seg.chevrons.x}
                          y={seg.chevrons.y}
                        />
                      ) : null}
                      {seg.ink === "march" && seg.kind !== "stream" ? (
                        <ZCodeMarchLight
                          d={seg.d}
                          from={seg.start}
                          id={`${markerPrefix}-rail-${seg.key.replace(/[^\w-]/g, "-")}`}
                          to={seg.end}
                        />
                      ) : null}
                    </g>
                  ))}

                  {/* Band leader vertical dotted connectors */}
                  {layout.banded
                    ? model.stations.map((st, idx) =>
                        st.track === 0 ? null : (
                          <path
                            key={`leader-${st.id}`}
                            d={`M${lampX(idx, layout.inset)},${(layout.rowY[st.track] ?? layout.rowY[0]!) + 7} V${layout.capY - 10}`}
                            fill="none"
                            stroke="var(--wf-trace)"
                            strokeDasharray="1 2"
                            strokeLinecap="round"
                            strokeWidth={1}
                          />
                        ),
                      )
                    : null}

                  {/* Floating rounded orthogonal dependency arcs */}
                  {model.arcs.map((arc, idx) => {
                    const yOfTrack = (t: number) => layout.rowY[t] ?? layout.rowY[0]!;
                    const trackOf = (i: number) => model.stations[i]?.track ?? 0;
                    const srcBand = bandAt(model.bands, arc.from);
                    const dstBand = bandAt(model.bands, arc.to);
                    const inTrack =
                      srcBand !== undefined &&
                      srcBand === dstBand &&
                      trackOf(arc.from) === arc.air &&
                      trackOf(arc.to) === arc.air;
                    const fromBand = !inTrack && srcBand !== undefined;
                    const toBand = !inTrack && dstBand !== undefined;

                    const m = yOfTrack(arc.air) - ARC_BASE - ARC_LANE * arc.lane;
                    const h =
                      fromBand && srcBand
                        ? bandMergeX(srcBand, layout.inset)
                        : lampX(arc.from, layout.inset) + (offsets.takeoff[idx] ?? 0);
                    const g =
                      toBand && dstBand
                        ? bandForkX(dstBand, layout.inset)
                        : lampX(arc.to, layout.inset) + (offsets.landing[idx] ?? 0);
                    const dir = g < h ? -1 : 1;
                    const v = fromBand ? layout.rowY[0]! - 3 : yOfTrack(trackOf(arc.from)) - 7;
                    const y = toBand ? layout.rowY[0]! - 4 : yOfTrack(trackOf(arc.to)) - 9;
                    const mid = (h + g) / 2;
                    const horz = arc.stream
                      ? `H${mid - 11 * dir} M${mid + 11 * dir},${m} H${g - 8 * dir}`
                      : `H${g - 8 * dir}`;
                    const d = `M${h},${v} V${m + 8} Q${h},${m} ${h + 8 * dir},${m} ${horz} Q${g},${m} ${g},${m + 8} V${y}`;
                    const baseInk = arc.ink === "march" ? "strong" : arc.ink;

                    return (
                      <g
                        key={`arc-${arc.from}-${arc.to}-${idx}`}
                        data-arc-from={arc.from}
                        data-arc-to={arc.to}
                        data-arc-ink={arc.ink}
                      >
                        <path
                          className="wf-ink wf-draw"
                          d={d}
                          fill="none"
                          markerEnd={`url(#${markerPrefix}-${baseInk})`}
                          pathLength={1}
                          stroke={ARC_STROKE[baseInk]}
                          strokeWidth={1}
                        />
                        {arc.stream ? (
                          <ZCodeStreamChevrons
                            direction={dir < 0 ? "left" : "right"}
                            ink={arc.ink}
                            x={mid}
                            y={m}
                          />
                        ) : null}
                        {arc.ink === "march" && !arc.stream ? (
                          <ZCodeMarchLight
                            d={`M${h},${v} V${m + 8} Q${h},${m} ${h + 8 * dir},${m} H${g - 8 * dir} Q${g},${m} ${g},${m + 8} V${y - 6}`}
                            from={{ x: h, y: v }}
                            id={`${markerPrefix}-lit-${idx}`}
                            to={{ x: g, y: y - 6 }}
                          />
                        ) : null}
                      </g>
                    );
                  })}
                </svg>

                {/* Banded track lamps or Linear Metro-Rail row */}
                {layout.banded ? (
                  <>
                    {model.stations.map((st, idx) => (
                      <ZCodeLamp
                        key={`lamp-${st.id}`}
                        status={st.status}
                        holeState={st.hole?.state}
                        style={{
                          position: "absolute",
                          left: lampX(idx, layout.inset) - 5,
                          top: (layout.rowY[st.track] ?? layout.rowY[0]!) - 5,
                        }}
                      />
                    ))}
                    {model.stations.map((st, idx) => {
                      const titleText = st.naming.name ?? st.id;
                      const isPending = st.status === undefined || st.status === "pending";
                      return (
                        <div
                          key={`head-${st.id}`}
                          className={`wf-station-slot ${st.ghost ? "wf-ghost" : ""}`}
                          data-station-status={st.status ?? "pending"}
                          style={{
                            position: "absolute",
                            left: stationX(idx, layout.inset) + 12,
                            top: layout.capY - 12,
                            width: 156,
                            height: 24,
                            display: "flex",
                            alignItems: "center",
                          }}
                        >
                          <button
                            type="button"
                            className="wf-station wf-station-open"
                            onClick={() => handleStationSelect(st)}
                            title={titleText}
                          >
                            <span className={`wf-station-label ${isPending ? "is-pending" : ""}`}>
                              {titleText}
                            </span>
                            {st.hole?.state === "filled" ? (
                              <ZCodeHoleFillMark holeId={st.hole.siteId} />
                            ) : null}
                            {st.hole?.state === "waiting" ? (
                              <span className="wf-hole-wait">{msg.statusLabel.pending}</span>
                            ) : (
                              <StationMeta station={st} />
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </>
                ) : (
                  <div
                    className="wf-metro-row"
                    style={{
                      position: "absolute",
                      top: railTop,
                      left: layout.inset,
                      width: totalWidth - layout.inset,
                      height: 24,
                    }}
                  >
                    {model.stations.map((st, idx) => {
                      const rail = railMap.get(`${idx}>${idx + 1}`);
                      const isStream = rail?.kind === "stream";
                      const isLast = idx === model.stations.length - 1;
                      const titleText = st.naming.name ?? st.id;
                      const isPending = st.status === undefined || st.status === "pending";
                      const width = isLast
                        ? STATION_WIDTH + (model.tailStub ? TAIL_STUB : 0)
                        : STATION_PITCH;
                      return (
                        <div
                          key={st.id}
                          className={`wf-metro-station ${st.ghost ? "wf-ghost" : ""}`}
                          data-station-status={st.status ?? "pending"}
                          style={{ width }}
                        >
                          <ZCodeLamp
                            status={st.status}
                            holeState={st.hole?.state}
                            className={isRunning && st.status === "running" ? "wf-land" : undefined}
                            style={{ margin: "0 12px" }}
                          />
                          <button
                            type="button"
                            className="wf-station wf-station-open"
                            onClick={() => handleStationSelect(st)}
                            title={titleText}
                          >
                            <span className={`wf-station-label ${isPending ? "is-pending" : ""}`}>
                              {titleText}
                            </span>
                            {st.hole?.state === "filled" ? (
                              <ZCodeHoleFillMark holeId={st.hole.siteId} />
                            ) : null}
                            {st.hole?.state === "waiting" ? (
                              <span className="wf-hole-wait">{msg.statusLabel.pending}</span>
                            ) : (
                              <StationMeta station={st} />
                            )}
                          </button>
                          {isLast ? (
                            model.tailStub === "open" ? (
                              <span
                                aria-hidden="true"
                                className="wf-tail-stub"
                                data-testid="workflow-timeline-tail-stub"
                              />
                            ) : null
                          ) : (
                            <span
                              aria-hidden="true"
                              className={`wf-ink wf-rail-line ${isStream ? "wf-rail-stream" : ""} ${rail?.dashed ? "is-dashed" : ""} ${!rail ? "is-hidden" : ""} ${!isStream && rail?.ink === "march" ? "wf-rail-march" : ""}`}
                              data-rail-from={idx}
                              data-rail-to={idx + 1}
                              data-rail-ink={rail?.ink ?? "none"}
                              data-testid="workflow-timeline-rail"
                            >
                              {isStream && rail ? (
                                <ZCodeStreamChevronsBox
                                  ink={rail.ink}
                                  style={{ left: "50%", top: -0.5 }}
                                />
                              ) : null}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Borderless Actor Capsule Columns directly beneath each station lamp */}
                {expanded
                  ? model.stations.map((st, idx) => {
                      if (st.pills.length === 0) return null;
                      const part = partitionStationPills(st);
                      const moreLabel = msg.moreActorsLabel.replace(
                        "{count}",
                        String(part?.overflow.length ?? 0),
                      );

                      const renderPill = (pill: (typeof st.pills)[number]) => {
                        const pillName = pill.runtimeName ?? pill.lane.name ?? pill.lane.id;
                        const actorRec = pill.instance
                          ? run.actors.find(
                              (a) =>
                                a.siteId === pill.instance!.siteId &&
                                a.ordinal === pill.instance!.ordinal,
                            )
                          : undefined;
                        const sid = pill.instance?.sessionId ?? actorRec?.sessionId;
                        const workspacePhaseId = pill.workspace?.phaseId;
                        const onOpen =
                          sid && onOpenSession
                            ? () => onOpenSession(sid)
                            : workspacePhaseId !== undefined && onOpenWorkspace
                              ? () => onOpenWorkspace(workspacePhaseId)
                              : workspacePhaseId !== undefined && onSelectPhase
                                ? () => onSelectPhase(workspacePhaseId)
                                : onInspectSidePane
                                  ? () => onInspectSidePane(run.runId)
                                  : undefined;
                        return (
                          <ZCodeAgentPill
                            key={pill.key}
                            pill={pill}
                            name={pillName}
                            enterDelayMs={nextDelay()}
                            onOpen={onOpen}
                          />
                        );
                      };

                      return (
                        <div
                          key={`pills-${st.id}`}
                          className={`wf-station-pills-col ${st.ghost ? "wf-ghost" : ""}`}
                          data-testid="workflow-timeline-pills"
                          style={{
                            position: "absolute",
                            left: stationX(idx, layout.inset),
                            top: layout.pillsTop,
                            width: STATION_WIDTH,
                            gap: PILL_GAP,
                          }}
                        >
                          {part === undefined ? (
                            st.pills.map(renderPill)
                          ) : (
                            <>
                              {part.pinned.map(renderPill)}
                              <ZCodeMoreRow
                                partition={part}
                                label={moreLabel}
                                enterDelayMs={nextDelay()}
                                onToggle={
                                  onSelectPhase
                                    ? () => onSelectPhase(st.id)
                                    : onInspectSidePane
                                      ? () => onInspectSidePane(run.runId)
                                      : undefined
                                }
                              />
                            </>
                          )}
                        </div>
                      );
                    })
                  : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {model.truncated ? (
        <div
          className="wf-truncated-banner"
          style={{ marginTop: 8 }}
          data-testid="workflow-digest-truncated-banner"
        >
          <span>{msg.truncatedGraphNotice}</span>
        </div>
      ) : null}

      {(run.artifacts?.length ?? 0) > 0 || footerSummary ? (
        <div className="plexus-digest-footer">
          <div className="plexus-row-gap" style={{ gap: 6 }}>
            {(run.artifacts ?? []).map((art, i) => (
              <ZCodeArtifactPill
                key={art.id}
                artifact={art}
                enterDelayMs={i * 30}
                onOpen={onOpenArtifact}
              />
            ))}
          </div>
          <span className="wf-footer-summary">{footerSummary}</span>
        </div>
      ) : null}
    </section>
  );
}

function StationMeta({ station }: { station: TimelineStation }) {
  const showLoop = station.onLoop && station.rounds > 0;
  if (!showLoop && station.fraction === undefined) return null;
  return (
    <span className="wf-station-meta">
      {showLoop ? (
        <span className="wf-station-rounds">
          <IterationCw size={10} />
          <span>{station.rounds}</span>
        </span>
      ) : null}
      {showLoop && station.fraction ? <span aria-hidden="true">·</span> : null}
      {station.fraction ? (
        <span className="wf-station-fraction">
          {station.fraction.settled}/{station.fraction.observed}
        </span>
      ) : null}
    </span>
  );
}
