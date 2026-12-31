import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import {
  AddGroupMemberInputSchema,
  BotLoopGuardConfigSchema,
  CreateGroupRequestSchema,
  DispatchGroupCardRequestSchema,
  GROUP_DEFAULT_CHANNEL,
  GroupChannelActionSchema,
  PersistedAttachmentFileSchema,
  PersistedAttachmentImageSchema,
  PostGroupMessageRequestSchema,
  RenameGroupMemberRequestSchema,
  defaultBotLoopGuardConfig,
  hostSessionToNativeSummary,
  isBindableNativeHostSession,
  isSessionNotFoundError,
  normalizeOwnerHostKind,
  parseGroupMentions,
  sliceUtf16Safe,
  suggestGroupMemberAlias,
  type AddGroupMemberInput,
  type BotLoopGuardConfig,
  type CreateGroupRequest,
  type DispatchGroupCardRequest,
  type GroupChannel,
  type GroupChannelAction,
  type GroupMember,
  type GroupMemberState,
  type GroupMessage,
  type GroupRoom,
  type HarnessAdapter,
  type NativeHarnessSessionSummary,
  type PersistedAttachmentFile,
  type PersistedAttachmentImage,
  type PostGroupMessageRequest,
  type RenameGroupMemberRequest,
  type SendTurnAttachmentFile,
  type SessionRecord,
} from "@plexus/protocol";
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS } from "../../bus/message-broker.js";
import type { PlexusDaemon } from "../../daemon/server.js";
import {
  applyHostDescriptorVisibilityProjection,
  discoverNativeHarnessSessionsDetailed,
  type SessionVisibilityContext,
} from "../../runtime/native-session-discovery.js";
import {
  cleanupManagedAttachments,
  prepareMultimodalTurnSkills,
  resolveStagedAttachmentPath,
  stageManagedAttachments,
} from "../../runtime/turn-enrichment.js";
import type { KanbanService } from "../kanban/kanban-service.js";
import { BotLoopGuard } from "./bot-loop-guard.js";

const GROUP_MULTIMODAL_META_KEY = "__plexusMultimodal";
const DEFAULT_GROUP_READ_BODY_LIMIT = 60_000;
const MAX_GROUP_READ_BODY_LIMIT = 120_000;

interface GroupDeliveryPayload {
  readonly requestedSkills: string[];
  readonly skillPromptPrefix: string;
  readonly runtimeImages: Array<{
    mimeType: string;
    base64Data: string;
    name?: string;
    size?: number;
  }>;
  readonly runtimeFiles: SendTurnAttachmentFile[];
}

export class GroupError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "GroupError";
    this.status = status;
    this.code = code;
  }
}

interface RawGroupRow {
  group_id: string;
  name: string;
  cwd: string;
  board_id: string;
  paused: number;
  next_seq: number;
  channels_json: string;
  loop_guard_json: string;
  cooldown_until: number | null;
  metadata_json: string;
  created_at: number;
  updated_at: number;
}

interface RawGroupMemberRow {
  group_id: string;
  alias: string;
  harness_id: string;
  native_session_id: string;
  member_instance_id: string | null;
  title: string | null;
  cwd: string | null;
  role: string | null;
  project_id: string | null;
  channels_json: string;
  state: GroupMemberState;
  last_read_seq: number;
  last_post_seq: number;
  joined_at: number;
  updated_at: number;
}

interface RawGroupMessageRow {
  group_id: string;
  seq: number;
  message_id: string;
  channel: string;
  from_kind: GroupMessage["fromKind"];
  from_id: string;
  from_alias: string;
  mentions_json: string;
  mention_all: number;
  channel_mentions_json: string;
  body: string;
  reply_to_seq: number | null;
  metadata_json: string | null;
  created_at: number;
}

interface GroupWaiter {
  groupId: string;
  alias?: string;
  memberInstanceId?: string;
  harnessId?: string;
  nativeSessionId?: string;
  channel?: string;
  mentionsOnly: boolean;
  sinceSeq: number;
  resolve: (messages: GroupMessage[]) => void;
  cleanup: () => void;
}

interface ActiveMemberTurn {
  groupId: string;
  memberInstanceId: string;
  alias: string;
  sessionId: string;
  harnessId: string;
  abortController: AbortController;
}

export interface GroupMessagePage {
  groupId: string;
  seq: number;
  messageId: string;
  channel: string;
  fromKind: GroupMessage["fromKind"];
  fromAlias: string;
  body: string;
  bodyOffset: number;
  bodyLimit: number;
  bodyTotalChars: number;
  bodyHasMore: boolean;
  nextBodyOffset: number | null;
  attachments: {
    images: PersistedAttachmentImage[];
    files: PersistedAttachmentFile[];
  };
  skills: string[];
  createdAt: number;
}

/**
 * Single authoritative collision-free mirror session ID for a Group member.
 * Strictly keyed on immutable `memberInstanceId` (invariant across renames and Unicode-safe).
 */
export function memberMirrorSessionId(groupId: string, memberInstanceId: string): string {
  return `grp_${groupId}_${memberInstanceId}`;
}

function canonicalGroupHarnessId(harnessId: string): string {
  return normalizeOwnerHostKind(harnessId) ?? harnessId.trim();
}

export type ResolvedGroupMember = GroupMember & {
  memberInstanceId: string;
  mirrorSessionId: string;
};

export type ResolvedGroupRoom = Omit<GroupRoom, "members"> & {
  members: ResolvedGroupMember[];
};

function decodeMemberRow(row: RawGroupMemberRow): ResolvedGroupMember {
  let channels: string[] = [GROUP_DEFAULT_CHANNEL];
  try {
    const parsed = JSON.parse(row.channels_json) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      channels = [...new Set([GROUP_DEFAULT_CHANNEL, ...parsed.map(String)])];
    }
  } catch {
    channels = [GROUP_DEFAULT_CHANNEL];
  }
  const memberInstanceId =
    row.member_instance_id && row.member_instance_id.trim().length > 0
      ? row.member_instance_id.trim()
      : `gm_legacy_${row.alias}`;
  return {
    alias: row.alias,
    memberInstanceId,
    mirrorSessionId: memberMirrorSessionId(row.group_id, memberInstanceId),
    harnessId: row.harness_id,
    nativeSessionId: row.native_session_id,
    ...(row.title ? { title: row.title } : {}),
    ...(row.cwd ? { cwd: row.cwd } : {}),
    ...(row.role ? { role: row.role } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    channels,
    state: row.state,
    lastReadSeq: Number(row.last_read_seq),
    lastPostSeq: Number(row.last_post_seq),
    joinedAt: Number(row.joined_at),
    updatedAt: Number(row.updated_at),
  };
}

function decodeMessageRow(row: RawGroupMessageRow): GroupMessage {
  const safeArr = (raw: string): string[] => {
    try {
      const p = JSON.parse(raw) as unknown;
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return [];
    }
  };
  let metadata: Record<string, unknown> | undefined;
  let skills: string[] | undefined;
  let images: PersistedAttachmentImage[] | undefined;
  let files: PersistedAttachmentFile[] | undefined;
  if (row.metadata_json) {
    try {
      const p = JSON.parse(row.metadata_json) as unknown;
      if (p && typeof p === "object" && !Array.isArray(p)) {
        const rawObj = { ...(p as Record<string, unknown>) };
        const mm = rawObj[GROUP_MULTIMODAL_META_KEY];
        if (mm && typeof mm === "object" && !Array.isArray(mm)) {
          const mmRec = mm as Record<string, unknown>;
          if (Array.isArray(mmRec.skills)) {
            const parsedSkills = mmRec.skills.filter(
              (s): s is string => typeof s === "string" && s.trim().length > 0,
            );
            if (parsedSkills.length > 0) skills = parsedSkills;
          }
          if (Array.isArray(mmRec.images)) {
            const parsedImages = mmRec.images
              .map((img) => PersistedAttachmentImageSchema.safeParse(img))
              .filter((r) => r.success)
              .map((r) => r.data);
            if (parsedImages.length > 0) images = parsedImages;
          }
          if (Array.isArray(mmRec.files)) {
            const parsedFiles = mmRec.files
              .map((f) => PersistedAttachmentFileSchema.safeParse(f))
              .filter((r) => r.success)
              .map((r) => r.data);
            if (parsedFiles.length > 0) files = parsedFiles;
          }
          delete rawObj[GROUP_MULTIMODAL_META_KEY];
        }
        if (Object.keys(rawObj).length > 0) {
          metadata = rawObj;
        }
      }
    } catch {
      metadata = undefined;
    }
  }
  return {
    id: row.message_id,
    groupId: row.group_id,
    seq: Number(row.seq),
    channel: row.channel || GROUP_DEFAULT_CHANNEL,
    fromKind: row.from_kind,
    fromId: row.from_id,
    fromAlias: row.from_alias,
    mentions: safeArr(row.mentions_json),
    mentionAll: row.mention_all === 1,
    channelMentions: safeArr(row.channel_mentions_json),
    body: row.body,
    ...(skills ? { skills } : {}),
    ...(images ? { images } : {}),
    ...(files ? { files } : {}),
    ...(row.reply_to_seq !== null ? { replyToSeq: Number(row.reply_to_seq) } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: Number(row.created_at),
  };
}

function formatGroupPromptEnvelope(opts: {
  group: GroupRoom;
  member: GroupMember;
  message: GroupMessage;
  recentHistory: readonly GroupMessage[];
  skillPromptPrefix?: string;
}): string {
  const rosterSummary = opts.group.members
    .filter((m) => m.state !== "removed")
    .map((m) => `@${m.alias} (${m.harnessId}${m.role ? `/${m.role}` : ""}, ${m.state})`)
    .join(", ");
  const historyLines = opts.recentHistory
    .filter((m) => m.seq < opts.message.seq)
    .slice(-8)
    .map((m) => {
      const attachTags: string[] = [];
      if (m.skills?.length) attachTags.push(m.skills.map((s) => `/${s}`).join(" "));
      if (m.images?.length) attachTags.push(`${m.images.length} 张图片`);
      if (m.files?.length) attachTags.push(`${m.files.length} 个文件`);
      const suffix = attachTags.length > 0 ? ` [${attachTags.join(" · ")}]` : "";
      return `#${m.seq} [${m.channel}] ${m.fromAlias}: ${m.body.slice(0, 600)}${suffix}`;
    });

  const attachmentLines: string[] = [];
  if (opts.message.skills && opts.message.skills.length > 0) {
    attachmentLines.push(`调用 Skill: ${opts.message.skills.map((s) => `/${s}`).join(", ")}`);
  }
  if (opts.message.images && opts.message.images.length > 0) {
    attachmentLines.push(
      `附带图片 (${opts.message.images.length}):`,
      ...opts.message.images.map(
        (img, i) =>
          `  - [${i + 1}] ${img.name ?? `image-${i + 1}`} (${img.mimeType}${img.path ? `, path: ${img.path}` : ""})`,
      ),
    );
  }
  if (opts.message.files && opts.message.files.length > 0) {
    attachmentLines.push(
      `附带文件 (${opts.message.files.length}):`,
      ...opts.message.files.map(
        (f, i) =>
          `  - [${i + 1}] ${f.name}${f.mimeType ? ` (${f.mimeType})` : ""}${f.path ? ` -> ${f.path}` : ""}`,
      ),
    );
  }

  const envelope = [
    `<plexus-group-message group_id="${opts.group.id}" group_name="${opts.group.name}" board_id="${opts.group.boardId}" channel="${opts.message.channel}" seq="${opts.message.seq}" from="${opts.message.fromAlias}" to="@${opts.member.alias}">`,
    `群成员: ${rosterSummary}`,
    `共享看板 ID: ${opts.group.boardId} (可用 plexus_kanban 读写卡片；可用 plexus_bridge 派发隔离子代理执行任务)`,
    ...(historyLines.length > 0 ? ["", "近期上下文:", ...historyLines] : []),
    "",
    `当前消息 (#${opts.message.seq} from ${opts.message.fromAlias}):`,
    ...(opts.message.body ? [opts.message.body] : ["（仅附件消息）"]),
    ...(attachmentLines.length > 0 ? ["", ...attachmentLines] : []),
    "",
    `说明: 你保留本 Agent Harness 的全部原生能力与权限。你可以直接回复（系统会自动同步到群聊），或调用 plexus_group(action: "post", groupId: "${opts.group.id}", channel: "${opts.message.channel}", fromKind: "member", fromAlias: "${opts.member.alias}", body: "...") 并在正文中 @成员 或 @全体 继续协同。`,
    `</plexus-group-message>`,
  ].join("\n");

  return opts.skillPromptPrefix ? `${opts.skillPromptPrefix}${envelope}` : envelope;
}

/**
 * Multi-runtime native-only group chat coordinator (`plexus-group`).
 *
 * Invariants:
 * - Every member MUST be a native Agent Harness session (`harnessId` + `nativeSessionId`),
 *   pinned to an immutable `memberInstanceId` and collision-free `mirrorSessionId = grp_${groupId}_${memberInstanceId}`.
 * - Plexus never creates hosted/managed sessions as group members (all Plexus-created sessions are subagents).
 * - Plexus never imposes permission or capability restrictions on native group members (`nativeUnrestricted: true`).
 * - Each group binds 1:1 to a shared `KanbanBoard` for collaborative task execution & subagent delegation.
 */
export class GroupService {
  readonly loopGuard = new BotLoopGuard();
  private readonly waiters = new Set<GroupWaiter>();
  /** Keyed strictly on immutable `${groupId}:${memberInstanceId}`. */
  private readonly activeTurns = new Map<string, ActiveMemberTurn>();
  /** Synchronously populated BEFORE any async `cancelSession()` in `removeMember`/`deleteGroup`. */
  private readonly removingMemberInstances = new Set<string>();
  private readonly removingMirrorSessionIds = new Set<string>();
  private readonly deletingGroups = new Set<string>();
  private readonly pendingDeliveries = new Set<Promise<void>>();
  private unsubscribeKanban?: () => void;
  private disposed = false;

  constructor(
    private readonly daemon: PlexusDaemon,
    private readonly kanban: KanbanService,
  ) {
    this.daemon.setGroupService(this);
    this.subscribeKanbanEvents();
  }

  private subscribeKanbanEvents(): void {
    this.unsubscribeKanban = this.daemon.bus.subscribe((env) => {
      if (this.disposed || !this.daemon.db.isOpen) return;
      if (!env.scope.startsWith("kanban:")) return;
      const boardId = env.scope.slice("kanban:".length);
      if (
        env.type !== "kanban.card_created" &&
        env.type !== "kanban.card_moved" &&
        env.type !== "kanban.lease_claimed" &&
        env.type !== "kanban.lease_released"
      ) {
        return;
      }

      const groups = this.daemon.db
        .prepare(`SELECT group_id FROM plexus_groups WHERE board_id = ?`)
        .all(boardId) as unknown as Array<{ group_id: string }>;
      if (groups.length === 0) return;

      const payload = env.payload ?? {};
      const card = (payload.card ?? {}) as { id?: string; title?: string; column?: string };
      let summary = "";
      if (env.type === "kanban.card_created") {
        summary = `看板新建卡片「${card.title ?? card.id ?? "未命名"}」(${card.column ?? "Ready"})`;
      } else if (env.type === "kanban.card_moved") {
        summary = `看板卡片「${card.title ?? String(payload.cardId ?? "")}」流转：${String(payload.from ?? "")} -> ${String(payload.to ?? card.column ?? "")}`;
      } else if (env.type === "kanban.lease_claimed") {
        const lease = (payload.lease ?? {}) as { workerSessionId?: string };
        summary = `看板卡片「${card.title ?? card.id ?? ""}」已被 ${lease.workerSessionId ?? "成员"} 认领执行`;
      } else if (env.type === "kanban.lease_released") {
        summary = `看板卡片「${card.title ?? card.id ?? ""}」已交接至 ${String(payload.targetColumn ?? card.column ?? "Review")}`;
      }
      if (!summary) return;

      for (const row of groups) {
        try {
          this.appendMessageInternal(row.group_id, {
            channel: GROUP_DEFAULT_CHANNEL,
            fromKind: "kanban",
            fromId: `kanban:${boardId}`,
            fromAlias: "看板",
            body: summary,
            metadata: {
              boardId,
              kanbanEventType: env.type,
              ...(card.id ? { cardId: card.id } : {}),
            },
          });
        } catch {
          // Ignore sync failure if group was concurrently deleted.
        }
      }
    });
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  /**
   * Authoritative live Group mirror gate checked synchronously at entry, after lane dequeue,
   * and after EVERY async boundary strictly before any `sessions.upsert`, transcript append,
   * `activeTurns.set`, `steerTurn`, or `sendTurn`.
   */
  isLiveGroupMirror(
    groupId: string,
    memberInstanceId: string,
    mirrorSessionId: string,
  ): ResolvedGroupMember | undefined {
    if (this.disposed || !this.daemon.db.isOpen) return undefined;
    if (
      this.deletingGroups.has(groupId) ||
      this.removingMemberInstances.has(`${groupId}:${memberInstanceId}`) ||
      this.removingMirrorSessionIds.has(mirrorSessionId)
    ) {
      return undefined;
    }
    const row = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_group_members
         WHERE group_id = ? AND member_instance_id = ? AND state != 'removed'
         LIMIT 1`,
      )
      .get(groupId, memberInstanceId) as RawGroupMemberRow | undefined;
    if (!row) return undefined;
    const mirror = this.daemon.sessions.get(mirrorSessionId);
    if (!mirror) return undefined;
    return decodeMemberRow(row);
  }

  /**
   * Resolves whether `sessionId` is currently managed by a live or removing Group member.
   * Used by `DELETE /api/sessions/:id`, `PATCH /api/sessions/:id`, `POST /api/sessions/:id/switch-model`,
   * raw `{ session }` upserts, and `ModelSwitchService.switchSessionModel()` to enforce HTTP `409 group_member_managed_session`.
   */
  isGroupMirrorManagedByLiveMember(sessionId: string): {
    managed: boolean;
    removing: boolean;
    groupId?: string;
    memberInstanceId?: string;
    member?: ResolvedGroupMember;
  } {
    if (this.removingMirrorSessionIds.has(sessionId)) {
      return { managed: true, removing: true };
    }
    if (!this.daemon.db.isOpen) return { managed: false, removing: false };
    const meta = this.daemon.sessions.getWithMetadata(sessionId);
    if (!meta || meta.mode !== "group") {
      return { managed: false, removing: false };
    }
    const groupId =
      (typeof meta.metadata.groupId === "string" && meta.metadata.groupId.trim()) ||
      meta.session.parentSessionId?.trim() ||
      (meta.scopeId.startsWith("group:") ? meta.scopeId.slice("group:".length).trim() : "");
    const memberInstanceId =
      typeof meta.metadata.memberInstanceId === "string"
        ? meta.metadata.memberInstanceId.trim()
        : "";
    if (groupId && this.deletingGroups.has(groupId)) {
      return { managed: true, removing: true, groupId, ...(memberInstanceId ? { memberInstanceId } : {}) };
    }
    if (groupId && memberInstanceId && this.removingMemberInstances.has(`${groupId}:${memberInstanceId}`)) {
      return { managed: true, removing: true, groupId, memberInstanceId };
    }
    let row: RawGroupMemberRow | undefined;
    if (groupId && memberInstanceId) {
      row = this.daemon.db
        .prepare(
          `SELECT * FROM plexus_group_members
           WHERE group_id = ? AND member_instance_id = ? AND state != 'removed'
           LIMIT 1`,
        )
        .get(groupId, memberInstanceId) as RawGroupMemberRow | undefined;
    } else if (groupId && meta.session.nativeSessionId) {
      row = this.daemon.db
        .prepare(
          `SELECT * FROM plexus_group_members
           WHERE group_id = ? AND harness_id = ? AND native_session_id = ? AND state != 'removed'
           LIMIT 1`,
        )
        .get(groupId, meta.session.harnessId, meta.session.nativeSessionId) as
        | RawGroupMemberRow
        | undefined;
    }
    if (!row) {
      return { managed: false, removing: false, ...(groupId ? { groupId } : {}) };
    }
    const member = decodeMemberRow(row);
    const removing =
      this.deletingGroups.has(groupId) ||
      this.removingMemberInstances.has(`${groupId}:${member.memberInstanceId}`);
    return {
      managed: true,
      removing,
      groupId,
      memberInstanceId: member.memberInstanceId,
      member,
    };
  }

  /**
   * True strictly when `sessionId` is a Group mirror whose owning member or group is currently
   * being removed or has already been removed — used by `server.ts` adapter pinning proxy to
   * block late handle pins from leaking after `removeMember()` / `deleteGroup()`.
   */
  isMirrorRemovedOrRemoving(sessionId: string): boolean {
    if (this.removingMirrorSessionIds.has(sessionId)) return true;
    if (!this.daemon.db.isOpen) return false;
    const meta = this.daemon.sessions.getWithMetadata(sessionId);
    if (!meta) {
      // A `grp_*` session whose DB mirror row no longer exists was removed/deleted.
      return sessionId.startsWith("grp_");
    }
    if (meta.mode !== "group") return false;
    const status = this.isGroupMirrorManagedByLiveMember(sessionId);
    return status.removing || !status.managed;
  }

  /**
   * Self-heals a missing read-only mirror row for a live member (e.g., pre-0.1.7 live member whose
   * mirror row was previously deleted), strictly refusing to resurrect removing/removed members.
   */
  ensureMemberMirrorSession(group: GroupRoom, member: ResolvedGroupMember): boolean {
    if (
      this.disposed ||
      !this.daemon.db.isOpen ||
      this.deletingGroups.has(group.id) ||
      this.removingMemberInstances.has(`${group.id}:${member.memberInstanceId}`) ||
      this.removingMirrorSessionIds.has(member.mirrorSessionId)
    ) {
      return false;
    }
    const activeRow = this.daemon.db
      .prepare(
        `SELECT 1 FROM plexus_group_members
         WHERE group_id = ? AND member_instance_id = ? AND state != 'removed'
         LIMIT 1`,
      )
      .get(group.id, member.memberInstanceId);
    if (!activeRow) return false;
    if (this.daemon.sessions.get(member.mirrorSessionId)) return true;
    const now = Date.now();
    this.daemon.sessions.upsert(
      {
        sessionId: member.mirrorSessionId,
        harnessId: member.harnessId,
        runtimeTier: "L1",
        modelTarget: { harnessId: member.harnessId, providerId: member.harnessId, modelId: "default" },
        nativeSessionId: member.nativeSessionId,
        ...(member.harnessId === "antigravity"
          ? { nativeDeepLink: `conversation://${member.nativeSessionId}` }
          : {}),
        cwd: member.cwd ?? group.cwd,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: group.id,
        role: member.role ? `${member.alias} (${member.role})` : member.alias,
        createdAt: member.joinedAt,
        updatedAt: now,
      },
      {
        mode: "group",
        scopeId: `group:${group.id}`,
        metadata: {
          groupId: group.id,
          groupAlias: member.alias,
          memberInstanceId: member.memberInstanceId,
          nativeUnrestricted: true,
          plexusOwnedNativeSession: false,
        },
      },
    );
    return true;
  }

  /**
   * SINGLE shared native mirror runtime acquisition helper consumed by BOTH GroupService Tier 3
   * delivery AND `session-routes.ts` direct `/api/sessions/:id/turn` on `mode === "group"` mirrors.
   *
   * Guarantees:
   * - NEVER calls Standalone `spawnSession()`, NEVER sets `plexusOwnedNativeSession: true`, and NEVER imposes permissionPolicy restrictions.
   * - Rejects adapters lacking `resumeSession` (or Kettu without direct Tier-3 resume) with HTTP `422 group_native_resume_unsupported` (zero side effects).
   * - Verifies `resumed.nativeSessionId` strictly matches `member.nativeSessionId` (`409 group_native_identity_mismatch`).
   * - Re-verifies `!signal?.aborted && isLiveGroupMirror(...)` across every async boundary, releasing late handles cleanly without touching user native files.
   */
  /**
   * Validates whether `candidateNativeSessionId` matches the immutable Group membership's
   * authoritative `nativeSessionId` for a `mode === "group"` mirror session.
   * Non-group sessions return `true`.
   */
  validateMirrorNativeSessionId(sessionId: string, candidateNativeSessionId: string): boolean {
    const meta = this.daemon.sessions.getWithMetadata(sessionId);
    if (!meta || meta.mode !== "group") return true;
    const candidate = candidateNativeSessionId.trim();
    if (!candidate) return false;
    const groupId =
      typeof meta.metadata.groupId === "string" && meta.metadata.groupId.trim()
        ? meta.metadata.groupId.trim()
        : meta.session.parentSessionId?.trim();
    const memberInstanceId =
      typeof meta.metadata.memberInstanceId === "string" && meta.metadata.memberInstanceId.trim()
        ? meta.metadata.memberInstanceId.trim()
        : undefined;
    if (!groupId || !memberInstanceId) return false;
    const liveGroup = this.getGroup(groupId);
    const liveMember = liveGroup?.members.find(
      (m) => m.memberInstanceId === memberInstanceId && m.state !== "removed",
    );
    if (!liveMember) return false;
    return liveMember.nativeSessionId === candidate;
  }

  async acquireLiveNativeMirrorRuntime(opts: {
    groupId: string;
    memberInstanceId: string;
    mirrorSessionId: string;
    adapter: HarnessAdapter;
    signal?: AbortSignal;
    forceFreshResume?: boolean;
  }): Promise<{
    group: ResolvedGroupRoom;
    member: ResolvedGroupMember;
    resumedFresh: boolean;
    resumedRecord?: SessionRecord;
  }> {
    const checkLive = (): { group: ResolvedGroupRoom; member: ResolvedGroupMember } => {
      if (opts.signal?.aborted) {
        throw new GroupError(409, `Group member turn aborted before acquisition`, "group_member_removed");
      }
      const liveMember = this.isLiveGroupMirror(
        opts.groupId,
        opts.memberInstanceId,
        opts.mirrorSessionId,
      );
      const liveGroup = liveMember ? this.getGroup(opts.groupId) : undefined;
      if (!liveMember || !liveGroup) {
        throw new GroupError(
          409,
          `Group member for mirror "${opts.mirrorSessionId}" was removed`,
          "group_member_removed",
        );
      }
      return { group: liveGroup, member: liveMember };
    };

    const initial = checkLive();
    const canonicalHarness = canonicalGroupHarnessId(initial.member.harnessId);
    if (canonicalHarness === "kettu" || !opts.adapter.runtime.resumeSession) {
      throw new GroupError(
        422,
        `Harness "${initial.member.harnessId}" does not support direct native session resume for Group member "${initial.member.alias}"`,
        "group_native_resume_unsupported",
      );
    }

    if (!opts.forceFreshResume) {
      const { liveStatus, auth: afterStatus } = await this.daemon.probeLiveRuntimeAfterRetirement(
        opts.mirrorSessionId,
        opts.adapter,
        () => checkLive(),
      );
      if (liveStatus && liveStatus.status !== "failed" && liveStatus.status !== "cancelled") {
        if (
          liveStatus.nativeSessionId !== undefined &&
          liveStatus.nativeSessionId !== afterStatus.member.nativeSessionId
        ) {
          if (opts.adapter.runtime.terminateSession) {
            await Promise.resolve(opts.adapter.runtime.terminateSession(opts.mirrorSessionId)).catch(() => {});
          } else {
            await opts.adapter.runtime.cancelSession(opts.mirrorSessionId).catch(() => {});
          }
          this.daemon.unpinSessionAdapter(opts.mirrorSessionId, opts.adapter);
          throw new GroupError(
            409,
            `Native session identity mismatch on live handle: expected "${afterStatus.member.nativeSessionId}", got "${liveStatus.nativeSessionId}"`,
            "group_native_identity_mismatch",
          );
        }
        // Synchronously claim a new acquisition epoch before reusing so stale cancelled cleanup cannot touch it.
        this.daemon.advanceSessionAcquireEpoch(opts.mirrorSessionId);
        return {
          group: afterStatus.group,
          member: afterStatus.member,
          resumedFresh: false,
        };
      }
    }

    const beforeResume = checkLive();
    const resumed = await opts.adapter.runtime.resumeSession({
      sessionId: opts.mirrorSessionId,
      nativeSessionId: beforeResume.member.nativeSessionId,
      cwd: beforeResume.member.cwd || beforeResume.group.cwd,
      parentSessionId: beforeResume.group.id,
      role: beforeResume.member.alias,
      nativeUnrestricted: true,
    });

    const releaseLateHandle = async () => {
      if (opts.adapter.runtime.terminateSession) {
        await Promise.resolve(opts.adapter.runtime.terminateSession(opts.mirrorSessionId)).catch(() => {});
      } else {
        await opts.adapter.runtime.cancelSession(opts.mirrorSessionId).catch(() => {});
      }
      this.daemon.unpinSessionAdapter(opts.mirrorSessionId, opts.adapter);
    };

    if (
      resumed.nativeSessionId !== undefined &&
      resumed.nativeSessionId !== beforeResume.member.nativeSessionId
    ) {
      await releaseLateHandle();
      throw new GroupError(
        409,
        `Native session identity mismatch on resume: expected "${beforeResume.member.nativeSessionId}", got "${resumed.nativeSessionId}"`,
        "group_native_identity_mismatch",
      );
    }

    let afterResume: { group: ResolvedGroupRoom; member: ResolvedGroupMember };
    try {
      afterResume = checkLive();
    } catch (err) {
      await releaseLateHandle();
      throw err;
    }

    const verifiedRecord: SessionRecord = {
      ...resumed,
      sessionId: opts.mirrorSessionId,
      nativeSessionId: afterResume.member.nativeSessionId,
      parentSessionId: afterResume.group.id,
      role: afterResume.member.role
        ? `${afterResume.member.alias} (${afterResume.member.role})`
        : afterResume.member.alias,
    };
    return {
      group: afterResume.group,
      member: afterResume.member,
      resumedFresh: true,
      resumedRecord: verifiedRecord,
    };
  }

  /**
   * Delegates Group native session discovery directly to the unified unbounded 9-host
   * `discoverNativeHarnessSessionsDetailed({ unbounded: true, includeKettu: true })` +
   * `HostBridgeRegistry.listAggregatedSessions` pipeline.
   */
  discoverNativeSessions(opts: {
    harnessId?: string;
    query?: string;
    limit?: number;
    userHomeDir?: string;
    visibility?: SessionVisibilityContext;
  } = {}): NativeHarnessSessionSummary[] {
    const detailed = discoverNativeHarnessSessionsDetailed({
      unbounded: true,
      includeKettu: true,
      harnessStateDir: this.daemon.paths.harnessStateDir,
      ...(opts.userHomeDir ? { userHomeDir: opts.userHomeDir } : {}),
      activeHostContexts: this.daemon.listHostContexts(),
    });
    const aggregated = this.daemon.bridges.listAggregatedSessions({
      ...(opts.harnessId ? { host: opts.harnessId } : {}),
      cwdScope: "all",
      nativeSessions: detailed.sessions,
      archivedNativeKeys: detailed.archivedKeys,
    });
    const projected = opts.visibility
      ? applyHostDescriptorVisibilityProjection(aggregated, opts.visibility)
      : aggregated;
    const query = opts.query?.trim().toLowerCase() ?? "";
    const filtered = projected
      .filter((desc) => isBindableNativeHostSession(desc))
      .filter((desc) => {
        if (!query) return true;
        return (
          (desc.title?.toLowerCase().includes(query) ?? false) ||
          desc.sessionId.toLowerCase().includes(query) ||
          (desc.cwd?.toLowerCase().includes(query) ?? false) ||
          (desc.projectName?.toLowerCase().includes(query) ?? false) ||
          desc.hostKind.toLowerCase().includes(query) ||
          (desc.model?.toLowerCase().includes(query) ?? false)
        );
      })
      .map((desc) => hostSessionToNativeSummary(desc));

    if (opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0) {
      return filtered.slice(0, Math.floor(opts.limit));
    }
    return filtered;
  }

  private decodeGroupRow(row: RawGroupRow): ResolvedGroupRoom {
    const memberRows = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_group_members WHERE group_id = ? AND state != 'removed' ORDER BY joined_at ASC, alias ASC`,
      )
      .all(row.group_id) as unknown as RawGroupMemberRow[];

    let channels: GroupChannel[] = [
      { name: GROUP_DEFAULT_CHANNEL, archived: false, createdAt: Number(row.created_at) },
    ];
    try {
      const parsed = JSON.parse(row.channels_json) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        channels = parsed as GroupChannel[];
      }
    } catch {
      // Keep default main channel.
    }
    if (!channels.some((c) => c.name === GROUP_DEFAULT_CHANNEL)) {
      channels.unshift({
        name: GROUP_DEFAULT_CHANNEL,
        archived: false,
        createdAt: Number(row.created_at),
      });
    }

    let loopGuard: BotLoopGuardConfig = defaultBotLoopGuardConfig();
    try {
      const parsed = JSON.parse(row.loop_guard_json) as unknown;
      loopGuard = BotLoopGuardConfigSchema.parse(parsed ?? {});
    } catch {
      loopGuard = defaultBotLoopGuardConfig();
    }

    const activeCooldown =
      this.loopGuard.getCooldownUntil(row.group_id) ??
      (row.cooldown_until && Number(row.cooldown_until) > Date.now()
        ? Number(row.cooldown_until)
        : undefined);

    return {
      id: row.group_id,
      name: row.name,
      cwd: row.cwd,
      boardId: row.board_id,
      paused: row.paused === 1,
      nextSeq: Number(row.next_seq),
      channels,
      members: memberRows.map(decodeMemberRow),
      loopGuard,
      ...(activeCooldown ? { cooldownUntil: activeCooldown } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  getGroup(groupId: string): ResolvedGroupRoom | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_groups WHERE group_id = ?`)
      .get(groupId) as RawGroupRow | undefined;
    return row ? this.decodeGroupRow(row) : undefined;
  }

  listGroups(): ResolvedGroupRoom[] {
    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_groups ORDER BY updated_at DESC`)
      .all() as unknown as RawGroupRow[];
    return rows.map((r) => this.decodeGroupRow(r));
  }

  createGroup(rawInput: CreateGroupRequest): GroupRoom {
    const input = CreateGroupRequestSchema.parse(rawInput);
    const groupId = `grp_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const resolvedCwd = resolve(input.cwd);
    const loopGuard = BotLoopGuardConfigSchema.parse({
      ...defaultBotLoopGuardConfig(),
      ...(input.loopGuard ?? {}),
    });

    let boardId = input.boardId?.trim();
    if (boardId) {
      if (!this.kanban.getBoard(boardId)) {
        throw new GroupError(404, `Linked Kanban board "${boardId}" not found`);
      }
    } else {
      const board = this.kanban.createBoard({
        name: `${input.name} 看板`,
        cwd: resolvedCwd,
        policy: { readOnlyCoordinator: false, requireReviewGateBeforeDone: false },
      });
      boardId = board.id;
    }

    const initialChannels: GroupChannel[] = [
      { name: GROUP_DEFAULT_CHANNEL, topic: "群聊主频道", archived: false, createdAt: now },
    ];

    this.daemon.db.transaction(() => {
      this.daemon.db.run(
        `INSERT INTO plexus_groups (
          group_id, name, cwd, board_id, paused, next_seq, channels_json, loop_guard_json,
          cooldown_until, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, NULL, '{}', ?, ?)`,
        groupId,
        input.name,
        resolvedCwd,
        boardId,
        JSON.stringify(initialChannels),
        JSON.stringify(loopGuard),
        now,
        now,
      );
    });

    for (const memberInput of input.members) {
      this.addMember(groupId, memberInput);
    }

    const created = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.created",
      payload: { group: created },
    });
    return created;
  }

  renameGroup(groupId: string, name: string): GroupRoom {
    const trimmed = name.trim();
    if (!trimmed) throw new GroupError(400, "Group name cannot be empty");
    const existing = this.getGroup(groupId);
    if (!existing) throw new GroupError(404, `Unknown group "${groupId}"`);
    this.daemon.db.run(
      `UPDATE plexus_groups SET name = ?, updated_at = ? WHERE group_id = ?`,
      trimmed,
      Date.now(),
      groupId,
    );
    const updated = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.updated",
      payload: { group: updated },
    });
    return updated;
  }

  async deleteGroup(groupId: string): Promise<boolean> {
    const existing = this.getGroup(groupId);
    if (!existing) return false;

    const mirrorSessions = this.daemon.sessions.list({ scopeId: `group:${groupId}` });
    const memberKeys = existing.members.map((m) => `${groupId}:${m.memberInstanceId}`);
    const mirrorIds = new Set<string>([
      ...existing.members.map((m) => m.mirrorSessionId),
      ...mirrorSessions.map((s) => s.sessionId),
    ]);

    // Synchronously seal ALL new direct `/turn`, `/wake`, Tier 3, steer, and preparation entries
    // AND acquire independent native writer teardown leases BEFORE any `await` or DB deletion.
    const memberTeardownLeases = existing.members.map((m) => ({
      mirrorSessionId: m.mirrorSessionId,
      harnessId: m.harnessId,
      lease: this.daemon.beginNativeWriterTeardownLeases("group-delete", m.mirrorSessionId, [
        { harnessId: m.harnessId, nativeSessionId: m.nativeSessionId },
      ]),
    }));
    const confirmedByMirror = new Map<string, boolean>();
    let deleted = false;
    this.deletingGroups.add(groupId);
    for (const key of memberKeys) this.removingMemberInstances.add(key);
    for (const sid of mirrorIds) {
      this.removingMirrorSessionIds.add(sid);
      this.daemon.invalidateSessionAcquisitions(sid);
      this.daemon.cancelSessionActivity(sid);
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.groupId === groupId) {
        waiter.cleanup();
        waiter.resolve([]);
      }
    }

    try {
      await this.pauseGroup(groupId);
      this.loopGuard.delete(groupId);

      deleted = this.daemon.db.transaction(() => {
        this.daemon.outbox.cancelByGroup(groupId);
        for (const sid of mirrorIds) {
          this.daemon.transcripts.deleteBySession(sid);
          this.daemon.sessions.delete(sid);
        }
        const { changes } = this.daemon.db.run(
          `DELETE FROM plexus_groups WHERE group_id = ?`,
          groupId,
        );
        return Number(changes) > 0;
      });
      if (!deleted) return false;

      // Retire all group mirror runtimes after DB delete commits while teardown leases hold native locks.
      const mirrorTargets = new Map<string, { sessionId: string; harnessId: string }>();
      for (const m of existing.members) {
        mirrorTargets.set(m.mirrorSessionId, { sessionId: m.mirrorSessionId, harnessId: m.harnessId });
      }
      for (const s of mirrorSessions) {
        if (!mirrorTargets.has(s.sessionId)) {
          mirrorTargets.set(s.sessionId, { sessionId: s.sessionId, harnessId: s.harnessId });
        }
      }
      const deletedMirrorIds: string[] = [];
      for (const mirror of mirrorTargets.values()) {
        const retired = await this.daemon
          .retireSessionRuntimeForDeletion(mirror.sessionId, mirror.harnessId)
          .catch(() => ({ confirmedExited: false }));
        confirmedByMirror.set(mirror.sessionId, retired.confirmedExited);
        deletedMirrorIds.push(mirror.sessionId);
      }

      for (const sid of deletedMirrorIds) {
        this.daemon.bus.publish({
          scope: `group:${groupId}`,
          type: "session.deleted",
          senderId: sid,
          payload: { sessionId: sid },
        });
      }
      cleanupManagedAttachments(this.daemon.paths.groupAttachmentsDir, groupId);

      // Cascade-delete the group's dedicated 1:1 Kanban board when no other remaining group references it.
      let deletedBoardId: string | undefined;
      if (existing.boardId) {
        const otherRef = this.daemon.db
          .prepare(`SELECT COUNT(*) AS cnt FROM plexus_groups WHERE board_id = ?`)
          .get(existing.boardId) as { cnt: number } | undefined;
        if ((otherRef?.cnt ?? 0) === 0 && this.kanban.deleteBoard(existing.boardId)) {
          deletedBoardId = existing.boardId;
        }
      }

      this.daemon.bus.publish({
        scope: "global",
        type: "group.deleted",
        payload: { groupId, ...(deletedBoardId ? { deletedBoardId } : {}) },
      });
      return true;
    } finally {
      for (const entry of memberTeardownLeases) {
        entry.lease.releaseIfSafe({
          ownershipRemoved: deleted,
          confirmedExited: confirmedByMirror.get(entry.mirrorSessionId) ?? false,
        });
      }
      this.deletingGroups.delete(groupId);
      for (const key of memberKeys) this.removingMemberInstances.delete(key);
      for (const sid of mirrorIds) this.removingMirrorSessionIds.delete(sid);
    }
  }

  /**
   * Adds an existing native Agent Harness session to the group.
   * Strictly rejects non-native or empty session references; never creates a managed session.
   * Atomically writes member row, immutable collision-free mirror row, and `member_joined` system message in ONE SQLite tx.
   */
  addMember(groupId: string, rawInput: AddGroupMemberInput): { group: GroupRoom; member: GroupMember } {
    const input = AddGroupMemberInputSchema.parse(rawInput);
    if (this.deletingGroups.has(groupId)) {
      throw new GroupError(409, `Group "${groupId}" is being deleted`, "group_deleting");
    }
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);

    const canonicalHarness = canonicalGroupHarnessId(input.harnessId);
    const duplicateNative = group.members.find(
      (m) =>
        canonicalGroupHarnessId(m.harnessId).toLowerCase() === canonicalHarness.toLowerCase() &&
        m.nativeSessionId === input.nativeSessionId,
    );
    if (duplicateNative) {
      this.ensureMemberMirrorSession(group, duplicateNative);
      return { group, member: duplicateNative };
    }

    // Enforce unified normalized single-writer lock across Group members, active non-detached
    // Bridge tasks, and active Standalone sessions.
    try {
      this.daemon.bridge.assertNativeSessionWriterLockFree(
        canonicalHarness,
        input.nativeSessionId,
      );
    } catch (err) {
      throw new GroupError(
        409,
        err instanceof Error ? err.message : String(err),
        "native_session_already_bound",
      );
    }

    const alias =
      input.alias?.trim() ||
      suggestGroupMemberAlias(
        canonicalHarness,
        group.members.map((m) => m.alias),
      );
    if (group.members.some((m) => m.alias.toLowerCase() === alias.toLowerCase())) {
      throw new GroupError(409, `Group member alias "@${alias}" is already in use`);
    }

    const channels = [...new Set([GROUP_DEFAULT_CHANNEL, ...(input.channels ?? [])])];
    const now = Date.now();
    const headSeq = Math.max(0, group.nextSeq - 1);
    const memberInstanceId = `gm_${randomUUID().slice(0, 12)}`;
    const mirrorId = memberMirrorSessionId(groupId, memberInstanceId);

    this.daemon.db.transaction(() => {
      this.daemon.db.run(
        `INSERT INTO plexus_group_members (
          group_id, alias, harness_id, native_session_id, member_instance_id, title, cwd, role, project_id,
          channels_json, state, last_read_seq, last_post_seq, joined_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, 0, ?, ?)
        ON CONFLICT(group_id, alias) DO UPDATE SET
          harness_id = excluded.harness_id,
          native_session_id = excluded.native_session_id,
          member_instance_id = excluded.member_instance_id,
          title = excluded.title,
          cwd = excluded.cwd,
          role = excluded.role,
          project_id = excluded.project_id,
          channels_json = excluded.channels_json,
          state = 'waiting',
          updated_at = excluded.updated_at`,
        groupId,
        alias,
        canonicalHarness,
        input.nativeSessionId,
        memberInstanceId,
        input.title ?? null,
        input.cwd ?? group.cwd,
        input.role ?? null,
        input.projectId ?? null,
        JSON.stringify(channels),
        headSeq,
        now,
        now,
      );
      this.daemon.db.run(
        `UPDATE plexus_groups SET updated_at = ? WHERE group_id = ?`,
        now,
        groupId,
      );

      // Register a read-only inspection mirror keyed on immutable `memberInstanceId`
      // with `plexusOwnedNativeSession: false` so Plexus NEVER deletes or isolates user native files.
      this.daemon.sessions.upsert(
        {
          sessionId: mirrorId,
          harnessId: canonicalHarness,
          runtimeTier: "L1",
          modelTarget: { harnessId: canonicalHarness, providerId: canonicalHarness, modelId: "default" },
          nativeSessionId: input.nativeSessionId,
          ...(canonicalHarness === "antigravity"
            ? { nativeDeepLink: `conversation://${input.nativeSessionId}` }
            : {}),
          cwd: input.cwd ?? group.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: groupId,
          role: input.role ? `${alias} (${input.role})` : alias,
          createdAt: now,
          updatedAt: now,
        },
        {
          mode: "group",
          scopeId: `group:${groupId}`,
          metadata: {
            groupId,
            groupAlias: alias,
            memberInstanceId,
            nativeUnrestricted: true,
            plexusOwnedNativeSession: false,
          },
        },
      );

      this.appendMessageInternal(groupId, {
        channel: GROUP_DEFAULT_CHANNEL,
        fromKind: "system",
        fromId: "system",
        fromAlias: "系统",
        body: `原生成员 @${alias}（${canonicalHarness} · ${input.title ?? input.nativeSessionId.slice(0, 8)}）已加入群聊。`,
        metadata: {
          event: "member_joined",
          alias,
          harnessId: canonicalHarness,
          nativeSessionId: input.nativeSessionId,
          memberInstanceId,
        },
      });
    });

    const updatedGroup = this.getGroup(groupId)!;
    const member = updatedGroup.members.find((m) => m.memberInstanceId === memberInstanceId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.member_joined",
      payload: { groupId, member, group: updatedGroup },
    });
    return { group: updatedGroup, member };
  }

  renameMember(
    groupId: string,
    oldAlias: string,
    rawInput: RenameGroupMemberRequest,
  ): { group: GroupRoom; member: GroupMember } {
    const input = RenameGroupMemberRequestSchema.parse(rawInput);
    if (this.deletingGroups.has(groupId)) {
      throw new GroupError(409, `Group "${groupId}" is being deleted`, "group_deleting");
    }
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    const member = group.members.find((m) => m.alias.toLowerCase() === oldAlias.toLowerCase());
    if (!member) throw new GroupError(404, `Member "@${oldAlias}" not found in group "${groupId}"`);
    if (this.removingMemberInstances.has(`${groupId}:${member.memberInstanceId}`)) {
      throw new GroupError(409, `Member "@${member.alias}" is currently being removed`, "group_member_removed");
    }

    const nextAlias = input.alias.trim();
    const collision = group.members.find(
      (m) =>
        m.memberInstanceId !== member.memberInstanceId &&
        m.alias.toLowerCase() === nextAlias.toLowerCase(),
    );
    if (collision) {
      throw new GroupError(409, `Group member alias "@${nextAlias}" is already in use`);
    }

    const nextRole =
      input.role === undefined ? member.role : input.role === null || !input.role.trim() ? undefined : input.role.trim();
    const aliasChanged = nextAlias !== member.alias;
    const roleChanged = (nextRole ?? undefined) !== (member.role ?? undefined);
    if (!aliasChanged && !roleChanged) {
      return { group, member };
    }

    const now = Date.now();
    // `mirrorSessionId` is strictly invariant across renames!
    const mirrorId = member.mirrorSessionId;
    const canonicalHarness = canonicalGroupHarnessId(member.harnessId);
    const existingMirror = this.daemon.sessions.getWithMetadata(mirrorId);

    this.daemon.db.transaction(() => {
      const upd = this.daemon.db.run(
        `UPDATE plexus_group_members
         SET alias = ?, role = ?, updated_at = ?
         WHERE group_id = ? AND member_instance_id = ? AND state != 'removed'`,
        nextAlias,
        nextRole ?? null,
        now,
        groupId,
        member.memberInstanceId,
      );
      if (Number(upd.changes) !== 1) {
        throw new GroupError(409, `Member "@${member.alias}" was concurrently removed`, "group_member_removed");
      }
      this.daemon.db.run(
        `UPDATE plexus_groups SET updated_at = ? WHERE group_id = ?`,
        now,
        groupId,
      );

      this.daemon.sessions.upsert(
        {
          sessionId: mirrorId,
          harnessId: member.harnessId,
          runtimeTier: existingMirror?.session.runtimeTier ?? "L1",
          modelTarget: existingMirror?.session.modelTarget ?? {
            harnessId: member.harnessId,
            providerId: member.harnessId,
            modelId: "default",
          },
          nativeSessionId: member.nativeSessionId,
          ...(canonicalHarness === "antigravity"
            ? { nativeDeepLink: `conversation://${member.nativeSessionId}` }
            : {}),
          cwd: member.cwd ?? group.cwd,
          workspaceMode: "inherit",
          status: existingMirror?.session.status ?? "idle",
          parentSessionId: groupId,
          role: nextRole ? `${nextAlias} (${nextRole})` : nextAlias,
          createdAt: existingMirror?.session.createdAt ?? member.joinedAt,
          updatedAt: now,
        },
        {
          mode: "group",
          scopeId: `group:${groupId}`,
          metadata: {
            ...(existingMirror?.metadata ?? {}),
            groupId,
            groupAlias: nextAlias,
            memberInstanceId: member.memberInstanceId,
            nativeUnrestricted: true,
            plexusOwnedNativeSession: false,
          },
        },
      );

      if (aliasChanged) {
        this.daemon.outbox.updateGroupMemberAlias(
          groupId,
          canonicalHarness,
          member.nativeSessionId,
          member.memberInstanceId,
          nextAlias,
        );
        this.appendMessageInternal(groupId, {
          channel: GROUP_DEFAULT_CHANNEL,
          fromKind: "system",
          fromId: "system",
          fromAlias: "系统",
          body: `成员 @${member.alias} 已更名为 @${nextAlias}。`,
          metadata: {
            event: "member_renamed",
            oldAlias: member.alias,
            alias: nextAlias,
            harnessId: canonicalHarness,
            nativeSessionId: member.nativeSessionId,
            memberInstanceId: member.memberInstanceId,
          },
        });
      }
    });

    if (aliasChanged) {
      const turnKey = `${groupId}:${member.memberInstanceId}`;
      const active = this.activeTurns.get(turnKey);
      if (active) {
        active.alias = nextAlias;
      }
      for (const waiter of this.waiters) {
        if (
          waiter.groupId === groupId &&
          (waiter.memberInstanceId
            ? waiter.memberInstanceId === member.memberInstanceId
            : waiter.alias?.toLowerCase() === member.alias.toLowerCase())
        ) {
          waiter.alias = nextAlias;
        }
      }
    }

    const updatedGroup = this.getGroup(groupId)!;
    const updatedMember = updatedGroup.members.find(
      (m) => m.memberInstanceId === member.memberInstanceId,
    )!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.member_renamed",
      payload: {
        groupId,
        oldAlias: member.alias,
        alias: updatedMember.alias,
        memberInstanceId: member.memberInstanceId,
        oldMirrorSessionId: mirrorId,
        mirrorSessionId: mirrorId,
        member: updatedMember,
        group: updatedGroup,
      },
    });
    return { group: updatedGroup, member: updatedMember };
  }

  async removeMember(groupId: string, alias: string): Promise<GroupRoom> {
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    const member = group.members.find((m) => m.alias.toLowerCase() === alias.toLowerCase());
    if (!member) throw new GroupError(404, `Member "@${alias}" not found in group "${groupId}"`);

    const memberKey = `${groupId}:${member.memberInstanceId}`;
    const mirrorId = member.mirrorSessionId;
    const canonicalHarness = canonicalGroupHarnessId(member.harnessId);
    const expectedAdapter = this.daemon.getAdapterForSession(mirrorId, member.harnessId);

    // Synchronously seal ALL new direct `/turn`, `/wake`, Tier 3, hot steer, lane dequeue, and preparation entries BEFORE any `await`!
    this.removingMemberInstances.add(memberKey);
    this.removingMirrorSessionIds.add(mirrorId);
    this.daemon.invalidateSessionAcquisitions(mirrorId);

    const active = this.activeTurns.get(memberKey);
    if (active) {
      active.abortController.abort("member_removed");
      this.activeTurns.delete(memberKey);
    }
    // Deadlock-free cancellation of any direct `/turn` or `/wake` preparation or execution on `mirrorId`.
    this.daemon.cancelSessionActivity(mirrorId);

    for (const waiter of [...this.waiters]) {
      if (
        waiter.groupId === groupId &&
        (waiter.memberInstanceId
          ? waiter.memberInstanceId === member.memberInstanceId
          : waiter.alias?.toLowerCase() === member.alias.toLowerCase())
      ) {
        waiter.cleanup();
        waiter.resolve([]);
      }
    }

    // Synchronously acquire independent native writer teardown lease before removing persisted membership.
    const teardownLeases = this.daemon.beginNativeWriterTeardownLeases("group-remove", mirrorId, [
      { harnessId: member.harnessId, nativeSessionId: member.nativeSessionId },
    ]);
    let deletedByCas = false;
    let removeConfirmedExited = false;
    try {
      let cancelFailedOrTimedOut = false;
      if (expectedAdapter) {
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            expectedAdapter.runtime
              .cancelSession(mirrorId)
              .then(() => "ok" as const)
              .catch(() => "failed" as const),
            new Promise<"timeout">((resolveTimeout) => {
              timeoutHandle = setTimeout(() => resolveTimeout("timeout"), 1_500);
            }),
          ]);
          if (outcome !== "ok") {
            cancelFailedOrTimedOut = true;
          }
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }
      }

      const now = Date.now();
      deletedByCas = this.daemon.db.transaction(() => {
        const res = this.daemon.db.run(
          `DELETE FROM plexus_group_members
           WHERE group_id = ? AND member_instance_id = ? AND harness_id = ? AND native_session_id = ? AND alias = ?`,
          groupId,
          member.memberInstanceId,
          member.harnessId,
          member.nativeSessionId,
          member.alias,
        );
        if (Number(res.changes) !== 1) {
          const stillSame = this.daemon.db
            .prepare(
              `SELECT alias FROM plexus_group_members WHERE group_id = ? AND member_instance_id = ? AND state != 'removed' LIMIT 1`,
            )
            .get(groupId, member.memberInstanceId) as { alias?: string } | undefined;
          if (stillSame) {
            throw new GroupError(
              409,
              `Member "@${member.alias}" was concurrently renamed to "@${stillSame.alias}" during removal`,
              "member_renamed_in_flight",
            );
          }
          return false;
        }
        // Remove only Plexus's read-only mirror rows; native session files are never touched.
        this.daemon.db.run(`DELETE FROM plexus_sessions WHERE session_id = ?`, mirrorId);
        this.daemon.transcripts.deleteBySession(mirrorId);
        this.daemon.outbox.cancelByGroupMember(
          groupId,
          canonicalHarness,
          member.nativeSessionId,
          member.memberInstanceId,
        );
        this.daemon.db.run(
          `UPDATE plexus_groups SET updated_at = ? WHERE group_id = ?`,
          now,
          groupId,
        );
        this.appendMessageInternal(groupId, {
          channel: GROUP_DEFAULT_CHANNEL,
          fromKind: "system",
          fromId: "system",
          fromAlias: "系统",
          body: `成员 @${member.alias} 已移出群聊（原生会话本体不受影响）。`,
          metadata: {
            event: "member_removed",
            alias: member.alias,
            harnessId: canonicalHarness,
            nativeSessionId: member.nativeSessionId,
            memberInstanceId: member.memberInstanceId,
          },
        });
        return true;
      });

      if (deletedByCas) {
        const retired = await this.daemon
          .retireSessionRuntimeForDeletion(mirrorId, member.harnessId, {
            skipCancel: Boolean(expectedAdapter),
            priorCancelFailed: cancelFailedOrTimedOut,
            ...(expectedAdapter ? { priorCancelAdapter: expectedAdapter } : {}),
          })
          .catch(() => ({ confirmedExited: false }));
        removeConfirmedExited = retired.confirmedExited;
      }
      // Re-read authoritative Group snapshot AFTER waiting for runtime retirement so members
      // added during A's termination are preserved in both the event and HTTP response.
      const updated = this.getGroup(groupId);
      if (deletedByCas) {
        this.daemon.bus.publish({
          scope: `group:${groupId}`,
          type: "session.deleted",
          senderId: mirrorId,
          payload: { sessionId: mirrorId },
        });
        this.daemon.bus.publish({
          scope: `group:${groupId}`,
          type: "group.member_removed",
          payload: {
            groupId,
            alias: member.alias,
            memberInstanceId: member.memberInstanceId,
            mirrorSessionId: mirrorId,
            ...(updated ? { group: updated } : {}),
          },
        });
      }
      if (!updated) {
        throw new GroupError(404, `Group "${groupId}" no longer exists`);
      }
      return updated;
    } finally {
      teardownLeases.releaseIfSafe({
        ownershipRemoved: deletedByCas,
        confirmedExited: removeConfirmedExited,
      });
      this.removingMemberInstances.delete(memberKey);
      this.removingMirrorSessionIds.delete(mirrorId);
    }
  }

  manageChannel(groupId: string, rawAction: GroupChannelAction): GroupRoom {
    const action = GroupChannelActionSchema.parse(rawAction);
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    const now = Date.now();

    if (action.op === "create") {
      if (group.channels.some((c) => c.name.toLowerCase() === action.channel.toLowerCase())) {
        throw new GroupError(409, `Channel "#${action.channel}" already exists`);
      }
      const nextChannels: GroupChannel[] = [
        ...group.channels,
        {
          name: action.channel,
          ...(action.topic ? { topic: action.topic } : {}),
          archived: false,
          createdAt: now,
        },
      ];
      this.daemon.db.run(
        `UPDATE plexus_groups SET channels_json = ?, updated_at = ? WHERE group_id = ?`,
        JSON.stringify(nextChannels),
        now,
        groupId,
      );
    } else if (action.op === "archive") {
      if (action.channel.toLowerCase() === GROUP_DEFAULT_CHANNEL) {
        throw new GroupError(400, `Cannot archive default channel "#${GROUP_DEFAULT_CHANNEL}"`);
      }
      const nextChannels = group.channels.map((c) =>
        c.name.toLowerCase() === action.channel.toLowerCase() ? { ...c, archived: true } : c,
      );
      this.daemon.db.run(
        `UPDATE plexus_groups SET channels_json = ?, updated_at = ? WHERE group_id = ?`,
        JSON.stringify(nextChannels),
        now,
        groupId,
      );
    } else if (action.op === "subscribe" || action.op === "unsubscribe") {
      if (!action.alias) {
        throw new GroupError(400, `alias is required for channel "${action.op}"`);
      }
      const member = group.members.find((m) => m.alias.toLowerCase() === action.alias!.toLowerCase());
      if (!member) {
        throw new GroupError(404, `Member "@${action.alias}" not found in group "${groupId}"`);
      }
      if (action.op === "unsubscribe" && action.channel.toLowerCase() === GROUP_DEFAULT_CHANNEL) {
        throw new GroupError(400, `Members always remain subscribed to "#${GROUP_DEFAULT_CHANNEL}"`);
      }
      const nextMemberChannels =
        action.op === "subscribe"
          ? [...new Set([...member.channels, action.channel])]
          : member.channels.filter((c) => c.toLowerCase() !== action.channel.toLowerCase());
      this.daemon.db.run(
        `UPDATE plexus_group_members SET channels_json = ?, updated_at = ? WHERE group_id = ? AND member_instance_id = ?`,
        JSON.stringify(nextMemberChannels),
        now,
        groupId,
        member.memberInstanceId,
      );
    }

    const updated = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.updated",
      payload: { group: updated },
    });
    return updated;
  }

  updateLoopGuard(groupId: string, patch: Partial<BotLoopGuardConfig>): GroupRoom {
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    const nextConfig = BotLoopGuardConfigSchema.parse({ ...group.loopGuard, ...patch });
    this.daemon.db.run(
      `UPDATE plexus_groups SET loop_guard_json = ?, updated_at = ? WHERE group_id = ?`,
      JSON.stringify(nextConfig),
      Date.now(),
      groupId,
    );
    const updated = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.updated",
      payload: { group: updated },
    });
    return updated;
  }

  resetLoopGuard(groupId: string): GroupRoom {
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    this.loopGuard.reset(groupId);
    this.daemon.db.run(
      `UPDATE plexus_groups SET cooldown_until = NULL, updated_at = ? WHERE group_id = ?`,
      Date.now(),
      groupId,
    );
    const updated = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.updated",
      payload: { group: updated },
    });
    return updated;
  }

  async pauseGroup(groupId: string): Promise<GroupRoom> {
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);

    for (const [key, turn] of [...this.activeTurns.entries()]) {
      if (turn.groupId !== groupId) continue;
      turn.abortController.abort("group_paused");
      this.activeTurns.delete(key);
      const adapter = this.daemon.getAdapterForSession(turn.sessionId, turn.harnessId);
      if (adapter) {
        await adapter.runtime.cancelSession(turn.sessionId).catch(() => {});
      }
    }

    const now = Date.now();
    this.daemon.db.transaction(() => {
      this.daemon.db.run(
        `UPDATE plexus_groups SET paused = 1, updated_at = ? WHERE group_id = ?`,
        now,
        groupId,
      );
      this.daemon.db.run(
        `UPDATE plexus_group_members SET state = 'paused', updated_at = ? WHERE group_id = ? AND state != 'removed'`,
        now,
        groupId,
      );
    });

    const updated = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.updated",
      payload: { group: updated },
    });
    return updated;
  }

  resumeGroup(groupId: string): GroupRoom {
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    const now = Date.now();
    this.loopGuard.reset(groupId);
    this.daemon.db.transaction(() => {
      this.daemon.db.run(
        `UPDATE plexus_groups SET paused = 0, cooldown_until = NULL, updated_at = ? WHERE group_id = ?`,
        now,
        groupId,
      );
      this.daemon.db.run(
        `UPDATE plexus_group_members SET state = 'waiting', updated_at = ? WHERE group_id = ? AND state = 'paused'`,
        now,
        groupId,
      );
    });
    const updated = this.getGroup(groupId)!;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.updated",
      payload: { group: updated },
    });
    return updated;
  }

  listMessages(
    groupId: string,
    opts: { afterSeq?: number; channel?: string; limit?: number } = {},
  ): GroupMessage[] {
    const clauses: string[] = ["group_id = ?"];
    const params: SQLInputValue[] = [groupId];
    if (opts.afterSeq !== undefined && opts.afterSeq > 0) {
      clauses.push("seq > ?");
      params.push(opts.afterSeq);
    }
    if (opts.channel && opts.channel !== "*") {
      clauses.push("channel = ?");
      params.push(opts.channel);
    }
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    params.push(limit);

    const rows = this.daemon.db
      .prepare(
        `SELECT * FROM plexus_group_messages WHERE ${clauses.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
      )
      .all(...params) as unknown as RawGroupMessageRow[];
    return rows.map(decodeMessageRow);
  }

  /**
   * Character-offset paginated reader for arbitrarily large Group messages (e.g. 200k-char CJK
   * messages surviving 512 KiB MCP frame limits cleanly without emergency shedding).
   */
  readMessagePaginated(
    groupId: string,
    opts: { seq: number; bodyOffset?: number; bodyLimit?: number },
  ): GroupMessagePage | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_group_messages WHERE group_id = ? AND seq = ? LIMIT 1`)
      .get(groupId, Math.floor(opts.seq)) as RawGroupMessageRow | undefined;
    if (!row) return undefined;
    const decoded = decodeMessageRow(row);
    const full = decoded.body;
    const totalChars = full.length;
    const safeOffset = Math.max(0, Math.min(totalChars, Math.floor(opts.bodyOffset ?? 0)));
    const safeLimit = Math.max(
      1,
      Math.min(MAX_GROUP_READ_BODY_LIMIT, Math.floor(opts.bodyLimit ?? DEFAULT_GROUP_READ_BODY_LIMIT)),
    );
    const remaining = full.slice(safeOffset);
    const slice = sliceUtf16Safe(remaining, safeLimit);
    const nextOffset = safeOffset + slice.length;
    const hasMore = nextOffset < totalChars;
    return {
      groupId: decoded.groupId,
      seq: decoded.seq,
      messageId: decoded.id,
      channel: decoded.channel,
      fromKind: decoded.fromKind,
      fromAlias: decoded.fromAlias,
      body: slice,
      bodyOffset: safeOffset,
      bodyLimit: safeLimit,
      bodyTotalChars: totalChars,
      bodyHasMore: hasMore,
      nextBodyOffset: hasMore ? nextOffset : null,
      attachments: {
        images: decoded.images ?? [],
        files: decoded.files ?? [],
      },
      skills: decoded.skills ?? [],
      createdAt: decoded.createdAt,
    };
  }

  private setMemberStateByInstance(
    groupId: string,
    memberInstanceId: string,
    fallbackAlias: string,
    state: GroupMemberState,
  ): void {
    if (!this.daemon.db.isOpen) return;
    if (
      this.deletingGroups.has(groupId) ||
      this.removingMemberInstances.has(`${groupId}:${memberInstanceId}`)
    ) {
      return;
    }
    const now = Date.now();
    const res = this.daemon.db.run(
      `UPDATE plexus_group_members SET state = ?, updated_at = ?
       WHERE group_id = ? AND member_instance_id = ? AND state != 'removed'`,
      state,
      now,
      groupId,
      memberInstanceId,
    );
    if (Number(res.changes) === 0) return;
    const liveRow = this.daemon.db
      .prepare(`SELECT alias FROM plexus_group_members WHERE group_id = ? AND member_instance_id = ? LIMIT 1`)
      .get(groupId, memberInstanceId) as { alias?: string } | undefined;
    const alias = liveRow?.alias ?? fallbackAlias;
    this.daemon.bus.publish({
      scope: `group:${groupId}`,
      type: "group.member_state",
      senderId: alias,
      payload: { groupId, alias, memberInstanceId, state, updatedAt: now },
    });
  }

  private appendMessageInternal(
    groupId: string,
    input: {
      messageId?: string;
      channel: string;
      fromKind: GroupMessage["fromKind"];
      fromId: string;
      fromAlias: string;
      fromMemberInstanceId?: string;
      body: string;
      skills?: string[];
      images?: PersistedAttachmentImage[];
      files?: PersistedAttachmentFile[];
      replyToSeq?: number;
      metadata?: Record<string, unknown>;
    },
  ): { message: GroupMessage; targetAliases: string[]; group: ResolvedGroupRoom } {
    return this.daemon.db.transaction(() => {
      const group = this.getGroup(groupId);
      if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);

      const channelObj = group.channels.find(
        (c) => c.name.toLowerCase() === input.channel.toLowerCase(),
      );
      if (!channelObj) {
        throw new GroupError(404, `Channel "#${input.channel}" not found in group "${groupId}"`);
      }
      if (channelObj.archived && input.fromKind !== "system") {
        throw new GroupError(409, `Channel "#${channelObj.name}" is archived`);
      }

      const parsed =
        input.fromKind === "user" || input.fromKind === "member"
          ? parseGroupMentions(input.body, group.members, group.channels, {
              excludeAlias: input.fromKind === "member" ? input.fromAlias : undefined,
            })
          : { targetAliases: [], rawMentions: [], mentionAll: false, channelMentions: [] };

      const seq = group.nextSeq;
      const id = input.messageId ?? `gmsg_${randomUUID()}`;
      const now = Date.now();

      const hasSkills = Boolean(input.skills && input.skills.length > 0);
      const hasImages = Boolean(input.images && input.images.length > 0);
      const hasFiles = Boolean(input.files && input.files.length > 0);
      const storedMetaObj: Record<string, unknown> | undefined =
        input.metadata || hasSkills || hasImages || hasFiles
          ? {
              ...(input.metadata ?? {}),
              ...(hasSkills || hasImages || hasFiles
                ? {
                    [GROUP_MULTIMODAL_META_KEY]: {
                      ...(hasSkills ? { skills: input.skills } : {}),
                      ...(hasImages ? { images: input.images } : {}),
                      ...(hasFiles ? { files: input.files } : {}),
                    },
                  }
                : {}),
            }
          : undefined;

      this.daemon.db.run(
        `INSERT INTO plexus_group_messages (
          group_id, seq, message_id, channel, from_kind, from_id, from_alias,
          mentions_json, mention_all, channel_mentions_json, body, reply_to_seq, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        groupId,
        seq,
        id,
        channelObj.name,
        input.fromKind,
        input.fromId,
        input.fromAlias,
        JSON.stringify(parsed.targetAliases),
        parsed.mentionAll ? 1 : 0,
        JSON.stringify(parsed.channelMentions),
        input.body,
        input.replyToSeq ?? null,
        storedMetaObj ? JSON.stringify(storedMetaObj) : null,
        now,
      );

      this.daemon.db.run(
        `UPDATE plexus_groups SET next_seq = ?, updated_at = ? WHERE group_id = ?`,
        seq + 1,
        now,
        groupId,
      );

      if (input.fromKind === "member") {
        if (input.fromMemberInstanceId) {
          this.daemon.db.run(
            `UPDATE plexus_group_members
             SET last_post_seq = ?, last_read_seq = MAX(last_read_seq, ?), updated_at = ?
             WHERE group_id = ? AND member_instance_id = ? AND state != 'removed'`,
            seq,
            seq,
            now,
            groupId,
            input.fromMemberInstanceId,
          );
        } else {
          this.daemon.db.run(
            `UPDATE plexus_group_members
             SET last_post_seq = ?, last_read_seq = MAX(last_read_seq, ?), updated_at = ?
             WHERE group_id = ? AND alias = ? AND state != 'removed'`,
            seq,
            seq,
            now,
            groupId,
            input.fromAlias,
          );
        }
      }

      const message: GroupMessage = {
        id,
        groupId,
        seq,
        channel: channelObj.name,
        fromKind: input.fromKind,
        fromId: input.fromId,
        fromAlias: input.fromAlias,
        mentions: parsed.targetAliases,
        mentionAll: parsed.mentionAll,
        channelMentions: parsed.channelMentions,
        body: input.body,
        ...(hasSkills ? { skills: input.skills } : {}),
        ...(hasImages ? { images: input.images } : {}),
        ...(hasFiles ? { files: input.files } : {}),
        ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
        createdAt: now,
      };

      this.daemon.bus.publish({
        scope: `group:${groupId}`,
        type: "group.message",
        senderId: input.fromAlias,
        targetIds: parsed.targetAliases.length > 0 ? parsed.targetAliases : undefined,
        payload: { groupId, message },
      });

      const updatedGroup = this.getGroup(groupId)!;

      this.daemon.db.afterCommit(() => {
        this.notifyWaiters(groupId, message);
      });

      return { message, targetAliases: parsed.targetAliases, group: updatedGroup };
    });
  }

  private matchesWaiter(waiter: GroupWaiter, msg: GroupMessage): boolean {
    if (waiter.groupId !== msg.groupId) return false;
    if (msg.seq <= waiter.sinceSeq) return false;
    if (waiter.channel && waiter.channel !== "*" && msg.channel !== waiter.channel) {
      if (!waiter.alias || !msg.mentions.includes(waiter.alias)) return false;
    }
    if (waiter.mentionsOnly && waiter.alias) {
      return msg.mentionAll || msg.mentions.includes(waiter.alias);
    }
    return true;
  }

  private notifyWaiters(groupId: string, msg: GroupMessage): string[] {
    const wokenAliases: string[] = [];
    for (const waiter of [...this.waiters]) {
      if (waiter.groupId !== groupId) continue;
      if (!this.matchesWaiter(waiter, msg)) continue;
      if (waiter.alias) wokenAliases.push(waiter.alias);
      waiter.cleanup();
      waiter.resolve([msg]);
    }
    return wokenAliases;
  }

  private hasActiveWaiterFor(groupId: string, member: ResolvedGroupMember): boolean {
    for (const w of this.waiters) {
      if (w.groupId !== groupId) continue;
      if (w.memberInstanceId && w.memberInstanceId === member.memberInstanceId) return true;
      if (!w.memberInstanceId && w.alias?.toLowerCase() === member.alias.toLowerCase()) return true;
    }
    return false;
  }

  /**
   * Zero-polling recoverable wait (`swarm_wait` equivalent) for native sessions attached via MCP/CLI.
   * Binds `last_read_seq` updates strictly to immutable `(groupId, harnessId, nativeSessionId, memberInstanceId)`
   * so alias renames and reuse never cross-contaminate read watermarks.
   */
  waitMessages(
    groupId: string,
    opts: {
      alias?: string;
      channel?: string;
      sinceSeq?: number;
      mentionsOnly?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ timedOut: boolean; messages: GroupMessage[]; cursorSeq: number }> {
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);

    const matchedMember = opts.alias
      ? group.members.find((m) => m.alias.toLowerCase() === opts.alias!.toLowerCase())
      : undefined;
    const sinceSeq = Math.max(0, opts.sinceSeq ?? 0);
    const mentionsOnly = opts.mentionsOnly ?? Boolean(opts.alias);
    const timeoutMs = Math.max(
      100,
      Math.min(MAX_WAIT_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );

    const advanceReadSeq = (seq: number) => {
      if (!this.daemon.db.isOpen || seq <= sinceSeq) return;
      if (matchedMember) {
        this.daemon.db.run(
          `UPDATE plexus_group_members
           SET last_read_seq = MAX(last_read_seq, ?), updated_at = ?
           WHERE group_id = ? AND harness_id = ? AND native_session_id = ? AND member_instance_id = ? AND state != 'removed'`,
          seq,
          Date.now(),
          groupId,
          matchedMember.harnessId,
          matchedMember.nativeSessionId,
          matchedMember.memberInstanceId,
        );
      }
    };

    // Check unread backlog immediately before parking.
    const backlog = this.listMessages(groupId, { afterSeq: sinceSeq, channel: opts.channel, limit: 100 })
      .filter((m) =>
        mentionsOnly && opts.alias ? m.mentionAll || m.mentions.includes(matchedMember?.alias ?? opts.alias) : true,
      );
    if (backlog.length > 0) {
      const maxSeq = backlog[backlog.length - 1]!.seq;
      advanceReadSeq(maxSeq);
      return Promise.resolve({ timedOut: false, messages: backlog, cursorSeq: maxSeq });
    }

    return new Promise((resolveWait) => {
      let settled = false;
      const finish = (timedOut: boolean, messages: GroupMessage[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
        const cursorSeq =
          messages.length > 0 ? messages[messages.length - 1]!.seq : sinceSeq;
        advanceReadSeq(cursorSeq);
        resolveWait({ timedOut, messages, cursorSeq });
      };

      const onAbort = () => finish(true, []);
      const timer = setTimeout(() => finish(true, []), timeoutMs);
      timer.unref?.();

      const waiter: GroupWaiter = {
        groupId,
        alias: matchedMember?.alias ?? opts.alias,
        ...(matchedMember
          ? {
              memberInstanceId: matchedMember.memberInstanceId,
              harnessId: matchedMember.harnessId,
              nativeSessionId: matchedMember.nativeSessionId,
            }
          : {}),
        channel: opts.channel,
        mentionsOnly,
        sinceSeq,
        resolve: (msgs) => finish(false, msgs),
        cleanup: () => {
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          this.waiters.delete(waiter);
        },
      };

      if (opts.signal?.aborted) {
        finish(true, []);
        return;
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  /**
   * Posts a message to the group board and reactively wakes every targeted native member
   * (`@alias`, `@prefix`, `@all` / `@全体`, `@#channel`) under `BotLoopGuard` protection.
   */
  postMessage(
    groupId: string,
    rawInput: PostGroupMessageRequest,
  ): {
    message: GroupMessage;
    dispatchedAliases: string[];
    guardState?: "ok" | "disabled" | "tripped" | "cooldown";
    cooldownUntil?: number;
  } {
    const input = PostGroupMessageRequestSchema.parse(rawInput);
    const channel = input.channel ?? GROUP_DEFAULT_CHANNEL;
    const fromKind = input.fromKind ?? "user";
    const fromAlias =
      input.fromAlias?.trim() || (fromKind === "user" ? "用户" : fromKind === "system" ? "系统" : "member");
    const fromId = input.fromId?.trim() || (fromKind === "user" ? "user" : fromAlias);

    if (fromKind === "user") {
      this.loopGuard.reset(groupId);
      this.daemon.db.run(
        `UPDATE plexus_groups SET cooldown_until = NULL WHERE group_id = ?`,
        groupId,
      );
    }

    const preWaitingInstances = new Set<string>();
    const preGroup = this.getGroup(groupId);
    if (!preGroup) throw new GroupError(404, `Unknown group "${groupId}"`);
    for (const m of preGroup.members) {
      if (this.hasActiveWaiterFor(groupId, m)) {
        preWaitingInstances.add(m.memberInstanceId);
      }
    }

    const messageId = `gmsg_${randomUUID()}`;
    const preparedSkills =
      fromKind === "user" || fromKind === "member"
        ? prepareMultimodalTurnSkills(input.body, input.skills, preGroup.cwd)
        : { requestedSkills: [] as string[], resolvedSkills: [], skillPromptPrefix: "" };
    const staged = stageManagedAttachments({
      baseDir: this.daemon.paths.groupAttachmentsDir,
      scopeId: groupId,
      messageId,
      images: input.images,
      files: input.files,
      buildAttachmentUrl: (fileName) =>
        `/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(messageId)}/${encodeURIComponent(fileName)}`,
    });
    const deliveryPayload: GroupDeliveryPayload = {
      requestedSkills: preparedSkills.requestedSkills,
      skillPromptPrefix: preparedSkills.skillPromptPrefix,
      runtimeImages: staged.runtimeImages,
      runtimeFiles: staged.runtimeFiles,
    };

    const senderMember =
      fromKind === "member"
        ? preGroup.members.find((m) => m.alias.toLowerCase() === fromAlias.toLowerCase())
        : undefined;

    const { message, targetAliases, group } = this.appendMessageInternal(groupId, {
      messageId,
      channel,
      fromKind,
      fromId,
      fromAlias,
      ...(senderMember ? { fromMemberInstanceId: senderMember.memberInstanceId } : {}),
      body: input.body,
      ...(preparedSkills.requestedSkills.length > 0
        ? { skills: preparedSkills.requestedSkills }
        : {}),
      ...(staged.persistedImages.length > 0 ? { images: staged.persistedImages } : {}),
      ...(staged.persistedFiles.length > 0 ? { files: staged.persistedFiles } : {}),
      replyToSeq: input.replyToSeq,
      metadata: input.metadata,
    });

    if (
      group.paused ||
      targetAliases.length === 0 ||
      (fromKind !== "user" && fromKind !== "member")
    ) {
      return { message, dispatchedAliases: [] };
    }

    if (fromKind === "member") {
      const verdict = this.loopGuard.admit(groupId, group.loopGuard);
      if (!verdict.allowed) {
        if (verdict.cooldownUntil) {
          this.daemon.db.run(
            `UPDATE plexus_groups SET cooldown_until = ?, updated_at = ? WHERE group_id = ?`,
            verdict.cooldownUntil,
            Date.now(),
            groupId,
          );
        }
        if (verdict.state === "tripped") {
          this.appendMessageInternal(groupId, {
            channel,
            fromKind: "system",
            fromId: "system",
            fromAlias: "防循环护栏",
            body: `代理间自主互 @ 已达到上限（${group.loopGuard.maxEvents} 条 / ${group.loopGuard.windowSeconds}s），已进入冷却（${group.loopGuard.cooldownSeconds}s）。你发送任意消息或点击「解除冷却」即可立即恢复。`,
            metadata: { event: "loop_guard_tripped", cooldownUntil: verdict.cooldownUntil },
          });
        }
        return {
          message,
          dispatchedAliases: [],
          guardState: verdict.state,
          ...(verdict.cooldownUntil ? { cooldownUntil: verdict.cooldownUntil } : {}),
        };
      }
    }

    const dispatchedAliases: string[] = [];
    for (const alias of targetAliases) {
      const member = group.members.find((m) => m.alias === alias);
      if (!member || member.state === "paused" || member.state === "removed") continue;
      dispatchedAliases.push(alias);
      if (preWaitingInstances.has(member.memberInstanceId)) {
        // Tier 1: live MCP/CLI waiter already received the message via afterCommit.
        continue;
      }
      const deliveryPromise = this.deliverToNativeMember(
        group,
        member,
        message,
        deliveryPayload,
      ).finally(() => {
        this.pendingDeliveries.delete(deliveryPromise);
      });
      this.pendingDeliveries.add(deliveryPromise);
    }

    return {
      message,
      dispatchedAliases,
      guardState: fromKind === "member" ? "ok" : undefined,
    };
  }

  /**
   * Assigns/claims a card on the group's shared Kanban board and posts a targeted `@alias`
   * message to immediately wake the native member to execute or delegate subagents.
   */
  dispatchCard(
    groupId: string,
    rawInput: DispatchGroupCardRequest,
  ): { message: GroupMessage; dispatchedAliases: string[] } {
    const input = DispatchGroupCardRequestSchema.parse(rawInput);
    const group = this.getGroup(groupId);
    if (!group) throw new GroupError(404, `Unknown group "${groupId}"`);
    const member = group.members.find(
      (m) => m.alias.toLowerCase() === input.memberAlias.toLowerCase(),
    );
    if (!member) {
      throw new GroupError(404, `Member "@${input.memberAlias}" not found in group "${groupId}"`);
    }
    const card = this.kanban.getCard(input.cardId);
    if (!card || card.boardId !== group.boardId) {
      throw new GroupError(404, `Kanban card "${input.cardId}" not found on group board "${group.boardId}"`);
    }

    if (card.column === "Backlog" || card.column === "Ready") {
      try {
        this.kanban.claimCard({ cardId: card.id, workerSessionId: member.alias });
      } catch {
        // Proceed with mention dispatch even if card is already claimed/moved.
      }
    }

    const criteria =
      card.acceptanceCriteria.length > 0
        ? `\n验收标准:\n${card.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
        : "";
    const body = [
      `@${member.alias} 请处理共享看板任务「${card.title}」（cardId=${card.id}）`,
      ...(card.description ? [card.description] : []),
      ...(criteria ? [criteria] : []),
      ...(input.note?.trim() ? [`补充说明：${input.note.trim()}`] : []),
      `完成后请更新看板卡片状态（plexus_kanban）并在群聊汇报；需要拆分并行工作时可直接通过 plexus_bridge 派发隔离子代理。`,
    ].join("\n");

    const res = this.postMessage(groupId, {
      channel: GROUP_DEFAULT_CHANNEL,
      fromKind: "user",
      fromId: "user",
      fromAlias: "用户",
      body,
      metadata: { cardId: card.id, boardId: group.boardId, dispatchedTo: member.alias },
    });
    return { message: res.message, dispatchedAliases: res.dispatchedAliases };
  }

  private async deliverToNativeMember(
    group: ResolvedGroupRoom,
    member: ResolvedGroupMember,
    message: GroupMessage,
    delivery?: GroupDeliveryPayload,
  ): Promise<void> {
    if (this.disposed || !this.daemon.db.isOpen) return;

    const canonicalHarness = canonicalGroupHarnessId(member.harnessId);
    const memberInstanceId = member.memberInstanceId;
    const sessionId = member.mirrorSessionId;
    const turnKey = `${group.id}:${memberInstanceId}`;

    // Tier 2: Host-bridge native live wakeup (Kettu ALWAYS via HostWakeupDispatcher + parked_offline;
    // Antigravity when Host Bridge or Sidecar SSE is active). Never synchronously advances `last_read_seq` —
    // `OutboxStore.complete()` commits completion + `last_read_seq` atomically on confirmed delivery.
    const isKettuWakeup = canonicalHarness === "kettu";
    const isAgyWakeup =
      canonicalHarness === "antigravity" &&
      (this.daemon.bridges.hasOnlineBridge("antigravity") ||
        this.daemon.hasActiveAntigravitySidecarSse());

    if (isKettuWakeup || isAgyWakeup) {
      if (
        this.deletingGroups.has(group.id) ||
        this.removingMemberInstances.has(turnKey)
      ) {
        return;
      }
      const basePayload: Record<string, unknown> = {
        ownerHost: canonicalHarness,
        harnessId: canonicalHarness,
        groupId: group.id,
        nativeSessionId: member.nativeSessionId,
        targetConversationId: member.nativeSessionId,
        memberInstanceId,
        seq: message.seq,
        channel: message.channel,
        targetAlias: member.alias,
        ...(member.projectId ? { projectId: member.projectId } : {}),
      };
      const extra: Record<string, unknown> = {};
      if (message.skills && message.skills.length > 0) {
        extra.skills = message.skills;
      }
      if (message.images && message.images.length > 0) {
        extra.images = message.images.map((img) => ({
          ...(img.name ? { name: img.name } : {}),
          mimeType: img.mimeType,
          ...(img.size !== undefined ? { size: img.size } : {}),
          ...(img.path ? { path: img.path } : {}),
        }));
      }
      if (message.files && message.files.length > 0) {
        extra.files = message.files.map((f) => ({
          name: f.name,
          ...(f.mimeType ? { mimeType: f.mimeType } : {}),
          ...(f.size !== undefined ? { size: f.size } : {}),
          ...(f.path ? { path: f.path } : {}),
        }));
      }
      const maxBusBytes = this.daemon.settings.get().retention.maxBusPayloadBytes;
      const candidate = Object.keys(extra).length > 0 ? { ...basePayload, ...extra } : basePayload;
      const finalPayload =
        Buffer.byteLength(JSON.stringify(candidate), "utf8") <= Math.max(1024, maxBusBytes - 512)
          ? candidate
          : basePayload;

      this.daemon.bus.publish({
        scope: `group:${group.id}`,
        type: "group.native_wakeup",
        senderId: message.fromAlias,
        targetIds: [member.nativeSessionId],
        payload: finalPayload,
      });
      return;
    }

    // Tier 3: Direct unrestricted native session resume via registered harness adapter.
    // Self-heal missing mirror if member is genuinely live.
    this.ensureMemberMirrorSession(group, member);
    const liveAtEntry = this.isLiveGroupMirror(group.id, memberInstanceId, sessionId);
    if (!liveAtEntry) return;

    const prepController = new AbortController();
    const unregisterPrep = this.daemon.registerSessionPrepController(sessionId, prepController);
    try {
      const adapter = this.daemon.getAdapterForSession(sessionId, member.harnessId);
      const available = adapter ? await adapter.runtime.isAvailable() : false;
      const liveAfterAvail = !prepController.signal.aborted
        ? this.isLiveGroupMirror(group.id, memberInstanceId, sessionId)
        : undefined;
      if (!liveAfterAvail) return;

      if (!adapter || !available) {
        this.appendMessageInternal(group.id, {
          channel: message.channel,
          fromKind: "system",
          fromId: "system",
          fromAlias: "系统",
          body: `成员 @${liveAfterAvail.alias} 对应的运行时「${liveAfterAvail.harnessId}」当前未注册或不可用，消息 #${message.seq} 已留在群消息板等待其上线读取。`,
          metadata: {
            event: "member_unavailable",
            alias: liveAfterAvail.alias,
            memberInstanceId,
            harnessId: liveAfterAvail.harnessId,
          },
        });
        return;
      }

      const recentHistory = this.listMessages(group.id, { channel: message.channel, limit: 20 });
      const liveGroupNow = this.getGroup(group.id) ?? group;
      const prompt = formatGroupPromptEnvelope({
        group: liveGroupNow,
        member: liveAfterAvail,
        message,
        recentHistory,
        skillPromptPrefix: delivery?.skillPromptPrefix,
      });
      const hasBinaryOrFileAttachments = Boolean(
        (delivery?.runtimeImages.length ?? 0) > 0 || (delivery?.runtimeFiles.length ?? 0) > 0,
      );

      // Hot steer for text-only updates while a turn is already active (honest boolean return).
      const activeTurn = this.activeTurns.get(turnKey);
      if (activeTurn && adapter.runtime.steerTurn && !hasBinaryOrFileAttachments) {
        if (!prepController.signal.aborted && this.isLiveGroupMirror(group.id, memberInstanceId, sessionId)) {
          try {
            const steered = await adapter.runtime.steerTurn(sessionId, prompt);
            if (steered !== false) {
              return;
            }
          } catch {
            // Fall through to lane-queued turn below.
          }
        } else {
          return;
        }
      }

      // ALL Tier 3 deliveries serialize on the shared immutable `session:${mirrorSessionId}` lane
      // (identical lane as direct mirror `/turn` and `/wake`) -> strict `maxConcurrentSendTurn === 1`!
      await this.daemon.lanes.enqueue(`session:${sessionId}`, async () => {
        if (this.disposed || !this.daemon.db.isOpen || prepController.signal.aborted) return;
        const freshGroup = this.getGroup(group.id);
        const freshMember = this.isLiveGroupMirror(group.id, memberInstanceId, sessionId);
        if (!freshGroup || freshGroup.paused || !freshMember) {
          return;
        }

        const preTurnPostSeq = freshMember.lastPostSeq;
        const abortController = new AbortController();
        const onPrepAbort = () => abortController.abort(prepController.signal.reason ?? "member_removed");
        prepController.signal.addEventListener("abort", onPrepAbort, { once: true });
        if (prepController.signal.aborted) {
          abortController.abort(prepController.signal.reason ?? "member_removed");
          return;
        }

        const unregisterTurnPrep = this.daemon.registerSessionPrepController(sessionId, abortController);
        this.activeTurns.set(turnKey, {
          groupId: group.id,
          memberInstanceId,
          alias: freshMember.alias,
          sessionId,
          harnessId: freshMember.harnessId,
          abortController,
        });
        this.setMemberStateByInstance(group.id, memberInstanceId, freshMember.alias, "working");

        try {
          const acquired = await this.acquireLiveNativeMirrorRuntime({
            groupId: group.id,
            memberInstanceId,
            mirrorSessionId: sessionId,
            adapter,
            signal: abortController.signal,
          });
          const liveForTurn = this.isLiveGroupMirror(group.id, memberInstanceId, sessionId);
          if (!liveForTurn || abortController.signal.aborted) {
            return;
          }

          const latestGroup = this.getGroup(group.id) ?? acquired.group;
          const livePrompt = formatGroupPromptEnvelope({
            group: latestGroup,
            member: liveForTurn,
            message,
            recentHistory: this.listMessages(group.id, { channel: message.channel, limit: 20 }),
            skillPromptPrefix: delivery?.skillPromptPrefix,
          });

          const dispatchTurn = () =>
            adapter.runtime.sendTurn(
              {
                sessionId,
                prompt: livePrompt,
                ...(delivery && delivery.runtimeImages.length > 0
                  ? { images: delivery.runtimeImages }
                  : {}),
                ...(delivery && delivery.runtimeFiles.length > 0
                  ? { files: delivery.runtimeFiles }
                  : {}),
                ...(delivery && delivery.requestedSkills.length > 0
                  ? { skills: delivery.requestedSkills }
                  : {}),
                signal: abortController.signal,
              },
              (evt) => {
                if (!this.daemon.db.isOpen) return;
                const streamMember = this.isLiveGroupMirror(group.id, memberInstanceId, sessionId);
                if (!streamMember) return;
                this.daemon.bus.publish({
                  scope: `group:${group.id}`,
                  type: "group.member_stream",
                  senderId: streamMember.alias,
                  payload: {
                    groupId: group.id,
                    alias: streamMember.alias,
                    memberInstanceId,
                    channel: message.channel,
                    kind: evt.kind,
                    data: evt.data,
                  },
                });
              },
            );

          let outcome;
          try {
            outcome = await dispatchTurn();
          } catch (turnErr) {
            if (!acquired.resumedFresh && isSessionNotFoundError(turnErr) && !abortController.signal.aborted) {
              await adapter.runtime.terminateSession?.(sessionId).catch(() => {});
              await this.acquireLiveNativeMirrorRuntime({
                groupId: group.id,
                memberInstanceId,
                mirrorSessionId: sessionId,
                adapter,
                signal: abortController.signal,
                forceFreshResume: true,
              });
              if (!this.isLiveGroupMirror(group.id, memberInstanceId, sessionId) || abortController.signal.aborted) {
                return;
              }
              outcome = await dispatchTurn();
            } else {
              throw turnErr;
            }
          }

          if (!this.daemon.db.isOpen) return;
          const afterMember = this.isLiveGroupMirror(group.id, memberInstanceId, sessionId);
          if (!afterMember) return;

          this.daemon.db.run(
            `UPDATE plexus_group_members
             SET last_read_seq = MAX(last_read_seq, ?), updated_at = ?
             WHERE group_id = ? AND harness_id = ? AND native_session_id = ? AND member_instance_id = ? AND state != 'removed'`,
            message.seq,
            Date.now(),
            group.id,
            afterMember.harnessId,
            afterMember.nativeSessionId,
            memberInstanceId,
          );

          const alreadyPosted = afterMember.lastPostSeq > preTurnPostSeq;

          if (outcome.status === "completed") {
            this.setMemberStateByInstance(group.id, memberInstanceId, afterMember.alias, "waiting");
            const replyText = outcome.text?.trim();
            if (replyText && !alreadyPosted) {
              this.postMessage(group.id, {
                channel: message.channel,
                fromKind: "member",
                fromId: afterMember.nativeSessionId,
                fromAlias: afterMember.alias,
                body: replyText,
                replyToSeq: message.seq,
              });
            }
          } else if (outcome.status === "cancelled" || abortController.signal.aborted) {
            const pausedNow = this.getGroup(group.id)?.paused === true;
            this.setMemberStateByInstance(
              group.id,
              memberInstanceId,
              afterMember.alias,
              pausedNow ? "paused" : "waiting",
            );
          } else {
            this.setMemberStateByInstance(group.id, memberInstanceId, afterMember.alias, "stopped");
            this.appendMessageInternal(group.id, {
              channel: message.channel,
              fromKind: "system",
              fromId: "system",
              fromAlias: "系统",
              body: `成员 @${afterMember.alias} 执行中断：${outcome.error ?? "原生会话未能完成本轮回复"}`,
              metadata: {
                event: "member_turn_failed",
                alias: afterMember.alias,
                memberInstanceId,
                error: outcome.error,
              },
            });
          }
        } catch (err) {
          if (err instanceof GroupError && err.code === "group_member_removed") {
            return;
          }
          if (this.daemon.db.isOpen) {
            const stillLive = this.isLiveGroupMirror(group.id, memberInstanceId, sessionId);
            if (!stillLive) return;
            this.setMemberStateByInstance(group.id, memberInstanceId, stillLive.alias, "stopped");
            const errText = err instanceof Error ? err.message : String(err);
            this.appendMessageInternal(group.id, {
              channel: message.channel,
              fromKind: "system",
              fromId: "system",
              fromAlias: "系统",
              body: `唤醒原生成员 @${stillLive.alias} 失败：${errText}`,
              metadata: {
                event: "member_dispatch_error",
                alias: stillLive.alias,
                memberInstanceId,
                error: errText,
              },
            });
          }
        } finally {
          prepController.signal.removeEventListener("abort", onPrepAbort);
          unregisterTurnPrep();
          if (this.activeTurns.get(turnKey)?.abortController === abortController) {
            this.activeTurns.delete(turnKey);
          }
          // Release idle Codex app-server handles immediately after each group turn so
          // the native Codex thread's single-writer lock is never left held between turns.
          if (canonicalHarness === "codex" && adapter.runtime.terminateSession) {
            await Promise.resolve(adapter.runtime.terminateSession(sessionId)).catch(() => {});
          }
        }
      });
    } finally {
      unregisterPrep();
    }
  }

  registerRoutes(daemon: PlexusDaemon): void {
    const handleError = (ctx: { sendJson: (status: number, body: unknown) => void }, err: unknown) => {
      const status = err instanceof GroupError ? err.status : 400;
      const code = err instanceof GroupError ? err.code : undefined;
      ctx.sendJson(status, {
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
    };

    daemon.addRoute(async (ctx) => {
      if (ctx.pathname === "/api/groups/native-sessions" && ctx.method === "GET") {
        const harnessId = ctx.url.searchParams.get("harnessId") ?? undefined;
        const query = ctx.url.searchParams.get("q") ?? ctx.url.searchParams.get("query") ?? undefined;
        const limitParam = ctx.url.searchParams.get("limit");
        const visibility = daemon.resolveCallerVisibility(ctx.req, ctx.url);
        const sessions = this.discoverNativeSessions({
          ...(harnessId ? { harnessId } : {}),
          ...(query ? { query } : {}),
          ...(limitParam ? { limit: Number(limitParam) } : {}),
          visibility,
        });
        ctx.sendJson(200, { sessions });
        return true;
      }

      if (ctx.pathname === "/api/groups" && ctx.method === "GET") {
        ctx.sendJson(200, { groups: this.listGroups() });
        return true;
      }

      if (ctx.pathname === "/api/groups" && ctx.method === "POST") {
        try {
          const body = await ctx.readJsonBody<CreateGroupRequest>();
          const group = this.createGroup(body);
          ctx.sendJson(201, { group });
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const singleMatch = /^\/api\/groups\/([^/]+)$/.exec(ctx.pathname);
      if (singleMatch) {
        const groupId = decodeURIComponent(singleMatch[1]!);
        if (ctx.method === "GET") {
          const group = this.getGroup(groupId);
          if (!group) {
            ctx.sendJson(404, { error: `Unknown group "${groupId}"` });
            return true;
          }
          const seqParam = ctx.url.searchParams.get("seq");
          if (seqParam !== null && Number.isFinite(Number(seqParam))) {
            const bodyOffsetParam = ctx.url.searchParams.get("bodyOffset");
            const bodyLimitParam = ctx.url.searchParams.get("bodyLimit");
            const page = this.readMessagePaginated(groupId, {
              seq: Number(seqParam),
              ...(bodyOffsetParam !== null && Number.isFinite(Number(bodyOffsetParam))
                ? { bodyOffset: Number(bodyOffsetParam) }
                : {}),
              ...(bodyLimitParam !== null && Number.isFinite(Number(bodyLimitParam))
                ? { bodyLimit: Number(bodyLimitParam) }
                : {}),
            });
            if (!page) {
              ctx.sendJson(404, { error: `Message #${seqParam} not found in group "${groupId}"` });
              return true;
            }
            ctx.sendJson(200, { group, ...page });
            return true;
          }
          const afterSeqParam = ctx.url.searchParams.get("afterSeq");
          const channel = ctx.url.searchParams.get("channel") ?? undefined;
          const limitParam = ctx.url.searchParams.get("limit");
          const messages = this.listMessages(groupId, {
            ...(afterSeqParam ? { afterSeq: Number(afterSeqParam) } : {}),
            ...(channel ? { channel } : {}),
            ...(limitParam ? { limit: Number(limitParam) } : {}),
          });
          ctx.sendJson(200, { group, messages });
          return true;
        }
        if (ctx.method === "PATCH") {
          try {
            const body = await ctx.readJsonBody<{ name?: string }>();
            ctx.sendJson(200, { group: this.renameGroup(groupId, String(body.name ?? "")) });
          } catch (err) {
            handleError(ctx, err);
          }
          return true;
        }
        if (ctx.method === "DELETE") {
          const priorBoardId = this.getGroup(groupId)?.boardId;
          const deleted = await this.deleteGroup(groupId);
          const deletedBoardId =
            deleted && priorBoardId && !this.kanban.getBoard(priorBoardId)
              ? priorBoardId
              : undefined;
          ctx.sendJson(deleted ? 200 : 404, {
            ok: deleted,
            deleted,
            groupId,
            ...(deletedBoardId ? { deletedBoardId } : {}),
          });
          return true;
        }
      }

      const membersMatch = /^\/api\/groups\/([^/]+)\/members$/.exec(ctx.pathname);
      if (membersMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(membersMatch[1]!);
        try {
          const body = await ctx.readJsonBody<AddGroupMemberInput>();
          ctx.sendJson(201, this.addMember(groupId, body));
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const memberMatch = /^\/api\/groups\/([^/]+)\/members\/([^/]+)$/.exec(ctx.pathname);
      if (memberMatch) {
        const groupId = decodeURIComponent(memberMatch[1]!);
        const alias = decodeURIComponent(memberMatch[2]!);
        if (ctx.method === "PATCH") {
          try {
            const body = await ctx.readJsonBody<RenameGroupMemberRequest>();
            ctx.sendJson(200, this.renameMember(groupId, alias, body));
          } catch (err) {
            handleError(ctx, err);
          }
          return true;
        }
        if (ctx.method === "DELETE") {
          try {
            ctx.sendJson(200, { group: await this.removeMember(groupId, alias) });
          } catch (err) {
            handleError(ctx, err);
          }
          return true;
        }
      }

      const messagesMatch = /^\/api\/groups\/([^/]+)\/messages$/.exec(ctx.pathname);
      if (messagesMatch) {
        const groupId = decodeURIComponent(messagesMatch[1]!);
        if (ctx.method === "GET") {
          const seqParam = ctx.url.searchParams.get("seq");
          if (seqParam !== null && Number.isFinite(Number(seqParam))) {
            const bodyOffsetParam = ctx.url.searchParams.get("bodyOffset");
            const bodyLimitParam = ctx.url.searchParams.get("bodyLimit");
            const page = this.readMessagePaginated(groupId, {
              seq: Number(seqParam),
              ...(bodyOffsetParam !== null && Number.isFinite(Number(bodyOffsetParam))
                ? { bodyOffset: Number(bodyOffsetParam) }
                : {}),
              ...(bodyLimitParam !== null && Number.isFinite(Number(bodyLimitParam))
                ? { bodyLimit: Number(bodyLimitParam) }
                : {}),
            });
            if (!page) {
              ctx.sendJson(404, { error: `Message #${seqParam} not found in group "${groupId}"` });
              return true;
            }
            ctx.sendJson(200, page);
            return true;
          }
          const afterSeqParam = ctx.url.searchParams.get("afterSeq");
          const channel = ctx.url.searchParams.get("channel") ?? undefined;
          const limitParam = ctx.url.searchParams.get("limit");
          ctx.sendJson(200, {
            messages: this.listMessages(groupId, {
              ...(afterSeqParam ? { afterSeq: Number(afterSeqParam) } : {}),
              ...(channel ? { channel } : {}),
              ...(limitParam ? { limit: Number(limitParam) } : {}),
            }),
          });
          return true;
        }
        if (ctx.method === "POST") {
          try {
            const body = await ctx.readJsonBody<PostGroupMessageRequest>();
            ctx.sendJson(201, this.postMessage(groupId, body));
          } catch (err) {
            handleError(ctx, err);
          }
          return true;
        }
      }

      const waitMatch = /^\/api\/groups\/([^/]+)\/wait$/.exec(ctx.pathname);
      if (waitMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(waitMatch[1]!);
        try {
          const body = await ctx.readJsonBody<{
            alias?: string;
            channel?: string;
            sinceSeq?: number;
            mentionsOnly?: boolean;
            timeoutMs?: number;
          }>();
          const res = await this.waitMessages(groupId, body);
          ctx.sendJson(200, res);
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const pauseMatch = /^\/api\/groups\/([^/]+)\/pause$/.exec(ctx.pathname);
      if (pauseMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(pauseMatch[1]!);
        try {
          ctx.sendJson(200, { group: await this.pauseGroup(groupId) });
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const resumeMatch = /^\/api\/groups\/([^/]+)\/resume$/.exec(ctx.pathname);
      if (resumeMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(resumeMatch[1]!);
        try {
          ctx.sendJson(200, { group: this.resumeGroup(groupId) });
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const channelsMatch = /^\/api\/groups\/([^/]+)\/channels$/.exec(ctx.pathname);
      if (channelsMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(channelsMatch[1]!);
        try {
          const body = await ctx.readJsonBody<GroupChannelAction>();
          ctx.sendJson(200, { group: this.manageChannel(groupId, body) });
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const dispatchCardMatch = /^\/api\/groups\/([^/]+)\/dispatch-card$/.exec(ctx.pathname);
      if (dispatchCardMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(dispatchCardMatch[1]!);
        try {
          const body = await ctx.readJsonBody<DispatchGroupCardRequest>();
          ctx.sendJson(200, this.dispatchCard(groupId, body));
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const guardMatch = /^\/api\/groups\/([^/]+)\/loop-guard$/.exec(ctx.pathname);
      if (guardMatch && ctx.method === "PATCH") {
        const groupId = decodeURIComponent(guardMatch[1]!);
        try {
          const body = await ctx.readJsonBody<Partial<BotLoopGuardConfig>>();
          ctx.sendJson(200, { group: this.updateLoopGuard(groupId, body) });
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const guardResetMatch = /^\/api\/groups\/([^/]+)\/loop-guard\/reset$/.exec(ctx.pathname);
      if (guardResetMatch && ctx.method === "POST") {
        const groupId = decodeURIComponent(guardResetMatch[1]!);
        try {
          ctx.sendJson(200, { group: this.resetLoopGuard(groupId) });
        } catch (err) {
          handleError(ctx, err);
        }
        return true;
      }

      const attachMatch = /^\/api\/groups\/([^/]+)\/attachments\/([^/]+)\/([^/]+)$/.exec(
        ctx.pathname,
      );
      if (attachMatch && ctx.method === "GET") {
        const resolved = resolveStagedAttachmentPath({
          baseDir: this.daemon.paths.groupAttachmentsDir,
          scopeId: decodeURIComponent(attachMatch[1]!),
          messageId: decodeURIComponent(attachMatch[2]!),
          fileName: decodeURIComponent(attachMatch[3]!),
        });
        if (!resolved) {
          ctx.sendJson(404, { error: "Group attachment not found" });
          return true;
        }
        const data = readFileSync(resolved.fullPath);
        ctx.res.writeHead(200, {
          "Content-Type": resolved.mimeType,
          "Content-Length": data.byteLength,
          "Cache-Control": "private, max-age=3600",
        });
        ctx.res.end(data);
        return true;
      }

      return false;
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.daemon.clearGroupService(this);
    this.unsubscribeKanban?.();
    this.unsubscribeKanban = undefined;
    for (const waiter of [...this.waiters]) {
      waiter.cleanup();
      waiter.resolve([]);
    }
    this.waiters.clear();
    for (const turn of this.activeTurns.values()) {
      turn.abortController.abort("daemon_stopping");
    }
    this.activeTurns.clear();
    if (this.pendingDeliveries.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.pendingDeliveries]),
        new Promise<void>((resolveWait) => setTimeout(resolveWait, 1_000)),
      ]);
    }
  }
}
