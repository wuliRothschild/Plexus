import { z } from "zod";
import { PermissionPolicySchema } from "./adapter.js";

export const OwnerHostKindSchema = z.enum([
  "antigravity",
  "kettu",
  "plexus",
  "codex",
  "claude",
  "dsh",
  "zcode",
  "kimi-code",
  "hermes",
  "opencode",
  "unknown",
]);
export type OwnerHostKind = z.infer<typeof OwnerHostKindSchema>;

const OWNER_HOST_ALIASES: Readonly<Record<string, OwnerHostKind>> = {
  agy: "antigravity",
  antigravity: "antigravity",
  kettu: "kettu",
  plexus: "plexus",
  codex: "codex",
  claude: "claude",
  "claude-code": "claude",
  dsh: "dsh",
  zcode: "zcode",
  kimi: "kimi-code",
  "kimi-code": "kimi-code",
  hermes: "hermes",
  opencode: "opencode",
  unknown: "unknown",
};

/** Normalizes host aliases (`agy` -> `antigravity`, `kimi` -> `kimi-code`, etc.) into canonical `OwnerHostKind`. */
export function normalizeOwnerHostKind(raw?: string | null): OwnerHostKind | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  return OWNER_HOST_ALIASES[trimmed];
}

export const OwnerTargetSchema = z
  .object({
    host: OwnerHostKindSchema,
    sessionId: z.string().min(1).max(256),
    label: z.string().max(256).optional(),
    nativeConversationId: z.string().max(256).optional(),
  })
  .strict();
export type OwnerTarget = z.infer<typeof OwnerTargetSchema>;

export const HostSessionOriginSchema = z.enum([
  "user",
  "subagent",
  "task",
  "routine",
  "bot_main",
  "bot_work",
  "native",
  "plexus",
]);
export type HostSessionOrigin = z.infer<typeof HostSessionOriginSchema>;

export const HostSessionReachabilitySchema = z.enum([
  "bridge_confirmed",
  "native_unverified",
  "offline",
]);
export type HostSessionReachability = z.infer<typeof HostSessionReachabilitySchema>;

export const HostSessionDescriptorSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    hostKind: OwnerHostKindSchema,
    bridgeId: z.string().min(1).max(128).optional(),
    title: z.string().max(512).optional(),
    cwd: z.string().max(1_024).optional(),
    projectName: z.string().max(256).optional(),
    origin: HostSessionOriginSchema.optional(),
    parentSessionId: z.string().max(256).optional(),
    archived: z.boolean().optional(),
    permissionPolicy: PermissionPolicySchema.optional(),
    model: z.string().max(256).optional(),
    turnCount: z.number().int().nonnegative().optional(),
    firstPrompt: z.string().max(2_048).optional(),
    lastReplyPreview: z.string().max(2_048).optional(),
    source: z.string().max(128).optional(),
    bridgeOnline: z.boolean().optional(),
    hostOnline: z.boolean().optional(),
    reachability: HostSessionReachabilitySchema.optional(),
    titleFromContent: z.boolean().optional(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type HostSessionDescriptor = z.infer<typeof HostSessionDescriptorSchema>;

export const HostSessionsHostMetaSchema = z
  .object({
    count: z.number().int().nonnegative(),
    truncated: z.boolean(),
    readError: z.string().max(512).optional(),
  })
  .strict();
export type HostSessionsHostMeta = z.infer<typeof HostSessionsHostMetaSchema>;

export const HostSessionPreviewResponseSchema = z
  .object({
    hostKind: OwnerHostKindSchema,
    sessionId: z.string().min(1).max(256),
    title: z.string().max(512).optional(),
    cwd: z.string().max(1_024).optional(),
    projectName: z.string().max(256).optional(),
    model: z.string().max(256).optional(),
    turnCount: z.number().int().nonnegative().optional(),
    firstPrompt: z.string().max(4_096).optional(),
    lastReplyPreview: z.string().max(4_096).optional(),
    source: z.string().max(128).optional(),
    available: z.boolean(),
    reason: z.string().max(256).optional(),
  })
  .strict();
export type HostSessionPreviewResponse = z.infer<typeof HostSessionPreviewResponseSchema>;

export const HostBridgeCapabilitiesSchema = z
  .object({
    resolveSessions: z.boolean().optional(),
    sessionPermissionPolicy: z.boolean().optional(),
  })
  .strict();
export type HostBridgeCapabilities = z.infer<typeof HostBridgeCapabilitiesSchema>;

export const HostBridgeRegistrationSchema = z
  .object({
    bridgeId: z.string().min(1).max(128),
    hostKind: OwnerHostKindSchema,
    callbackUrl: z.string().url().max(1_024),
    callbackToken: z.string().min(16).max(512),
    pid: z.number().int().positive().optional(),
    version: z.string().max(64).optional(),
    heartbeatIntervalMs: z.number().int().min(5_000).max(3_600_000).optional(),
    leaseTtlMs: z.number().int().min(15_000).max(7_200_000).optional(),
    epoch: z.number().int().nonnegative().optional(),
    capabilities: HostBridgeCapabilitiesSchema.optional(),
    sessions: z.array(HostSessionDescriptorSchema).max(500).optional(),
  })
  .strict();
export type HostBridgeRegistration = z.infer<typeof HostBridgeRegistrationSchema>;

export const HostBridgeHeartbeatSchema = z
  .object({
    epoch: z.number().int().nonnegative().optional(),
    sessions: z.array(HostSessionDescriptorSchema).max(500).optional(),
  })
  .strict();
export type HostBridgeHeartbeat = z.infer<typeof HostBridgeHeartbeatSchema>;

export const HostBridgeSessionsUpdateSchema = z
  .object({
    epoch: z.number().int().nonnegative().optional(),
    replace: z.boolean().default(true),
    sessions: z.array(HostSessionDescriptorSchema).max(500),
  })
  .strict();
export type HostBridgeSessionsUpdate = z.infer<typeof HostBridgeSessionsUpdateSchema>;

/** Sanitized bridge status exposed over GET APIs (never includes `callbackToken`). */
export const HostBridgeSummarySchema = z
  .object({
    bridgeId: z.string().min(1).max(128),
    hostKind: OwnerHostKindSchema,
    callbackUrl: z.string().url().max(1_024),
    pid: z.number().int().positive().optional(),
    version: z.string().max(64).optional(),
    heartbeatIntervalMs: z.number().int().positive(),
    leaseTtlMs: z.number().int().positive(),
    epoch: z.number().int().nonnegative(),
    status: z.enum(["online", "stale"]),
    sessionCount: z.number().int().nonnegative(),
    capabilities: HostBridgeCapabilitiesSchema.optional(),
    registeredAt: z.number().int().nonnegative(),
    lastHeartbeatAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type HostBridgeSummary = z.infer<typeof HostBridgeSummarySchema>;

export const WorkflowOwnerBridgeStatusSchema = z.enum([
  "online",
  "offline",
  "local",
  "unassigned",
]);
export type WorkflowOwnerBridgeStatus = z.infer<typeof WorkflowOwnerBridgeStatusSchema>;

export const WorkflowOwnerViewSchema = z
  .object({
    host: OwnerHostKindSchema,
    sessionId: z.string().max(256).optional(),
    label: z.string().max(256).optional(),
    ownerVersion: z.number().int().positive(),
    bridgeStatus: WorkflowOwnerBridgeStatusSchema,
  })
  .strict();
export type WorkflowOwnerView = z.infer<typeof WorkflowOwnerViewSchema>;

export const WakeupDeliveryStateSchema = z.enum([
  "idle",
  "delivered",
  "retrying",
  "offline",
  "target_missing",
  "dead_letter",
]);
export type WakeupDeliveryState = z.infer<typeof WakeupDeliveryStateSchema>;

export const WakeupStatusSummarySchema = z
  .object({
    state: WakeupDeliveryStateSchema,
    lastWakeId: z.string().max(512).optional(),
    lastError: z.string().max(2_048).optional(),
    attempts: z.number().int().nonnegative().optional(),
    updatedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WakeupStatusSummary = z.infer<typeof WakeupStatusSummarySchema>;

export const RebindWorkflowOwnerRequestSchema = z
  .object({
    ownerHost: OwnerHostKindSchema,
    ownerSessionId: z.string().trim().min(1).max(256),
    ownerLabel: z.string().trim().max(256).optional(),
    notifyNewOwner: z.boolean().default(false),
    replayPending: z.boolean().default(true),
    expectedOwnerVersion: z.number().int().positive().optional(),
  })
  .strict();
export type RebindWorkflowOwnerRequest = z.infer<typeof RebindWorkflowOwnerRequestSchema>;

export const WakeupCallbackPayloadSchema = z
  .object({
    wakeId: z.string().min(1).max(512),
    eventSeq: z.number().int().nonnegative(),
    eventType: z.string().min(1).max(128),
    ownerHost: OwnerHostKindSchema,
    sessionId: z.string().min(1).max(256),
    runId: z.string().max(256).optional(),
    runName: z.string().max(256).optional(),
    message: z.string().min(1).max(65_536),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();
export type WakeupCallbackPayload = z.infer<typeof WakeupCallbackPayloadSchema>;

/** Validates that a bridge callback URL targets loopback strictly (no public/LAN SSRF). */
export function isLoopbackCallbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Derives a sibling endpoint URL (`health`, `resolve-sessions`) from a bridge `callbackUrl`
 * while preserving any path prefix (such as Kettu `network.listen`'s `/<secret>` prefix).
 */
export function deriveBridgeSiblingUrl(callbackUrl: string, siblingLeaf: string): string {
  const parsed = new URL(callbackUrl);
  const cleanLeaf = siblingLeaf.replace(/^\/+/, "");
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (trimmedPath.endsWith("/wakeup")) {
    parsed.pathname = `${trimmedPath.slice(0, -"/wakeup".length)}/${cleanLeaf}`;
  } else {
    const lastSlash = trimmedPath.lastIndexOf("/");
    const baseDir = lastSlash >= 0 ? trimmedPath.slice(0, lastSlash) : "";
    parsed.pathname = `${baseDir}/${cleanLeaf}`;
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}
