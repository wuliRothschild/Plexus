import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import {
  truncateUtf8Bytes,
  type AgentMessage,
  type AgentMessageKind,
  type InteractionOption,
  type OwnerHostKind,
} from "@plexus/protocol";
import type { PlexusDatabase } from "../storage/database.js";
import type { EventBus } from "./event-bus.js";
import type { InteractionStore } from "./interactions.js";

// Bounded below MCP hosts' default 60s tool-call timeout so waiters recover cleanly without transport disconnects.
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;
// Byte caps prevent single large messages from exceeding MCP frame budgets while remaining UTF-8 safe.
export const DEFAULT_READ_MAX_BYTES = 30_000;
export const MAX_READ_MAX_BYTES = 120_000;

export interface WaitRecoverableInput {
  scope: string;
  target?: string;
  fromSessionId?: string;
  afterSeq?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional caller visibility predicate evaluated strictly on persisted `plexus_messages` rows. */
  filter?: (msg: AgentMessage) => boolean;
}

export interface WaitRecoverableResult {
  timedOut: boolean;
  cursorSeq: number;
  message?: AgentMessage;
}

export interface ReadBoundedInput {
  scope?: string;
  afterSeq?: number;
  maxBytes?: number;
  limit?: number;
  /** Optional caller visibility predicate applied strictly BEFORE limit, byte budget, and cursor advance. */
  filter?: (msg: AgentMessage) => boolean;
}

export interface ReadBoundedResult {
  messages: AgentMessage[];
  truncated: boolean;
  totalBytes: number;
  returnedBytes: number;
  nextAfterSeq: number;
}

export interface SendMessageInput {
  scope: string;
  kind: AgentMessageKind;
  fromSessionId: string;
  fromName?: string;
  toSessionId?: string;
  mentions?: string[];
  qid?: string;
  replyToId?: string;
  body: string;
  metadata?: Record<string, unknown>;
}

export interface SendMessageOptions {
  /**
   * Optional transactional authorization guard invoked BEFORE any database write or bus publish,
   * receiving the single authoritative normalized `effectiveTargets` (including `@mentions` parsed from `body`).
   */
  authorizeSend?: (ctx: {
    input: SendMessageInput;
    effectiveTargets: string[];
    mergedMentions: string[];
  }) => void;
}

export interface PeerWaitInput {
  scope: string;
  target: string;
  fromSessionId?: string;
  afterCreatedAt?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RaiseEscalationInput {
  scope: string;
  actorId: string;
  actorName?: string;
  responderId?: string;
  ownerHost?: OwnerHostKind;
  parentSessionId?: string;
  runId?: string;
  summaryLabel?: string;
  question: string;
  context?: string;
  options?: InteractionOption[];
}

export interface EscalationRecord {
  qid: string;
  scope: string;
  actorId: string;
  actorName?: string;
  question: string;
  context?: string;
  status: "pending" | "resolved";
  answer?: string;
  askedAt: number;
  answeredAt?: number;
}

export interface PublishSharedArtifactInput {
  scope: string;
  artifactId: string;
  kind: "file" | "markdown" | "json" | "chart" | "table" | "metrics" | "board";
  title?: string;
  description?: string;
  contentType?: string;
  bytes?: number;
  uri?: string;
  sourcePath?: string;
  spec?: Record<string, unknown>;
  primary?: boolean;
}

export interface SharedArtifactRecord extends PublishSharedArtifactInput {
  version: number;
  publishedAt: number;
}

interface PeerWaiter {
  scope: string;
  target: string;
  fromSessionId?: string;
  resolve: (msg: AgentMessage) => void;
  cleanup: () => void;
}

interface EscalationWaiter {
  resolve: (answer: string) => void;
  reject: (err: Error) => void;
}

const MENTION_PATTERN = /(?:^|[\s(,])@([a-zA-Z0-9._:-]+)/g;

export function extractMentions(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const token = match[1];
    if (token) seen.add(token);
  }
  return [...seen];
}

function matchesTarget(msg: AgentMessage, target: string): boolean {
  if (msg.toSessionId === target) return true;
  if (msg.mentions?.includes(target)) return true;
  return false;
}

/**
 * Inter-agent messaging, `@mention` reactive dispatch, `peer_send`/`peer_wait`,
 * blocking human `escalate`/`reply`, and shared versioned artifacts over WAL SQLite.
 */
export class MessageBroker {
  private readonly peerWaiters = new Set<PeerWaiter>();
  private readonly escalationWaiters = new Map<string, Set<EscalationWaiter>>();
  private readonly deliveredWaitMessageIds = new Set<string>();

  constructor(
    private readonly db: PlexusDatabase,
    private readonly bus: EventBus,
    private readonly interactions?: InteractionStore,
  ) {
    if (this.interactions) {
      this.interactions.onResolved((req, decision, responderId) => {
        if (req.sourceKind !== "broker_escalation") return;
        const existing = this.getEscalation(req.interactionId);
        if (!existing || existing.status !== "pending") return;
        const answerText =
          decision.outcome === "cancelled"
            ? `Cancelled: ${decision.reason ?? "Declined by operator"}`
            : (decision.text ??
              decision.reason ??
              decision.value ??
              decision.optionId ??
              "Approved");
        this.replyEscalation(req.interactionId, answerText, responderId);
      });
    }
  }

  send(input: SendMessageInput, opts?: SendMessageOptions): AgentMessage {
    return this.db.transaction(() => {
      const id = `msg_${randomUUID()}`;
      const createdAt = Date.now();
      const parsedMentions = extractMentions(input.body);
      const mergedMentions = [...new Set([...(input.mentions ?? []), ...parsedMentions])];
      const effectiveTargets = [
        ...new Set([
          ...(input.toSessionId ? [input.toSessionId] : []),
          ...mergedMentions,
        ]),
      ];

      opts?.authorizeSend?.({
        input,
        effectiveTargets,
        mergedMentions,
      });

      const busEnvelope = this.bus.publish({
        scope: input.scope,
        type: `message.${input.kind}`,
        senderId: input.fromSessionId,
        targetIds: effectiveTargets.length > 0 ? effectiveTargets : undefined,
        payload: {
          messageId: id,
          kind: input.kind,
          fromSessionId: input.fromSessionId,
          ...(input.fromName ? { fromName: input.fromName } : {}),
          ...(input.toSessionId ? { toSessionId: input.toSessionId } : {}),
          ...(mergedMentions.length > 0 ? { mentions: mergedMentions } : {}),
          ...(input.qid ? { qid: input.qid } : {}),
          ...(input.replyToId ? { replyToId: input.replyToId } : {}),
          body: input.body,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
      });

      const msg: AgentMessage = {
        id,
        scope: input.scope,
        sequence: busEnvelope.sequence,
        kind: input.kind,
        fromSessionId: input.fromSessionId,
        ...(input.fromName ? { fromName: input.fromName } : {}),
        ...(input.toSessionId ? { toSessionId: input.toSessionId } : {}),
        ...(mergedMentions.length > 0 ? { mentions: mergedMentions } : {}),
        ...(input.qid ? { qid: input.qid } : {}),
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        body: input.body,
        ...(input.metadata ? { metadata: input.metadata } : {}),
        createdAt,
      };

      this.db.run(
        `INSERT INTO plexus_messages (
          message_id, scope_type, scope_id, from_actor, to_actors_json, kind, content, qid, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        msg.id,
        input.scope.split(":")[0] ?? "global",
        input.scope,
        input.fromSessionId,
        JSON.stringify({
          toSessionId: input.toSessionId,
          mentions: mergedMentions,
          sequence: msg.sequence,
          fromName: input.fromName,
          replyToId: input.replyToId,
        }),
        input.kind,
        input.body,
        input.qid ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        createdAt,
      );

      this.db.afterCommit(() => {
        for (const waiter of [...this.peerWaiters]) {
          if (waiter.scope !== msg.scope) continue;
          if (waiter.fromSessionId && waiter.fromSessionId !== msg.fromSessionId) continue;
          if (!matchesTarget(msg, waiter.target)) continue;
          this.deliveredWaitMessageIds.add(msg.id);
          waiter.cleanup();
          waiter.resolve(msg);
          break;
        }
      });

      return msg;
    });
  }

  private decodeMessageRow(row: {
    message_id: string;
    scope_id: string;
    from_actor: string;
    to_actors_json: string;
    kind: string;
    content: string;
    qid: string | null;
    metadata_json: string | null;
    created_at: number;
  }): AgentMessage {
    const routing = JSON.parse(row.to_actors_json) as {
      toSessionId?: string;
      mentions?: string[];
      sequence?: number;
      fromName?: string;
      replyToId?: string;
    };
    return {
      id: row.message_id,
      scope: row.scope_id,
      sequence: routing.sequence ?? 0,
      kind: row.kind as AgentMessageKind,
      fromSessionId: row.from_actor,
      ...(routing.fromName ? { fromName: routing.fromName } : {}),
      ...(routing.toSessionId ? { toSessionId: routing.toSessionId } : {}),
      ...(routing.mentions && routing.mentions.length > 0 ? { mentions: routing.mentions } : {}),
      ...(row.qid ? { qid: row.qid } : {}),
      ...(routing.replyToId ? { replyToId: routing.replyToId } : {}),
      body: row.content,
      ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> } : {}),
      createdAt: Number(row.created_at),
    };
  }

  getMessageById(messageId: string): AgentMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT message_id, scope_id, from_actor, to_actors_json, kind, content, qid, metadata_json, created_at
         FROM plexus_messages
         WHERE message_id = ?`,
      )
      .get(messageId) as
      | {
          message_id: string;
          scope_id: string;
          from_actor: string;
          to_actors_json: string;
          kind: string;
          content: string;
          qid: string | null;
          metadata_json: string | null;
          created_at: number;
        }
      | undefined;
    return row ? this.decodeMessageRow(row) : undefined;
  }

  listMessages(
    opts: {
      scope?: string;
      limit?: number;
      afterCreatedAt?: number;
      filter?: (msg: AgentMessage) => boolean;
    } = {},
  ): AgentMessage[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.scope !== undefined) {
      clauses.push("scope_id = ?");
      params.push(opts.scope);
    }
    if (opts.afterCreatedAt !== undefined) {
      clauses.push("created_at > ?");
      params.push(opts.afterCreatedAt);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const applySqlLimit = opts.limit !== undefined && !opts.filter;
    const limitSql = applySqlLimit ? " LIMIT ?" : "";
    if (applySqlLimit && opts.limit !== undefined) params.push(opts.limit);

    const rows = this.db
      .prepare(
        `SELECT message_id, scope_id, from_actor, to_actors_json, kind, content, qid, metadata_json, created_at
         FROM plexus_messages
         ${where}
         ORDER BY created_at ASC, rowid ASC${limitSql}`,
      )
      .all(...params) as unknown as Array<{
      message_id: string;
      scope_id: string;
      from_actor: string;
      to_actors_json: string;
      kind: string;
      content: string;
      qid: string | null;
      metadata_json: string | null;
      created_at: number;
    }>;

    const decoded = rows.map((row) => this.decodeMessageRow(row));
    const filtered = opts.filter ? decoded.filter(opts.filter) : decoded;
    if (opts.filter && opts.limit !== undefined) {
      return filtered.slice(0, Math.max(0, Math.floor(opts.limit)));
    }
    return filtered;
  }

  peerWait(input: PeerWaitInput): Promise<AgentMessage> {
    const existing = this.listMessages({
      scope: input.scope,
      afterCreatedAt: input.afterCreatedAt ?? 0,
    }).find(
      (msg) =>
        !this.deliveredWaitMessageIds.has(msg.id) &&
        matchesTarget(msg, input.target) &&
        (!input.fromSessionId || msg.fromSessionId === input.fromSessionId),
    );
    if (existing) {
      this.deliveredWaitMessageIds.add(existing.id);
      return Promise.resolve(existing);
    }

    return new Promise<AgentMessage>((resolve, reject) => {
      if (input.signal?.aborted) {
        reject(new Error("peer_wait aborted"));
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        this.peerWaiters.delete(waiter);
        if (timer) clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("peer_wait aborted"));
      };

      const waiter: PeerWaiter = {
        scope: input.scope,
        target: input.target,
        fromSessionId: input.fromSessionId,
        resolve,
        cleanup,
      };
      this.peerWaiters.add(waiter);

      if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`peer_wait timed out after ${input.timeoutMs}ms`));
        }, input.timeoutMs);
      }
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Bounded non-throwing wait returning either matching message or a recoverable cursor on timeout. */
  waitRecoverable(input: WaitRecoverableInput): Promise<WaitRecoverableResult> {
    const afterSeq = input.afterSeq ?? 0;
    const rawTimeout = input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const timeoutMs = Math.max(1, Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(rawTimeout)));

    const matchesFilter = (msg: AgentMessage): boolean => {
      if (msg.sequence <= afterSeq) return false;
      if (input.fromSessionId && msg.fromSessionId !== input.fromSessionId) return false;
      if (input.target && !matchesTarget(msg, input.target)) return false;
      if (input.filter && !input.filter(msg)) return false;
      return true;
    };

    const existing = this.listMessages({ scope: input.scope, filter: input.filter }).find(matchesFilter);
    if (existing) {
      return Promise.resolve({
        timedOut: false,
        cursorSeq: existing.sequence,
        message: existing,
      });
    }

    return new Promise<WaitRecoverableResult>((resolve, reject) => {
      if (input.signal?.aborted) {
        reject(input.signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (result: WaitRecoverableResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(input.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };

      const unsub = this.bus.subscribe(
        (evt) => {
          if (!evt.type.startsWith("message.") || evt.sequence <= afterSeq) return;
          const p = evt.payload as {
            messageId?: string;
          };
          if (typeof p.messageId !== "string" || !p.messageId.trim()) return;
          // Strictly verify against the authoritative persisted `plexus_messages` row
          // so forged/unpersisted bus events can NEVER resolve a wait or leak data.
          const persisted = this.getMessageById(p.messageId);
          if (!persisted) return;
          if (persisted.scope !== evt.scope || persisted.sequence !== evt.sequence) return;
          if (matchesFilter(persisted)) {
            finish({ timedOut: false, cursorSeq: persisted.sequence, message: persisted });
          }
        },
        { scope: input.scope },
      );

      const cleanup = () => {
        unsub();
        if (timer) clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
      };

      // Re-scan once after subscribing so no concurrent commit between scan and subscribe is lost.
      const raced = this.listMessages({ scope: input.scope, filter: input.filter }).find(matchesFilter);
      if (raced) {
        finish({ timedOut: false, cursorSeq: raced.sequence, message: raced });
        return;
      }

      timer = setTimeout(() => {
        finish({ timedOut: true, cursorSeq: this.bus.latestSequence() });
      }, timeoutMs);

      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Reads messages strictly bounded by UTF-8 byte budget without splitting codepoints. */
  readBounded(input: ReadBoundedInput = {}): ReadBoundedResult {
    const afterSeq = input.afterSeq ?? 0;
    const rawBudget = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
    const maxBytes = Math.max(128, Math.min(MAX_READ_MAX_BYTES, Math.floor(rawBudget)));
    const limit = input.limit ?? 200;

    const all = this.listMessages({ scope: input.scope, filter: input.filter }).filter(
      (m) => m.sequence > afterSeq,
    );
    const totalBytes = all.reduce(
      (sum, msg) => sum + Buffer.byteLength(msg.body, "utf8"),
      0,
    );

    const out: AgentMessage[] = [];
    let returnedBytes = 0;
    let truncated = false;
    let nextAfterSeq = afterSeq;

    for (const msg of all) {
      if (out.length >= limit) {
        truncated = true;
        break;
      }
      const msgBytes = Buffer.byteLength(msg.body, "utf8");
      if (returnedBytes + msgBytes <= maxBytes) {
        out.push(msg);
        returnedBytes += msgBytes;
        nextAfterSeq = msg.sequence;
        continue;
      }

      if (out.length === 0) {
        const sliced = truncateUtf8Bytes(msg.body, maxBytes);
        out.push({ ...msg, body: sliced.text });
        returnedBytes += sliced.returnedBytes;
        nextAfterSeq = msg.sequence;
      }
      truncated = true;
      break;
    }

    return {
      messages: out,
      truncated,
      totalBytes,
      returnedBytes,
      nextAfterSeq,
    };
  }

  raiseEscalation(input: RaiseEscalationInput): {
    qid: string;
    askedAt: number;
    waitForAnswer: (timeoutMs?: number, signal?: AbortSignal) => Promise<string>;
  } {
    const qid = `esc_${randomUUID()}`;
    const askedAt = Date.now();
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO plexus_escalations (
          qid, scope_type, scope_id, actor_id, actor_name, question, context, status, asked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        qid,
        input.scope.split(":")[0] ?? "global",
        input.scope,
        input.actorId,
        input.actorName ?? null,
        input.question,
        input.context ?? null,
        askedAt,
      );

      this.send({
        scope: input.scope,
        kind: "escalate",
        fromSessionId: input.actorId,
        ...(input.actorName ? { fromName: input.actorName } : {}),
        qid,
        body: input.question,
        ...(input.context ? { metadata: { context: input.context } } : {}),
      });

      this.bus.publish({
        scope: input.scope,
        type: "escalation.raised",
        senderId: input.actorId,
        payload: {
          qid,
          actorId: input.actorId,
          ...(input.actorName ? { actorName: input.actorName } : {}),
          question: input.question,
          ...(input.context ? { context: input.context } : {}),
          askedAt,
        },
      });

      if (this.interactions && !this.interactions.get(qid)) {
        this.interactions.raise({
          interactionId: qid,
          scope: input.scope,
          sourceKind: "broker_escalation",
          sessionId: input.actorId,
          ...(input.responderId ? { responderId: input.responderId } : {}),
          ...(input.ownerHost ? { ownerHost: input.ownerHost } : {}),
          ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.actorName ? { actorName: input.actorName } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.summaryLabel ? { summaryLabel: input.summaryLabel } : {}),
          title: input.actorName ? `Escalation from ${input.actorName}` : "Worker escalation",
          prompt: input.question,
          ...(input.context !== undefined ? { context: input.context } : {}),
          ...(input.options ? { options: input.options } : {}),
          initialStatus: input.parentSessionId ? "pending" : "escalated",
        });
      }
    });

    return {
      qid,
      askedAt,
      waitForAnswer: (timeoutMs, signal) => this.waitForEscalationAnswer(qid, timeoutMs, signal),
    };
  }

  private waitForEscalationAnswer(
    qid: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const existing = this.getEscalation(qid);
    if (existing?.status === "resolved" && existing.answer !== undefined) {
      return Promise.resolve(existing.answer);
    }

    return new Promise<string>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`escalation ${qid} aborted`));
        return;
      }
      let bucket = this.escalationWaiters.get(qid);
      if (!bucket) {
        bucket = new Set();
        this.escalationWaiters.set(qid, bucket);
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        bucket?.delete(entry);
        if (bucket && bucket.size === 0) this.escalationWaiters.delete(qid);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error(`escalation ${qid} aborted`));
      };
      const entry: EscalationWaiter = {
        resolve: (ans) => {
          cleanup();
          resolve(ans);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      bucket.add(entry);

      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`escalation ${qid} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  replyEscalation(
    qid: string,
    answer: string,
    responderId = "human",
    opts?: { authorizeReply?: (existing: EscalationRecord) => void },
  ): EscalationRecord {
    return this.db.transaction(() => {
      const existing = this.getEscalation(qid);
      if (!existing) {
        throw new Error(`Unknown escalation ${qid}`);
      }
      opts?.authorizeReply?.(existing);
      const answeredAt = Date.now();
      this.db.run(
        `UPDATE plexus_escalations SET status = 'resolved', answer = ?, answered_at = ? WHERE qid = ?`,
        answer,
        answeredAt,
        qid,
      );

      this.send({
        scope: existing.scope,
        kind: "reply",
        fromSessionId: responderId,
        toSessionId: existing.actorId,
        qid,
        body: answer,
      });

      this.bus.publish({
        scope: existing.scope,
        type: "escalation.resolved",
        senderId: responderId,
        targetIds: [existing.actorId],
        payload: { qid, answer, answeredAt },
      });

      const mirrored = this.interactions?.get(qid);
      if (mirrored && (mirrored.status === "pending" || mirrored.status === "escalated")) {
        this.interactions!.respond(
          qid,
          { outcome: "answered", text: answer },
          responderId,
        );
      }

      this.db.afterCommit(() => {
        const waiters = this.escalationWaiters.get(qid);
        if (waiters) {
          for (const waiter of [...waiters]) {
            waiter.resolve(answer);
          }
        }
      });

      return {
        ...existing,
        status: "resolved",
        answer,
        answeredAt,
      };
    });
  }

  /**
   * Cancels a pending escalation cleanly without fabricating an agent reply message,
   * dismissing any mirrored Inbox interaction and rejecting waiting callers.
   */
  cancelEscalation(
    qid: string,
    reason = "Cancelled",
    opts?: { authorizeCancel?: (existing: EscalationRecord) => void },
  ): boolean {
    return this.db.transaction(() => {
      const existing = this.getEscalation(qid);
      if (!existing) {
        return false;
      }
      opts?.authorizeCancel?.(existing);
      if (existing.status !== "pending") {
        return false;
      }
      const answeredAt = Date.now();
      const { changes } = this.db.run(
        `UPDATE plexus_escalations SET status = 'resolved', answer = ?, answered_at = ? WHERE qid = ? AND status = 'pending'`,
        reason,
        answeredAt,
        qid,
      );
      if (Number(changes) === 0) {
        return false;
      }

      this.bus.publish({
        scope: existing.scope,
        type: "escalation.resolved",
        senderId: "system",
        targetIds: [existing.actorId],
        payload: { qid, answer: reason, answeredAt, cancelled: true },
      });

      const mirrored = this.interactions?.get(qid);
      if (mirrored && (mirrored.status === "pending" || mirrored.status === "escalated")) {
        this.interactions!.respond(qid, { outcome: "cancelled", reason }, "system");
      }

      this.db.afterCommit(() => {
        const waiters = this.escalationWaiters.get(qid);
        if (waiters) {
          this.escalationWaiters.delete(qid);
          for (const waiter of [...waiters]) {
            waiter.reject(new Error(`escalation ${qid} cancelled: ${reason}`));
          }
        }
      });

      return true;
    });
  }

  getEscalation(qid: string): EscalationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT qid, scope_id, actor_id, actor_name, question, context, status, answer, asked_at, answered_at
         FROM plexus_escalations WHERE qid = ?`,
      )
      .get(qid) as
      | {
          qid: string;
          scope_id: string;
          actor_id: string;
          actor_name: string | null;
          question: string;
          context: string | null;
          status: "pending" | "resolved";
          answer: string | null;
          asked_at: number;
          answered_at: number | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      qid: row.qid,
      scope: row.scope_id,
      actorId: row.actor_id,
      ...(row.actor_name !== null ? { actorName: row.actor_name } : {}),
      question: row.question,
      ...(row.context !== null ? { context: row.context } : {}),
      status: row.status,
      ...(row.answer !== null ? { answer: row.answer } : {}),
      askedAt: Number(row.asked_at),
      ...(row.answered_at !== null ? { answeredAt: Number(row.answered_at) } : {}),
    };
  }

  listEscalations(opts: { scope?: string; status?: "pending" | "resolved" } = {}): EscalationRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.scope) {
      clauses.push("scope_id = ?");
      params.push(opts.scope);
    }
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT qid, scope_id, actor_id, actor_name, question, context, status, answer, asked_at, answered_at
         FROM plexus_escalations ${where} ORDER BY asked_at ASC`,
      )
      .all(...params) as unknown as Array<{
      qid: string;
      scope_id: string;
      actor_id: string;
      actor_name: string | null;
      question: string;
      context: string | null;
      status: "pending" | "resolved";
      answer: string | null;
      asked_at: number;
      answered_at: number | null;
    }>;

    return rows.map((row) => ({
      qid: row.qid,
      scope: row.scope_id,
      actorId: row.actor_id,
      ...(row.actor_name !== null ? { actorName: row.actor_name } : {}),
      question: row.question,
      ...(row.context !== null ? { context: row.context } : {}),
      status: row.status,
      ...(row.answer !== null ? { answer: row.answer } : {}),
      askedAt: Number(row.asked_at),
      ...(row.answered_at !== null ? { answeredAt: Number(row.answered_at) } : {}),
    }));
  }

  publishArtifact(input: PublishSharedArtifactInput): SharedArtifactRecord {
    const publishedAt = Date.now();
    const scopeType = input.scope.split(":")[0] ?? "global";
    return this.db.transaction<SharedArtifactRecord>(() => {
      const row = this.db
        .prepare(
          `SELECT COALESCE(MAX(version), 0) AS max_ver
           FROM plexus_artifacts WHERE scope_id = ? AND artifact_id = ?`,
        )
        .get(input.scope, input.artifactId) as { max_ver: number };
      const version = Number(row.max_ver) + 1;
      this.db.run(
        `INSERT INTO plexus_artifacts (
          scope_type, scope_id, artifact_id, version, kind, title, description,
          content_type, bytes, uri, source_path, spec_json, primary_flag, published_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        scopeType,
        input.scope,
        input.artifactId,
        version,
        input.kind,
        input.title ?? null,
        input.description ?? null,
        input.contentType ?? null,
        input.bytes ?? null,
        input.uri ?? null,
        input.sourcePath ?? null,
        input.spec ? JSON.stringify(input.spec) : null,
        input.primary ? 1 : 0,
        publishedAt,
      );
      const record: SharedArtifactRecord = {
        ...input,
        version,
        publishedAt,
      };
      this.bus.publish({
        scope: input.scope,
        type: "artifact.published",
        payload: { artifact: record as unknown as Record<string, unknown> },
      });
      return record;
    });
  }

  listArtifacts(opts: { scope?: string; artifactId?: string } = {}): SharedArtifactRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.scope) {
      clauses.push("scope_id = ?");
      params.push(opts.scope);
    }
    if (opts.artifactId) {
      clauses.push("artifact_id = ?");
      params.push(opts.artifactId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT scope_id, artifact_id, version, kind, title, description, content_type, bytes, uri, source_path, spec_json, primary_flag, published_at
         FROM plexus_artifacts ${where} ORDER BY published_at ASC, version ASC`,
      )
      .all(...params) as unknown as Array<{
      scope_id: string;
      artifact_id: string;
      version: number;
      kind: SharedArtifactRecord["kind"];
      title: string | null;
      description: string | null;
      content_type: string | null;
      bytes: number | null;
      uri: string | null;
      source_path: string | null;
      spec_json: string | null;
      primary_flag: number;
      published_at: number;
    }>;

    return rows.map((row) => ({
      scope: row.scope_id,
      artifactId: row.artifact_id,
      version: Number(row.version),
      kind: row.kind,
      ...(row.title !== null ? { title: row.title } : {}),
      ...(row.description !== null ? { description: row.description } : {}),
      ...(row.content_type !== null ? { contentType: row.content_type } : {}),
      ...(row.bytes !== null ? { bytes: Number(row.bytes) } : {}),
      ...(row.uri !== null ? { uri: row.uri } : {}),
      ...(row.source_path !== null ? { sourcePath: row.source_path } : {}),
      ...(row.spec_json !== null ? { spec: JSON.parse(row.spec_json) as Record<string, unknown> } : {}),
      ...(row.primary_flag === 1 ? { primary: true } : {}),
      publishedAt: Number(row.published_at),
    }));
  }
}
