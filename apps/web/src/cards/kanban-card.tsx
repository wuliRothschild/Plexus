import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import "@plexus/ui/styles";
import type { KanbanBoard, KanbanCard } from "@plexus/protocol";
import { GlobalOverlayScrollbars, KanbanBoardView, usePlexusStore } from "@plexus/ui";
import { connectMcpAppCard } from "./mcp-bridge.js";

function KanbanCardApp() {
  const boards = usePlexusStore((s) => s.kanbanBoards);
  const cardsByBoard = usePlexusStore((s) => s.kanbanCards);
  const leases = usePlexusStore((s) => s.kanbanLeases);
  const applyBusEnvelope = usePlexusStore((s) => s.applyBusEnvelope);
  const setKanbanBoards = usePlexusStore((s) => s.setKanbanBoards);
  const setKanbanCards = usePlexusStore((s) => s.setKanbanCards);

  useEffect(() => {
    return connectMcpAppCard({
      onBusEvent: (ev) => applyBusEnvelope(ev),
      onToolResult: (payload) => {
        const p = payload as { board?: KanbanBoard; cards?: KanbanCard[] };
        if (p.board) {
          setKanbanBoards([p.board]);
          if (p.cards) setKanbanCards(p.board.id, p.cards);
        }
      },
    });
  }, [applyBusEnvelope, setKanbanBoards, setKanbanCards]);

  const first = boards[0];
  return (
    <div style={{ padding: 8 }}>
      <KanbanBoardView
        boards={boards}
        activeBoardId={first?.id}
        cards={first ? cardsByBoard[first.id] ?? [] : []}
        leases={leases}
      />
      <GlobalOverlayScrollbars />
    </div>
  );
}

const el = document.getElementById("root");
if (el) createRoot(el).render(<KanbanCardApp />);
