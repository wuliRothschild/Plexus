import { createHash, randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type {
  InteractionBriefState,
  InteractionDecision,
  InteractionOption,
  InteractionQuestion,
  InteractionRequest,
  InteractionSourceKind,
  InteractionStatus,
} from "@plexus/protocol";
import { InteractionQuestionSchema, InteractionRequestSchema } from "@plexus/protocol";
import type { Clock } from "../kernel/clock.js";
import { systemClock } from "../kernel/clock.js";
import type { SessionLaneRegistry } from "../kernel/session-lane.js";
import type { PlexusDatabase } from "../storage/database.js";
import { OutboxWorker, type OutboxHandler, type OutboxStore } from "../storage/outbox.js";
import type { EventBus } from "./event-bus.js";

export interface RaiseInteractionInput {
  interactionId?: string;
  scope: string;
  sourceKind: InteractionSourceKind;
  sessionId: string;
  parentSessionId?: string;
  actorName?: string;
  title: string;
  prompt: string;
  context?: string;
  options?: InteractionOption[];
  questions?: InteractionQuestion[];
  initialStatus?: "pending" | "escalated";
  runId?: string;
  holeSiteId?: string;
  briefState?: InteractionBriefState;
  summaryLabel?: string;
}

export interface UpsertInteractionInput extends RaiseInteractionInput {
  preserveReadyBrief?: boolean;
  reopen?: boolean;
}

export interface PublishDecisionBriefInput {
  runId?: string;
  holeSiteId?: string;
  scope?: string;
  sessionId?: string;
  parentSessionId?: string;
  actorName?: string;
  title: string;
  prompt: string;
  context?: string;
  options?: InteractionOption[];
  questions?: InteractionQuestion[];
  summaryLabel?: string;
}

export function holeInteractionId(runId: string, holeSiteId: string): string {
  const raw = `holeint_${runId}_${holeSiteId}`;
  if (raw.length <= 128) return raw;
  const digest = createHash("sha256").update(`${runId}:${holeSiteId}`).digest("hex").slice(0, 24);
  return `holeint_${runId.slice(0, 64)}_${digest}`.slice(0, 128);
}

interface InteractionMeta {
  runId?: string;
  holeSiteId?: string;
  briefState?: InteractionBriefState;
  summaryLabel?: string;
  questions?: InteractionQuestion[];
}

interface RawInteractionRow {
  interaction_id: string;
  scope_id: string;
  source_kind: InteractionSourceKind;
  session_id: string;
  parent_session_id: string | null;
  actor_name: string | null;
  title: string;
  prompt: string;
  context_json: string | null;
  options_json: string | null;
  status: InteractionStatus;
  decision_json: string | null;
  responder_id: string | null;
  meta_json: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

interface LiveInteractionWaiter {
  resolve: (decision: InteractionDecision) => void;
  reject: (err: unknown) => void;
}

const SELECT_INTERACTION_COLS = `
  interaction_id, scope_id, source_kind, session_id, parent_session_id, actor_name,
  title, prompt, context_json, options_json, status, decision_json, responder_id,
  meta_json, created_at, updated_at, resolved_at
`.trim();

function parseMetaJson(raw: string | null | undefined): InteractionMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    let questions: InteractionQuestion[] | undefined;
    if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      const valid: InteractionQuestion[] = [];
      for (const item of parsed.questions) {
        const res = InteractionQuestionSchema.safeParse(item);
        if (res.success) valid.push(res.data);
      }
      if (valid.length > 0) questions = valid;
    }
    return {
      ...(typeof parsed.runId === "string" && parsed.runId ? { runId: parsed.runId } : {}),
      ...(typeof parsed.holeSiteId === "string" && parsed.holeSiteId
        ? { holeSiteId: parsed.holeSiteId }
        : {}),
      ...(parsed.briefState === "awaiting_agent" || parsed.briefState === "ready"
        ? { briefState: parsed.briefState }
        : {}),
      ...(typeof parsed.summaryLabel === "string" && parsed.summaryLabel
        ? { summaryLabel: parsed.summaryLabel }
        : {}),
      ...(questions ? { questions } : {}),
    };
  } catch {
    return {};
  }
}

function serializeMetaJson(input: InteractionMeta): string | null {
  const meta: InteractionMeta = {
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.holeSiteId ? { holeSiteId: input.holeSiteId } : {}),
    ...(input.briefState ? { briefState: input.briefState } : {}),
    ...(input.summaryLabel ? { summaryLabel: input.summaryLabel } : {}),
    ...(input.questions && input.questions.length > 0 ? { questions: input.questions } : {}),
  };
  return Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
}

function decodeRow(row: RawInteractionRow): InteractionRequest {
  const meta = parseMetaJson(row.meta_json);
  return InteractionRequestSchema.parse({
    interactionId: row.interaction_id,
    scope: row.scope_id,
    sourceKind: row.source_kind,
    sessionId: row.session_id,
    ...(row.parent_session_id !== null ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.actor_name !== null ? { actorName: row.actor_name } : {}),
    title: row.title,
    prompt: row.prompt,
    ...(row.context_json !== null ? { context: JSON.parse(row.context_json) as string } : {}),
    ...(row.options_json !== null
      ? { options: JSON.parse(row.options_json) as InteractionOption[] }
      : {}),
    ...(meta.questions ? { questions: meta.questions } : {}),
    status: row.status,
    ...(row.decision_json !== null
      ? { decision: JSON.parse(row.decision_json) as InteractionDecision }
      : {}),
    ...(row.responder_id !== null ? { responderId: row.responder_id } : {}),
    ...(meta.runId ? { runId: meta.runId } : {}),
    ...(meta.holeSiteId ? { holeSiteId: meta.holeSiteId } : {}),
    ...(meta.briefState ? { briefState: meta.briefState } : {}),
    ...(meta.summaryLabel ? { summaryLabel: meta.summaryLabel } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.resolved_at !== null ? { resolvedAt: Number(row.resolved_at) } : {}),
  });
}

function wakeDedupeKey(interactionId: string): string {
  return `wake:interaction:${interactionId}`;
}

export const TOPIC_WAKE_PARENT = "interaction.wake_parent";

export class InteractionAlreadyResolvedError extends Error {
  readonly code = "already_resolved" as const;

  constructor(public readonly interaction: InteractionRequest) {
    super(`Interaction "${interaction.interactionId}" is already "${interaction.status}"`);
    this.name = "InteractionAlreadyResolvedError";
  }
}

export type InteractionResolvedListener = (
  interaction: InteractionRequest,
  decision: InteractionDecision,
  responderId: string,
) => void;

/**
 * Unified persistent 4-in-1 interaction queue (`acp_permission`, `workflow_ask`,
 * `broker_escalation`, `teamwork_gate`) backed by `plexus_interactions` and atomic outbox wakes.
 */
export class InteractionStore {
  private readonly waiters = new Map<string, Set<LiveInteractionWaiter>>();
  private readonly resolvedListeners = new Set<InteractionResolvedListener>();

  constructor(
    private readonly db: PlexusDatabase,
    private readonly bus: EventBus,
    private readonly outbox: OutboxStore,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Registers an intra-transaction listener invoked synchronously right when an interaction resolves. */
  onResolved(listener: InteractionResolvedListener): () => void {
    this.resolvedListeners.add(listener);
    return () => {
      this.resolvedListeners.delete(listener);
    };
  }

  private buildRecord(
    input: RaiseInteractionInput,
    interactionId: string,
    createdAt: number,
    updatedAt: number,
    status: "pending" | "escalated",
  ): InteractionRequest {
    return InteractionRequestSchema.parse({
      interactionId,
      scope: input.scope,
      sourceKind: input.sourceKind,
      sessionId: input.sessionId,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.actorName ? { actorName: input.actorName } : {}),
      title: input.title,
      prompt: input.prompt,
      ...(input.context !== undefined ? { context: input.context } : {}),
      ...(input.options ? { options: input.options } : {}),
      ...(input.questions && input.questions.length > 0 ? { questions: input.questions } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.holeSiteId ? { holeSiteId: input.holeSiteId } : {}),
      ...(input.briefState ? { briefState: input.briefState } : {}),
      ...(input.summaryLabel ? { summaryLabel: input.summaryLabel } : {}),
      status,
      createdAt,
      updatedAt,
    });
  }

  private enqueueParentWakeIfNeeded(record: InteractionRequest): void {
    // Only native daemon sessions waiting on an agent answer need outbox wakes;
    // workflow_hole wakes Sidecar directly via workflow.hole-reached, and ready briefs await human input.
    if (
      !record.parentSessionId ||
      record.status !== "pending" ||
      record.sourceKind === "workflow_hole" ||
      record.briefState === "ready"
    ) {
      return;
    }
    this.outbox.enqueue({
      topic: TOPIC_WAKE_PARENT,
      laneKey: `session:${record.parentSessionId}`,
      dedupeKey: wakeDedupeKey(record.interactionId),
      payload: {
        interactionId: record.interactionId,
        parentSessionId: record.parentSessionId,
        sessionId: record.sessionId,
        scope: record.scope,
        sourceKind: record.sourceKind,
        title: record.title,
        prompt: record.prompt,
        ...(record.options ? { options: record.options } : {}),
        ...(record.questions ? { questions: record.questions } : {}),
      },
    });
  }

  private insertRecord(record: InteractionRequest): void {
    this.db.run(
      `INSERT INTO plexus_interactions (
        interaction_id, scope_id, source_kind, session_id, parent_session_id, actor_name,
        title, prompt, context_json, options_json, status, meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.interactionId,
      record.scope,
      record.sourceKind,
      record.sessionId,
      record.parentSessionId ?? null,
      record.actorName ?? null,
      record.title,
      record.prompt,
      record.context !== undefined ? JSON.stringify(record.context) : null,
      record.options ? JSON.stringify(record.options) : null,
      record.status,
      serializeMetaJson(record),
      record.createdAt,
      record.updatedAt,
    );
    this.enqueueParentWakeIfNeeded(record);
    this.bus.publish({
      scope: record.scope,
      type: "interaction.raised",
      senderId: record.sessionId,
      ...(record.parentSessionId ? { targetIds: [record.parentSessionId] } : {}),
      payload: { interaction: record as unknown as Record<string, unknown> },
    });
  }

  raise(input: RaiseInteractionInput): {
    record: InteractionRequest;
    waitForDecision: (signal?: AbortSignal) => Promise<InteractionDecision>;
  } {
    const interactionId = input.interactionId ?? `int_${randomUUID()}`;
    const now = this.clock.now();
    const initialStatus: "pending" | "escalated" = input.initialStatus ?? "pending";
    const record = this.buildRecord(input, interactionId, now, now, initialStatus);

    this.db.transaction(() => {
      this.insertRecord(record);
    });

    return {
      record,
      waitForDecision: (signal) => this.waitForDecision(record.interactionId, signal),
    };
  }

  upsert(input: UpsertInteractionInput): {
    record: InteractionRequest;
    created: boolean;
    waitForDecision: (signal?: AbortSignal) => Promise<InteractionDecision>;
  } {
    const interactionId =
      input.interactionId ??
      (input.sourceKind === "workflow_hole" && input.runId && input.holeSiteId
        ? holeInteractionId(input.runId, input.holeSiteId)
        : `int_${randomUUID()}`);

    const result = this.db.transaction(() => {
      const now = this.clock.now();
      const existing = this.get(interactionId);
      if (!existing) {
        const initialStatus: "pending" | "escalated" = input.initialStatus ?? "pending";
        const record = this.buildRecord(input, interactionId, now, now, initialStatus);
        this.insertRecord(record);
        return { record, created: true };
      }

      const isOpen = existing.status === "pending" || existing.status === "escalated";
      if (!isOpen && !input.reopen) {
        return { record: existing, created: false };
      }

      if (input.preserveReadyBrief && isOpen && existing.briefState === "ready") {
        const nextParent = existing.parentSessionId ?? input.parentSessionId;
        const nextSummary = existing.summaryLabel ?? input.summaryLabel;
        if (nextParent === existing.parentSessionId && nextSummary === existing.summaryLabel) {
          return { record: existing, created: false };
        }
        const meta = serializeMetaJson({
          runId: existing.runId ?? input.runId,
          holeSiteId: existing.holeSiteId ?? input.holeSiteId,
          briefState: existing.briefState,
          summaryLabel: nextSummary,
        });
        this.db.run(
          `UPDATE plexus_interactions
           SET parent_session_id = ?, meta_json = ?, updated_at = ?
           WHERE interaction_id = ?`,
          nextParent ?? null,
          meta,
          now,
          interactionId,
        );
        const refreshed = this.get(interactionId)!;
        this.bus.publish({
          scope: refreshed.scope,
          type: "interaction.updated",
          senderId: refreshed.sessionId,
          ...(refreshed.parentSessionId ? { targetIds: [refreshed.parentSessionId] } : {}),
          payload: { interaction: refreshed as unknown as Record<string, unknown> },
        });
        return { record: refreshed, created: false };
      }

      const nextStatus: "pending" | "escalated" =
        isOpen && existing.status === "escalated" && !input.reopen
          ? "escalated"
          : (input.initialStatus ?? "pending");
      const mergedInput: RaiseInteractionInput = {
        ...input,
        parentSessionId: input.parentSessionId ?? existing.parentSessionId,
        actorName: input.actorName ?? existing.actorName,
        runId: input.runId ?? existing.runId,
        holeSiteId: input.holeSiteId ?? existing.holeSiteId,
        summaryLabel: input.summaryLabel ?? existing.summaryLabel,
      };
      const record = this.buildRecord(mergedInput, interactionId, existing.createdAt, now, nextStatus);
      this.db.run(
        `UPDATE plexus_interactions
         SET scope_id = ?, source_kind = ?, session_id = ?, parent_session_id = ?, actor_name = ?,
             title = ?, prompt = ?, context_json = ?, options_json = ?, status = ?,
             decision_json = NULL, responder_id = NULL, resolved_at = NULL, meta_json = ?, updated_at = ?
         WHERE interaction_id = ?`,
        record.scope,
        record.sourceKind,
        record.sessionId,
        record.parentSessionId ?? null,
        record.actorName ?? null,
        record.title,
        record.prompt,
        record.context !== undefined ? JSON.stringify(record.context) : null,
        record.options ? JSON.stringify(record.options) : null,
        record.status,
        serializeMetaJson(record),
        record.updatedAt,
        interactionId,
      );
      this.enqueueParentWakeIfNeeded(record);
      this.bus.publish({
        scope: record.scope,
        type: "interaction.updated",
        senderId: record.sessionId,
        ...(record.parentSessionId ? { targetIds: [record.parentSessionId] } : {}),
        payload: { interaction: record as unknown as Record<string, unknown> },
      });
      return { record, created: false };
    });

    return {
      record: result.record,
      created: result.created,
      waitForDecision: (signal) => this.waitForDecision(result.record.interactionId, signal),
    };
  }

  publishDecisionBrief(input: PublishDecisionBriefInput): InteractionRequest {
    const scope =
      input.scope?.trim() ||
      (input.runId
        ? `run:${input.runId}`
        : input.parentSessionId
          ? `session:${input.parentSessionId}`
          : "global");
    const sessionId = input.sessionId?.trim() || input.runId || input.parentSessionId || "agent";
    if (input.runId && input.holeSiteId) {
      return this.upsert({
        interactionId: holeInteractionId(input.runId, input.holeSiteId),
        scope,
        sourceKind: "workflow_hole",
        sessionId,
        parentSessionId: input.parentSessionId,
        actorName: input.actorName ?? "主代理",
        title: input.title,
        prompt: input.prompt,
        context: input.context,
        options: input.options,
        runId: input.runId,
        holeSiteId: input.holeSiteId,
        briefState: "ready",
        summaryLabel: input.summaryLabel,
        reopen: true,
      }).record;
    }
    return this.raise({
      scope,
      sourceKind: "workflow_ask",
      sessionId,
      parentSessionId: input.parentSessionId,
      actorName: input.actorName ?? "主代理",
      title: input.title,
      prompt: input.prompt,
      context: input.context,
      options: input.options,
      runId: input.runId,
      briefState: "ready",
      summaryLabel: input.summaryLabel,
    }).record;
  }

  get(interactionId: string): InteractionRequest | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_INTERACTION_COLS} FROM plexus_interactions WHERE interaction_id = ?`)
      .get(interactionId) as RawInteractionRow | undefined;
    return row ? decodeRow(row) : undefined;
  }

  list(opts: {
    scope?: string;
    sourceKind?: InteractionSourceKind;
    status?: InteractionStatus;
    statuses?: readonly InteractionStatus[];
    sessionId?: string;
    limit?: number;
  } = {}): InteractionRequest[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.scope) {
      clauses.push("scope_id = ?");
      params.push(opts.scope);
    }
    if (opts.sourceKind) {
      clauses.push("source_kind = ?");
      params.push(opts.sourceKind);
    }
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    } else if (opts.statuses && opts.statuses.length > 0) {
      clauses.push(`status IN (${opts.statuses.map(() => "?").join(", ")})`);
      params.push(...opts.statuses);
    }
    if (opts.sessionId) {
      clauses.push("session_id = ?");
      params.push(opts.sessionId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = opts.limit !== undefined ? " LIMIT ?" : "";
    if (opts.limit !== undefined) params.push(opts.limit);

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_INTERACTION_COLS} FROM plexus_interactions ${where} ORDER BY created_at ASC${limitSql}`,
      )
      .all(...params) as unknown as RawInteractionRow[];
    return rows.map(decodeRow);
  }

  escalateToHuman(interactionId: string, reason?: string): InteractionRequest {
    return this.db.transaction(() => {
      const existing = this.get(interactionId);
      if (!existing) {
        throw new Error(`Unknown interaction "${interactionId}"`);
      }
      if (existing.status === "answered" || existing.status === "cancelled" || existing.status === "expired") {
        return existing;
      }
      const now = this.clock.now();
      this.db.run(
        `UPDATE plexus_interactions SET status = 'escalated', updated_at = ? WHERE interaction_id = ?`,
        now,
        interactionId,
      );
      this.outbox.cancelByDedupeKey(wakeDedupeKey(interactionId));
      const updated: InteractionRequest = {
        ...existing,
        status: "escalated",
        updatedAt: now,
      };
      this.bus.publish({
        scope: updated.scope,
        type: "interaction.updated",
        senderId: updated.parentSessionId ?? updated.sessionId,
        payload: {
          interaction: updated as unknown as Record<string, unknown>,
          ...(reason ? { reason } : {}),
        },
      });
      return updated;
    });
  }

  respond(
    interactionId: string,
    decision: InteractionDecision,
    responderId = "human",
  ): InteractionRequest {
    return this.db.transaction(() => {
      const existing = this.get(interactionId);
      if (!existing) {
        throw new Error(`Unknown interaction "${interactionId}"`);
      }
      if (existing.status !== "pending" && existing.status !== "escalated") {
        throw new InteractionAlreadyResolvedError(existing);
      }

      let storedDecision = decision;
      if (decision.outcome !== "cancelled" && existing.options && existing.options.length > 0) {
        const matchedOption = existing.options.find(
          (o) =>
            (decision.value !== undefined && o.value === decision.value) ||
            (decision.optionId !== undefined && o.optionId === decision.optionId),
        );
        if (matchedOption?.requireReason && !decision.reason?.trim() && !decision.text?.trim()) {
          throw new Error(
            `Option "${matchedOption.label}" requires a reason before submitting`,
          );
        }
        if (matchedOption?.label && !decision.label) {
          storedDecision = { ...decision, label: matchedOption.label };
        }
      }

      const now = this.clock.now();
      const nextStatus: InteractionStatus =
        storedDecision.outcome === "cancelled" ? "cancelled" : "answered";

      this.db.run(
        `UPDATE plexus_interactions
         SET status = ?, decision_json = ?, responder_id = ?, resolved_at = ?, updated_at = ?
         WHERE interaction_id = ?`,
        nextStatus,
        JSON.stringify(storedDecision),
        responderId,
        now,
        now,
        interactionId,
      );
      this.outbox.cancelByDedupeKey(wakeDedupeKey(interactionId));

      const updated: InteractionRequest = {
        ...existing,
        status: nextStatus,
        decision: storedDecision,
        responderId,
        updatedAt: now,
        resolvedAt: now,
      };

      this.bus.publish({
        scope: updated.scope,
        type: "interaction.resolved",
        senderId: responderId,
        targetIds: [updated.sessionId],
        payload: {
          interaction: updated as unknown as Record<string, unknown>,
          decision: storedDecision as unknown as Record<string, unknown>,
          responderId,
        },
      });

      if (
        responderId !== "agent" &&
        storedDecision.outcome !== "cancelled" &&
        updated.parentSessionId &&
        updated.sourceKind !== "workflow_hole" &&
        updated.briefState === "ready"
      ) {
        this.bus.publish({
          scope: updated.scope,
          type: "interaction.human_responded",
          senderId: responderId,
          targetIds: [updated.parentSessionId],
          payload: {
            interaction: updated as unknown as Record<string, unknown>,
            decision: storedDecision as unknown as Record<string, unknown>,
            parentSessionId: updated.parentSessionId,
            responderId,
          },
        });
      }

      for (const listener of [...this.resolvedListeners]) {
        listener(updated, storedDecision, responderId);
      }

      this.db.afterCommit(() => {
        this.resolveWaiters(interactionId, storedDecision);
      });

      return updated;
    });
  }

  resolveByAgent(interactionId: string, note?: string): InteractionRequest | undefined {
    const existing = this.get(interactionId);
    if (!existing || (existing.status !== "pending" && existing.status !== "escalated")) {
      return existing;
    }
    return this.respond(
      interactionId,
      { outcome: "answered", value: note ?? "Filled by main agent" },
      "agent",
    );
  }

  cancelOpenForRun(runId: string, reason = "Workflow settled"): InteractionRequest[] {
    return this.db.transaction(() => {
      const open = this.list({ statuses: ["pending", "escalated"] }).filter(
        (item) => item.runId === runId || item.scope === `run:${runId}` || item.scope === runId,
      );
      return open.map((item) =>
        this.respond(item.interactionId, { outcome: "cancelled", reason }, "system"),
      );
    });
  }

  updateRunSummaryLabel(runId: string, summaryLabel: string | undefined): number {
    return this.db.transaction(() => {
      const open = this.list({ sourceKind: "workflow_hole", statuses: ["pending", "escalated"] }).filter(
        (item) => item.runId === runId || item.scope === `run:${runId}`,
      );
      let updatedCount = 0;
      const normalized = summaryLabel?.trim() || undefined;
      for (const item of open) {
        if (item.summaryLabel === normalized) continue;
        const now = this.clock.now();
        const nextMeta = serializeMetaJson({
          runId: item.runId ?? runId,
          holeSiteId: item.holeSiteId,
          briefState: item.briefState,
          summaryLabel: normalized,
        });
        this.db.run(
          `UPDATE plexus_interactions SET meta_json = ?, updated_at = ? WHERE interaction_id = ?`,
          nextMeta,
          now,
          item.interactionId,
        );
        const refreshed = this.get(item.interactionId);
        if (refreshed) {
          this.bus.publish({
            scope: refreshed.scope,
            type: "interaction.updated",
            senderId: refreshed.sessionId,
            ...(refreshed.parentSessionId ? { targetIds: [refreshed.parentSessionId] } : {}),
            payload: { interaction: refreshed as unknown as Record<string, unknown> },
          });
          updatedCount += 1;
        }
      }
      return updatedCount;
    });
  }

  cancel(interactionId: string, reason?: string): InteractionRequest | undefined {
    const existing = this.get(interactionId);
    if (!existing) return undefined;
    if (existing.status !== "pending" && existing.status !== "escalated") {
      return existing;
    }
    return this.respond(
      interactionId,
      { outcome: "cancelled", ...(reason ? { reason } : {}) },
      "system",
    );
  }

  cancelBySession(sessionId: string, reason = "Session closed"): InteractionRequest[] {
    return this.db.transaction(() => {
      const open = this.list({ sessionId, statuses: ["pending", "escalated"] });
      return open.map((item) =>
        this.respond(item.interactionId, { outcome: "cancelled", reason }, "system"),
      );
    });
  }

  private resolveWaiters(interactionId: string, decision: InteractionDecision): void {
    const bucket = this.waiters.get(interactionId);
    if (!bucket) return;
    this.waiters.delete(interactionId);
    for (const waiter of [...bucket]) {
      waiter.resolve(decision);
    }
  }

  waitForDecision(interactionId: string, signal?: AbortSignal): Promise<InteractionDecision> {
    const existing = this.get(interactionId);
    if (!existing) {
      return Promise.reject(new Error(`Unknown interaction "${interactionId}"`));
    }
    if (existing.decision && (existing.status === "answered" || existing.status === "cancelled")) {
      return Promise.resolve(existing.decision);
    }
    if (signal?.aborted) {
      this.cancel(interactionId, "Caller aborted");
      return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }

    return new Promise<InteractionDecision>((resolve, reject) => {
      let bucket = this.waiters.get(interactionId);
      if (!bucket) {
        bucket = new Set();
        this.waiters.set(interactionId, bucket);
      }

      const cleanup = () => {
        bucket?.delete(entry);
        if (bucket && bucket.size === 0) this.waiters.delete(interactionId);
        signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanup();
        this.cancel(interactionId, "Caller aborted");
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };

      const entry: LiveInteractionWaiter = {
        resolve: (decision) => {
          cleanup();
          resolve(decision);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      bucket.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export interface InteractionReactorOptions {
  store: InteractionStore;
  outbox: OutboxStore;
  lanes: SessionLaneRegistry;
  bus: EventBus;
  deliverWake: (
    parentSessionId: string,
    prompt: string,
    interaction: InteractionRequest,
  ) => Promise<boolean>;
  clock?: Clock;
  pollMs?: number;
}

function formatParentWakePrompt(interaction: InteractionRequest): string {
  const lines = [
    `[Plexus Child Interaction ${interaction.interactionId}]`,
    `Child session "${interaction.sessionId}"${interaction.actorName ? ` (${interaction.actorName})` : ""} is paused awaiting input (${interaction.sourceKind}).`,
    `Title: ${interaction.title}`,
    `Prompt: ${interaction.prompt}`,
  ];
  if (interaction.context) {
    lines.push(`Context: ${interaction.context}`);
  }
  if (interaction.questions && interaction.questions.length > 0) {
    lines.push(
      `Structured Questions: ${JSON.stringify(
        interaction.questions.map((q) => ({
          id: q.id,
          ...(q.header ? { header: q.header } : {}),
          question: q.question,
          ...(q.options ? { options: q.options.map((o) => o.label) } : {}),
        })),
      )}`,
    );
  }
  if (interaction.options && interaction.options.length > 0) {
    lines.push(
      `Options: ${interaction.options
        .map((o) => `${o.label} (value=${o.value}${o.optionId ? `, optionId=${o.optionId}` : ""})`)
        .join("; ")}`,
    );
  }
  lines.push(
    interaction.scope.startsWith("bridge:") && interaction.sourceKind === "user_input"
      ? `Answer via plexus_bridge(action="reply", qid="${interaction.interactionId}", answer="..." | answers={...}) or plexus_message(action="respond_interaction", interactionId="${interaction.interactionId}", ...).`
      : `If answerable from task instructions, call plexus_message(action="respond_interaction", interactionId="${interaction.interactionId}", ...). Otherwise call plexus_message(action="escalate_interaction", interactionId="${interaction.interactionId}") for the human inbox.`,
  );
  return lines.join("\n");
}

/**
 * Drives `interaction.wake_parent` outbox items serially on parent `SessionLane`s
 * and escalates cleanly to the human inbox when no parent coordinator is reachable.
 */
export class InteractionReactor implements AsyncDisposable {
  private readonly worker: OutboxWorker;
  private readonly unsubscribe: () => void;
  private drainScheduled = false;
  private disposed = false;

  constructor(private readonly opts: InteractionReactorOptions) {
    this.worker = new OutboxWorker({
      store: opts.outbox,
      lanes: opts.lanes,
      clock: opts.clock ?? systemClock,
      pollMs: opts.pollMs ?? 250,
      handlers: new Map([
        [
          TOPIC_WAKE_PARENT,
          async (entry) => {
            const interactionId = String(entry.payload.interactionId ?? "");
            if (!interactionId) return;
            const current = this.opts.store.get(interactionId);
            if (!current || current.status !== "pending" || !current.parentSessionId) {
              return;
            }
            const prompt = formatParentWakePrompt(current);
            const delivered = await this.opts.deliverWake(
              current.parentSessionId,
              prompt,
              current,
            );
            if (!delivered) {
              const latest = this.opts.store.get(interactionId);
              if (latest && latest.status === "pending") {
                this.opts.store.escalateToHuman(
                  interactionId,
                  `Parent session "${current.parentSessionId}" unavailable for automatic wake`,
                );
              }
            }
          },
        ],
      ]),
    });

    this.unsubscribe = opts.bus.subscribe((evt) => {
      if ((evt.type === "interaction.raised" || evt.type === "outbox.enqueued") && !this.disposed) {
        this.scheduleDrain();
      }
    });
  }

  /** Registers an additional outbox topic handler on the daemon's shared serial worker. */
  registerHandler(topic: string, handler: OutboxHandler): void {
    this.worker.registerHandler(topic, handler);
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.disposed) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      if (!this.disposed) {
        void this.worker.drainOnce().catch(() => {});
      }
    });
  }

  start(): void {
    if (!this.disposed) this.worker.start();
  }

  stop(): void {
    this.worker.stop();
  }

  drainOnce(): Promise<number> {
    return this.worker.drainOnce();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    await this.worker.dispose();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
