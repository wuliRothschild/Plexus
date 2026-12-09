import React, { useEffect, useState } from "react";
import type { WorkflowArtifactDetail } from "@plexus/protocol";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { MarkdownBlocks } from "../sessions/MarkdownBlocks.js";

export interface WorkflowArtifactViewerProps {
  runId: string;
  artifactId: string;
  run: WorkflowRunState;
  onLoadArtifactDetail?: (runId: string, artifactId: string) => Promise<WorkflowArtifactDetail>;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cellText(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseFieldList(raw: unknown): Array<{ key: string; label: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      if (typeof entry === "string") return { key: entry, label: entry };
      const obj = asObj(entry);
      if (!obj) return undefined;
      const key = typeof obj.key === "string" ? obj.key : typeof obj.field === "string" ? obj.field : "";
      if (!key) return undefined;
      const label = typeof obj.label === "string" && obj.label ? obj.label : key;
      return { key, label };
    })
    .filter((item): item is { key: string; label: string } => Boolean(item));
}

function renderMetricsPreset(spec: Record<string, unknown>, items: Array<{ item?: unknown }>, emptyMsg: string) {
  const fields = parseFieldList(spec.metrics);
  const merged: Record<string, unknown> = {};
  for (const entry of items) {
    const obj = asObj(entry.item);
    if (obj) Object.assign(merged, obj);
  }

  if (fields.length === 0 && Object.keys(merged).length === 0) {
    return <p className="plexus-mono-muted">{emptyMsg}</p>;
  }

  const displayFields =
    fields.length > 0
      ? fields
      : Object.keys(merged).map((k) => ({ key: k, label: k }));

  return (
    <div className="wf-artifact-metrics-grid" data-testid="artifact-metrics">
      {displayFields.map((field) => (
        <div key={field.key} className="wf-artifact-metric-tile" data-testid="artifact-metric-tile">
          <div className="wf-artifact-metric-label">{field.label}</div>
          <div className="wf-artifact-metric-value">{cellText(merged[field.key])}</div>
        </div>
      ))}
    </div>
  );
}

function renderBoardPreset(spec: Record<string, unknown>, items: Array<{ item?: unknown }>, emptyMsg: string) {
  const columns = Array.isArray(spec.columns)
    ? spec.columns.map((c) => String(c)).filter(Boolean)
    : [];
  const keyField = typeof spec.key === "string" ? spec.key : "id";
  const statusField = typeof spec.status === "string" ? spec.status : "status";
  const cardTitleField = typeof spec.cardTitle === "string" ? spec.cardTitle : keyField;
  const detailFields = parseFieldList(spec.detail);

  const byKey = new Map<string, Record<string, unknown>>();
  items.forEach((entry, idx) => {
    const obj = asObj(entry.item);
    if (!obj) return;
    const keyVal = obj[keyField] !== undefined ? String(obj[keyField]) : `row_${idx}`;
    byKey.set(keyVal, { ...(byKey.get(keyVal) ?? {}), ...obj });
  });

  if (columns.length === 0) {
    return <p className="plexus-mono-muted">{emptyMsg}</p>;
  }

  const cardsByColumn = new Map<string, Record<string, unknown>[]>();
  for (const col of columns) cardsByColumn.set(col, []);
  for (const card of byKey.values()) {
    const col = String(card[statusField] ?? columns[0]);
    const list = cardsByColumn.get(col) ?? cardsByColumn.get(columns[0]!)!;
    list.push(card);
  }

  return (
    <div className="wf-artifact-board" data-testid="artifact-board">
      {columns.map((col) => {
        const cards = cardsByColumn.get(col) ?? [];
        return (
          <div key={col} className="wf-artifact-board-col" data-testid="artifact-board-column">
            <div className="plexus-row-between">
              <strong style={{ fontSize: 12 }}>{col}</strong>
              <span className="plexus-badge">{cards.length}</span>
            </div>
            {cards.map((card, i) => (
              <div key={`${col}-${i}`} className="wf-artifact-board-card">
                <div style={{ fontWeight: 600 }}>{cellText(card[cardTitleField] ?? card[keyField])}</div>
                {detailFields.length > 0 ? (
                  <div className="plexus-mono-muted" style={{ marginTop: 4, fontSize: 11 }}>
                    {detailFields.map((df) => `${df.label}: ${cellText(card[df.key])}`).join(" · ")}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function renderTablePreset(spec: Record<string, unknown>, items: Array<{ item?: unknown }>, emptyMsg: string) {
  const cols = parseFieldList(spec.columns);
  const keyField = typeof spec.key === "string" ? spec.key : undefined;

  const rowsList: Record<string, unknown>[] = [];
  if (keyField) {
    const deduped = new Map<string, Record<string, unknown>>();
    items.forEach((entry, idx) => {
      const obj = asObj(entry.item);
      if (!obj) return;
      const k = obj[keyField] !== undefined ? String(obj[keyField]) : `r_${idx}`;
      deduped.set(k, { ...(deduped.get(k) ?? {}), ...obj });
    });
    rowsList.push(...deduped.values());
  } else {
    for (const entry of items) {
      const obj = asObj(entry.item);
      if (obj) rowsList.push(obj);
    }
  }

  if (rowsList.length === 0) {
    return <p className="plexus-mono-muted">{emptyMsg}</p>;
  }

  const effectiveCols =
    cols.length > 0
      ? cols
      : Object.keys(rowsList[0] ?? {}).map((k) => ({ key: k, label: k }));

  return (
    <div className="wf-artifact-table-wrap" data-testid="artifact-table">
      <table className="wf-artifact-table">
        <thead>
          <tr>
            {effectiveCols.map((c) => (
              <th key={c.key}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rowsList.map((row, rIdx) => (
            <tr key={rIdx} data-testid="artifact-table-row">
              {effectiveCols.map((c) => (
                <td key={c.key}>{cellText(row[c.key])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderChartPreset(spec: Record<string, unknown>, items: Array<{ item?: unknown }>, emptyMsg: string) {
  const xFields = parseFieldList([spec.x]);
  const xKey = xFields[0]?.key ?? "x";
  const yFields = parseFieldList(Array.isArray(spec.y) ? spec.y : [spec.y]);
  const chartType = String(spec.type ?? "line");
  const rows = items.map((i) => asObj(i.item)).filter((x): x is Record<string, unknown> => Boolean(x));

  if (rows.length === 0 || yFields.length === 0) {
    return <p className="plexus-mono-muted">{emptyMsg}</p>;
  }

  const seriesColors = ["#7c9cff", "#4ade80", "#f59e0b", "#f87171"];
  const allVals = yFields.flatMap((yf) =>
    rows.map((r) => Number(r[yf.key])).filter((n) => Number.isFinite(n)),
  );
  const minVal = allVals.length > 0 ? Math.min(...allVals, 0) : 0;
  const maxVal = allVals.length > 0 ? Math.max(...allVals, 1) : 1;
  const span = maxVal - minVal || 1;
  const width = 420;
  const height = 180;
  const pad = 22;

  return (
    <div className="plexus-confirm-section" data-testid="artifact-chart">
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: "100%", maxWidth: width, height: "auto" }}>
        <line x1={pad} y1={height - pad} x2={width - pad} y2={height - pad} stroke="var(--plexus-border)" />
        <line x1={pad} y1={pad} x2={pad} y2={height - pad} stroke="var(--plexus-border)" />
        {yFields.map((yf, sIdx) => {
          const color = seriesColors[sIdx % seriesColors.length]!;
          const pts = rows.map((r, rIdx) => {
            const x =
              rows.length === 1
                ? width / 2
                : pad + (rIdx / (rows.length - 1)) * (width - pad * 2);
            const rawY = Number(r[yf.key]);
            const y = Number.isFinite(rawY)
              ? height - pad - ((rawY - minVal) / span) * (height - pad * 2)
              : height - pad;
            return { x, y, rawY };
          });
          if (chartType === "bar") {
            const barW = Math.max(6, (width - pad * 2) / Math.max(1, rows.length * yFields.length * 1.4));
            return (
              <g key={yf.key}>
                {pts.map((pt, i) => (
                  <rect
                    key={i}
                    x={pt.x + sIdx * barW - barW / 2}
                    y={pt.y}
                    width={barW}
                    height={Math.max(1, height - pad - pt.y)}
                    fill={color}
                    opacity={0.85}
                  />
                ))}
              </g>
            );
          }
          const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
          return (
            <g key={yf.key}>
              {chartType !== "scatter" && pts.length > 1 ? (
                <polyline fill="none" stroke={color} strokeWidth={2} points={polyline} />
              ) : null}
              {pts.map((pt, i) => (
                <circle key={i} cx={pt.x} cy={pt.y} r={3.5} fill={color} />
              ))}
            </g>
          );
        })}
      </svg>
      <div className="plexus-row-gap" style={{ gap: 10, flexWrap: "wrap", fontSize: 11.5 }}>
        {yFields.map((yf, sIdx) => (
          <span key={yf.key} className="plexus-row-gap" style={{ gap: 4 }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: 99,
                background: seriesColors[sIdx % seriesColors.length],
              }}
            />
            <span>{yf.label}</span>
          </span>
        ))}
        <span className="plexus-mono-muted">
          ({xKey}: {rows.length})
        </span>
      </div>
    </div>
  );
}

/**
 * ZCode-faithful structured artifact viewer for `metrics`, `board`, `table`, `chart`,
 * `markdown`, `file`, and unattached `__reports__`.
 */
export function WorkflowArtifactViewer({
  runId,
  artifactId,
  run,
  onLoadArtifactDetail,
}: WorkflowArtifactViewerProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;
  const [detail, setDetail] = useState<WorkflowArtifactDetail | undefined>(undefined);
  const [loading, setLoading] = useState(Boolean(onLoadArtifactDetail));
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let active = true;
    if (!onLoadArtifactDetail) {
      setDetail(undefined);
      setLoading(false);
      setError(undefined);
      return;
    }
    setLoading(true);
    setError(undefined);
    void onLoadArtifactDetail(runId, artifactId)
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [runId, artifactId, onLoadArtifactDetail]);

  if (loading && !detail) {
    return <div className="plexus-mono-muted">{msg.artifactLoading}</div>;
  }

  if (error && !detail) {
    return (
      <div className="plexus-inline-error">
        {msg.artifactLoadFailed.replace("{error}", error)}
      </div>
    );
  }

  const summary = detail?.artifact ?? (run.artifacts ?? []).find((a) => a.id === artifactId);
  const spec = detail?.spec ?? undefined;
  const items = detail?.items ?? [];
  const reports = detail?.reports ?? [];
  const fallbackReports =
    reports.length > 0
      ? reports
      : artifactId === "__reports__"
        ? (run.reports ?? []).map((r, i) => ({ seq: i, text: r.preview }))
        : (run.reports ?? [])
            .filter((r) => !r.artifactId || r.artifactId === artifactId)
            .map((r, i) => ({ seq: i, text: r.preview }));

  return (
    <div className="plexus-confirm-section" style={{ gap: 10 }} data-testid="workflow-artifact-viewer">
      <div className="plexus-row-between">
        <strong>{summary?.title ?? (artifactId === "__reports__" ? msg.reportsFallbackCardTitle : artifactId)}</strong>
        <div className="plexus-row-gap" style={{ gap: 6 }}>
          {summary ? <span className="plexus-badge">{summary.kind}</span> : null}
          {summary && summary.version >= 1 ? (
            <span className="plexus-badge">v{summary.version}</span>
          ) : null}
        </div>
      </div>

      {detail?.artifact.description ? (
        <p className="plexus-mono-muted" style={{ margin: 0 }}>{detail.artifact.description}</p>
      ) : null}

      <ResizableViewport
        storageKey="artifact-viewer"
        defaultHeight={540}
        minHeight={220}
        bodyClassName="wf-artifact-viewer-body"
      >
        {spec && summary?.kind === "metrics" ? (
          renderMetricsPreset(spec, items, msg.artifactEmpty)
        ) : spec && summary?.kind === "board" ? (
          renderBoardPreset(spec, items, msg.artifactEmpty)
        ) : spec && summary?.kind === "table" ? (
          renderTablePreset(spec, items, msg.artifactEmpty)
        ) : spec && summary?.kind === "chart" ? (
          renderChartPreset(spec, items, msg.artifactEmpty)
        ) : detail?.previewText ? (
          <MarkdownBlocks markdown={detail.previewText} />
        ) : fallbackReports.length > 0 ? (
          <div className="plexus-confirm-section" style={{ gap: 8 }}>
            {fallbackReports.map((rep, i) => (
              <div key={rep.seq ?? i} className="plexus-report-item">
                <div className="wf-report-item-bar">
                  <span className="plexus-mono-muted wf-report-item-index">#{i + 1}</span>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <MarkdownBlocks markdown={rep.text} />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="plexus-mono-muted">{msg.noReportContent}</p>
        )}
      </ResizableViewport>
    </div>
  );
}
