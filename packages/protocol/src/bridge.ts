import { z } from "zod";
import {
  HarnessIdSchema,
  PermissionPolicySchema,
  type PermissionCeiling,
  type PermissionPolicy,
} from "./adapter.js";
import { OwnerHostKindSchema } from "./host-bridge.js";
import {
  PersistedAttachmentFileSchema,
  PersistedAttachmentImageSchema,
  SessionAttachmentFileSchema,
  SessionAttachmentImageSchema,
} from "./session-transcript.js";

/** Canonical Bridge principal key (`user`, `<host>:<session>`, `task:<id>`, `task:<id>/<host>:<session>`). */
export const BridgePrincipalKeySchema = z.string().min(1).max(320);
export type BridgePrincipalKey = z.infer<typeof BridgePrincipalKeySchema>;

export const BridgeTaskOriginSchema = z.enum(["spawned", "attached_plexus", "attached_native"]);
export type BridgeTaskOrigin = z.infer<typeof BridgeTaskOriginSchema>;

export const BridgeReplyDeliverySchema = z.enum(["inline", "notify_only"]);
export type BridgeReplyDelivery = z.infer<typeof BridgeReplyDeliverySchema>;

export const BridgeExternalDispatchDeliveryModeSchema = z.enum([
  "sent",
  "queued",
  "steered",
  "interrupted",
  "unknown",
]);
export type BridgeExternalDispatchDeliveryMode = z.infer<
  typeof BridgeExternalDispatchDeliveryModeSchema
>;

export const BridgePermissionTierSchema = z.enum(["read", "work", "full"]);
export type BridgePermissionTier = z.infer<typeof BridgePermissionTierSchema>;

/** Projects a granular `PermissionPolicy` down to its compatible legacy `BridgePermissionTier`. */
export function permissionPolicyToBridgeTier(policy: PermissionPolicy): BridgePermissionTier {
  if (policy === "read-only") return "read";
  if (policy === "full-auto") return "full";
  return "work";
}

export const SubagentRoutingModeSchema = z.enum(["native", "plexus_default", "plexus_only"]);
export type SubagentRoutingMode = z.infer<typeof SubagentRoutingModeSchema>;

export const DEFAULT_EXEMPT_BUILTIN_SUBAGENTS = ["browser", "image-generator"] as const;

export const SubagentRoutingPolicySchema = z
  .object({
    mode: SubagentRoutingModeSchema.default("native"),
    defaultTarget: z.string().trim().max(512).optional(),
    defaultTier: BridgePermissionTierSchema.default("work"),
    strictIntercept: z.boolean().default(true),
    exemptBuiltins: z
      .array(z.string().trim().min(1).max(64))
      .max(32)
      .default([...DEFAULT_EXEMPT_BUILTIN_SUBAGENTS]),
  })
  .strict()
  .superRefine((val, ctx) => {
    const target = val.defaultTarget?.trim();
    if (val.mode !== "native" && !target) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["defaultTarget"],
        message: `defaultTarget is required when subagent routing mode is "${val.mode}"`,
      });
    }
    if (target && !/^[a-z0-9][a-z0-9_-]*[:/]/i.test(target)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["defaultTarget"],
        message: `defaultTarget "${target}" must include a runtime or provider prefix (e.g. "harness:provider/model")`,
      });
    }
  });
export type SubagentRoutingPolicy = z.infer<typeof SubagentRoutingPolicySchema>;

export function defaultSubagentRoutingPolicy(): SubagentRoutingPolicy {
  return {
    mode: "native",
    defaultTier: "work",
    strictIntercept: true,
    exemptBuiltins: [...DEFAULT_EXEMPT_BUILTIN_SUBAGENTS],
  };
}

export const BRIDGE_TIER_RANK: Record<BridgePermissionTier, number> = {
  read: 0,
  work: 1,
  full: 2,
};

/** Enforces monotonic permission delegation: children may never exceed their parent's tier. */
export function canDelegateBridgeTier(
  parentTier: BridgePermissionTier,
  childTier: BridgePermissionTier,
): boolean {
  return BRIDGE_TIER_RANK[childTier] <= BRIDGE_TIER_RANK[parentTier];
}

/** Maps a bridge permission tier cleanly onto Plexus runtime permission primitives. */
export function bridgeTierToPermissions(tier: BridgePermissionTier): {
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
} {
  if (tier === "read") {
    return { permission: "read-only", permissionPolicy: "read-only" };
  }
  if (tier === "full") {
    return { permission: "workspace-exec", permissionPolicy: "full-auto" };
  }
  return { permission: "workspace-write", permissionPolicy: "auto-edit" };
}

/** Standard host CLI session environment variables mapped to canonical host names. */
export const HOST_SESSION_ENV_VARS: ReadonlyArray<readonly [envVar: string, hostName: string]> = [
  ["KETTU_SESSION_ID", "kettu"],
  ["CLAUDE_CODE_SESSION_ID", "claude"],
  ["CODEX_THREAD_ID", "codex"],
  ["ANTIGRAVITY_CONVERSATION_ID", "agy"],
  ["CODEBUDDY_SESSION_ID", "codebuddy"],
  ["GROK_SESSION_ID", "grok"],
  ["OPENCODE_SESSION_ID", "opencode"],
  ["PI_SESSION_ID", "pi"],
  ["ZCODE_SESSION_ID", "zcode"],
  ["KIMI_SESSION_ID", "kimi"],
  ["DSH_SESSION_ID", "dsh"],
];

/** Host-specific session and notification variables stripped before spawning any child harness. */
export const STRIP_CHILD_HOST_ENV_VARS: readonly string[] = [
  ...HOST_SESSION_ENV_VARS.map(([envVar]) => envVar),
  "KETTU_MCP_SESSION",
  "KETTU_PERMISSION_MODE",
  "KETTU_HOST_URL",
  "KETTU_API_TOKEN",
  "KETTU_DAEMON_TOKEN",
  "PLEXUS_CALLER",
  "PLEXUS_BRIDGE_TASK_ID",
  "PLEXUS_SESSION_ID",
  "PLEXUS_SCOPED_TOKEN",
  "CODEX_CLIENT_ID",
  "PI_NOTIFY_TOKEN",
];

const HOST_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const TASK_ID_RE = /^[a-zA-Z0-9._-]+$/;

export interface ParsedCallerIdentity {
  readonly raw: string;
  readonly isUser: boolean;
  readonly taskId?: string;
  readonly host?: string;
  readonly hostSessionId?: string;
}

function parseHostSessionPart(part: string): { host: string; hostSessionId: string } {
  const colonIdx = part.indexOf(":");
  if (colonIdx <= 0) {
    throw new Error(`Invalid caller identity "${part}": expected "<host>:<session>"`);
  }
  const host = part.slice(0, colonIdx).trim();
  const hostSessionId = part.slice(colonIdx + 1).trim();
  if (!HOST_NAME_RE.test(host) || host === "task") {
    throw new Error(`Invalid caller host "${host}": must be lowercase alphanumeric/hyphen and not "task"`);
  }
  if (!hostSessionId) {
    throw new Error(`Invalid caller identity "${part}": session ID cannot be empty`);
  }
  return { host, hostSessionId };
}

/**
 * Parses and validates canonical caller identity forms:
 * - `"user"`
 * - `"<host>:<session>"`
 * - `"task:<taskId>"`
 * - `"task:<taskId>/<host>:<session>"`
 */
export function parseCallerIdentity(rawInput: string): ParsedCallerIdentity {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Caller identity cannot be empty");
  }
  if (trimmed === "user") {
    return { raw: "user", isUser: true };
  }
  if (trimmed.startsWith("task:")) {
    const rest = trimmed.slice("task:".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) {
      const taskId = rest.trim();
      if (!taskId || !TASK_ID_RE.test(taskId)) {
        throw new Error(`Invalid task caller identity "${trimmed}"`);
      }
      return { raw: `task:${taskId}`, isUser: false, taskId };
    }
    const taskId = rest.slice(0, slashIdx).trim();
    const hostPart = rest.slice(slashIdx + 1).trim();
    if (!taskId || !TASK_ID_RE.test(taskId)) {
      throw new Error(`Invalid task caller identity "${trimmed}"`);
    }
    const { host, hostSessionId } = parseHostSessionPart(hostPart);
    return {
      raw: `task:${taskId}/${host}:${hostSessionId}`,
      isUser: false,
      taskId,
      host,
      hostSessionId,
    };
  }
  const { host, hostSessionId } = parseHostSessionPart(trimmed);
  return {
    raw: `${host}:${hostSessionId}`,
    isUser: false,
    host,
    hostSessionId,
  };
}

/**
 * Resolves caller identity from environment variables and an optional explicit `--caller` flag.
 * Anti-spoofing invariant: when `PLEXUS_BRIDGE_TASK_ID` is present in `env`, an explicit caller
 * may attach a `<host>:<session>` suffix but may NEVER drop or replace the owning task ID.
 */
export function resolveCallerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  explicitCaller?: string,
): ParsedCallerIdentity {
  const envTaskId = env.PLEXUS_BRIDGE_TASK_ID?.trim() || "";
  const explicit = explicitCaller?.trim() || env.PLEXUS_CALLER?.trim() || "";

  if (envTaskId) {
    if (!TASK_ID_RE.test(envTaskId)) {
      throw new Error(`Invalid PLEXUS_BRIDGE_TASK_ID "${envTaskId}"`);
    }
    if (explicit) {
      const parsed = parseCallerIdentity(explicit);
      if (parsed.isUser) {
        throw new Error(
          `Bridge task "${envTaskId}" cannot impersonate "user" via --caller`,
        );
      }
      if (parsed.taskId && parsed.taskId !== envTaskId) {
        throw new Error(
          `Bridge task "${envTaskId}" cannot spoof another task "${parsed.taskId}" via --caller`,
        );
      }
      if (parsed.host && parsed.hostSessionId) {
        return {
          raw: `task:${envTaskId}/${parsed.host}:${parsed.hostSessionId}`,
          isUser: false,
          taskId: envTaskId,
          host: parsed.host,
          hostSessionId: parsed.hostSessionId,
        };
      }
      return { raw: `task:${envTaskId}`, isUser: false, taskId: envTaskId };
    }
    for (const [envVar, hostName] of HOST_SESSION_ENV_VARS) {
      const sid = env[envVar]?.trim();
      if (sid) {
        return {
          raw: `task:${envTaskId}/${hostName}:${sid}`,
          isUser: false,
          taskId: envTaskId,
          host: hostName,
          hostSessionId: sid,
        };
      }
    }
    return { raw: `task:${envTaskId}`, isUser: false, taskId: envTaskId };
  }

  if (explicit) {
    return parseCallerIdentity(explicit);
  }

  // When running inside a Kettu MCP session, NEVER fall back to foreign host session env vars
  // (e.g. stale ANTIGRAVITY_CONVERSATION_ID inherited from a parent shell).
  if (env.KETTU_MCP_SESSION?.trim() === "1") {
    const kettuSid = env.KETTU_SESSION_ID?.trim();
    if (kettuSid) {
      return {
        raw: `kettu:${kettuSid}`,
        isUser: false,
        host: "kettu",
        hostSessionId: kettuSid,
      };
    }
    return { raw: "user", isUser: true, host: "kettu" };
  }

  for (const [envVar, hostName] of HOST_SESSION_ENV_VARS) {
    const sid = env[envVar]?.trim();
    if (sid) {
      return {
        raw: `${hostName}:${sid}`,
        isUser: false,
        host: hostName,
        hostSessionId: sid,
      };
    }
  }

  return { raw: "user", isUser: true };
}

export const BridgeTaskStatusSchema = z.enum([
  "queued",
  "running",
  "idle",
  "waiting",
  "failed",
  "interrupted",
  "cancelled",
]);
export type BridgeTaskStatus = z.infer<typeof BridgeTaskStatusSchema>;

export const BridgeEventKindSchema = z.enum([
  "spawned",
  "turn_started",
  "steered",
  "turn_ended",
  "question",
  "approval_request",
  "approval_resolved",
  "note",
  "failed",
  "cancelled",
  "interrupted",
  "stalled",
]);
export type BridgeEventKind = z.infer<typeof BridgeEventKindSchema>;

/** Events that wake `wait` and trigger host reminders. Peer `note` CCs ride along on `inbox` without waking `wait`. */
export const ACTIONABLE_BRIDGE_EVENT_KINDS: ReadonlySet<BridgeEventKind> = new Set([
  "turn_ended",
  "question",
  "approval_request",
  "failed",
  "cancelled",
  "interrupted",
  "stalled",
]);

/** Lower number = higher inbox urgency. */
export const BRIDGE_EVENT_PRIORITY: Record<BridgeEventKind, number> = {
  approval_request: 0,
  question: 1,
  failed: 2,
  interrupted: 2,
  stalled: 2,
  cancelled: 3,
  turn_ended: 4,
  note: 5,
  approval_resolved: 6,
  steered: 7,
  turn_started: 8,
  spawned: 9,
};

export const BridgeWorkspaceModeSchema = z.enum(["inherit", "worktree", "share"]);
export type BridgeWorkspaceMode = z.infer<typeof BridgeWorkspaceModeSchema>;

export const BridgeWorkspaceStatusSchema = z.enum(["active", "merged", "conflict", "discarded", "cleaned"]);
export type BridgeWorkspaceStatus = z.infer<typeof BridgeWorkspaceStatusSchema>;

export const QueuedBridgeTurnSchema = z
  .object({
    turnId: z.string().min(1).max(128).optional(),
    prompt: z.string(),
    images: z.array(SessionAttachmentImageSchema).max(12).optional(),
    files: z.array(SessionAttachmentFileSchema).max(24).optional(),
    persistedImages: z.array(PersistedAttachmentImageSchema).max(12).optional(),
    persistedFiles: z.array(PersistedAttachmentFileSchema).max(24).optional(),
    skills: z.array(z.string().min(1).max(128)).max(16).optional(),
    report: z.boolean().default(true),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    tier: BridgePermissionTierSchema.optional(),
    permissionPolicy: PermissionPolicySchema.optional(),
    enqueuedAt: z.number().int().nonnegative(),
    source: z.enum(["spawn", "send", "switch_agent", "tell", "wake"]).optional(),
    redactBusPayload: z.boolean().optional(),
    transcriptPreAppended: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.prompt.trim().length > 0 ||
      (v.images !== undefined && v.images.length > 0) ||
      (v.files !== undefined && v.files.length > 0),
    { message: "QueuedBridgeTurn requires non-empty prompt or at least one attachment" },
  );
export type QueuedBridgeTurn = z.infer<typeof QueuedBridgeTurnSchema>;

export const BridgeTaskRecordSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(256),
    name: z.string().max(128).optional(),
    caller: BridgePrincipalKeySchema,
    ownerHost: OwnerHostKindSchema.optional(),
    ownerSessionId: z.string().max(256).optional(),
    parentTaskId: z.string().max(128).optional(),
    depth: z.number().int().nonnegative(),
    origin: BridgeTaskOriginSchema.default("spawned").optional(),
    harnessId: HarnessIdSchema,
    nativeHarnessId: HarnessIdSchema.optional(),
    nativeSessionId: z.string().max(256).optional(),
    modelRef: z.string().max(512).optional(),
    effort: z.string().max(32).optional(),
    tier: BridgePermissionTierSchema,
    permissionPolicy: PermissionPolicySchema.optional(),
    reportOnTurnEnd: z.boolean().default(true).optional(),
    executionGen: z.number().int().positive().default(1).optional(),
    lastTurnSeq: z.number().int().nonnegative().default(0).optional(),
    cwd: z.string().min(1).max(1_024),
    workspaceMode: BridgeWorkspaceModeSchema.default("inherit").optional(),
    worktreePath: z.string().max(1_024).optional(),
    repoRoot: z.string().max(1_024).optional(),
    baseCommit: z.string().max(128).optional(),
    workspaceStatus: BridgeWorkspaceStatusSchema.optional(),
    filesChanged: z.array(z.string().max(1_024)).optional(),
    diffStat: z.string().optional(),
    status: BridgeTaskStatusSchema,
    stalled: z.boolean().default(false),
    turnsCompleted: z.number().int().nonnegative().default(0),
    queuedMessages: z.number().int().nonnegative().default(0),
    lastResult: z.string().optional(),
    lastError: z.string().optional(),
    timeoutMs: z.number().int().nonnegative().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type BridgeTaskRecord = z.infer<typeof BridgeTaskRecordSchema>;

export const BridgeEventRecordSchema = z
  .object({
    seq: z.number().int().positive(),
    taskId: z.string().min(1).max(128),
    kind: BridgeEventKindSchema,
    recipient: BridgePrincipalKeySchema,
    summary: z.string(),
    body: z.string().optional(),
    turn: z.number().int().nonnegative().optional(),
    refId: z.string().max(128).optional(),
    fromTaskId: z.string().max(128).optional(),
    busEventSeq: z.number().int().positive().optional(),
    wakesWait: z.boolean().default(true),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type BridgeEventRecord = z.infer<typeof BridgeEventRecordSchema>;

export const BridgeSpawnRequestSchema = z
  .object({
    harnessId: HarnessIdSchema.optional(),
    prompt: z.string().min(1),
    cwd: z.string().min(1).max(1_024).optional(),
    fallbackCwd: z.string().min(1).max(1_024).optional(),
    workspaceMode: BridgeWorkspaceModeSchema.optional(),
    caller: BridgePrincipalKeySchema.optional(),
    ownerHost: OwnerHostKindSchema.optional(),
    ownerSessionId: z.string().min(1).max(256).optional(),
    name: z.string().min(1).max(128).optional(),
    role: z.string().min(1).max(128).optional(),
    model: z.string().max(512).optional(),
    effort: z.string().max(32).optional(),
    tier: BridgePermissionTierSchema.optional(),
    permissionPolicy: PermissionPolicySchema.optional(),
    report: z.boolean().default(true).optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
    systemPrompt: z.string().optional(),
  })
  .strict();
export type BridgeSpawnRequest = z.infer<typeof BridgeSpawnRequestSchema>;

export const BridgeRunRequestSchema = BridgeSpawnRequestSchema.extend({
  waitTimeoutMs: z.number().int().nonnegative().max(1_800_000).optional(),
}).strict();
export type BridgeRunRequest = z.infer<typeof BridgeRunRequestSchema>;

export const BridgeMergeRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    dryRun: z.boolean().default(false),
    cleanup: z.boolean().default(true),
    discard: z.boolean().default(false),
  })
  .strict();
export type BridgeMergeRequest = z.infer<typeof BridgeMergeRequestSchema>;

export const BridgeSendRequestSchema = z
  .object({
    prompt: z.string().optional(),
    images: z.array(SessionAttachmentImageSchema).max(12).optional(),
    files: z.array(SessionAttachmentFileSchema).max(24).optional(),
    skills: z.array(z.string().min(1).max(128)).max(16).optional(),
    tier: BridgePermissionTierSchema.optional(),
    permissionPolicy: PermissionPolicySchema.optional(),
    now: z.boolean().default(false),
    report: z.boolean().optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    caller: BridgePrincipalKeySchema.optional(),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict();
export type BridgeSendRequest = z.infer<typeof BridgeSendRequestSchema>;

export const BridgeForkRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    ownerHost: OwnerHostKindSchema.optional(),
    ownerSessionId: z.string().min(1).max(256).optional(),
    harnessId: HarnessIdSchema.optional(),
    name: z.string().min(1).max(128).optional(),
    role: z.string().min(1).max(128).optional(),
    prompt: z.string().optional(),
    model: z.string().max(512).optional(),
    effort: z.string().max(32).optional(),
    tier: BridgePermissionTierSchema.optional(),
    permissionPolicy: PermissionPolicySchema.optional(),
    report: z.boolean().default(true).optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    cwd: z.string().min(1).max(1_024).optional(),
    fallbackCwd: z.string().min(1).max(1_024).optional(),
    workspaceMode: BridgeWorkspaceModeSchema.optional(),
    upToTurn: z.number().int().nonnegative().optional(),
    upToSeq: z.number().int().positive().optional(),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict();
export type BridgeForkRequest = z.infer<typeof BridgeForkRequestSchema>;

export const BridgeWakeRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    prompt: z.string().optional(),
    report: z.boolean().optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict();
export type BridgeWakeRequest = z.infer<typeof BridgeWakeRequestSchema>;

export const BridgeStopRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    cascade: z.boolean().default(true),
  })
  .strict();
export type BridgeStopRequest = z.infer<typeof BridgeStopRequestSchema>;

export const BridgeSwitchAgentRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    harnessId: HarnessIdSchema.optional(),
    model: z.string().max(512).optional(),
    effort: z.string().max(32).optional(),
    summarize: z.boolean().default(true),
    prompt: z.string().optional(),
    report: z.boolean().optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    tier: BridgePermissionTierSchema.optional(),
    permissionPolicy: PermissionPolicySchema.optional(),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict();
export type BridgeSwitchAgentRequest = z.infer<typeof BridgeSwitchAgentRequestSchema>;

export const BridgeAttachRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    ownerHost: OwnerHostKindSchema.optional(),
    ownerSessionId: z.string().min(1).max(256).optional(),
    sessionId: z.string().min(1).max(256).optional(),
    harnessId: HarnessIdSchema.optional(),
    nativeSessionId: z.string().min(1).max(256).optional(),
    name: z.string().min(1).max(128).optional(),
    role: z.string().min(1).max(128).optional(),
    cwd: z.string().min(1).max(1_024).optional(),
    fallbackCwd: z.string().min(1).max(1_024).optional(),
    report: z.boolean().default(true).optional(),
    replyDelivery: BridgeReplyDeliverySchema.optional(),
    maxInlineChars: z.number().int().positive().max(1_000_000).optional(),
    timeoutMs: z.number().int().nonnegative().max(86_400_000).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasPlexusSession = Boolean(val.sessionId?.trim());
    const hasNativeTarget = Boolean(val.harnessId && val.nativeSessionId?.trim());
    if (!hasPlexusSession && !hasNativeTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sessionId"],
        message: "Provide either `sessionId` (existing Plexus session) or both `harnessId` and `nativeSessionId`",
      });
    }
    if (hasPlexusSession && hasNativeTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sessionId"],
        message: "Provide either `sessionId` OR (`harnessId` + `nativeSessionId`), not both",
      });
    }
  });
export type BridgeAttachRequest = z.infer<typeof BridgeAttachRequestSchema>;

export const BridgeDetachRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
  })
  .strict();
export type BridgeDetachRequest = z.infer<typeof BridgeDetachRequestSchema>;

export const BridgeTaskGetResponseSchema = z
  .object({
    ok: z.literal(true),
    task: BridgeTaskRecordSchema.omit({ lastResult: true }),
    reply: z.string().optional(),
    eventSeq: z.number().int().positive().optional(),
    turn: z.number().int().nonnegative().optional(),
    replyOffset: z.number().int().nonnegative(),
    replyLimit: z.number().int().positive(),
    replyTotalChars: z.number().int().nonnegative(),
    replyHasMore: z.boolean(),
    nextOffset: z.number().int().nonnegative().optional(),
    eventExpired: z.boolean().optional(),
  })
  .strict();
export type BridgeTaskGetResponse = z.infer<typeof BridgeTaskGetResponseSchema>;

export const BridgeHistoryTurnSchema = z
  .object({
    turn: z.number().int().nonnegative(),
    user: z.string(),
    assistant: z.string(),
    status: z.string().max(64).optional(),
    startedAt: z.number().int().nonnegative().optional(),
    endedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type BridgeHistoryTurn = z.infer<typeof BridgeHistoryTurnSchema>;

export const BridgeHistoryResponseSchema = z
  .object({
    ok: z.literal(true),
    taskId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(256),
    turns: z.array(BridgeHistoryTurnSchema),
    hasMore: z.boolean(),
    nextBeforeTurn: z.number().int().nonnegative().optional(),
  })
  .strict();
export type BridgeHistoryResponse = z.infer<typeof BridgeHistoryResponseSchema>;

export const BridgeReplyRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    answer: z.string().optional(),
    answers: z.record(z.string().min(1).max(128), z.array(z.string().max(4_096)).max(32)).optional(),
    cancel: z.boolean().optional(),
  })
  .strict();
export type BridgeReplyRequest = z.infer<typeof BridgeReplyRequestSchema>;

export const BridgeTellRequestSchema = z
  .object({
    fromTaskId: z.string().min(1).max(128).optional(),
    targetTask: z.string().min(1).max(128),
    message: z.string().min(1),
    caller: BridgePrincipalKeySchema.optional(),
  })
  .strict();
export type BridgeTellRequest = z.infer<typeof BridgeTellRequestSchema>;

export const BridgeAskRequestSchema = z
  .object({
    question: z.string().min(1),
    context: z.string().optional(),
    caller: BridgePrincipalKeySchema.optional(),
  })
  .strict();
export type BridgeAskRequest = z.infer<typeof BridgeAskRequestSchema>;

/** Maximum single MCP long-poll wait window (ms), safely below typical 180s host MCP timeouts. */
export const MAX_MCP_WAIT_MS = 120_000;

export const BridgeWaitRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    taskIds: z.array(z.string().min(1).max(128)).optional(),
    timeoutMs: z.number().int().nonnegative().max(1_800_000).default(30_000),
    waitAll: z.boolean().optional(),
    includeResults: z.boolean().optional(),
    consumeInbox: z.boolean().optional(),
    /** When true (default for MCP callers), return status="pending" with live task telemetry on window expiry. */
    pendingOnTimeout: z.boolean().optional(),
    /** Original caller-requested timeout before MCP capping (for diagnostic reporting). */
    requestedTimeoutMs: z.number().int().nonnegative().max(1_800_000).optional(),
  })
  .strict();
export type BridgeWaitRequest = z.infer<typeof BridgeWaitRequestSchema>;

export const BridgeInboxRequestSchema = z
  .object({
    caller: BridgePrincipalKeySchema.optional(),
    taskIds: z.array(z.string().min(1).max(128)).optional(),
    maxTokens: z.number().int().min(256).max(100_000).default(4_500),
  })
  .strict();
export type BridgeInboxRequest = z.infer<typeof BridgeInboxRequestSchema>;

/** Deterministic token estimator: 4 ASCII chars = 1 token, 1 non-ASCII char = 1 token. */
export function estimateBridgeTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

/** Escapes literal closing XML tags inside untrusted subagent payloads to prevent boundary spoofing. */
export function escapeBridgeEnvelopeTag(tagName: string, body: string): string {
  const re = new RegExp(`</${tagName}\\s*>`, "gi");
  return body.replace(re, `<\\/${tagName}>`);
}

export function formatBridgeEnvelope(
  tagName: "result" | "question" | "note" | "approval",
  body: string,
  attrs?: Record<string, string | number | undefined>,
): string {
  const attrParts: string[] = [];
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val !== undefined && val !== "") {
        attrParts.push(`${key}="${String(val).replace(/"/g, "&quot;")}"`);
      }
    }
  }
  const open = attrParts.length > 0 ? `<${tagName} ${attrParts.join(" ")}>` : `<${tagName}>`;
  const safeBody = escapeBridgeEnvelopeTag(tagName, body);
  return `${open}\n${safeBody}\n</${tagName}>`;
}

export function truncateBridgeText(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const current = estimateBridgeTokens(text);
  if (current <= maxTokens) return { text, truncated: false };
  const ratio = Math.max(0.1, (maxTokens - 24) / Math.max(1, current));
  const keepChars = Math.max(120, Math.floor(text.length * ratio));
  const headChars = Math.floor(keepChars * 0.65);
  const tailChars = Math.max(40, keepChars - headChars);
  const omitted = text.length - headChars - tailChars;
  return {
    text: `${text.slice(0, headChars)}\n... [truncated ${omitted} chars] ...\n${text.slice(-tailChars)}`,
    truncated: true,
  };
}

export interface PackedInboxItem {
  readonly event: BridgeEventRecord;
  readonly formatted: string;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}

export interface PackedInboxResult {
  readonly items: PackedInboxItem[];
  readonly remainingCount: number;
  readonly estimatedTokens: number;
}

function envelopeTagForEvent(kind: BridgeEventKind): "result" | "question" | "note" | "approval" {
  if (kind === "approval_request") return "approval";
  if (kind === "question") return "question";
  if (kind === "note") return "note";
  return "result";
}

/**
 * Sorts candidate inbox events by urgency (approvals > questions > failures > results > peer CCs),
 * packs within `maxTokens` while guaranteeing at least the highest-priority item is delivered,
 * and escapes closing envelope tags cleanly.
 */
export function packBridgeInboxItems(
  events: readonly BridgeEventRecord[],
  maxTokens = 4_500,
): PackedInboxResult {
  const sorted = [...events].sort((a, b) => {
    const pa = BRIDGE_EVENT_PRIORITY[a.kind] ?? 9;
    const pb = BRIDGE_EVENT_PRIORITY[b.kind] ?? 9;
    if (pa !== pb) return pa - pb;
    return a.seq - b.seq;
  });

  const delivered: PackedInboxItem[] = [];
  let usedTokens = 0;

  for (let i = 0; i < sorted.length; i += 1) {
    const evt = sorted[i]!;
    const tag = envelopeTagForEvent(evt.kind);
    const rawBody = evt.body?.trim() ? evt.body : evt.summary;
    const attrs: Record<string, string | number | undefined> = {
      task: evt.taskId,
      kind: evt.kind,
      seq: evt.seq,
      ...(evt.turn !== undefined ? { turn: evt.turn } : {}),
      ...(evt.refId ? { ref: evt.refId } : {}),
      ...(evt.fromTaskId ? { from: evt.fromTaskId } : {}),
    };

    const fullEnvelope = formatBridgeEnvelope(tag, rawBody, attrs);
    const fullTokens = estimateBridgeTokens(fullEnvelope);

    if (delivered.length === 0) {
      if (fullTokens <= maxTokens) {
        delivered.push({ event: evt, formatted: fullEnvelope, estimatedTokens: fullTokens, truncated: false });
        usedTokens += fullTokens;
      } else {
        const { text: clipped, truncated } = truncateBridgeText(rawBody, Math.max(200, maxTokens - 32));
        const clippedEnv = formatBridgeEnvelope(tag, clipped, attrs);
        const clippedTokens = estimateBridgeTokens(clippedEnv);
        delivered.push({ event: evt, formatted: clippedEnv, estimatedTokens: clippedTokens, truncated });
        usedTokens += clippedTokens;
      }
      continue;
    }

    if (usedTokens + fullTokens > maxTokens) {
      break;
    }
    delivered.push({ event: evt, formatted: fullEnvelope, estimatedTokens: fullTokens, truncated: false });
    usedTokens += fullTokens;
  }

  return {
    items: delivered,
    remainingCount: Math.max(0, sorted.length - delivered.length),
    estimatedTokens: usedTokens,
  };
}
