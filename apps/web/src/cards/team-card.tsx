import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import "@plexus/ui/styles";
import type { TeamRun } from "@plexus/protocol";
import { GlobalOverlayScrollbars, TeamworkView, usePlexusStore } from "@plexus/ui";
import { connectMcpAppCard } from "./mcp-bridge.js";

function TeamCardApp() {
  const teamRuns = usePlexusStore((s) => s.teamRuns);
  const applyBusEnvelope = usePlexusStore((s) => s.applyBusEnvelope);
  const setTeamRuns = usePlexusStore((s) => s.setTeamRuns);

  useEffect(() => {
    return connectMcpAppCard({
      onBusEvent: (ev) => applyBusEnvelope(ev),
      onToolResult: (payload) => {
        const p = payload as { run?: TeamRun };
        if (p.run) setTeamRuns([p.run]);
      },
    });
  }, [applyBusEnvelope, setTeamRuns]);

  return (
    <div style={{ padding: 8 }}>
      <TeamworkView runs={teamRuns} />
      <GlobalOverlayScrollbars />
    </div>
  );
}

const el = document.getElementById("root");
if (el) createRoot(el).render(<TeamCardApp />);
