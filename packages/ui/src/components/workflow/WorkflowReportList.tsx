import React, { useState } from "react";
import type { WorkflowRunReport } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";

const REPORT_EXPAND_CHARS = 180;

export interface WorkflowReportListProps {
  reports: WorkflowRunReport[];
  testId?: string;
  storageKey?: string;
  defaultHeight?: number;
}

/**
 * Shared resizable, bounded report list where each row displays an index tag,
 * clamps lengthy previews to 4 lines by default, and offers a dedicated toggle button.
 */
export function WorkflowReportList({
  reports,
  testId,
  storageKey = "workflow-reports",
  defaultHeight = 420,
}: WorkflowReportListProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});

  return (
    <ResizableViewport
      storageKey={storageKey}
      defaultHeight={defaultHeight}
      minHeight={180}
      bodyClassName="wf-report-scroll-body"
    >
      <ul className="plexus-report-list" data-testid={testId}>
        {reports.map((rep, idx) => {
          const itemKey = `${rep.siteId}@${rep.ordinal}#${idx}`;
          const isLong = rep.preview.length > REPORT_EXPAND_CHARS || rep.preview.includes("\n");
          const isOpen = Boolean(expandedMap[itemKey]);
          return (
            <li
              key={itemKey}
              className={`plexus-report-item${isLong ? " is-expandable" : ""}`}
              data-expanded={isOpen ? "true" : "false"}
            >
              <div className="wf-report-item-bar">
                <span className="plexus-mono-muted wf-report-item-index">#{idx + 1}</span>
                {rep.siteId ? (
                  <span className="plexus-mono-muted wf-report-item-site">{rep.siteId}</span>
                ) : null}
                {isLong ? (
                  <button
                    type="button"
                    className="plexus-btn-xs wf-report-item-toggle"
                    aria-expanded={isOpen}
                    onClick={() =>
                      setExpandedMap((prev) => ({
                        ...prev,
                        [itemKey]: !prev[itemKey],
                      }))
                    }
                  >
                    {isOpen ? msg.collapseItemBtn : msg.expandItemBtn}
                  </button>
                ) : null}
              </div>
              <code
                className={`plexus-report-code${isLong && !isOpen ? " is-clamped" : ""}`}
                data-expanded={isOpen ? "true" : "false"}
              >
                {rep.preview}
              </code>
            </li>
          );
        })}
      </ul>
    </ResizableViewport>
  );
}
