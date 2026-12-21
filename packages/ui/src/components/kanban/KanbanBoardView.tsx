import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, GripVertical, Kanban, Trash2 } from "lucide-react";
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
  /** Embedded mode inside GroupView right dock (omits outer stage header & board picker). */
  compact?: boolean;
  /** Optional native group members available for 1-click card dispatch. */
  dispatchMembers?: Array<{ alias: string; harnessId: string; role?: string }>;
  onSelectBoard?: (boardId: string) => void;
  onRenameBoard?: (boardId: string, name: string) => void;
  onDeleteBoard?: (boardId: string) => void;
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
  onDispatchCard?: (cardId: string, memberAlias: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

const KANBAN_DRAG_SCOPE = "kanban-cards";

export function KanbanBoardView({
  boards,
  activeBoardId,
  cards,
  leases,
  compact = false,
  dispatchMembers,
  onSelectBoard,
  onRenameBoard: _onRenameBoard,
  onDeleteBoard,
  onCreateCard,
  onMoveCard,
  onClaimCard,
  onDispatchCard,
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
  const [dispatchTargetByCard, setDispatchTargetByCard] = useState<Record<string, string>>({});
  const [confirmDeleteBoard, setConfirmDeleteBoard] = useState(false);

  useEffect(() => {
    setConfirmDeleteBoard(false);
  }, [currentBoard?.id]);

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
    <section
      className={compact ? "plexus-kanban-compact-root" : "plexus-stage-root plexus-view-enter"}
      aria-label={msg.title}
    >
      {!compact ? (
        <WorkbenchViewHeader
          icon={<Kanban size={15} />}
          title={msg.title}
          badge={`${boardCards.length} ${msg.cardsUnit}`}
          actions={
            boards.length > 0 ? (
              <div className="plexus-row-gap" style={{ gap: 6 }}>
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
                {currentBoard && onDeleteBoard ? (
                  confirmDeleteBoard ? (
                    <>
                      <button
                        type="button"
                        className="plexus-btn-danger-xs"
                        data-testid="kanban-confirm-delete-board-btn"
                        onClick={() => {
                          setConfirmDeleteBoard(false);
                          onDeleteBoard(currentBoard.id);
                        }}
                      >
                        <Trash2 size={11} />
                        <span>{msg.confirmDeleteBoardBtn}</span>
                      </button>
                      <button
                        type="button"
                        className="plexus-btn-xs"
                        aria-label="Cancel delete board"
                        onClick={() => setConfirmDeleteBoard(false)}
                      >
                        ×
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="plexus-btn-xs"
                      data-testid="kanban-delete-board-btn"
                      aria-label={msg.deleteBoardAction}
                      title={msg.deleteBoardAction}
                      onClick={() => setConfirmDeleteBoard(true)}
                    >
                      <Trash2 size={11} />
                      <span>{msg.deleteBoardAction}</span>
                    </button>
                  )
                ) : null}
              </div>
            ) : (
              <span className="plexus-mono-muted">{msg.noBoard}</span>
            )
          }
        />
      ) : null}

      {onCreateCard && currentBoard ? (
        <form
          onSubmit={handleCreate}
          className={
            compact
              ? "plexus-subcard plexus-kanban-quick-add is-compact"
              : "plexus-subcard plexus-kanban-quick-add"
          }
        >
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
          {!compact ? (
            <input
              aria-label={msg.modelPlaceholder}
              className="plexus-input"
              placeholder={msg.modelPlaceholder}
              value={newModel}
              onChange={(e) => setNewModel(e.target.value)}
            />
          ) : null}
          <button type="submit" className="plexus-btn-primary">
            {msg.addCardBtn}
          </button>
        </form>
      ) : null}

      <div className={compact ? "plexus-kanban-compact-board" : "plexus-panel plexus-kanban-board-panel"}>
        {compact ? (
          <div className="plexus-kanban-grid is-compact">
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
                    const selectedMember =
                      dispatchTargetByCard[card.id] ?? dispatchMembers?.[0]?.alias ?? "";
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
                        {card.description ? (
                          <div className="plexus-mono-muted" style={{ fontSize: 11 }}>
                            {card.description}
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
                          {onDispatchCard && dispatchMembers && dispatchMembers.length > 0 ? (
                            <div className="plexus-row-gap" style={{ gap: 4, width: "100%" }}>
                              <select
                                aria-label={msg.dispatchToMemberLabel}
                                className="plexus-select"
                                style={{ height: 26, padding: "0 6px", lineHeight: "24px", fontSize: 11, flex: 1, minWidth: 0 }}
                                value={selectedMember}
                                onChange={(e) =>
                                  setDispatchTargetByCard((prev) => ({
                                    ...prev,
                                    [card.id]: e.target.value,
                                  }))
                                }
                              >
                                {dispatchMembers.map((m) => (
                                  <option key={m.alias} value={m.alias}>
                                    @{m.alias} ({m.harnessId})
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="plexus-btn-xs plexus-btn-primary"
                                disabled={!selectedMember}
                                onClick={() => selectedMember && onDispatchCard(card.id, selectedMember)}
                              >
                                {msg.dispatchBtn}
                              </button>
                            </div>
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
        ) : (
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
        )}
      </div>
    </section>
  );
}
