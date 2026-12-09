import React, { useState } from "react";
import { ChevronDown, ChevronRight, FileText, Package } from "lucide-react";
import type { WorkflowRunArtifactSummary, WorkflowRunState } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { ZCodeArtifactSheetPreview } from "./ZCodePrimitives.js";

export interface WorkflowArtifactsDockProps {
  run: WorkflowRunState;
  onOpenArtifact: (artifactId: string) => void;
  defaultExpanded?: boolean;
}

function ArtifactThumbnailPreview({ artifact }: { artifact: WorkflowRunArtifactSummary }) {
  const versionBadge = artifact.version >= 2 ? `v${artifact.version}` : artifact.kind;

  if (artifact.kind === "metrics") {
    return (
      <div className="wf-artifact-mini wf-mini-metrics" aria-hidden="true">
        <div className="wf-mini-metric-cell">
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-bar is-accent" />
        </div>
        <div className="wf-mini-metric-cell">
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-bar" />
        </div>
        <div className="wf-mini-metric-cell">
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-bar" />
        </div>
        <div className="wf-mini-metric-cell">
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-bar is-accent" />
        </div>
        <span className="wf-artifact-sheet-badge">{versionBadge}</span>
      </div>
    );
  }

  if (artifact.kind === "board") {
    return (
      <div className="wf-artifact-mini wf-mini-board" aria-hidden="true">
        <div className="wf-mini-board-col">
          <span className="wf-mini-line" />
          <span className="wf-mini-block" />
          <span className="wf-mini-block" />
        </div>
        <div className="wf-mini-board-col">
          <span className="wf-mini-line" />
          <span className="wf-mini-block is-accent" />
        </div>
        <div className="wf-mini-board-col">
          <span className="wf-mini-line" />
          <span className="wf-mini-block" />
          <span className="wf-mini-block" />
        </div>
        <span className="wf-artifact-sheet-badge">{versionBadge}</span>
      </div>
    );
  }

  if (artifact.kind === "table") {
    return (
      <div className="wf-artifact-mini wf-mini-table" aria-hidden="true">
        <div className="wf-mini-table-row is-head">
          <span className="wf-mini-line" />
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-line is-short" />
        </div>
        <div className="wf-mini-table-row">
          <span className="wf-mini-line" />
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-line is-short" />
        </div>
        <div className="wf-mini-table-row">
          <span className="wf-mini-line" />
          <span className="wf-mini-line is-short" />
          <span className="wf-mini-line is-short" />
        </div>
        <span className="wf-artifact-sheet-badge">{versionBadge}</span>
      </div>
    );
  }

  if (artifact.kind === "chart") {
    return (
      <div className="wf-artifact-mini wf-mini-chart" aria-hidden="true">
        <span className="wf-mini-chart-bar" style={{ height: "38%" }} />
        <span className="wf-mini-chart-bar" style={{ height: "64%" }} />
        <span className="wf-mini-chart-bar is-accent" style={{ height: "86%" }} />
        <span className="wf-mini-chart-bar" style={{ height: "54%" }} />
        <span className="wf-mini-chart-bar is-accent" style={{ height: "72%" }} />
        <span className="wf-artifact-sheet-badge">{versionBadge}</span>
      </div>
    );
  }

  return <ZCodeArtifactSheetPreview badge={versionBadge} />;
}

/**
 * Collapsible workflow artifacts & reports dock. Renders bounded 16:10 ZCode tile
 * thumbnails inside positioned frames (`wf-artifact-thumb`) so sheet overlays never
 * escape into the viewport, alongside unattached `run.reports`.
 */
export function WorkflowArtifactsDock({
  run,
  onOpenArtifact,
  defaultExpanded = false,
}: WorkflowArtifactsDockProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;
  const [expanded, setExpanded] = useState(defaultExpanded);

  const artifacts = run.artifacts ?? [];
  const reports = run.reports ?? [];
  const totalCount = artifacts.length + reports.length;
  if (totalCount === 0) return null;

  return (
    <div className="wf-artifacts-dock" data-testid="workflow-artifacts-dock">
      <button
        type="button"
        className="wf-artifacts-dock-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="plexus-row-gap" style={{ gap: 6 }}>
          <Package size={13} style={{ color: "var(--plexus-accent)" }} />
          <span>{msg.artifactsDockTitle}</span>
          <span className="plexus-badge">{totalCount}</span>
        </span>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>

      {expanded ? (
        <ResizableViewport
          storageKey="artifacts-dock"
          defaultHeight={420}
          minHeight={200}
          className="wf-artifacts-dock-viewport"
          bodyClassName="wf-artifacts-dock-body"
        >
          {artifacts.length > 0 ? (
            <div className="wf-artifact-tiles-grid">
              {artifacts.map((art, idx) => {
                const label = art.title ?? art.id;
                return (
                  <button
                    key={art.id}
                    type="button"
                    className="wf-artifact-tile wf-arrive"
                    data-artifact-id={art.id}
                    data-artifact-kind={art.kind}
                    data-artifact-version={String(art.version ?? 1)}
                    onClick={() => onOpenArtifact(art.id)}
                    style={{
                      animationDelay: `${Math.min(idx, 8) * 24}ms`,
                      animationFillMode: "backwards",
                    }}
                    title={`${art.kind} · ${label}`}
                  >
                    <div className="wf-artifact-thumb">
                      <ArtifactThumbnailPreview artifact={art} />
                    </div>
                    <div className="wf-artifact-tile-meta">
                      <span className="wf-artifact-tile-title">{label}</span>
                      <span className="plexus-row-gap" style={{ gap: 4, flexShrink: 0 }}>
                        {art.itemCount !== undefined && art.itemCount > 0 ? (
                          <span className="plexus-badge">{art.itemCount}</span>
                        ) : null}
                        <ChevronRight size={12} className="wf-pill-go" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}

          {reports.length > 0 ? (
            <button
              type="button"
              className="wf-pill wf-artifact-pill wf-pill-open wf-arrive is-md"
              data-testid="workflow-reports-fallback-card"
              onClick={() => onOpenArtifact("__reports__")}
            >
              <span className="wf-pill-tile">
                <FileText size={14} />
              </span>
              <span className="wf-pill-name is-active">
                {msg.reportsFallbackCardTitle} ({reports.length})
              </span>
              <span className="wf-pill-tail">
                <ChevronRight size={13} />
              </span>
            </button>
          ) : null}

          {reports.length > 0 && artifacts.length === 0 ? (
            <div className="plexus-confirm-section" style={{ gap: 6, marginTop: 2 }}>
              {reports.slice(0, 4).map((rep, i) => (
                <div
                  key={`${rep.siteId}:${rep.ordinal}:${i}`}
                  className="plexus-report-item is-expandable"
                  onClick={() => onOpenArtifact("__reports__")}
                  style={{ cursor: "pointer" }}
                >
                  <div className="wf-report-item-bar">
                    <span className="plexus-mono-muted wf-report-item-index">#{i + 1}</span>
                    {rep.siteId ? (
                      <span className="plexus-mono-muted wf-report-item-site">{rep.siteId}</span>
                    ) : null}
                  </div>
                  <div className="plexus-report-code">{rep.preview}</div>
                </div>
              ))}
            </div>
          ) : null}
        </ResizableViewport>
      ) : null}
    </div>
  );
}
