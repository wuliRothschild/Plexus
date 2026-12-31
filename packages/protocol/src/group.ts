import { z } from "zod";
import { HarnessIdSchema } from "./adapter.js";
import {
  PersistedAttachmentFileSchema,
  PersistedAttachmentImageSchema,
  SessionAttachmentFileSchema,
  SessionAttachmentImageSchema,
} from "./session-transcript.js";

export const GROUP_DEFAULT_CHANNEL = "main";

export const GroupMemberStateSchema = z.enum([
  "waiting",
  "working",
  "stopped",
  "paused",
  "removed",
]);
export type GroupMemberState = z.infer<typeof GroupMemberStateSchema>;

export const GroupAliasSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (v) => !/[\s@#]/.test(v) && !["all", "everyone", "全体", "所有人", "system", "user"].includes(v.toLowerCase()),
    "Group member alias must not contain whitespace, '@', '#', or reserved broadcast names",
  );

export const GroupChannelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff._-]{0,47}$/, "Invalid channel name");

export const GroupChannelSchema = z
  .object({
    name: GroupChannelNameSchema,
    topic: z.string().max(240).optional(),
    archived: z.boolean().default(false),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type GroupChannel = z.infer<typeof GroupChannelSchema>;

export const BotLoopGuardConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    maxEvents: z.number().int().min(1).max(500).default(20),
    windowSeconds: z.number().int().min(5).max(86_400).default(300),
    cooldownSeconds: z.number().int().min(5).max(86_400).default(600),
  })
  .strict();
export type BotLoopGuardConfig = z.infer<typeof BotLoopGuardConfigSchema>;

export function defaultBotLoopGuardConfig(): BotLoopGuardConfig {
  return {
    enabled: true,
    maxEvents: 20,
    windowSeconds: 300,
    cooldownSeconds: 600,
  };
}

/**
 * Strictly native Agent Harness session member inside a `plexus-group`.
 * Plexus never creates hosted/managed sessions as group members and never imposes
 * permission or capability restrictions on native group members.
 */
export const GroupMemberSchema = z
  .object({
    alias: GroupAliasSchema,
    memberInstanceId: z.string().trim().min(1).max(128).optional(),
    mirrorSessionId: z.string().trim().min(1).max(256).optional(),
    harnessId: HarnessIdSchema,
    nativeSessionId: z.string().trim().min(1).max(256),
    title: z.string().max(512).optional(),
    cwd: z.string().max(1_024).optional(),
    role: z.string().max(128).optional(),
    projectId: z.string().max(256).optional(),
    channels: z.array(GroupChannelNameSchema).default([GROUP_DEFAULT_CHANNEL]),
    state: GroupMemberStateSchema.default("waiting"),
    lastReadSeq: z.number().int().nonnegative().default(0),
    lastPostSeq: z.number().int().nonnegative().default(0),
    joinedAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type GroupMember = z.infer<typeof GroupMemberSchema>;

export const GroupMessageKindSchema = z.enum(["user", "member", "system", "kanban"]);
export type GroupMessageKind = z.infer<typeof GroupMessageKindSchema>;

export const GroupMessageSchema = z
  .object({
    id: z.string().min(1).max(128),
    groupId: z.string().min(1).max(128),
    seq: z.number().int().positive(),
    channel: GroupChannelNameSchema.default(GROUP_DEFAULT_CHANNEL),
    fromKind: GroupMessageKindSchema,
    fromId: z.string().min(1).max(256),
    fromAlias: z.string().min(1).max(128),
    mentions: z.array(z.string().min(1).max(64)).default([]),
    mentionAll: z.boolean().default(false),
    channelMentions: z.array(GroupChannelNameSchema).default([]),
    body: z.string(),
    skills: z.array(z.string().min(1).max(128)).optional(),
    images: z.array(PersistedAttachmentImageSchema).optional(),
    files: z.array(PersistedAttachmentFileSchema).optional(),
    replyToSeq: z.number().int().positive().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type GroupMessage = z.infer<typeof GroupMessageSchema>;

export const GroupRoomSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(200),
    cwd: z.string().min(1).max(1_024),
    boardId: z.string().min(1).max(128),
    paused: z.boolean().default(false),
    nextSeq: z.number().int().positive().default(1),
    channels: z.array(GroupChannelSchema).default([]),
    members: z.array(GroupMemberSchema).default([]),
    loopGuard: BotLoopGuardConfigSchema.default(defaultBotLoopGuardConfig()),
    cooldownUntil: z.number().int().nonnegative().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type GroupRoom = z.infer<typeof GroupRoomSchema>;

export const NativeHarnessSessionSummarySchema = z
  .object({
    harnessId: HarnessIdSchema,
    nativeSessionId: z.string().min(1).max(256),
    title: z.string().max(512),
    cwd: z.string().max(1_024),
    updatedAt: z.number().int().nonnegative(),
    active: z.boolean().default(false),
    projectId: z.string().max(256).optional(),
    projectName: z.string().max(256).optional(),
    model: z.string().max(256).optional(),
    turnCount: z.number().int().nonnegative().optional(),
    firstPrompt: z.string().max(2_048).optional(),
    lastReplyPreview: z.string().max(2_048).optional(),
    origin: z.string().max(64).optional(),
    parentSessionId: z.string().max(256).optional(),
    archived: z.boolean().optional(),
    permissionPolicy: z.string().max(64).optional(),
    titleFromContent: z.boolean().optional(),
    source: z.string().max(128),
  })
  .strict();
export type NativeHarnessSessionSummary = z.infer<typeof NativeHarnessSessionSummarySchema>;

export const AddGroupMemberInputSchema = z
  .object({
    alias: GroupAliasSchema.optional(),
    harnessId: HarnessIdSchema,
    nativeSessionId: z.string().trim().min(1).max(256),
    title: z.string().max(512).optional(),
    cwd: z.string().max(1_024).optional(),
    role: z.string().max(128).optional(),
    projectId: z.string().max(256).optional(),
    channels: z.array(GroupChannelNameSchema).optional(),
  })
  .strict();
export type AddGroupMemberInput = z.infer<typeof AddGroupMemberInputSchema>;

export const RenameGroupMemberRequestSchema = z
  .object({
    alias: GroupAliasSchema,
    role: z.string().trim().max(128).nullable().optional(),
  })
  .strict();
export type RenameGroupMemberRequest = z.infer<typeof RenameGroupMemberRequestSchema>;

export const CreateGroupRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    cwd: z.string().min(1).max(1_024),
    boardId: z.string().min(1).max(128).optional(),
    members: z.array(AddGroupMemberInputSchema).default([]),
    loopGuard: BotLoopGuardConfigSchema.partial().optional(),
  })
  .strict();
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;

export const PostGroupMessageRequestSchema = z
  .object({
    channel: GroupChannelNameSchema.optional(),
    fromKind: GroupMessageKindSchema.default("user"),
    fromId: z.string().min(1).max(256).optional(),
    fromAlias: z.string().min(1).max(128).optional(),
    body: z.string().max(200_000),
    images: z.array(SessionAttachmentImageSchema).max(12).optional(),
    files: z.array(SessionAttachmentFileSchema).max(24).optional(),
    skills: z.array(z.string().min(1).max(128)).max(16).optional(),
    replyToSeq: z.number().int().positive().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasBody = val.body.trim().length > 0;
    const hasImages = Boolean(val.images && val.images.length > 0);
    const hasFiles = Boolean(val.files && val.files.length > 0);
    if (!hasBody && !hasImages && !hasFiles) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["body"],
        message: "Message body or at least one attachment is required",
      });
    }
  });
export type PostGroupMessageRequest = z.infer<typeof PostGroupMessageRequestSchema>;

export const GroupChannelActionSchema = z
  .object({
    op: z.enum(["create", "archive", "subscribe", "unsubscribe"]),
    channel: GroupChannelNameSchema,
    topic: z.string().max(240).optional(),
    alias: GroupAliasSchema.optional(),
  })
  .strict();
export type GroupChannelAction = z.infer<typeof GroupChannelActionSchema>;

export const DispatchGroupCardRequestSchema = z
  .object({
    cardId: z.string().min(1).max(128),
    memberAlias: GroupAliasSchema,
    note: z.string().max(4_000).optional(),
  })
  .strict();
export type DispatchGroupCardRequest = z.infer<typeof DispatchGroupCardRequestSchema>;

export interface ParsedGroupMentions {
  /** Resolved unique member aliases that should be woken by this message. */
  readonly targetAliases: string[];
  /** Raw explicit mention tokens found in body (normalized without `@`). */
  readonly rawMentions: string[];
  /** True when `@all`, `@全体`, `@所有人`, or `@everyone` appeared in the message. */
  readonly mentionAll: boolean;
  /** Resolved non-archived, non-`main` channel names addressed via `@#channel`. */
  readonly channelMentions: string[];
}

const GROUP_ALL_TOKENS = new Set(["all", "everyone", "全体", "所有人"]);
const GROUP_CHANNEL_MENTION_RE =
  /(?:^|[\s(,，。（【\[])@#([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff._-]{0,47})/gu;
const GROUP_AT_MENTION_RE =
  /(?:^|[\s(,，。（【\[])@([^\s@#,，。；;：:！!？?()（）\[\]【】]+)/gu;

/**
 * Single source of truth for parsing `@alias`, `@prefix` (numbered worker groups like `@codex`),
 * `@all` / `@全体` / `@所有人`, and `@#channel` across both daemon routing and UI highlighting.
 */
export function parseGroupMentions(
  body: string,
  members: readonly Pick<GroupMember, "alias" | "channels" | "state">[],
  channels: readonly Pick<GroupChannel, "name" | "archived">[] = [],
  opts: { excludeAlias?: string } = {},
): ParsedGroupMentions {
  const excludeLower = opts.excludeAlias?.trim().toLowerCase();
  const activeMembers = members.filter(
    (m) => m.state !== "removed" && m.state !== "paused" && m.alias.toLowerCase() !== excludeLower,
  );
  const targetSet = new Set<string>();
  const rawSet = new Set<string>();
  const channelSet = new Set<string>();
  let mentionAll = false;

  const activeChannelMap = new Map<string, Pick<GroupChannel, "name" | "archived">>();
  for (const ch of channels) {
    if (!ch.archived && ch.name.toLowerCase() !== GROUP_DEFAULT_CHANNEL) {
      activeChannelMap.set(ch.name.toLowerCase(), ch);
    }
  }

  // 1) Parse `@#channel` mentions first (refuses `@#main`, matching AGY Swarm addressing).
  GROUP_CHANNEL_MENTION_RE.lastIndex = 0;
  let chMatch: RegExpExecArray | null;
  while ((chMatch = GROUP_CHANNEL_MENTION_RE.exec(body)) !== null) {
    const chToken = chMatch[1]!.trim();
    const ch = activeChannelMap.get(chToken.toLowerCase());
    if (!ch) continue;
    channelSet.add(ch.name);
    for (const m of activeMembers) {
      if (m.channels.some((c) => c.toLowerCase() === ch.name.toLowerCase())) {
        targetSet.add(m.alias);
      }
    }
  }

  // 2) Parse `@alias`, `@prefix`, and `@all` / `@全体`.
  GROUP_AT_MENTION_RE.lastIndex = 0;
  let atMatch: RegExpExecArray | null;
  while ((atMatch = GROUP_AT_MENTION_RE.exec(body)) !== null) {
    const raw = atMatch[1]!.trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();

    if (GROUP_ALL_TOKENS.has(lower)) {
      mentionAll = true;
      rawSet.add(raw);
      for (const m of activeMembers) {
        targetSet.add(m.alias);
      }
      continue;
    }

    const exact = activeMembers.find((m) => m.alias.toLowerCase() === lower);
    if (exact) {
      rawSet.add(exact.alias);
      targetSet.add(exact.alias);
      continue;
    }

    // Prefix group expansion (e.g. `@codex` addresses `codex-1`, `codex-2`).
    const prefixMatches = activeMembers.filter((m) => {
      const mLower = m.alias.toLowerCase();
      return mLower.startsWith(`${lower}-`) && /^\d+$/.test(mLower.slice(lower.length + 1));
    });
    if (prefixMatches.length > 0) {
      rawSet.add(raw);
      for (const m of prefixMatches) {
        targetSet.add(m.alias);
      }
    }
  }

  return {
    targetAliases: [...targetSet],
    rawMentions: [...rawSet],
    mentionAll,
    channelMentions: [...channelSet],
  };
}

/** Single canonical collision-free mirror session ID derived from immutable `memberInstanceId`. */
export function memberMirrorSessionId(groupId: string, memberInstanceId: string): string {
  return `grp_${groupId}_${memberInstanceId}`;
}

/** Suggests clean sequential aliases such as `codex-1`, `codex-2`, `dsh-1`, `agy-1`. */
export function suggestGroupMemberAlias(
  harnessId: string,
  existingAliases: Iterable<string>,
): string {
  const shortBase =
    harnessId.trim().toLowerCase() === "antigravity"
      ? "agy"
      : harnessId.trim().toLowerCase() === "kimi-code"
        ? "kimi"
        : harnessId
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "") || "member";
  const taken = new Set([...existingAliases].map((a) => a.trim().toLowerCase()));
  for (let n = 1; n <= 999; n += 1) {
    const candidate = `${shortBase}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${shortBase}-${Date.now()}`;
}
