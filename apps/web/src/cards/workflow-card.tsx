import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import "@plexus/ui/styles";
import { GlobalOverlayScrollbars, WorkflowRunDigest, usePlexusStore } from "@plexus/ui";
import type { CreateWorkflowCausalityGraph, WorkflowRunState } from "@plexus/workflow-engine/projections";
import { connectMcpAppCard } from "./mcp-bridge.js";

function WorkflowCardApp() {
  const workflowRuns = usePlexusStore((s) => s.workflowRuns);
  const workflowGraphs = usePlexusStore((s) => s.workflowGraphs);
  const applyBusEnvelope = usePlexusStore((s) => s.applyBusEnvelope);
  const setWorkflowRuns = usePlexusStore((s) => s.setWorkflowRuns);
  const setWorkflowGraph = usePlexusStore((s) => s.setWorkflowGraph);

  useEffect(() => {
    return connectMcpAppCard({
      onBusEvent: (ev) => applyBusEnvelope(ev),
      onToolResult: (payload) => {
        const p = payload as { projection?: WorkflowRunState; graph?: CreateWorkflowCausalityGraph };
        if (p.projection) {
          setWorkflowRuns({ revision: Date.now(), runs: [p.projection] });
          if (p.graph) setWorkflowGraph(p.projection.runId, p.graph);
        }
      },
    });
  }, [applyBusEnvelope, setWorkflowGraph, setWorkflowRuns]);

  const run = workflowRuns.runs[0];
  if (!run) {
    return (
      <div className="plexus-digest-card" style={{ margin: 8 }}>
        <strong>Plexus Dynamic Workflow</strong>
        <span className="plexus-mono-muted">Awaiting workflow run projection...</span>
      </div>
    );
  }

  return (
    <div style={{ padding: 8 }}>
      <WorkflowRunDigest
        run={run}
        graph={workflowGraphs[run.runId] ?? { steps: [], lanes: [], participants: [], handoffs: [] }}
      />
      <GlobalOverlayScrollbars />
    </div>
  );
}

const el = document.getElementById("root");
if (el) createRoot(el).render(<WorkflowCardApp />);
