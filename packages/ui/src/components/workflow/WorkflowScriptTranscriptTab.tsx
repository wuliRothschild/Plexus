import React from "react";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export interface WorkflowScriptTranscriptTabProps {
  run: WorkflowRunState;
  scriptText?: string;
  onOpenWorkspaceTab?: () => void;
}

export function WorkflowScriptTranscriptTab({
  run,
  scriptText,
  onOpenWorkspaceTab,
}: WorkflowScriptTranscriptTabProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;

  const worldNodes = run.nodes.filter(
    (n) =>
      n.kind === "world-read" ||
      (n.kind as string) === "world-run" ||
      n.siteId.startsWith("world-read#"),
  );
  const reports = run.reports ?? [];

  return (
    <div className="plexus-transcript-tab" aria-label={msg.tabTranscript}>
      <div className="plexus-confirm-section">
        <div className="plexus-row-between">
          <div className="plexus-section-label">
            {msg.worldObsTitle} ({worldNodes.length})
          </div>
          {onOpenWorkspaceTab ? (
            <button type="button" className="plexus-btn-xs" onClick={onOpenWorkspaceTab}>
              {msg.tabWorkspace}
            </button>
          ) : null}
        </div>
        {worldNodes.length === 0 ? (
          <p className="plexus-mono-muted">{msg.worldObsEmpty}</p>
        ) : (
          <ul className="plexus-list-compact">
            {worldNodes.map((n) => (
              <li
                key={`${n.siteId}@${n.ordinal}`}
                className="plexus-list-row"
                style={onOpenWorkspaceTab ? { cursor: "pointer" } : undefined}
                onClick={onOpenWorkspaceTab}
              >
                <code>{n.siteId}@{n.ordinal}</code>
                <span className="plexus-badge" data-status={n.outcome ?? n.phase}>
                  {n.outcome ?? n.phase}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {reports.length > 0 ? (
        <div className="plexus-confirm-section">
          <div className="plexus-section-label">
            {msg.streamedReportsTitle} ({reports.length})
          </div>
          <ul className="plexus-list-compact">
            {reports.map((rep) => (
              <li key={`${rep.siteId}@${rep.ordinal}`} className="plexus-report-item">
                <code>{rep.preview}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {scriptText ? (
        <div className="plexus-confirm-section">
          <div className="plexus-section-label">{msg.sourceScriptTitle}</div>
          <pre className="plexus-code-block">{scriptText}</pre>
        </div>
      ) : null}
    </div>
  );
}
