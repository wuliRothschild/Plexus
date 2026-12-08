import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import type { WorkflowRunWorkspaceNode } from "@plexus/protocol";
import {
  useWorkflowRunNodeResult,
  type LoadWorkflowNodeResultFn,
} from "./workflowWorkspaceData.js";
import { peekLinesOf } from "./workflowWorkspaceLogbook.js";

export const WorkspacePeek = memo(function WorkspacePeek({
  node,
  runId,
  onLoadNodeResult,
}: {
  node: WorkflowRunWorkspaceNode;
  runId: string;
  onLoadNodeResult?: LoadWorkflowNodeResultFn;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (visible || !ref.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [visible]);

  const { result } = useWorkflowRunNodeResult({
    runId,
    siteId: node.siteId,
    ordinal: node.ordinal,
    enabled: visible && node.status === "completed",
    loader: onLoadNodeResult,
  });

  const lines = useMemo(
    () => (result?.result === undefined ? [] : peekLinesOf(result.result)),
    [result],
  );

  return (
    <div
      className={lines.length === 0 ? "wf-ws-peek-sentinel" : "wf-ws-peek"}
      data-testid="workflow-workspace-peek"
      data-ws-body
      ref={ref}
    >
      {lines.map((line, index) => (
        <span className={line.error ? "wf-ws-peek-line is-error" : "wf-ws-peek-line"} key={index}>
          {line.text}
        </span>
      ))}
    </div>
  );
});
