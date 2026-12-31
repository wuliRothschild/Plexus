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
    projectId: z.string().max(256).optional(),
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
    projectId: z.string().max(256).optional(),
    projectName: z.string().max(256).optional(),
    model: z.string().max(256).optional(),
    turnCount: z.number().int().nonnegative().optional(),
    firstPrompt: z.string().max(4_096).optional(),
    lastReplyPreview: z.string().max(4_096).optional(),
    source: z.string().max(128).optional(),
    reachability: HostSessionReachabilitySchema.optional(),
    bridgeOnline: z.boolean().optional(),
    available: z.boolean(),
    reason: z.string().max(256).optional(),
  })
  .strict();
export type HostSessionPreviewResponse = z.infer<typeof HostSessionPreviewResponseSchema>;

export const HostBridgeArgvEncodingSchema = z.enum(["win32_createprocess", "posix_utf8_arg"]);
export type HostBridgeArgvEncoding = z.infer<typeof HostBridgeArgvEncodingSchema>;

export const HostBridgeCapabilitiesSchema = z
  .object({
    resolveSessions: z.boolean().optional(),
    sessionPermissionPolicy: z.boolean().optional(),
    maxMessageChars: z.number().int().positive().optional(),
    maxBodyBytes: z.number().int().positive().optional(),
    argvEncoding: HostBridgeArgvEncodingSchema.optional(),
    maxArgvChars: z.number().int().positive().optional(),
    maxArgvBytes: z.number().int().positive().optional(),
  })
  .strict();
export type HostBridgeCapabilities = z.infer<typeof HostBridgeCapabilitiesSchema>;

export const HostBridgeRuntimeStateSchema = z.enum(["busy", "idle", "unknown"]);
export type HostBridgeRuntimeState = z.infer<typeof HostBridgeRuntimeStateSchema>;

export const HostBridgeTurnOutcomeSchema = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "failed",
  "error",
  "limit",
  "unknown",
]);
export type HostBridgeTurnOutcome = z.infer<typeof HostBridgeTurnOutcomeSchema>;

export const HostBridgeQueueStateSchema = z.enum(["unknown", "empty", "has_items"]);
export type HostBridgeQueueState = z.infer<typeof HostBridgeQueueStateSchema>;

export const HostBridgeResolveSessionResultSchema = HostSessionDescriptorSchema.extend({
  runtimeState: HostBridgeRuntimeStateSchema.optional(),
  lastTurnOutcome: HostBridgeTurnOutcomeSchema.optional(),
  lastTurnEndedAt: z.number().int().nonnegative().optional(),
  waitingCount: z.number().int().nonnegative().optional(),
  queueState: HostBridgeQueueStateSchema.optional(),
  queuePaused: z.boolean().optional(),
  ownQueuedCount: z.number().int().nonnegative().optional(),
  ownQueuedOldestAt: z.number().int().nonnegative().optional(),
  totalQueuedCount: z.number().int().nonnegative().optional(),
}).strict();
export type HostBridgeResolveSessionResult = z.infer<typeof HostBridgeResolveSessionResultSchema>;

export const HostBridgeResolveSessionsResponseSchema = z
  .object({
    ok: z.boolean().optional(),
    sessions: z.array(HostBridgeResolveSessionResultSchema),
  })
  .strict();
export type HostBridgeResolveSessionsResponse = z.infer<
  typeof HostBridgeResolveSessionsResponseSchema
>;

export const HostBridgeSessionUpdateKindSchema = z.enum(["catalog_batch", "lifecycle_event"]);
export type HostBridgeSessionUpdateKind = z.infer<typeof HostBridgeSessionUpdateKindSchema>;

export const HostBridgeEventSchema = z
  .object({
    eventId: z.string().min(1).max(256),
    epoch: z.number().int().nonnegative().optional(),
    type: z.enum(["session.turnEnded"]),
    hostKind: OwnerHostKindSchema.optional(),
    hostSessionId: z.string().min(1).max(256),
    outcome: HostBridgeTurnOutcomeSchema.optional(),
    endedAt: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    error: z.string().max(4_096).optional(),
    session: z
      .object({
        id: z.string().min(1).max(256).optional(),
        state: z.string().max(64).optional(),
        archived: z.boolean().optional(),
        lastTurn: z
          .object({
            outcome: HostBridgeTurnOutcomeSchema.optional(),
            endedAt: z.number().int().nonnegative().optional(),
            durationMs: z.number().int().nonnegative().nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type HostBridgeEvent = z.infer<typeof HostBridgeEventSchema>;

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
    syncBatchId: z.string().min(1).max(128).optional(),
    final: z.boolean().optional(),
    updateKind: HostBridgeSessionUpdateKindSchema.optional(),
    baseCatalogVersion: z.number().int().nonnegative().optional(),
    sourceSeq: z.number().int().nonnegative().optional(),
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
    message: z.string().min(1),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();
export type WakeupCallbackPayload = z.infer<typeof WakeupCallbackPayloadSchema>;

/**
 * Single source of truth determining whether a discovered `HostSessionDescriptor` represents a
 * bindable external native harness session (for Group native members and Bridge `attached_native`).
 * Allows valid native origins including Kettu `user`/`subagent`/`task`/`routine`/`bot_main`/`bot_work`
 * while strictly excluding `plexus`, `unknown`, and archived sessions.
 */
export function isBindableNativeHostSession(
  desc: Pick<HostSessionDescriptor, "hostKind" | "origin" | "archived">,
): boolean {
  if (desc.archived === true) return false;
  if (desc.hostKind === "plexus" || desc.hostKind === "unknown") return false;
  if (desc.origin === "plexus") return false;
  return true;
}

/** Projects a unified `HostSessionDescriptor` into the wire shape of `NativeHarnessSessionSummary`. */
export function hostSessionToNativeSummary(desc: HostSessionDescriptor): {
  harnessId: string;
  nativeSessionId: string;
  title: string;
  cwd: string;
  updatedAt: number;
  active: boolean;
  projectId?: string;
  projectName?: string;
  model?: string;
  turnCount?: number;
  firstPrompt?: string;
  lastReplyPreview?: string;
  origin?: string;
  parentSessionId?: string;
  archived?: boolean;
  permissionPolicy?: string;
  titleFromContent?: boolean;
  source: string;
} {
  return {
    harnessId: desc.hostKind,
    nativeSessionId: desc.sessionId,
    title: desc.title?.trim() || desc.sessionId,
    cwd: desc.cwd ?? "",
    updatedAt: desc.updatedAt,
    active: desc.reachability === "bridge_confirmed" || desc.bridgeOnline === true,
    ...(desc.projectId ? { projectId: desc.projectId } : {}),
    ...(desc.projectName ? { projectName: desc.projectName } : {}),
    ...(desc.model ? { model: desc.model } : {}),
    ...(desc.turnCount !== undefined ? { turnCount: desc.turnCount } : {}),
    ...(desc.firstPrompt ? { firstPrompt: desc.firstPrompt } : {}),
    ...(desc.lastReplyPreview ? { lastReplyPreview: desc.lastReplyPreview } : {}),
    ...(desc.origin ? { origin: desc.origin } : {}),
    ...(desc.parentSessionId ? { parentSessionId: desc.parentSessionId } : {}),
    ...(desc.archived !== undefined ? { archived: desc.archived } : {}),
    ...(desc.permissionPolicy ? { permissionPolicy: desc.permissionPolicy } : {}),
    ...(desc.titleFromContent !== undefined ? { titleFromContent: desc.titleFromContent } : {}),
    source: desc.source ?? `${desc.hostKind}-discovery`,
  };
}

/** Slices `text` to at most `maxUnits` UTF-16 code units without splitting a surrogate pair. */
export function sliceUtf16Safe(text: string, maxUnits: number): string {
  const limit = Math.max(0, Math.floor(maxUnits));
  if (text.length <= limit) return text;
  let end = limit;
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

/** Measures UTF-8 byte length cleanly without Node-only imports so protocol remains isomorphic. */
export function measureUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Estimates the exact UTF-16 code unit length of a single argument after Windows `CreateProcessW`
 * (`libuv` `quote_cmd_arg`) backslash/quote escaping (including surrounding quotes and NUL).
 */
export function measureWin32QuotedArgvChars(arg: string): number {
  if (arg.length === 0) return 2;
  let needsQuotes = false;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 34) {
      needsQuotes = true;
      break;
    }
  }
  if (!needsQuotes) return arg.length;
  let len = 2; // opening and closing quote
  let backslashes = 0;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg.charCodeAt(i);
    if (ch === 92) {
      backslashes += 1;
    } else if (ch === 34) {
      len += backslashes * 2 + 2;
      backslashes = 0;
    } else {
      len += backslashes + 1;
      backslashes = 0;
    }
  }
  len += backslashes * 2;
  return len;
}

export interface HostTransportBudgetResult {
  readonly ok: boolean;
  readonly reason?: "max_message_chars" | "max_body_bytes" | "max_argv_chars" | "max_argv_bytes";
  readonly actualChars: number;
  readonly actualBodyBytes: number;
  readonly actualArgvChars?: number;
  readonly actualArgvBytes?: number;
  readonly maxMessageChars?: number;
  readonly maxBodyBytes?: number;
  readonly maxArgvChars?: number;
  readonly maxArgvBytes?: number;
}

/**
 * Computes the EXACT UTF-8 byte overhead of a serialized JSON wakeup/dispatch HTTP envelope
 * excluding the JSON-serialized `message` string itself.
 *
 * `validateHostTransportBudget` adds `measureUtf8Bytes(JSON.stringify(message))`, which already
 * includes the two surrounding JSON quote bytes (`""`). Subtracting those 2 quote bytes from the
 * empty-message envelope makes `overhead + utf8Bytes(JSON.stringify(message))` equal the EXACT
 * byte length of `JSON.stringify({ ...envelope, message })` with zero arbitrary reserve.
 */
export function computeJsonEnvelopeOverheadBytes(
  envelopeWithEmptyMessage: Record<string, unknown>,
): number {
  return Math.max(0, measureUtf8Bytes(JSON.stringify(envelopeWithEmptyMessage)) - 2);
}

/**
 * Shared zero-magic-number physical transport budget validator enforcing bridge-declared
 * character, JSON UTF-8 body byte, Windows `CreateProcessW` escaped argv UTF-16, and POSIX
 * single-argument UTF-8 byte ceilings uniformly across Bridge, Group, Workflow, and `attached_native`.
 */
export function validateHostTransportBudget(
  message: string,
  capabilities: HostBridgeCapabilities | undefined,
  opts?: { bodyEnvelopeOverheadBytes?: number },
): HostTransportBudgetResult {
  const actualChars = message.length;
  const serializedMessageBytes = measureUtf8Bytes(JSON.stringify(message));
  const actualBodyBytes = serializedMessageBytes + Math.max(0, opts?.bodyEnvelopeOverheadBytes ?? 0);
  if (!capabilities) {
    return { ok: true, actualChars, actualBodyBytes };
  }

  if (capabilities.maxMessageChars !== undefined && actualChars > capabilities.maxMessageChars) {
    return {
      ok: false,
      reason: "max_message_chars",
      actualChars,
      actualBodyBytes,
      maxMessageChars: capabilities.maxMessageChars,
      maxBodyBytes: capabilities.maxBodyBytes,
      maxArgvChars: capabilities.maxArgvChars,
      maxArgvBytes: capabilities.maxArgvBytes,
    };
  }

  if (capabilities.maxBodyBytes !== undefined && actualBodyBytes > capabilities.maxBodyBytes) {
    return {
      ok: false,
      reason: "max_body_bytes",
      actualChars,
      actualBodyBytes,
      maxMessageChars: capabilities.maxMessageChars,
      maxBodyBytes: capabilities.maxBodyBytes,
      maxArgvChars: capabilities.maxArgvChars,
      maxArgvBytes: capabilities.maxArgvBytes,
    };
  }

  if (capabilities.argvEncoding === "win32_createprocess" && capabilities.maxArgvChars !== undefined) {
    const actualArgvChars = measureWin32QuotedArgvChars(message);
    if (actualArgvChars > capabilities.maxArgvChars) {
      return {
        ok: false,
        reason: "max_argv_chars",
        actualChars,
        actualBodyBytes,
        actualArgvChars,
        maxMessageChars: capabilities.maxMessageChars,
        maxBodyBytes: capabilities.maxBodyBytes,
        maxArgvChars: capabilities.maxArgvChars,
        maxArgvBytes: capabilities.maxArgvBytes,
      };
    }
  }

  if (capabilities.argvEncoding === "posix_utf8_arg" && capabilities.maxArgvBytes !== undefined) {
    const actualArgvBytes = measureUtf8Bytes(message) + 1; // +1 for NUL terminator
    if (actualArgvBytes > capabilities.maxArgvBytes) {
      return {
        ok: false,
        reason: "max_argv_bytes",
        actualChars,
        actualBodyBytes,
        actualArgvBytes,
        maxMessageChars: capabilities.maxMessageChars,
        maxBodyBytes: capabilities.maxBodyBytes,
        maxArgvChars: capabilities.maxArgvChars,
        maxArgvBytes: capabilities.maxArgvBytes,
      };
    }
  }

  return {
    ok: true,
    actualChars,
    actualBodyBytes,
    maxMessageChars: capabilities.maxMessageChars,
    maxBodyBytes: capabilities.maxBodyBytes,
    maxArgvChars: capabilities.maxArgvChars,
    maxArgvBytes: capabilities.maxArgvBytes,
  };
}

/**
 * Slices a raw string to the longest UTF-16-surrogate-safe prefix whose wrapped transport payload
 * fits strictly within `capabilities` (plus optional `maxRawChars`). Uses binary search so exact
 * JSON escaping, UTF-8 byte growth, and Windows `CreateProcessW` backslash/quote growth are respected
 * with zero arbitrary magic numbers.
 */
export function fitRawPrefixToHostTransportBudget(
  rawText: string,
  capabilities: HostBridgeCapabilities | undefined,
  buildPayload: (prefix: string) => string,
  opts?: { maxRawChars?: number; bodyEnvelopeOverheadBytes?: number },
): { prefix: string; nextOffset: number; complete: boolean } {
  const effectiveMaxChars =
    opts?.maxRawChars !== undefined ? Math.min(rawText.length, Math.max(0, opts.maxRawChars)) : rawText.length;

  const snapSurrogate = (idx: number): number => {
    if (idx <= 0 || idx >= rawText.length) return Math.max(0, Math.min(rawText.length, idx));
    const prev = rawText.charCodeAt(idx - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return idx - 1;
    }
    return idx;
  };

  const fullSlice = rawText.slice(0, snapSurrogate(effectiveMaxChars));
  if (
    validateHostTransportBudget(buildPayload(fullSlice), capabilities, {
      bodyEnvelopeOverheadBytes: opts?.bodyEnvelopeOverheadBytes,
    }).ok
  ) {
    return {
      prefix: fullSlice,
      nextOffset: fullSlice.length,
      complete: fullSlice.length >= rawText.length,
    };
  }

  let lo = 0;
  let hi = fullSlice.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const snapped = snapSurrogate(mid);
    if (snapped <= lo) break;
    const candidate = rawText.slice(0, snapped);
    if (
      validateHostTransportBudget(buildPayload(candidate), capabilities, {
        bodyEnvelopeOverheadBytes: opts?.bodyEnvelopeOverheadBytes,
      }).ok
    ) {
      lo = snapped;
    } else {
      hi = snapped - 1;
    }
  }
  const finalPrefix = rawText.slice(0, snapSurrogate(lo));
  return {
    prefix: finalPrefix,
    nextOffset: finalPrefix.length,
    complete: finalPrefix.length >= rawText.length,
  };
}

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
