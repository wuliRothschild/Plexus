import { randomUUID } from "node:crypto";
import {
  KANBAN_COLUMNS,
  type CardLease,
  type KanbanBoard,
  type KanbanCard,
  type KanbanColumn,
  type ModelTarget,
  type OrchestratorPolicy,
  type SwarmMentionEvent,
} from "@plexus/protocol";
import { extractMentions } from "../../bus/message-broker.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import { resolveOwningAdapterAndTarget } from "../workflow/driver.js";

export class LeaseConflictError extends Error {
  constructor(cardId: string, existingHolder: string, expiresAt: number) {
    super(
      `Card "${cardId}" is already leased by "${existingHolder}" until ${new Date(expiresAt).toISOString()}`,
    );
    this.name = "LeaseConflictError";
  }
}

export class WipLimitExceededError extends Error {
  constructor(column: KanbanColumn, limit: number) {
    super(`WIP limit (${limit}) reached for column "${column}"`);
    this.name = "WipLimitExceededError";
  }
}

export class DependencyBlockedError extends Error {
  constructor(cardId: string, unresolvedIds: string[]) {
    super(`Card "${cardId}" blocked by incomplete dependencies: ${unresolvedIds.join(", ")}`);
    this.name = "DependencyBlockedError";
  }
}

interface RawBoardRow {
  board_id: string;
  name: string;
  cwd: string;
  read_only_orchestrator: number;
  wip_limits_json: string;
  created_at: number;
  updated_at: number;
}

interface RawCardRow {
  card_id: string;
  board_id: string;
  title: string;
  description: string;
  column_name: KanbanColumn;
  priority: number;
  assignee_actor: string | null;
  harness_id: string | null;
  model: string | null;
  blocked_by_json: string;
  workspace_mode: KanbanCard["workspaceMode"];
  workspace_id: string | null;
  result_summary: string | null;
  created_at: number;
  updated_at: number;
}

interface RawLeaseRow {
  card_id: string;
  holder_id: string;
  session_id: string | null;
  acquired_at: number;
  expires_at: number;
}

const PRIORITY_TO_NUM: Record<KanbanCard["priority"], number> = {
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
};
const NUM_TO_PRIORITY: Record<number, KanbanCard["priority"]> = {
  1: "low",
  2: "medium",
  3: "high",
  4: "urgent",
};

const DEFAULT_DISALLOWED_COORDINATOR_TOOLS = [
  "write_file",
  "edit_file",
  "delete_file",
  "run_destructive_shell",
];

function decodeBoardRow(row: RawBoardRow): KanbanBoard {
  const parsed = JSON.parse(row.wip_limits_json) as {
    wipLimits?: Record<KanbanColumn, number>;
    policy?: OrchestratorPolicy;
  };
  return {
    id: row.board_id,
    name: row.name,
    cwd: row.cwd,
    wipLimits: parsed.wipLimits ?? { "In Progress": 4, Review: 4 },
    policy: parsed.policy ?? {
      readOnlyCoordinator: row.read_only_orchestrator === 1,
      disallowedCoordinatorTools: DEFAULT_DISALLOWED_COORDINATOR_TOOLS,
      requireReviewGateBeforeDone: false,
    },
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function decodeCardRow(row: RawCardRow): KanbanCard {
  const meta = JSON.parse(row.blocked_by_json) as {
    dependsOn?: string[];
    acceptanceCriteria?: string[];
    target?: ModelTarget;
    assigneeSessionId?: string;
    assigneeName?: string;
  };
  return {
    id: row.card_id,
    boardId: row.board_id,
    title: row.title,
    description: row.description,
    acceptanceCriteria: meta.acceptanceCriteria ?? [],
    column: row.column_name,
    priority: NUM_TO_PRIORITY[row.priority] ?? "medium",
    dependsOn: meta.dependsOn ?? [],
    ...(meta.target ? { target: meta.target } : {}),
    workspaceMode: row.workspace_mode,
    ...(row.workspace_id ? { workspacePath: row.workspace_id } : {}),
    ...(meta.assigneeSessionId ? { assigneeSessionId: meta.assigneeSessionId } : {}),
    ...(row.assignee_actor || meta.assigneeName
      ? { assigneeName: meta.assigneeName ?? row.assignee_actor ?? undefined }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function decodeLeaseRow(row: RawLeaseRow): CardLease {
  const meta = row.session_id
    ? (JSON.parse(row.session_id) as {
        workerSessionId: string;
        leaseToken: string;
        lastHeartbeatAt: number;
      })
    : { workerSessionId: row.holder_id, leaseToken: row.holder_id, lastHeartbeatAt: row.acquired_at };
  return {
    cardId: row.card_id,
    workerSessionId: meta.workerSessionId,
    leaseToken: meta.leaseToken,
    acquiredAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
    lastHeartbeatAt: Number(meta.lastHeartbeatAt),
  };
}

/**
 * Orchestrates multi-agent Kanban/Swarm boards with 6 columns, WIP limits,
 * dependency gating, atomic SQLite card leases, TTL expiration recovery,
 * reactive `@mention` dispatch, and optional read-only orchestrator tool filtering.
 */
export class KanbanService {
  constructor(private readonly daemon: PlexusDaemon) {}

  createBoard(input: {
    id?: string;
    name: string;
    cwd: string;
    wipLimits?: Partial<Record<KanbanColumn, number>>;
    policy?: Partial<OrchestratorPolicy>;
  }): KanbanBoard {
    const id = input.id ?? `board_${randomUUID()}`;
    const now = Date.now();
    const policy: OrchestratorPolicy = {
      readOnlyCoordinator: input.policy?.readOnlyCoordinator ?? false,
      disallowedCoordinatorTools:
        input.policy?.disallowedCoordinatorTools ?? DEFAULT_DISALLOWED_COORDINATOR_TOOLS,
      requireReviewGateBeforeDone: input.policy?.requireReviewGateBeforeDone ?? false,
    };
    const wipLimits = {
      "In Progress": 4,
      Review: 4,
      ...(input.wipLimits ?? {}),
    } as Record<KanbanColumn, number>;

    this.daemon.db.run(
      `INSERT INTO plexus_kanban_boards (
        board_id, name, cwd, read_only_orchestrator, wip_limits_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.cwd,
      policy.readOnlyCoordinator ? 1 : 0,
      JSON.stringify({ wipLimits, policy }),
      now,
      now,
    );

    const board: KanbanBoard = {
      id,
      name: input.name,
      cwd: input.cwd,
      wipLimits,
      policy,
      createdAt: now,
      updatedAt: now,
    };
    this.daemon.bus.publish({
      scope: `kanban:${id}`,
      type: "kanban.board_created",
      payload: { board },
    });
    return board;
  }

  getBoard(boardId: string): KanbanBoard | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_kanban_boards WHERE board_id = ?`)
      .get(boardId) as RawBoardRow | undefined;
    return row ? decodeBoardRow(row) : undefined;
  }

  listBoards(): KanbanBoard[] {
    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_kanban_boards ORDER BY updated_at DESC`)
      .all() as unknown as RawBoardRow[];
    return rows.map(decodeBoardRow);
  }

  renameBoard(boardId: string, name: string): KanbanBoard {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Board name cannot be empty");
    }
    const existing = this.getBoard(boardId);
    if (!existing) {
      throw new Error(`Unknown board "${boardId}"`);
    }
    const now = Date.now();
    this.daemon.db.run(
      `UPDATE plexus_kanban_boards SET name = ?, updated_at = ? WHERE board_id = ?`,
      trimmed,
      now,
      boardId,
    );
    const updated = this.getBoard(boardId)!;
    this.daemon.bus.publish({
      scope: `kanban:${boardId}`,
      type: "kanban.board_updated",
      payload: { board: updated },
    });
    return updated;
  }

  deleteBoard(boardId: string): boolean {
    const existing = this.getBoard(boardId);
    if (!existing) return false;
    const deleted = this.daemon.db.transaction(() => {
      const cards = this.daemon.db
        .prepare(`SELECT card_id FROM plexus_kanban_cards WHERE board_id = ?`)
        .all(boardId) as Array<{ card_id: string }>;
      for (const c of cards) {
        this.daemon.db.run(`DELETE FROM plexus_kanban_leases WHERE card_id = ?`, c.card_id);
      }
      this.daemon.db.run(`DELETE FROM plexus_kanban_cards WHERE board_id = ?`, boardId);
      const { changes } = this.daemon.db.run(
        `DELETE FROM plexus_kanban_boards WHERE board_id = ?`,
        boardId,
      );
      return Number(changes) > 0;
    });
    if (!deleted) return false;
    if (this.daemon.db.isOpen) {
      for (const item of this.daemon.interactions.list({
        scope: `kanban:${boardId}`,
        statuses: ["pending", "escalated"],
      })) {
        this.daemon.interactions.cancel(item.interactionId, "Kanban board deleted");
      }
    }
    this.daemon.bus.publish({
      scope: "global",
      type: "kanban.board_deleted",
      payload: { boardId },
    });
    return true;
  }

  getCoordinatorDisallowedTools(boardId: string): string[] {
    const board = this.getBoard(boardId);
    if (!board || !board.policy.readOnlyCoordinator) return [];
    return [...board.policy.disallowedCoordinatorTools];
  }

  createCard(input: {
    id?: string;
    boardId: string;
    title: string;
    description?: string;
    acceptanceCriteria?: string[];
    column?: KanbanColumn;
    priority?: KanbanCard["priority"];
    dependsOn?: string[];
    target?: ModelTarget;
    workspaceMode?: KanbanCard["workspaceMode"];
    workspacePath?: string;
    assigneeName?: string;
  }): KanbanCard {
    const board = this.getBoard(input.boardId);
    if (!board) throw new Error(`Unknown board "${input.boardId}"`);

    const id = input.id ?? `card_${randomUUID()}`;
    const column: KanbanColumn = input.column ?? "Backlog";
    if (!KANBAN_COLUMNS.includes(column)) {
      throw new Error(`Invalid kanban column "${column}"`);
    }
    const now = Date.now();
    const priority = input.priority ?? "medium";
    const meta = {
      dependsOn: input.dependsOn ?? [],
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      ...(input.target ? { target: input.target } : {}),
      ...(input.assigneeName ? { assigneeName: input.assigneeName } : {}),
    };

    this.daemon.db.run(
      `INSERT INTO plexus_kanban_cards (
        card_id, board_id, title, description, column_name, priority, assignee_actor,
        harness_id, model, blocked_by_json, workspace_mode, workspace_id, result_summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.boardId,
      input.title,
      input.description ?? "",
      column,
      PRIORITY_TO_NUM[priority],
      input.assigneeName ?? null,
      input.target?.harnessId ?? null,
      input.target ? `${input.target.providerId}/${input.target.modelId}` : null,
      JSON.stringify(meta),
      input.workspaceMode ?? "inherit",
      input.workspacePath ?? null,
      null,
      now,
      now,
    );

    const card = this.getCard(id)!;
    this.daemon.bus.publish({
      scope: `kanban:${input.boardId}`,
      type: "kanban.card_created",
      payload: { card },
    });
    return card;
  }

  getCard(cardId: string): KanbanCard | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_kanban_cards WHERE card_id = ?`)
      .get(cardId) as RawCardRow | undefined;
    return row ? decodeCardRow(row) : undefined;
  }

  listCards(boardId: string): KanbanCard[] {
    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_kanban_cards WHERE board_id = ? ORDER BY priority DESC, created_at ASC`)
      .all(boardId) as unknown as RawCardRow[];
    return rows.map(decodeCardRow);
  }

  getLease(cardId: string): CardLease | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_kanban_leases WHERE card_id = ?`)
      .get(cardId) as RawLeaseRow | undefined;
    return row ? decodeLeaseRow(row) : undefined;
  }

  private assertDependenciesMet(card: KanbanCard): void {
    if (card.dependsOn.length === 0) return;
    const incomplete: string[] = [];
    for (const depId of card.dependsOn) {
      const dep = this.getCard(depId);
      if (!dep || dep.column !== "Done") {
        incomplete.push(depId);
      }
    }
    if (incomplete.length > 0) {
      throw new DependencyBlockedError(card.id, incomplete);
    }
  }

  private assertWipCapacity(board: KanbanBoard, targetCol: KanbanColumn, excludeCardId?: string): void {
    const limit = board.wipLimits[targetCol];
    if (limit === undefined) return;
    const row = excludeCardId
      ? (this.daemon.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM plexus_kanban_cards WHERE board_id = ? AND column_name = ? AND card_id != ?`,
          )
          .get(board.id, targetCol, excludeCardId) as { cnt: number })
      : (this.daemon.db
          .prepare(`SELECT COUNT(*) AS cnt FROM plexus_kanban_cards WHERE board_id = ? AND column_name = ?`)
          .get(board.id, targetCol) as { cnt: number });
    if (Number(row.cnt) >= limit) {
      throw new WipLimitExceededError(targetCol, limit);
    }
  }

  moveCard(cardId: string, toColumn: KanbanColumn): KanbanCard {
    return this.daemon.db.transaction(() => {
      const card = this.getCard(cardId);
      if (!card) throw new Error(`Unknown card "${cardId}"`);
      const board = this.getBoard(card.boardId)!;
      if (card.column === toColumn) return card;

      if (toColumn === "In Progress" || toColumn === "Review" || toColumn === "Done") {
        this.assertDependenciesMet(card);
      }
      if (toColumn === "Done" && board.policy.requireReviewGateBeforeDone && card.column !== "Review") {
        throw new Error(`Card "${cardId}" must pass through "Review" before moving to "Done"`);
      }
      this.assertWipCapacity(board, toColumn, card.id);

      const now = Date.now();
      this.daemon.db.run(
        `UPDATE plexus_kanban_cards SET column_name = ?, updated_at = ? WHERE card_id = ?`,
        toColumn,
        now,
        cardId,
      );
      const updated = this.getCard(cardId)!;
      this.daemon.bus.publish({
        scope: `kanban:${board.id}`,
        type: "kanban.card_moved",
        payload: { cardId, from: card.column, to: toColumn, card: updated },
      });
      return updated;
    });
  }

  claimCard(input: {
    cardId: string;
    workerSessionId: string;
    ttlMs?: number;
    now?: number;
  }): { card: KanbanCard; lease: CardLease } {
    const now = input.now ?? Date.now();
    const ttlMs = input.ttlMs ?? 120_000;
    const expiresAt = now + ttlMs;
    const leaseToken = `lease_${randomUUID()}`;

    return this.daemon.db.transaction(() => {
      const card = this.getCard(input.cardId);
      if (!card) throw new Error(`Unknown card "${input.cardId}"`);
      const board = this.getBoard(card.boardId)!;
      if (card.column === "Blocked" || card.column === "Done") {
        throw new Error(`Cannot claim card "${card.id}" in column "${card.column}"`);
      }
      this.assertDependenciesMet(card);

      const existingLeaseRow = this.daemon.db
        .prepare(`SELECT * FROM plexus_kanban_leases WHERE card_id = ?`)
        .get(card.id) as RawLeaseRow | undefined;
      if (existingLeaseRow && Number(existingLeaseRow.expires_at) > now) {
        if (existingLeaseRow.holder_id !== input.workerSessionId) {
          throw new LeaseConflictError(
            card.id,
            existingLeaseRow.holder_id,
            Number(existingLeaseRow.expires_at),
          );
        }
      }

      if (card.column !== "In Progress") {
        this.assertWipCapacity(board, "In Progress", card.id);
      }

      const rawMetaRow = this.daemon.db
        .prepare(`SELECT blocked_by_json FROM plexus_kanban_cards WHERE card_id = ?`)
        .get(card.id) as { blocked_by_json: string };
      const meta = JSON.parse(rawMetaRow.blocked_by_json) as Record<string, unknown>;
      meta.assigneeSessionId = input.workerSessionId;

      this.daemon.db.run(
        `UPDATE plexus_kanban_cards
         SET column_name = 'In Progress', assignee_actor = ?, blocked_by_json = ?, updated_at = ?
         WHERE card_id = ?`,
        input.workerSessionId,
        JSON.stringify(meta),
        now,
        card.id,
      );

      this.daemon.db.run(
        `INSERT INTO plexus_kanban_leases (card_id, holder_id, session_id, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(card_id) DO UPDATE SET
           holder_id = excluded.holder_id,
           session_id = excluded.session_id,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at`,
        card.id,
        input.workerSessionId,
        JSON.stringify({
          workerSessionId: input.workerSessionId,
          leaseToken,
          lastHeartbeatAt: now,
        }),
        now,
        expiresAt,
      );

      const lease: CardLease = {
        cardId: card.id,
        workerSessionId: input.workerSessionId,
        leaseToken,
        acquiredAt: now,
        expiresAt,
        lastHeartbeatAt: now,
      };
      const updatedCard = this.getCard(card.id)!;
      this.daemon.bus.publish({
        scope: `kanban:${board.id}`,
        type: "kanban.lease_claimed",
        senderId: input.workerSessionId,
        payload: { boardId: board.id, card: updatedCard, lease },
      });
      return { card: updatedCard, lease };
    });
  }

  heartbeatLease(cardId: string, leaseToken: string, ttlMs = 120_000, now = Date.now()): CardLease {
    return this.daemon.db.transaction(() => {
      const lease = this.getLease(cardId);
      if (!lease) throw new Error(`No active lease for card "${cardId}"`);
      if (lease.leaseToken !== leaseToken) {
        throw new Error(`Invalid lease token for card "${cardId}"`);
      }
      const nextExpiresAt = now + ttlMs;
      this.daemon.db.run(
        `UPDATE plexus_kanban_leases SET session_id = ?, expires_at = ? WHERE card_id = ?`,
        JSON.stringify({
          workerSessionId: lease.workerSessionId,
          leaseToken: lease.leaseToken,
          lastHeartbeatAt: now,
        }),
        nextExpiresAt,
        cardId,
      );
      return { ...lease, lastHeartbeatAt: now, expiresAt: nextExpiresAt };
    });
  }

  releaseLease(
    cardId: string,
    opts: { leaseToken?: string; targetColumn?: KanbanColumn; summary?: string } = {},
  ): KanbanCard {
    return this.daemon.db.transaction(() => {
      const card = this.getCard(cardId);
      if (!card) throw new Error(`Unknown card "${cardId}"`);
      const lease = this.getLease(cardId);
      if (opts.leaseToken && lease && lease.leaseToken !== opts.leaseToken) {
        throw new Error(`Lease token mismatch releasing card "${cardId}"`);
      }
      this.daemon.db.run(`DELETE FROM plexus_kanban_leases WHERE card_id = ?`, cardId);

      const nextCol = opts.targetColumn ?? (card.column === "In Progress" ? "Review" : card.column);
      if (nextCol !== card.column) {
        const board = this.getBoard(card.boardId)!;
        this.assertWipCapacity(board, nextCol, cardId);
      }

      const now = Date.now();
      this.daemon.db.run(
        `UPDATE plexus_kanban_cards
         SET column_name = ?, result_summary = COALESCE(?, result_summary), updated_at = ?
         WHERE card_id = ?`,
        nextCol,
        opts.summary ?? null,
        now,
        cardId,
      );

      const updated = this.getCard(cardId)!;
      this.daemon.bus.publish({
        scope: `kanban:${card.boardId}`,
        type: "kanban.lease_released",
        payload: { card: updated, targetColumn: nextCol },
      });
      return updated;
    });
  }

  /** Reclaims expired card leases and returns reclaimed cards to `Ready`. */
  reclaimExpiredLeases(boardId: string, now = Date.now()): string[] {
    const expiredCardIds: string[] = [];
    this.daemon.db.transaction(() => {
      const rows = this.daemon.db
        .prepare(
          `SELECT l.card_id, l.holder_id
           FROM plexus_kanban_leases l
           JOIN plexus_kanban_cards c ON c.card_id = l.card_id
           WHERE c.board_id = ? AND l.expires_at <= ?`,
        )
        .all(boardId, now) as unknown as Array<{ card_id: string; holder_id: string }>;

      for (const row of rows) {
        expiredCardIds.push(row.card_id);
        this.daemon.db.run(`DELETE FROM plexus_kanban_leases WHERE card_id = ?`, row.card_id);
        this.daemon.db.run(
          `UPDATE plexus_kanban_cards
           SET column_name = CASE WHEN column_name = 'In Progress' THEN 'Ready' ELSE column_name END,
               assignee_actor = NULL,
               updated_at = ?
           WHERE card_id = ?`,
          now,
          row.card_id,
        );
      }
    });

    for (const cardId of expiredCardIds) {
      this.daemon.bus.publish({
        scope: `kanban:${boardId}`,
        type: "kanban.lease_expired",
        payload: { boardId, cardId, reclaimedAt: now },
      });
    }
    return expiredCardIds;
  }

  /**
   * Parses `@mention` targets from a message and dispatches reactive notifications or
   * adapter turns for matching mentions/cards.
   */
  async dispatchMention(input: {
    boardId: string;
    cardId?: string;
    fromSessionId: string;
    message: string;
    targetModels?: Record<string, string>;
  }): Promise<{
    event: SwarmMentionEvent;
    dispatchedTargets: string[];
    failedTargets?: Array<{
      target: string;
      sessionId: string;
      status: "failed" | "cancelled";
      error: string;
      errorClass?: string;
    }>;
  }> {
    const board = this.getBoard(input.boardId);
    if (!board) throw new Error(`Unknown board "${input.boardId}"`);

    const mentions = extractMentions(input.message);
    if (mentions.length === 0) {
      throw new Error("Mention message must contain at least one @target");
    }

    const evt: SwarmMentionEvent = {
      id: `mention_${randomUUID()}`,
      boardId: input.boardId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
      fromSessionId: input.fromSessionId,
      mentions,
      message: input.message,
      createdAt: Date.now(),
    };

    this.daemon.broker.send({
      scope: `kanban:${input.boardId}`,
      kind: "mention",
      fromSessionId: input.fromSessionId,
      mentions,
      body: input.message,
      ...(input.cardId ? { metadata: { cardId: input.cardId } } : {}),
    });

    const dispatchedTargets: string[] = [];
    const failedTargets: Array<{
      target: string;
      sessionId: string;
      status: "failed" | "cancelled";
      error: string;
      errorClass?: string;
    }> = [];
    const adapters = this.daemon.listAdapters().map((a) => a.adapter);
    const disallowed = this.getCoordinatorDisallowedTools(board.id);

    for (const targetName of mentions) {
      const candidateModel = input.targetModels?.[targetName];
      if (!candidateModel || adapters.length === 0) {
        dispatchedTargets.push(targetName);
        continue;
      }
      const resolved = await resolveOwningAdapterAndTarget({
        candidateModel,
        adapters,
        providers: this.daemon.providers,
      });
      const sessionId = `swarm_${board.id}_${targetName}_${randomUUID().slice(0, 8)}`;
      const hostPolicy = this.daemon.getInheritedHostPermissionPolicy();
      const spawned = await resolved.adapter.runtime.spawnSession({
        sessionId,
        cwd: board.cwd,
        modelTarget: resolved.target,
        permission: hostPolicy === "full-auto" ? "workspace-exec" : "workspace-write",
        ...(hostPolicy ? { permissionPolicy: hostPolicy } : {}),
        disallowedTools: targetName === "coordinator" ? disallowed : [],
        parentSessionId: board.id,
        role: targetName,
      });
      this.daemon.sessions.upsert(spawned, { mode: "kanban", scopeId: `kanban:${board.id}` });
      const outcome = await resolved.adapter.runtime.sendTurn({
        sessionId: spawned.sessionId,
        prompt: input.message,
      });
      if (outcome.status !== "completed") {
        const nextStatus = outcome.status === "cancelled" ? "cancelled" : "failed";
        this.daemon.sessions.updateStatus(spawned.sessionId, nextStatus);
        failedTargets.push({
          target: targetName,
          sessionId: spawned.sessionId,
          status: nextStatus,
          error:
            outcome.error ??
            outcome.runtimeError?.message ??
            `Turn ended with status "${outcome.status}"`,
          ...(outcome.errorClass || outcome.runtimeError?.kind
            ? { errorClass: outcome.errorClass ?? outcome.runtimeError?.kind }
            : {}),
        });
        continue;
      }
      this.daemon.sessions.updateStatus(spawned.sessionId, "idle");
      dispatchedTargets.push(targetName);
    }

    this.daemon.bus.publish({
      scope: `kanban:${board.id}`,
      type: "kanban.mention_dispatched",
      senderId: input.fromSessionId,
      targetIds: mentions,
      payload: {
        mentionEvent: evt,
        dispatchedTargets,
        ...(failedTargets.length > 0 ? { failedTargets } : {}),
      },
    });

    return {
      event: evt,
      dispatchedTargets,
      ...(failedTargets.length > 0 ? { failedTargets } : {}),
    };
  }

  registerRoutes(daemon: PlexusDaemon): void {
    daemon.addRoute(async (ctx) => {
      if (ctx.pathname === "/api/kanban/boards" && ctx.method === "GET") {
        ctx.sendJson(200, { boards: this.listBoards() });
        return true;
      }
      if (ctx.pathname === "/api/kanban/boards" && ctx.method === "POST") {
        const body = await ctx.readJsonBody<Parameters<KanbanService["createBoard"]>[0]>();
        ctx.sendJson(201, { board: this.createBoard(body) });
        return true;
      }

      const boardMatch = /^\/api\/kanban\/boards\/([^/]+)$/.exec(ctx.pathname);
      if (boardMatch && ctx.method === "GET") {
        const boardId = decodeURIComponent(boardMatch[1]!);
        const board = this.getBoard(boardId);
        if (!board) {
          ctx.sendJson(404, { error: `Board "${boardId}" not found` });
          return true;
        }
        ctx.sendJson(200, { board, cards: this.listCards(boardId) });
        return true;
      }
      if (boardMatch && ctx.method === "PATCH") {
        const boardId = decodeURIComponent(boardMatch[1]!);
        try {
          const body = await ctx.readJsonBody<{ name?: string }>();
          const board = this.renameBoard(boardId, String(body.name ?? ""));
          ctx.sendJson(200, { ok: true, board });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.sendJson(msg.startsWith("Unknown board") ? 404 : 400, { ok: false, error: msg });
        }
        return true;
      }
      if (boardMatch && ctx.method === "DELETE") {
        const boardId = decodeURIComponent(boardMatch[1]!);
        const deleted = this.deleteBoard(boardId);
        if (!deleted) {
          ctx.sendJson(404, { ok: false, error: `Board "${boardId}" not found` });
          return true;
        }
        ctx.sendJson(200, { ok: true, deleted: true, boardId });
        return true;
      }

      const cardsCreateMatch = /^\/api\/kanban\/boards\/([^/]+)\/cards$/.exec(ctx.pathname);
      if (cardsCreateMatch && ctx.method === "POST") {
        const boardId = decodeURIComponent(cardsCreateMatch[1]!);
        const body = await ctx.readJsonBody<Omit<Parameters<KanbanService["createCard"]>[0], "boardId">>();
        ctx.sendJson(201, { card: this.createCard({ ...body, boardId }) });
        return true;
      }

      const moveMatch = /^\/api\/kanban\/cards\/([^/]+)\/move$/.exec(ctx.pathname);
      if (moveMatch && ctx.method === "POST") {
        const cardId = decodeURIComponent(moveMatch[1]!);
        const body = await ctx.readJsonBody<{ column: KanbanColumn }>();
        ctx.sendJson(200, { card: this.moveCard(cardId, body.column) });
        return true;
      }

      const claimMatch = /^\/api\/kanban\/cards\/([^/]+)\/claim$/.exec(ctx.pathname);
      if (claimMatch && ctx.method === "POST") {
        const cardId = decodeURIComponent(claimMatch[1]!);
        const body = await ctx.readJsonBody<{ workerSessionId: string; ttlMs?: number }>();
        ctx.sendJson(200, this.claimCard({ cardId, ...body }));
        return true;
      }

      const releaseMatch = /^\/api\/kanban\/cards\/([^/]+)\/release$/.exec(ctx.pathname);
      if (releaseMatch && ctx.method === "POST") {
        const cardId = decodeURIComponent(releaseMatch[1]!);
        const body = await ctx.readJsonBody<{ leaseToken?: string; targetColumn?: KanbanColumn; summary?: string }>();
        ctx.sendJson(200, { card: this.releaseLease(cardId, body) });
        return true;
      }

      const reclaimMatch = /^\/api\/kanban\/boards\/([^/]+)\/reclaim$/.exec(ctx.pathname);
      if (reclaimMatch && ctx.method === "POST") {
        const boardId = decodeURIComponent(reclaimMatch[1]!);
        ctx.sendJson(200, { reclaimedCardIds: this.reclaimExpiredLeases(boardId) });
        return true;
      }

      const mentionMatch = /^\/api\/kanban\/boards\/([^/]+)\/mention$/.exec(ctx.pathname);
      if (mentionMatch && ctx.method === "POST") {
        const boardId = decodeURIComponent(mentionMatch[1]!);
        const body = await ctx.readJsonBody<Omit<Parameters<KanbanService["dispatchMention"]>[0], "boardId">>();
        const res = await this.dispatchMention({ ...body, boardId });
        ctx.sendJson(200, res);
        return true;
      }

      return false;
    });
  }
}
