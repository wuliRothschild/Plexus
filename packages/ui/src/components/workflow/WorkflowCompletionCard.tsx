import React, { useEffect, useState } from "react";
import { ChevronRight, FileCode2, GitBranch } from "lucide-react";
import { workflowRunStepCounts, type WorkflowRunState } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ZCodeArtifactSheetPreview, ZCodeLamp } from "./ZCodePrimitives.js";

export interface WorkflowCompletionCardProps {
  run: WorkflowRunState;
  durationMs?: number;
  title?: string;
  onOpenArtifact?: (artifactId: string) => void;
}

const FIGURE_ANIM_MS = 640;

function prefersAnimatedFigures(): boolean {
  if (typeof window === "undefined" || typeof requestAnimationFrame === "undefined") {
    return false;
  }
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches);
}

function useAnimatedFigure(target: number | undefined): number | undefined {
  const [display, setDisplay] = useState<number | undefined>(target);

  useEffect(() => {
    if (target === undefined || !Number.isFinite(target)) {
      setDisplay(undefined);
      return;
    }
    if (!prefersAnimatedFigures()) {
      setDisplay(target);
      return;
    }
    let raf = 0;
    const start = performance.now();
    setDisplay(0);
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / FIGURE_ANIM_MS);
      const eased = 1 - (1 - t) ** 3;
      setDisplay(Math.round(target * eased));
      if (t < 1) {
        raf = requestAnimationFrame(step);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target]);

  return display;
}

function formatCompactTokens(value: number): { num: string; unit: string } {
  if (value < 1000) return { num: value.toLocaleString(), unit: "" };
  if (value < 1_000_000) return { num: (value / 1000).toFixed(1), unit: "k" };
  return { num: (value / 1_000_000).toFixed(2), unit: "M" };
}

function formatDurationParts(ms: number): { num: string; unit: string } {
  const sec = ms / 1000;
  if (sec < 60) return { num: sec.toFixed(1), unit: "s" };
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return { num: `${mins}m ${remSec}`, unit: "s" };
}

/**
 * 1:1 ZCode v4 Completion Card featuring 16:10 sheet tiles and a clean borderless
 * 4-column tabular figure strip that strictly displays `—` whenever unavailable.
 */
export function WorkflowCompletionCard({
  run,
  durationMs,
  title,
  onOpenArtifact,
}: WorkflowCompletionCardProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;

  const counts = workflowRunStepCounts(run);
  const artifacts = run.artifacts ?? [];
  const reports = run.reports ?? [];

  const rawTokens = run.usage.spentTokens > 0 ? run.usage.spentTokens : undefined;
  const rawActors = run.actors.length > 0 ? run.actors.length : undefined;
  const rawDuration =
    durationMs !== undefined && durationMs !== null && Number.isFinite(durationMs)
      ? durationMs
      : undefined;

  const animTokens = useAnimatedFigure(rawTokens);
  const animActors = useAnimatedFigure(rawActors);
  const animDuration = useAnimatedFigure(rawDuration);

  const stepsNum = counts.total > 0 ? `${counts.settled}/${counts.total}` : undefined;
  const tokensFmt = animTokens !== undefined ? formatCompactTokens(animTokens) : undefined;
  const actorsFmt =
    animActors !== undefined ? { num: animActors.toLocaleString(), unit: "" } : undefined;
  const durationFmt = animDuration !== undefined ? formatDurationParts(animDuration) : undefined;

  const baseDelay = 30 * (artifacts.length + 1);

  return (
    <section
      className="plexus-completion-card wf-motion wf-arrive"
      aria-label={msg.completionTitle}
      data-workflow-completion-card="true"
    >
      <header className="wf-card-header" style={{ cursor: "default", paddingBottom: 2 }}>
        <GitBranch size={14} className="wf-card-icon" />
        <span className="wf-card-kind">{title ?? msg.completionTitle}</span>
        <span className="wf-card-actions" style={{ marginLeft: "auto" }}>
          <ZCodeLamp status={run.status === "completed" ? "done" : run.status === "errored" ? "failed" : "pending"} />
          <span className={`wf-status-text is-${run.status}`}>{msg.statusLabel[run.status]}</span>
        </span>
      </header>

      {artifacts.length > 0 ? (
        <div className="plexus-artifact-grid" style={{ marginTop: 4 }}>
          {artifacts.map((art, idx) => {
            const label = art.title ?? art.id;
            return (
              <div key={art.id} className="wf-tile" data-variant="tile">
                <div
                  aria-hidden="true"
                  className="wf-tile-frame wf-arrive"
                  style={{ animationDelay: `${30 * idx}ms`, animationFillMode: "backwards" }}
                >
                  <ZCodeArtifactSheetPreview badge={art.kind} />
                </div>
                <button
                  type="button"
                  className={`wf-tile-hit ${onOpenArtifact ? "wf-tile-open" : ""}`}
                  disabled={!onOpenArtifact}
                  onClick={onOpenArtifact ? () => onOpenArtifact(art.id) : undefined}
                  style={{ animationDelay: `${30 * idx}ms`, animationFillMode: "backwards" }}
                  title={`${art.kind} · ${label}`}
                >
                  <FileCode2 size={13} className="wf-pill-tile" />
                  <span className="wf-pill-name is-active">{label}</span>
                  <span className="wf-mono-tag">v{art.version}</span>
                  {onOpenArtifact ? (
                    <span className="wf-pill-go">
                      <ChevronRight size={12} />
                    </span>
                  ) : null}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="wf-completion-figures" data-testid="completion-metric-grid">
        <FigureCell
          delayMs={baseDelay}
          label={msg.metricSteps}
          num={stepsNum}
        />
        <FigureCell
          delayMs={baseDelay + 30}
          label={msg.metricTokens}
          num={tokensFmt?.num}
          unit={tokensFmt?.unit}
          title={rawTokens !== undefined ? rawTokens.toLocaleString() : undefined}
        />
        <FigureCell
          delayMs={baseDelay + 60}
          label={msg.metricSubagents}
          num={actorsFmt?.num}
          unit={actorsFmt?.unit}
        />
        <FigureCell
          delayMs={baseDelay + 90}
          label={msg.metricDuration}
          num={durationFmt?.num}
          unit={durationFmt?.unit}
        />
      </div>

      {reports.length > 0 ? (
        <div className="plexus-confirm-section" style={{ marginTop: 8 }}>
          <div className="plexus-section-label">
            {msg.reportsTitle} ({reports.length})
          </div>
          <ul className="plexus-report-list">
            {reports.map((rep) => (
              <li key={`${rep.siteId}@${rep.ordinal}`} className="plexus-report-item">
                <code>{rep.preview}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function FigureCell({
  delayMs,
  label,
  num,
  unit,
  title,
}: {
  delayMs: number;
  label: string;
  num?: string;
  unit?: string;
  title?: string;
}) {
  return (
    <div
      className="wf-figure-cell wf-arrive"
      style={{ animationDelay: `${delayMs}ms`, animationFillMode: "backwards" }}
      title={title}
    >
      <span className={`wf-figure-val ${num === undefined ? "is-missing" : ""}`}>
        {num === undefined ? "—" : num}
        {num !== undefined && unit ? <span className="wf-figure-unit">{unit}</span> : null}
      </span>
      <span className="wf-figure-label">{label}</span>
    </div>
  );
}
