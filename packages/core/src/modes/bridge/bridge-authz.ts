import { normalizeOwnerHostKind, type AgentMessage } from "@plexus/protocol";
import type { PlexusDaemon } from "../../daemon/server.js";

export interface ProtectedOwnershipResolution {
  taskId: string;
  inconsistent: boolean;
}

export interface BridgeMessageReadAuthzDeps {
  isRestrictedCaller: () => boolean;
  callerConflict?: string;
  authenticatedSessionId?: string;
  canAccessBridgeTask: (taskId: string, opts?: { allowSibling?: boolean }) => boolean;
  authorizeEscalationRead: (qid: string) => boolean;
  authorizeInteractionRead: (qid: string) => boolean;
  isLegitimateQidReplySender: (qid: string, senderToken: string) => boolean;
  getCallerScopeId: () => string | undefined;
  resolveOwnership: (token: string | undefined) => ProtectedOwnershipResolution | undefined;
}

/**
 * Single authoritative message-read visibility check across `/api/messages`, `/api/messages/wait`,
 * and `message.*` bus events. `qid`, scope, and EVERY participant (`fromSessionId`, `toSessionId`,
 * `mentions`) are ALL prerequisites: NO branch may return `true` before checking inconsistent
 * ownership and access on every participant.
 */
export function evaluateBridgeMessageRead(
  msg: AgentMessage,
  deps: BridgeMessageReadAuthzDeps,
): boolean {
  if (!deps.isRestrictedCaller()) return true;
  if (deps.callerConflict) return false;

  // 1. Escalation / Interaction linked messages (`qid`) require access to the referenced record,
  // but NEVER short-circuit scope or participant authorization below!
  if (msg.qid) {
    if (!deps.authorizeEscalationRead(msg.qid) && !deps.authorizeInteractionRead(msg.qid)) {
      return false;
    }
  }

  // 2. Scope prerequisite checks — NEVER return `true` before checking every participant below!
  const allowSibling = msg.kind !== "escalate" && msg.kind !== "reply";
  if (msg.scope.startsWith("bridge:")) {
    const scopeTaskId = msg.scope.slice("bridge:".length).trim();
    if (!scopeTaskId || !deps.canAccessBridgeTask(scopeTaskId)) {
      return false;
    }
  } else if (msg.scope.startsWith("session:")) {
    const scopeSessId = msg.scope.slice("session:".length).trim();
    const scopeOwn = deps.resolveOwnership(scopeSessId);
    if (scopeOwn?.inconsistent) return false;
    if (scopeOwn) {
      if (!deps.canAccessBridgeTask(scopeOwn.taskId, { allowSibling })) {
        return false;
      }
    } else if (
      (msg.kind === "escalate" || msg.kind === "reply") &&
      scopeSessId !== deps.authenticatedSessionId
    ) {
      return false;
    }
  } else if (msg.scope.startsWith("run:") && (msg.kind === "escalate" || msg.kind === "reply")) {
    if (deps.getCallerScopeId() !== msg.scope) {
      return false;
    }
  }

  // 3. EVERY participant resolving to a Bridge task/session MUST pass consistency and access checks.
  //    For legitimate `reply` messages linked to `msg.qid`, the persisted responder (`fromSessionId`)
  //    is explicitly permitted to address the child requester as long as ownership is consistent.
  const participants = [
    { token: msg.fromSessionId, isSender: true },
    ...(msg.toSessionId ? [{ token: msg.toSessionId, isSender: false }] : []),
    ...(msg.mentions ?? []).map((token) => ({ token, isSender: false })),
  ];
  for (const { token, isSender } of participants) {
    const own = deps.resolveOwnership(token);
    if (own?.inconsistent) return false;
    if (own && !deps.canAccessBridgeTask(own.taskId, { allowSibling })) {
      if (isSender && msg.kind === "reply" && msg.qid && deps.isLegitimateQidReplySender(msg.qid, token)) {
        continue;
      }
      return false;
    }
  }

  // 4. Private escalation/reply copies without `qid` must involve caller directly.
  if ((msg.kind === "escalate" || msg.kind === "reply") && !msg.qid) {
    return Boolean(
      deps.authenticatedSessionId &&
        (msg.fromSessionId === deps.authenticatedSessionId ||
          msg.toSessionId === deps.authenticatedSessionId),
    );
  }

  return true;
}

/**
 * Single normalized `(harnessId, nativeSessionId)` writer-lock conflict guard shared across
 * Bridge attach, Standalone `/turn`, Standalone `/wake` (`wakeSessionInLane`), and Group `addMember()`
 *.
 */
export function assertNormalizedNativeWriterLockFree(
  daemon: Pick<PlexusDaemon, "db">,
  canonicalHarness: string,
  nativeSessionId: string,
  opts: {
    excludeSessionId?: string;
    hasInFlightNativeWriter?: (
      normHarness: string,
      nativeSessionId: string,
      excludeSessionId?: string,
    ) => boolean;
    createConflictError: (message: string) => Error;
  },
): void {
  const normTarget =
    normalizeOwnerHostKind(canonicalHarness) ?? canonicalHarness.trim().toLowerCase();
  const sameHarness = (raw: string | null | undefined): boolean => {
    if (!raw) return false;
    const n = normalizeOwnerHostKind(raw);
    return (n && n !== "unknown" ? n : raw.trim().toLowerCase()) === normTarget;
  };

  if (opts.hasInFlightNativeWriter?.(normTarget, nativeSessionId, opts.excludeSessionId)) {
    throw opts.createConflictError(
      `Native session "${canonicalHarness}:${nativeSessionId}" has an active in-flight turn`,
    );
  }

  const groupRows = daemon.db
    .prepare(
      `SELECT group_id, alias, harness_id FROM plexus_group_members
       WHERE native_session_id = ? AND state != 'removed'`,
    )
    .all(nativeSessionId) as Array<{ group_id: string; alias: string; harness_id: string }>;
  const groupHit = groupRows.find((r) => sameHarness(r.harness_id));
  if (groupHit) {
    throw opts.createConflictError(
      `Native session "${canonicalHarness}:${nativeSessionId}" is already bound to Group "${groupHit.group_id}" (@${groupHit.alias})`,
    );
  }

  const bridgeRows = daemon.db
    .prepare(
      `SELECT task_id, COALESCE(native_harness_id, harness_id) AS h FROM plexus_bridge_tasks
       WHERE native_session_id = ?
         AND COALESCE(json_extract(prior_owner_json, '$.detached'), 0) != 1`,
    )
    .all(nativeSessionId) as Array<{ task_id: string; h: string }>;
  const bridgeHit = bridgeRows.find((r) => sameHarness(r.h));
  if (bridgeHit) {
    throw opts.createConflictError(
      `Native session "${canonicalHarness}:${nativeSessionId}" is already attached to Bridge task "${bridgeHit.task_id}"`,
    );
  }

  const sessRows = daemon.db
    .prepare(
      `SELECT session_id, harness_id, mode, status FROM plexus_sessions
       WHERE native_session_id = ?`,
    )
    .all(nativeSessionId) as Array<{
    session_id: string;
    harness_id: string;
    mode: string;
    status: string;
  }>;
  for (const sr of sessRows) {
    if (!sameHarness(sr.harness_id)) continue;
    if (opts.excludeSessionId && sr.session_id === opts.excludeSessionId) continue;
    if (
      sr.mode === "bridge" ||
      sr.mode === "group" ||
      sr.status === "running" ||
      sr.status === "waiting"
    ) {
      throw opts.createConflictError(
        `Native session "${canonicalHarness}:${nativeSessionId}" is currently owned by active session "${sr.session_id}" (mode=${sr.mode}, status=${sr.status})`,
      );
    }
  }
}
