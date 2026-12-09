import React, { useCallback, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, GripVertical, Kanban } from "lucide-react";
import {
  KANBAN_COLUMNS,
  type CardLease,
  type KanbanBoard,
  type KanbanCard,
  type KanbanColumn,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import {
  reorderById,
  usePersistedOrder,
  useSortableGroups,
} from "../layout/sortable.js";

export interface KanbanBoardViewProps {
  boards: KanbanBoard[];
  activeBoardId?: string;
  cards: KanbanCard[];
  leases: Record<string, CardLease>;
  onSelectBoard?: (boardId: string) => void;
  onCreateCard?: (input: {
    boardId: string;
    title: string;
    column: KanbanColumn;
    acceptanceCriteria: string[];
    description?: string;
    modelTargetSpec?: string;
  }) => void;
  onMoveCard?: (cardId: string, toColumn: KanbanColumn) => void;
  onClaimCard?: (cardId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

const KANBAN_DRAG_SCOPE = "kanban-cards";

export function KanbanBoardView({
  boards,
  activeBoardId,
  cards,
  leases,
  onSelectBoard,
  onCreateCard,
  onMoveCard,
  onClaimCard,
  onOpenSession,
}: KanbanBoardViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).kanban;

  const currentBoard = boards.find((b) => b.id === activeBoardId) ?? boards[0];
  const rawBoardCards = useMemo(
    () => (currentBoard ? cards.filter((c) => c.boardId === currentBoard.id) : cards),
    [cards, currentBoard],
  );
  const getCardId = useCallback((c: KanbanCard) => c.id, []);
  const orderKey = currentBoard ? `kanban-cards.${currentBoard.id}` : "kanban-cards.default";
  const [boardCards, setOrderedCardIds] = usePersistedOrder(orderKey, rawBoardCards, getCardId);

  const [newTitle, setNewTitle] = useState("");
  const [newModel, setNewModel] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [collapsedCols, setCollapsedCols] = useState<Record<string, boolean>>({});

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBoard || !onCreateCard || !newTitle.trim()) return;
    onCreateCard({
      boardId: currentBoard.id,
      title: newTitle.trim(),
      column: "Ready",
      acceptanceCriteria: ["通过对应验证检查"],
      ...(newDesc.trim() ? { description: newDesc.trim() } : {}),
      ...(newModel.trim() ? { modelTargetSpec: newModel.trim() } : {}),
    });
    setNewTitle("");
    setNewDesc("");
  };

  const allCardIds = useMemo(() => boardCards.map((c) => c.id), [boardCards]);

  const kanbanSortable = useSortableGroups({
    scope: KANBAN_DRAG_SCOPE,
    ids: allCardIds,
    axis: "vertical",
    onDropItem: ({ sourceId, targetId, targetGroup, edge }) => {
      const sourceCard = boardCards.find((c) => c.id === sourceId);
      const targetColumn = targetGroup as KanbanColumn | undefined;
      if (targetId && targetId !== sourceId && edge) {
        const nextOrder = reorderById(allCardIds, sourceId, targetId, edge);
        setOrderedCardIds(nextOrder);
      }
      if (sourceCard && targetColumn && sourceCard.column !== targetColumn && onMoveCard) {
        onMoveCard(sourceId, targetColumn);
      }
    },
    onKeyboardReorder: (nextIds) => setOrderedCardIds(nextIds),
  });

  return (
    <section className="plexus-stage-root plexus-view-enter" aria-label={msg.title}>
      <WorkbenchViewHeader
        icon={<Kanban size={15} />}
        title={msg.title}
        badge={`${boardCards.length} ${msg.cardsUnit}`}
        actions={
          boards.length > 0 ? (
            <select
              aria-label={msg.title}
              className="plexus-select"
              value={currentBoard?.id ?? ""}
              onChange={(e) => onSelectBoard?.(e.target.value)}
            >
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="plexus-mono-muted">{msg.noBoard}</span>
          )
        }
      />

      {onCreateCard && currentBoard ? (
        <form onSubmit={handleCreate} className="plexus-subcard plexus-kanban-quick-add">
          <input
            aria-label={msg.newCardPlaceholder}
            className="plexus-input"
            placeholder={msg.newCardPlaceholder}
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
          />
          <input
            aria-label={msg.scopePlaceholder}
            className="plexus-input"
            placeholder={msg.scopePlaceholder}
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
          />
          <input
            aria-label={msg.modelPlaceholder}
            className="plexus-input"
            placeholder={msg.modelPlaceholder}
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
          />
          <button type="submit" className="plexus-btn-primary">
            {msg.addCardBtn}
          </button>
        </form>
      ) : null}

      <div className="plexus-panel plexus-kanban-board-panel">
        <ResizableViewport
          storageKey="kanban-board"
          defaultHeight={580}
          minHeight={260}
          className="plexus-kanban-viewport-frame"
          bodyClassName="plexus-kanban-viewport"
        >
          <div className="plexus-kanban-grid">
        {KANBAN_COLUMNS.map((column) => {
          const colCards = boardCards.filter((c) => c.column === column);
          const colCollapsed = collapsedCols[column] === true;
          return (
            <div
              key={column}
              className="plexus-kanban-col"
              data-column={column}
              {...kanbanSortable.getGroupProps(column)}
            >
              <button
                type="button"
                className="plexus-collapsible-toggle plexus-kanban-col-head"
                aria-expanded={!colCollapsed}
                onClick={() =>
                  setCollapsedCols((prev) => ({ ...prev, [column]: !colCollapsed }))
                }
              >
                {colCollapsed ? (
                  <ChevronRight size={13} className="plexus-collapsible-chevron" />
                ) : (
                  <ChevronDown size={13} className="plexus-collapsible-chevron" />
                )}
                <strong style={{ fontSize: 12 }}>{column}</strong>
                <span className="plexus-badge plexus-num" style={{ marginLeft: "auto" }}>
                  {colCards.length}
                </span>
              </button>
              {!colCollapsed
                ? colCards.map((card, idx) => {
                    const lease = leases[card.id];
                    const sessionId = lease?.workerSessionId ?? card.assigneeSessionId;
                    return (
                      <article
                        key={card.id}
                        className="plexus-kanban-card plexus-sortable-item"
                        style={{ "--stagger-i": idx } as React.CSSProperties}
                        data-card-id={card.id}
                        {...kanbanSortable.getItemProps(card.id, column)}
                      >
                        <div className="plexus-row-between" style={{ gap: 6, flexWrap: "nowrap" }}>
                          <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                            <GripVertical
                              size={11}
                              className="plexus-drag-grip"
                              aria-hidden="true"
                            />
                            <strong className="plexus-row-title-ellipsis">
                              {card.title}
                            </strong>
                          </span>
                          <span className="plexus-chip">{card.priority}</span>
                        </div>
                        {card.target ? (
                          <span className="plexus-mono-muted">
                            {card.target.providerId}/{card.target.modelId}
                          </span>
                        ) : null}
                        <span className="plexus-mono-muted">
                          {msg.workspacePrefix}
                          {card.workspaceMode}
                        </span>
                        {card.acceptanceCriteria.length > 0 ? (
                          <div className="plexus-mono-muted">
                            {msg.acPrefix}
                            {card.acceptanceCriteria.length}
                            {msg.acSuffix}
                          </div>
                        ) : null}
                        {lease ? (
                          <div className="plexus-chip" data-leased="true">
                            <span
                              className="plexus-status-dot"
                              data-status="running"
                              data-running="true"
                              aria-hidden="true"
                            />
                            <span>
                              {msg.leasePrefix}
                              {lease.workerSessionId}
                            </span>
                          </div>
                        ) : null}
                        <div className="plexus-row-gap" style={{ flexWrap: "wrap", gap: 4 }}>
                          {onClaimCard &&
                          !lease &&
                          (column === "Ready" || column === "Backlog") ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => onClaimCard(card.id)}
                            >
                              {msg.claimBtn}
                            </button>
                          ) : null}
                          {onMoveCard && column === "In Progress" ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => onMoveCard(card.id, "Review")}
                            >
                              {msg.sendToReviewBtn}
                            </button>
                          ) : null}
                          {onMoveCard && column === "Review" ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => onMoveCard(card.id, "Done")}
                            >
                              {msg.approveDoneBtn}
                            </button>
                          ) : null}
                          {sessionId && onOpenSession ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => onOpenSession(sessionId)}
                            >
                              {msg.sessionBtn}
                            </button>
                          ) : null}
                        </div>
                      </article>
                    );
                  })
                : null}
            </div>
          );
        })}
          </div>
        </ResizableViewport>
      </div>
    </section>
  );
}
