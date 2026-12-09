import React from "react";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkflowReportList } from "./WorkflowReportList.js";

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
      <CollapsiblePanel
        title={`${msg.worldObsTitle} (${worldNodes.length})`}
        defaultOpen={true}
        actions={
          onOpenWorkspaceTab ? (
            <button type="button" className="plexus-btn-xs" onClick={onOpenWorkspaceTab}>
              {msg.tabWorkspace}
            </button>
          ) : undefined
        }
      >
        {worldNodes.length === 0 ? (
          <p className="plexus-mono-muted">{msg.worldObsEmpty}</p>
        ) : (
          <ResizableViewport storageKey="transcript-world" defaultHeight={360} minHeight={160}>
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
          </ResizableViewport>
        )}
      </CollapsiblePanel>

      {reports.length > 0 ? (
        <CollapsiblePanel
          key={`reports-${run.runId}`}
          title={`${msg.streamedReportsTitle} (${reports.length})`}
          defaultOpen={false}
        >
          <WorkflowReportList
            key={run.runId}
            reports={reports}
            testId="transcript-reports-list"
            storageKey="transcript-reports"
            defaultHeight={420}
          />
        </CollapsiblePanel>
      ) : null}

      {scriptText ? (
        <CollapsiblePanel
          title={msg.sourceScriptTitle}
          defaultOpen={true}
        >
          <ResizableViewport storageKey="transcript-script" defaultHeight={440} minHeight={180}>
            <pre className="plexus-code-block">{scriptText}</pre>
          </ResizableViewport>
        </CollapsiblePanel>
      ) : null}
    </div>
  );
}
