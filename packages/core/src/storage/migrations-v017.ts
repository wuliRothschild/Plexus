import { createHash, randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import {
  bridgeTierToPermissions,
  clampPermissionPolicy,
  memberMirrorSessionId,
  normalizeOwnerHostKind,
  permissionPolicyToBridgeTier,
  type BridgePermissionTier,
  type PermissionPolicy,
} from "@plexus/protocol";
import type { PlexusDatabase } from "./database.js";

export const LEGACY_MEMBER_UNVERIFIABLE_REASON = "legacy_member_identity_unverifiable";
const WAKEUP_CURSOR_META_KEY = "wakeup_dispatcher_cursor_seq";

export function legacySafeGroupAlias(alias: string): string {
  return alias.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export function computeHandoffDigest(context: string): string {
  return createHash("sha256").update(context.trim(), "utf8").digest("hex");
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function canonicalizeLegacyBridgePrincipal(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "user") return trimmed;
  if (trimmed.startsWith("task:")) {
    const rest = trimmed.slice("task:".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) return trimmed;
    const taskPart = rest.slice(0, slashIdx).trim();
    // Runtime lookup ALWAYS canonicalizes nested child principals to `task:<id>` without host suffix.
    return taskPart ? `task:${taskPart}` : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return trimmed;
  const host = trimmed.slice(0, colonIdx);
  const sid = trimmed.slice(colonIdx + 1);
  const norm = normalizeOwnerHostKind(host);
  if (!norm || norm === host) return trimmed;
  return `${norm}:${sid}`;
}

function buildUniqueTruncatedTaskName(
  baseName: string,
  taskId: string,
  occupiedLower: Set<string>,
): string {
  const shortId = taskId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-8) || "dup";
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const suffix = attempt === 0 ? `-${shortId}` : `-${shortId}-${attempt}`;
    const maxBaseLen = Math.max(1, 128 - suffix.length);
    let prefix = baseName.slice(0, maxBaseLen);
    // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
    if (prefix.length > 0) {
      const last = prefix.charCodeAt(prefix.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        prefix = prefix.slice(0, -1);
      }
    }
    const candidate = `${prefix}${suffix}`;
    if (!occupiedLower.has(candidate.toLowerCase())) {
      occupiedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  const fallback = `task-${randomUUID().slice(0, 12)}`;
  occupiedLower.add(fallback.toLowerCase());
  return fallback;
}

export interface LegacyGroupLineageInput {
  groupId: string;
  canonicalHarnessId: string;
  nativeSessionId: string;
  groupMsgSeq: number;
  originalTargetAlias: string;
  notificationCreatedAtMs: number;
}

export interface LegacyGroupLineageResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly memberInstanceId?: string;
  readonly currentAlias?: string;
}

/**
 * Single conservative lineage verifier for pre-`0.1.7` Group notifications (fed by BOTH
 * Adapter A active `plexus_outbox` rows AND Adapter B un-consumed `plexus_bus_events` rows).
 */
export function verifyLegacyGroupMemberLineage(
  db: PlexusDatabase,
  input: LegacyGroupLineageInput,
): LegacyGroupLineageResult {
  const msgRow = db
    .prepare(
      `SELECT created_at FROM plexus_group_messages WHERE group_id = ? AND seq = ? LIMIT 1`,
    )
    .get(input.groupId, input.groupMsgSeq) as { created_at?: number } | undefined;
  if (!msgRow || typeof msgRow.created_at !== "number") {
    return { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };
  }
  if (msgRow.created_at > input.notificationCreatedAtMs) {
    return { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };
  }

  const memberRow = db
    .prepare(
      `SELECT alias, member_instance_id, joined_at, state
       FROM plexus_group_members
       WHERE group_id = ? AND harness_id = ? AND native_session_id = ? AND state != 'removed'
       LIMIT 1`,
    )
    .get(input.groupId, input.canonicalHarnessId, input.nativeSessionId) as
    | {
        alias?: string;
        member_instance_id?: string | null;
        joined_at?: number;
        state?: string;
      }
    | undefined;
  if (
    !memberRow ||
    !memberRow.alias ||
    !memberRow.member_instance_id ||
    typeof memberRow.joined_at !== "number"
  ) {
    return { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };
  }

  // Unconditional strict `<` timestamp veto: never overridden by historical member_joined records,
  // rejecting both later rejoins with missing system messages and same-ms remove+rejoin ambiguity.
  if (
    memberRow.joined_at >= msgRow.created_at ||
    memberRow.joined_at >= input.notificationCreatedAtMs
  ) {
    return { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };
  }

  const eventsAfter = db
    .prepare(
      `SELECT seq, metadata_json
       FROM plexus_group_messages
       WHERE group_id = ? AND seq > ? AND from_kind = 'system'
       ORDER BY seq ASC`,
    )
    .all(input.groupId, input.groupMsgSeq) as Array<{
    seq: number;
    metadata_json: string | null;
  }>;

  let trackedAlias = input.originalTargetAlias;
  for (const ev of eventsAfter) {
    const meta = parseJsonObject(ev.metadata_json);
    const evType = typeof meta.event === "string" ? meta.event : "";
    if (evType === "member_renamed") {
      const oldAlias = typeof meta.oldAlias === "string" ? meta.oldAlias : "";
      const nextAlias = typeof meta.alias === "string" ? meta.alias : "";
      if (oldAlias.toLowerCase() === trackedAlias.toLowerCase() && nextAlias) {
        trackedAlias = nextAlias;
      }
    } else if (evType === "member_removed" || evType === "member_joined") {
      const alias = typeof meta.alias === "string" ? meta.alias : "";
      if (alias.toLowerCase() === trackedAlias.toLowerCase()) {
        return { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };
      }
    }
  }

  if (memberRow.alias.toLowerCase() !== trackedAlias.toLowerCase()) {
    return { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };
  }

  return {
    ok: true,
    memberInstanceId: memberRow.member_instance_id,
    currentAlias: memberRow.alias,
  };
}

function parseGroupWakeupTag(
  message: string | undefined,
): { groupId?: string; seq?: number; targetAlias?: string } {
  if (!message) return {};
  const openTag = /<plexus-group-message\s+([^>]+)>/i.exec(message);
  if (!openTag?.[1]) return {};
  const attrs = openTag[1];
  const getAttr = (name: string): string | undefined => {
    const m = new RegExp(`\\b${name}="([^"]*)"`, "i").exec(attrs);
    return m?.[1];
  };
  const groupId = getAttr("group_id")?.trim();
  const seqRaw = getAttr("seq")?.trim();
  const toRaw = getAttr("to")?.trim();
  const seqNum = seqRaw && /^\d+$/.test(seqRaw) ? Number.parseInt(seqRaw, 10) : undefined;
  const targetAlias = toRaw?.startsWith("@") ? toRaw.slice(1).trim() : toRaw;
  return {
    ...(groupId ? { groupId } : {}),
    ...(seqNum && seqNum > 0 ? { seq: seqNum } : {}),
    ...(targetAlias ? { targetAlias } : {}),
  };
}

function migrateLegacyGroupMirrors(db: PlexusDatabase): void {
  const now = Date.now();
  const groups = db.prepare(`SELECT group_id FROM plexus_groups`).all() as Array<{
    group_id: string;
  }>;

  for (const { group_id: groupId } of groups) {
    const members = db
      .prepare(
        `SELECT alias, harness_id, native_session_id, title, cwd, role, member_instance_id, state, joined_at, updated_at
         FROM plexus_group_members
         WHERE group_id = ?`,
      )
      .all(groupId) as Array<{
      alias: string;
      harness_id: string;
      native_session_id: string;
      title: string | null;
      cwd: string | null;
      role: string | null;
      member_instance_id: string;
      state: string;
      joined_at: number;
      updated_at: number;
    }>;

    // Collect every historical sanitized alias occupancy per distinct member identity across group system messages.
    const sysMsgs = db
      .prepare(
        `SELECT seq, metadata_json, created_at
         FROM plexus_group_messages
         WHERE group_id = ? AND from_kind = 'system'
         ORDER BY seq ASC`,
      )
      .all(groupId) as Array<{
      seq: number;
      metadata_json: string | null;
      created_at: number;
    }>;

    // Track alias -> owner token transitions forward in chronological order so we can detect
    // ANY historical safeAlias collision across distinct members (e.g. `甲` -> `乙` -> `beta`).
    const safeAliasOwners = new Map<string, Set<string>>();
    const activeAliasOwner = new Map<string, string>();
    const memberAliasHistory = new Map<string, Set<string>>();
    const memberJoinRecorded = new Set<string>();
    const memberContradicted = new Set<string>();

    const recordSafeAliasOwner = (alias: string, ownerKey: string) => {
      const safe = legacySafeGroupAlias(alias);
      let set = safeAliasOwners.get(safe);
      if (!set) {
        set = new Set();
        safeAliasOwners.set(safe, set);
      }
      set.add(ownerKey);
      let hist = memberAliasHistory.get(ownerKey);
      if (!hist) {
        hist = new Set();
        memberAliasHistory.set(ownerKey, hist);
      }
      hist.add(alias);
    };

    let syntheticMemberCounter = 0;
    for (const msg of sysMsgs) {
      const meta = parseJsonObject(msg.metadata_json);
      const evType = typeof meta.event === "string" ? meta.event : "";
      if (evType === "member_joined") {
        const alias = typeof meta.alias === "string" ? meta.alias : "";
        if (!alias) continue;
        const harnessId = typeof meta.harnessId === "string" ? meta.harnessId : "";
        const nativeSid = typeof meta.nativeSessionId === "string" ? meta.nativeSessionId : "";
        const instId = typeof meta.memberInstanceId === "string" ? meta.memberInstanceId : "";
        const ownerKey =
          instId ||
          (harnessId && nativeSid
            ? `native:${normalizeOwnerHostKind(harnessId) ?? harnessId}:${nativeSid}:${msg.seq}`
            : `anon:${++syntheticMemberCounter}`);
        activeAliasOwner.set(alias.toLowerCase(), ownerKey);
        memberJoinRecorded.add(ownerKey);
        recordSafeAliasOwner(alias, ownerKey);
      } else if (evType === "member_renamed") {
        const oldAlias = typeof meta.oldAlias === "string" ? meta.oldAlias : "";
        const nextAlias = typeof meta.alias === "string" ? meta.alias : "";
        if (!oldAlias || !nextAlias) continue;
        const ownerKey =
          activeAliasOwner.get(oldAlias.toLowerCase()) ?? `anon:${++syntheticMemberCounter}`;
        activeAliasOwner.delete(oldAlias.toLowerCase());
        activeAliasOwner.set(nextAlias.toLowerCase(), ownerKey);
        recordSafeAliasOwner(oldAlias, ownerKey);
        recordSafeAliasOwner(nextAlias, ownerKey);
      } else if (evType === "member_removed") {
        const alias = typeof meta.alias === "string" ? meta.alias : "";
        if (!alias) continue;
        const ownerKey =
          activeAliasOwner.get(alias.toLowerCase()) ?? `anon:${++syntheticMemberCounter}`;
        recordSafeAliasOwner(alias, ownerKey);
        activeAliasOwner.delete(alias.toLowerCase());
      }
    }

    // Include every current member's alias in the safeAlias collision table.
    const currentMemberOwnerKey = new Map<string, string>();
    for (const m of members) {
      const tracked = activeAliasOwner.get(m.alias.toLowerCase());
      const ownerKey = tracked ?? `current:${m.member_instance_id}`;
      currentMemberOwnerKey.set(m.member_instance_id, ownerKey);
      recordSafeAliasOwner(m.alias, ownerKey);
      if (!tracked || !memberJoinRecorded.has(ownerKey)) {
        // Backward rename chain back to member_joined is not intact.
        memberContradicted.add(m.member_instance_id);
      }
    }

    for (const m of members) {
      if (m.state === "removed") continue;
      const targetMirrorId = memberMirrorSessionId(groupId, m.member_instance_id);
      const alreadyTarget = db
        .prepare(`SELECT session_id FROM plexus_sessions WHERE session_id = ? LIMIT 1`)
        .get(targetMirrorId) as { session_id?: string } | undefined;
      if (alreadyTarget) continue;

      const legacyMirrorId = `grp_${groupId}_${legacySafeGroupAlias(m.alias)}`;
      const legacyRow = db
        .prepare(
          `SELECT session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
                  resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
           FROM plexus_sessions
           WHERE session_id = ? AND mode = 'group'
           LIMIT 1`,
        )
        .get(legacyMirrorId) as
        | {
            session_id: string;
            harness_id: string;
            tier: string;
            mode: string;
            scope_id: string;
            actor_name: string | null;
            native_session_id: string | null;
            resolved_model: string | null;
            status: string;
            workspace_id: string | null;
            cwd: string | null;
            metadata_json: string | null;
            created_at: number;
            updated_at: number;
          }
        | undefined;

      const ownerKey = currentMemberOwnerKey.get(m.member_instance_id)!;
      const chainAliases = memberAliasHistory.get(ownerKey) ?? new Set([m.alias]);
      let anyChainCollision = false;
      for (const historicalAlias of chainAliases) {
        const owners = safeAliasOwners.get(legacySafeGroupAlias(historicalAlias));
        if (owners && owners.size > 1) {
          anyChainCollision = true;
          break;
        }
      }

      const canonicalHarness = normalizeOwnerHostKind(m.harness_id) ?? m.harness_id;
      const legacyMeta = parseJsonObject(legacyRow?.metadata_json);
      const legacyHarness = legacyRow
        ? normalizeOwnerHostKind(legacyRow.harness_id) ?? legacyRow.harness_id
        : "";
      const lineageIntact =
        Boolean(legacyRow) &&
        legacyHarness === canonicalHarness &&
        legacyRow!.native_session_id === m.native_session_id &&
        (typeof legacyMeta.groupId !== "string" || legacyMeta.groupId === groupId) &&
        !memberContradicted.has(m.member_instance_id) &&
        !anyChainCollision;

      if (lineageIntact && legacyRow) {
        const nextMeta = {
          ...legacyMeta,
          groupId,
          memberAlias: m.alias,
          memberInstanceId: m.member_instance_id,
          plexusOwnedNativeSession: false,
          nativeUnrestricted: true,
        };
        db.run(
          `INSERT INTO plexus_sessions (
            session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
            resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, 'group', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          targetMirrorId,
          legacyRow.harness_id,
          legacyRow.tier,
          legacyRow.scope_id,
          m.title?.trim() || m.alias,
          m.native_session_id,
          legacyRow.resolved_model,
          legacyRow.status,
          legacyRow.workspace_id,
          legacyRow.cwd ?? m.cwd ?? "",
          JSON.stringify(nextMeta),
          legacyRow.created_at,
          now,
        );
        db.run(
          `UPDATE plexus_session_events SET session_id = ? WHERE session_id = ?`,
          targetMirrorId,
          legacyMirrorId,
        );
        db.run(
          `UPDATE plexus_session_transcript_meta SET session_id = ?, updated_at = ? WHERE session_id = ?`,
          targetMirrorId,
          now,
          legacyMirrorId,
        );
        db.run(`DELETE FROM plexus_sessions WHERE session_id = ?`, legacyMirrorId);
      } else {
        // Isolate any ambiguous/collided legacy mirror row without copying its transcript,
        // and create a clean pure mirror row for this live member (also self-healing pre-0.1.7 missing mirrors).
        if (legacyRow) {
          const isolatedMeta = {
            ...legacyMeta,
            legacyIsolatedFromGroupId: groupId,
            legacyIsolatedReason: anyChainCollision
              ? "legacy_safe_alias_collision"
              : "legacy_mirror_lineage_unverifiable",
          };
          db.run(
            `UPDATE plexus_sessions SET mode = 'group_legacy_isolated', metadata_json = ?, updated_at = ? WHERE session_id = ?`,
            JSON.stringify(isolatedMeta),
            now,
            legacyMirrorId,
          );
        }
        const modelTarget = JSON.stringify({
          harnessId: m.harness_id,
          providerId: m.harness_id,
          modelId: "native",
        });
        db.run(
          `INSERT OR IGNORE INTO plexus_sessions (
            session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
            resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
          ) VALUES (?, ?, 'L1', 'group', ?, ?, ?, ?, 'idle', NULL, ?, ?, ?, ?)`,
          targetMirrorId,
          m.harness_id,
          `group:${groupId}`,
          m.title?.trim() || m.alias,
          m.native_session_id,
          modelTarget,
          m.cwd ?? "",
          JSON.stringify({
            workspaceMode: "inherit",
            groupId,
            memberAlias: m.alias,
            memberInstanceId: m.member_instance_id,
            plexusOwnedNativeSession: false,
            nativeUnrestricted: true,
          }),
          m.joined_at,
          now,
        );
      }
    }
  }
}

function migrateLegacyGroupNotifications(db: PlexusDatabase): void {
  const now = Date.now();
  // Adapter A: Active legacy plexus_outbox rows for group.native_wakeup lacking group_member_instance_id.
  const outboxRows = db
    .prepare(
      `SELECT id, owner_host, owner_session_id, payload_json, created_at
       FROM plexus_outbox
       WHERE status IN ('pending', 'running', 'parked_offline')
         AND group_member_instance_id IS NULL`,
    )
    .all() as Array<{
    id: number;
    owner_host: string | null;
    owner_session_id: string | null;
    payload_json: string;
    created_at: number;
  }>;

  for (const row of outboxRows) {
    const payload = parseJsonObject(row.payload_json);
    const eventType = typeof payload.eventType === "string" ? payload.eventType : "";
    if (eventType !== "group.native_wakeup") continue;

    const meta = parseJsonObject(
      typeof payload.metadata === "object" && payload.metadata !== null
        ? JSON.stringify(payload.metadata)
        : undefined,
    );
    const parsedTag = parseGroupWakeupTag(
      typeof payload.message === "string" ? payload.message : undefined,
    );
    const groupId =
      (typeof meta.groupId === "string" && meta.groupId.trim()) || parsedTag.groupId || "";
    const groupMsgSeq =
      typeof meta.groupMessageSeq === "number" && meta.groupMessageSeq > 0
        ? meta.groupMessageSeq
        : typeof meta.seq === "number" && meta.seq > 0
          ? meta.seq
          : parsedTag.seq;
    const originalTargetAlias =
      (typeof meta.targetAlias === "string" && meta.targetAlias.trim()) ||
      parsedTag.targetAlias ||
      "";
    const nativeSessionId =
      (typeof meta.nativeSessionId === "string" && meta.nativeSessionId.trim()) ||
      row.owner_session_id?.trim() ||
      (typeof payload.sessionId === "string" ? payload.sessionId.trim() : "");
    const canonicalHarnessId =
      normalizeOwnerHostKind(
        (typeof meta.harnessId === "string" ? meta.harnessId : undefined) ??
          row.owner_host ??
          (typeof payload.ownerHost === "string" ? payload.ownerHost : undefined),
      ) ?? "";

    const verified =
      groupId && groupMsgSeq && originalTargetAlias && nativeSessionId && canonicalHarnessId
        ? verifyLegacyGroupMemberLineage(db, {
            groupId,
            canonicalHarnessId,
            nativeSessionId,
            groupMsgSeq,
            originalTargetAlias,
            notificationCreatedAtMs: Number(row.created_at),
          })
        : { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };

    if (verified.ok && verified.memberInstanceId && verified.currentAlias) {
      const nextMeta = {
        ...meta,
        groupId,
        harnessId: canonicalHarnessId,
        nativeSessionId,
        memberInstanceId: verified.memberInstanceId,
        targetAlias: verified.currentAlias,
        seq: groupMsgSeq,
        groupMessageSeq: groupMsgSeq,
      };
      const nextPayload = { ...payload, metadata: nextMeta };
      db.run(
        `UPDATE plexus_outbox
         SET group_id = ?,
             group_harness_id = ?,
             group_native_session_id = ?,
             group_member_instance_id = ?,
             group_message_seq = ?,
             payload_json = ?,
             updated_at = ?
         WHERE id = ?`,
        groupId,
        canonicalHarnessId,
        nativeSessionId,
        verified.memberInstanceId,
        groupMsgSeq ?? null,
        JSON.stringify(nextPayload),
        now,
        row.id,
      );
    } else {
      db.run(
        `UPDATE plexus_outbox
         SET status = 'cancelled',
             claim_token = NULL,
             delivery_epoch = delivery_epoch + 1,
             dead_letter_reason = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
        LEGACY_MEMBER_UNVERIFIABLE_REASON,
        LEGACY_MEMBER_UNVERIFIABLE_REASON,
        now,
        row.id,
      );
    }
  }

  // Adapter B: Un-consumed legacy plexus_bus_events rows (sequence > durableHostWakeupCursor,
  // kind = 'group.native_wakeup', lacking memberInstanceId and having no Outbox row yet).
  const cursorRaw = db.getMeta(WAKEUP_CURSOR_META_KEY);
  if (cursorRaw === undefined) return;
  const durableCursor = Math.max(0, Number.parseInt(cursorRaw, 10) || 0);

  const busRows = db
    .prepare(
      `SELECT sequence, payload_json, created_at
       FROM plexus_bus_events
       WHERE sequence > ? AND kind = 'group.native_wakeup'
       ORDER BY sequence ASC`,
    )
    .all(durableCursor) as Array<{
    sequence: number;
    payload_json: string;
    created_at: number;
  }>;

  for (const bRow of busRows) {
    const existingOutbox = db
      .prepare(`SELECT 1 FROM plexus_outbox WHERE source_bus_seq = ? LIMIT 1`)
      .get(bRow.sequence);
    if (existingOutbox) continue;

    const payload = parseJsonObject(bRow.payload_json);
    if (
      (typeof payload.memberInstanceId === "string" && payload.memberInstanceId.trim()) ||
      payload.legacyUnverifiable === true
    ) {
      continue;
    }

    const groupId = typeof payload.groupId === "string" ? payload.groupId.trim() : "";
    const groupMsgSeq =
      typeof payload.seq === "number" && payload.seq > 0 ? payload.seq : undefined;
    const originalTargetAlias =
      typeof payload.targetAlias === "string" ? payload.targetAlias.trim() : "";
    const nativeSessionId =
      (typeof payload.targetConversationId === "string" && payload.targetConversationId.trim()) ||
      (typeof payload.nativeSessionId === "string" && payload.nativeSessionId.trim()) ||
      "";
    const canonicalHarnessId =
      normalizeOwnerHostKind(
        (typeof payload.ownerHost === "string" ? payload.ownerHost : undefined) ??
          (typeof payload.harnessId === "string" ? payload.harnessId : undefined),
      ) ?? "";

    const verified =
      groupId && groupMsgSeq && originalTargetAlias && nativeSessionId && canonicalHarnessId
        ? verifyLegacyGroupMemberLineage(db, {
            groupId,
            canonicalHarnessId,
            nativeSessionId,
            groupMsgSeq,
            originalTargetAlias,
            notificationCreatedAtMs: Number(bRow.created_at),
          })
        : { ok: false, reason: LEGACY_MEMBER_UNVERIFIABLE_REASON };

    if (verified.ok && verified.memberInstanceId && verified.currentAlias) {
      const updatedPayload = {
        ...payload,
        harnessId: canonicalHarnessId,
        ownerHost: canonicalHarnessId,
        memberInstanceId: verified.memberInstanceId,
        targetAlias: verified.currentAlias,
      };
      db.run(
        `UPDATE plexus_bus_events SET payload_json = ? WHERE sequence = ?`,
        JSON.stringify(updatedPayload),
        bRow.sequence,
      );
    } else {
      const markedPayload = {
        ...payload,
        legacyUnverifiable: true,
        legacyUnverifiableReason: LEGACY_MEMBER_UNVERIFIABLE_REASON,
      };
      db.run(
        `UPDATE plexus_bus_events SET payload_json = ? WHERE sequence = ?`,
        JSON.stringify(markedPayload),
        bRow.sequence,
      );
    }
  }
}

function migrateBridgePrincipalsAndPolicies(db: PlexusDatabase): void {
  const now = Date.now();

  // 1. Two-phase collision-safe (caller, name) canonicalization + delivered_batch_id-aware cursor merge.
  const allTasks = db
    .prepare(
      `SELECT task_id, session_id, name, caller, parent_task_id, depth, status, tier, permission_policy,
              turns_completed, last_turn_seq, created_at, updated_at
       FROM plexus_bridge_tasks
       ORDER BY depth ASC, created_at ASC`,
    )
    .all() as Array<{
    task_id: string;
    session_id: string;
    name: string | null;
    caller: string;
    parent_task_id: string | null;
    depth: number;
    status: string;
    tier: BridgePermissionTier;
    permission_policy: string | null;
    turns_completed: number | null;
    last_turn_seq: number | null;
    created_at: number;
    updated_at: number;
  }>;

  // Legal active Bridge task statuses (`BridgeTaskStatusSchema`: running | queued | waiting).
  const isActiveBridgeTaskStatus = (status: string): number =>
    status === "running" || status === "queued" || status === "waiting" ? 1 : 0;

  const callersNeedingCanon = new Set<string>();
  for (const t of allTasks) {
    const canon = canonicalizeLegacyBridgePrincipal(t.caller);
    if (canon !== t.caller) {
      callersNeedingCanon.add(canon);
    }
  }

  if (callersNeedingCanon.size > 0) {
    const plannedUpdates: Array<{
      taskId: string;
      prevCaller: string;
      prevName: string | null;
      nextCaller: string;
      nextName: string | null;
    }> = [];

    for (const canonCaller of callersNeedingCanon) {
      const groupTasks = allTasks.filter(
        (t) => canonicalizeLegacyBridgePrincipal(t.caller) === canonCaller,
      );
      // Rank ALL rows (canonical + legacy) by frozen descending priority:
      // (isActive DESC, updated_at DESC, created_at DESC, task_id DESC) so the freshest active task
      // ALWAYS retains the un-suffixed alias before any older idle row.
      const byNameLower = new Map<string, typeof groupTasks>();
      for (const t of groupTasks) {
        if (!t.name) continue;
        const key = t.name.toLowerCase();
        let list = byNameLower.get(key);
        if (!list) {
          list = [];
          byNameLower.set(key, list);
        }
        list.push(t);
      }

      const occupied = new Set<string>();
      const losers: typeof groupTasks = [];
      for (const [nameLower, bucket] of byNameLower.entries()) {
        bucket.sort((a, b) => {
          const actDiff = isActiveBridgeTaskStatus(b.status) - isActiveBridgeTaskStatus(a.status);
          if (actDiff !== 0) return actDiff;
          const updDiff = Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0);
          if (updDiff !== 0) return updDiff;
          const crtDiff = Number(b.created_at ?? 0) - Number(a.created_at ?? 0);
          if (crtDiff !== 0) return crtDiff;
          return b.task_id > a.task_id ? 1 : b.task_id < a.task_id ? -1 : 0;
        });
        // Winner reserves the original alias.
        occupied.add(nameLower);
        const winner = bucket[0]!;
        if (winner.caller !== canonCaller) {
          plannedUpdates.push({
            taskId: winner.task_id,
            prevCaller: winner.caller,
            prevName: winner.name,
            nextCaller: canonCaller,
            nextName: winner.name,
          });
        }
        for (let i = 1; i < bucket.length; i += 1) {
          losers.push(bucket[i]!);
        }
      }

      // Assign unique <=128-char suffixed names for colliding losers (regardless of whether canonical or legacy).
      for (const loser of losers) {
        const nextName = buildUniqueTruncatedTaskName(loser.name!, loser.task_id, occupied);
        plannedUpdates.push({
          taskId: loser.task_id,
          prevCaller: loser.caller,
          prevName: loser.name,
          nextCaller: canonCaller,
          nextName,
        });
      }

      // Unnamed legacy tasks still need caller canonicalization.
      for (const t of groupTasks) {
        if (t.name === null && t.caller !== canonCaller) {
          plannedUpdates.push({
            taskId: t.task_id,
            prevCaller: t.caller,
            prevName: null,
            nextCaller: canonCaller,
            nextName: null,
          });
        }
      }
    }

    // Phase 1: Move every updating named row (both canonical losers and legacy rows) onto temporary
    // collision-free names before updating caller/name so UNIQUE(caller, name) can never fail.
    for (const u of plannedUpdates) {
      if (u.prevName !== null) {
        db.run(
          `UPDATE plexus_bridge_tasks SET name = ? WHERE task_id = ?`,
          `__mig_${u.taskId}_${randomUUID().slice(0, 6)}`,
          u.taskId,
        );
      }
    }

    // Phase 2: Commit canonical caller & final <=128-char unique names.
    for (const u of plannedUpdates) {
      db.run(
        `UPDATE plexus_bridge_tasks SET caller = ?, name = ?, updated_at = ? WHERE task_id = ?`,
        u.nextCaller,
        u.nextName,
        now,
        u.taskId,
      );
    }
  }

  // Canonicalize recipient on plexus_bridge_events and caller on plexus_bridge_deliveries.
  const distinctRecipients = db
    .prepare(`SELECT DISTINCT recipient FROM plexus_bridge_events`)
    .all() as Array<{ recipient: string }>;
  for (const { recipient } of distinctRecipients) {
    const canon = canonicalizeLegacyBridgePrincipal(recipient);
    if (canon !== recipient) {
      db.run(
        `UPDATE plexus_bridge_events SET recipient = ? WHERE recipient = ?`,
        canon,
        recipient,
      );
    }
  }

  const distinctDeliveryCallers = db
    .prepare(`SELECT DISTINCT caller FROM plexus_bridge_deliveries`)
    .all() as Array<{ caller: string }>;
  for (const { caller } of distinctDeliveryCallers) {
    const canon = canonicalizeLegacyBridgePrincipal(caller);
    if (canon !== caller) {
      db.run(
        `UPDATE plexus_bridge_deliveries SET caller = ? WHERE caller = ?`,
        canon,
        caller,
      );
    }
  }

  // Merge plexus_bridge_cursors across legacy & canonical caller keys using delivered_batch_id unread boundaries.
  const allCursors = db
    .prepare(`SELECT caller, task_id, last_seq, updated_at FROM plexus_bridge_cursors`)
    .all() as Array<{
    caller: string;
    task_id: string;
    last_seq: number;
    updated_at: number;
  }>;
  const legacyCursors = allCursors.filter(
    (c) => canonicalizeLegacyBridgePrincipal(c.caller) !== c.caller,
  );
  if (legacyCursors.length > 0) {
    const grouped = new Map<string, Array<{ caller: string; taskId: string; lastSeq: number }>>();
    for (const c of allCursors) {
      const canon = canonicalizeLegacyBridgePrincipal(c.caller);
      const key = `${canon}\0${c.task_id}`;
      let list = grouped.get(key);
      if (!list) {
        list = [];
        grouped.set(key, list);
      }
      list.push({ caller: c.caller, taskId: c.task_id, lastSeq: Number(c.last_seq ?? 0) });
    }
    for (const [key, entries] of grouped.entries()) {
      if (!entries.some((e) => canonicalizeLegacyBridgePrincipal(e.caller) !== e.caller)) continue;
      const [canonCaller, taskId] = key.split("\0") as [string, string];
      const minSeq = Math.min(...entries.map((e) => e.lastSeq));
      const maxSeq = Math.max(...entries.map((e) => e.lastSeq));
      // If any unread event (delivered_batch_id IS NULL) exists between minSeq and maxSeq, keep minSeq (or seq - 1) so zero unread events are skipped!
      const unread = db
        .prepare(
          `SELECT MIN(seq) AS first_unread
           FROM plexus_bridge_events
           WHERE recipient = ? AND task_id = ? AND seq > ? AND delivered_batch_id IS NULL`,
        )
        .get(canonCaller, taskId, minSeq) as { first_unread?: number | null } | undefined;
      const mergedSeq =
        typeof unread?.first_unread === "number"
          ? Math.max(0, Math.min(maxSeq, unread.first_unread - 1))
          : maxSeq;
      for (const e of entries) {
        db.run(
          `DELETE FROM plexus_bridge_cursors WHERE caller = ? AND task_id = ?`,
          e.caller,
          e.taskId,
        );
      }
      db.run(
        `INSERT INTO plexus_bridge_cursors (caller, task_id, last_seq, updated_at)
         VALUES (?, ?, ?, ?)`,
        canonCaller,
        taskId,
        mergedSeq,
        now,
      );
    }
  }

  // 2. Consistency-checked permission_policy backfill (depth-ordered parent-first clamping).
  const resolvedPolicyByTaskId = new Map<string, PermissionPolicy>();
  for (const t of allTasks) {
    let policy: PermissionPolicy;
    if (
      t.permission_policy === "read-only" ||
      t.permission_policy === "ask" ||
      t.permission_policy === "auto-edit" ||
      t.permission_policy === "full-auto"
    ) {
      policy = t.permission_policy;
    } else {
      const sessRow = db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ? LIMIT 1`)
        .get(t.session_id) as { metadata_json?: string | null } | undefined;
      const meta = parseJsonObject(sessRow?.metadata_json);
      // Authoritative legacy Bridge metadata key is `bridgePermissionPolicy` (fallback to `permissionPolicy` only if absent).
      const rawStored = meta.bridgePermissionPolicy ?? meta.permissionPolicy;
      const candidate =
        rawStored === "read-only" ||
        rawStored === "ask" ||
        rawStored === "auto-edit" ||
        rawStored === "full-auto"
          ? (rawStored as PermissionPolicy)
          : undefined;
      if (candidate && permissionPolicyToBridgeTier(candidate) === t.tier) {
        policy = candidate;
      } else {
        policy = bridgeTierToPermissions(t.tier).permissionPolicy;
      }
    }
    if (t.parent_task_id) {
      const parentPolicy = resolvedPolicyByTaskId.get(t.parent_task_id);
      if (parentPolicy) {
        policy = clampPermissionPolicy(policy, parentPolicy);
      }
    }
    resolvedPolicyByTaskId.set(t.task_id, policy);
    const alignedTier = permissionPolicyToBridgeTier(policy);
    // Atomically persist BOTH clamped `permission_policy` AND aligned `tier` (plus mirror metadata)
    // so runtime acquisition & approver selection NEVER widen back to a stale legacy tier.
    if (t.permission_policy !== policy || t.tier !== alignedTier) {
      db.run(
        `UPDATE plexus_bridge_tasks SET permission_policy = ?, tier = ? WHERE task_id = ?`,
        policy,
        alignedTier,
        t.task_id,
      );
      const sessRow = db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ? LIMIT 1`)
        .get(t.session_id) as { metadata_json?: string | null } | undefined;
      if (sessRow) {
        const meta = parseJsonObject(sessRow.metadata_json);
        meta.bridgeTier = alignedTier;
        meta.bridgePermissionPolicy = policy;
        db.run(
          `UPDATE plexus_sessions SET metadata_json = ? WHERE session_id = ?`,
          JSON.stringify(meta),
          t.session_id,
        );
      }
    }
  }

  // 3. Null-safe COALESCE last_turn_seq high-water backfill.
  db.run(`
    UPDATE plexus_bridge_tasks
    SET last_turn_seq = MAX(
      COALESCE(last_turn_seq, 0),
      COALESCE(turns_completed, 0),
      COALESCE(
        (SELECT MAX(turn_index) + 1 FROM plexus_session_events
         WHERE session_id = plexus_bridge_tasks.session_id AND turn_index IS NOT NULL),
        0
      ),
      COALESCE(
        (SELECT max_turn_index + 1 FROM plexus_session_transcript_meta
         WHERE session_id = plexus_bridge_tasks.session_id AND max_turn_index >= 0),
        0
      ),
      COALESCE(
        (SELECT MAX(turn) FROM plexus_bridge_events
         WHERE task_id = plexus_bridge_tasks.task_id AND turn IS NOT NULL),
        0
      )
    )
    WHERE last_turn_seq = 0
       OR last_turn_seq < COALESCE(turns_completed, 0)
  `);
}

function migrateLegacyStandalonePendingHandoffs(db: PlexusDatabase): void {
  const rows = db
    .prepare(
      `SELECT session_id, metadata_json
       FROM plexus_sessions
       WHERE metadata_json LIKE '%pendingHandoffContext%'`,
    )
    .all() as Array<{ session_id: string; metadata_json: string | null }>;

  for (const row of rows) {
    const meta = parseJsonObject(row.metadata_json);
    const ctx = typeof meta.pendingHandoffContext === "string" ? meta.pendingHandoffContext.trim() : "";
    if (!ctx) continue;
    const hasDigest =
      typeof meta.pendingHandoffDigest === "string" && meta.pendingHandoffDigest.length > 0;
    const hasGen = typeof meta.pendingHandoffGeneration === "number";
    if (hasDigest && hasGen) continue;
    const nextMeta: Record<string, unknown> = {
      ...meta,
      pendingHandoffDigest: hasDigest ? meta.pendingHandoffDigest : computeHandoffDigest(ctx),
      pendingHandoffGeneration: hasGen ? meta.pendingHandoffGeneration : 0,
    };
    db.run(
      `UPDATE plexus_sessions SET metadata_json = ? WHERE session_id = ?`,
      JSON.stringify(nextMeta),
      row.session_id,
    );
  }
}

/**
 * Idempotent v0.1.7 SQLite schema & data migrations invoked inside `PlexusDatabase.migrate()`.
 */
export function runV017Migrations(db: PlexusDatabase): void {
  const getColNames = (table: string): Set<string> => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    return new Set(cols.map((c) => c.name).filter((n): n is string => typeof n === "string"));
  };

  // 1. plexus_bridge_tasks columns
  const btCols = getColNames("plexus_bridge_tasks");
  const btAdditions: ReadonlyArray<[string, string]> = [
    ["owner_host", "TEXT"],
    ["owner_session_id", "TEXT"],
    ["permission_policy", "TEXT"],
    ["report_on_turn_end", "INTEGER NOT NULL DEFAULT 1"],
    ["execution_gen", "INTEGER NOT NULL DEFAULT 1"],
    ["last_turn_seq", "INTEGER NOT NULL DEFAULT 0"],
    ["origin", "TEXT NOT NULL DEFAULT 'spawned'"],
    ["native_harness_id", "TEXT"],
    ["native_session_id", "TEXT"],
    ["system_prompt", "TEXT"],
    ["prior_owner_json", "TEXT"],
  ];
  for (const [col, def] of btAdditions) {
    if (!btCols.has(col)) {
      db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN ${col} ${def}`);
    }
  }

  // 2. plexus_bridge_events.bus_event_seq
  const beCols = getColNames("plexus_bridge_events");
  if (!beCols.has("bus_event_seq")) {
    db.exec(`ALTER TABLE plexus_bridge_events ADD COLUMN bus_event_seq INTEGER`);
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS plexus_bridge_events_bus_seq_idx ON plexus_bridge_events(bus_event_seq) WHERE bus_event_seq IS NOT NULL`,
  );

  // 3. plexus_outbox reference & Group confirmation columns + active dedupe index covering parked_offline
  const obCols = getColNames("plexus_outbox");
  const obAdditions: ReadonlyArray<[string, string]> = [
    ["source_bus_seq", "INTEGER"],
    ["bridge_task_id", "TEXT"],
    ["bridge_event_seq", "INTEGER"],
    ["group_id", "TEXT"],
    ["group_harness_id", "TEXT"],
    ["group_native_session_id", "TEXT"],
    ["group_member_instance_id", "TEXT"],
    ["group_message_seq", "INTEGER"],
  ];
  for (const [col, def] of obAdditions) {
    if (!obCols.has(col)) {
      db.exec(`ALTER TABLE plexus_outbox ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec(`DROP INDEX IF EXISTS plexus_outbox_dedupe_idx`);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS plexus_outbox_dedupe_idx ON plexus_outbox(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running', 'parked_offline')`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS plexus_outbox_source_bus_seq_idx ON plexus_outbox(source_bus_seq) WHERE source_bus_seq IS NOT NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS plexus_outbox_bridge_ref_idx ON plexus_outbox(bridge_task_id, bridge_event_seq) WHERE bridge_task_id IS NOT NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS plexus_outbox_group_member_idx ON plexus_outbox(group_id, group_harness_id, group_native_session_id, group_member_instance_id) WHERE group_id IS NOT NULL`,
  );

  // Backfill outbox reference columns from existing payload_json when missing.
  db.exec(`
    UPDATE plexus_outbox
    SET source_bus_seq = COALESCE(source_bus_seq, CAST(json_extract(payload_json, '$.eventSeq') AS INTEGER)),
        bridge_task_id = COALESCE(bridge_task_id, json_extract(payload_json, '$.metadata.bridgeTaskId'), json_extract(payload_json, '$.metadata.taskId')),
        bridge_event_seq = COALESCE(bridge_event_seq, CAST(json_extract(payload_json, '$.metadata.bridgeEventSeq') AS INTEGER))
    WHERE payload_json IS NOT NULL
      AND (source_bus_seq IS NULL OR bridge_task_id IS NULL OR bridge_event_seq IS NULL)
  `);

  // 4. plexus_bridge_external_dispatches table
  db.exec(`
    CREATE TABLE IF NOT EXISTS plexus_bridge_external_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES plexus_bridge_tasks(task_id) ON DELETE CASCADE,
      execution_gen INTEGER NOT NULL,
      dispatch_turn_seq INTEGER NOT NULL,
      host_kind TEXT NOT NULL,
      host_session_id TEXT NOT NULL,
      pre_dispatch_watermark_json TEXT NOT NULL DEFAULT '{}',
      prompt_fingerprint TEXT NOT NULL,
      delivery_mode TEXT NOT NULL DEFAULT 'unknown',
      state TEXT NOT NULL,
      settled_native_turn_id TEXT,
      send_started_at INTEGER NOT NULL,
      send_deadline_at INTEGER NOT NULL,
      observed_turn_ended_at INTEGER,
      terminal_flush_started_at INTEGER,
      transcript_superseded INTEGER NOT NULL DEFAULT 0,
      turn_ended_outcome TEXT,
      turn_ended_error TEXT,
      verification_attempts INTEGER NOT NULL DEFAULT 0,
      idle_observed_since INTEGER,
      idle_probe_count INTEGER NOT NULL DEFAULT 0,
      report_on_turn_end INTEGER NOT NULL DEFAULT 1,
      reply_delivery TEXT,
      max_inline_chars INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  const extCols = getColNames("plexus_bridge_external_dispatches");
  if (!extCols.has("report_on_turn_end")) {
    db.exec(`ALTER TABLE plexus_bridge_external_dispatches ADD COLUMN report_on_turn_end INTEGER NOT NULL DEFAULT 1`);
  }
  if (!extCols.has("reply_delivery")) {
    db.exec(`ALTER TABLE plexus_bridge_external_dispatches ADD COLUMN reply_delivery TEXT`);
  }
  if (!extCols.has("max_inline_chars")) {
    db.exec(`ALTER TABLE plexus_bridge_external_dispatches ADD COLUMN max_inline_chars INTEGER`);
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS plexus_bridge_ext_dispatches_task_state_idx ON plexus_bridge_external_dispatches(task_id, state)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS plexus_bridge_ext_dispatches_host_state_idx ON plexus_bridge_external_dispatches(host_kind, host_session_id, state)`,
  );

  // 5. plexus_group_members.member_instance_id + unique backfill
  const gmCols = getColNames("plexus_group_members");
  if (!gmCols.has("member_instance_id")) {
    db.exec(`ALTER TABLE plexus_group_members ADD COLUMN member_instance_id TEXT`);
  }
  const membersMissingInstance = db
    .prepare(
      `SELECT group_id, alias FROM plexus_group_members WHERE member_instance_id IS NULL OR trim(member_instance_id) = ''`,
    )
    .all() as Array<{ group_id: string; alias: string }>;
  for (const m of membersMissingInstance) {
    db.run(
      `UPDATE plexus_group_members SET member_instance_id = ? WHERE group_id = ? AND alias = ?`,
      `gm_${randomUUID().slice(0, 12)}`,
      m.group_id,
      m.alias,
    );
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS plexus_group_members_instance_idx ON plexus_group_members(group_id, member_instance_id) WHERE member_instance_id IS NOT NULL`,
  );

  // 6. Data migrations (all idempotent inside the caller's migration transaction)
  migrateLegacyGroupMirrors(db);
  migrateLegacyGroupNotifications(db);
  migrateBridgePrincipalsAndPolicies(db);
  migrateLegacyStandalonePendingHandoffs(db);
}
