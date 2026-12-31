import { z } from "zod";
import type { RuntimeError, RuntimeErrorKind } from "./kernel.js";

export const AdapterTierSchema = z.enum(["L1", "L2"]);
export type AdapterTier = z.infer<typeof AdapterTierSchema>;

export const HarnessIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);
export type HarnessId = z.infer<typeof HarnessIdSchema>;

export const DirectApiProtocolSchema = z.enum([
  "openai",
  "openai-responses",
  "anthropic",
  "gemini",
]);
export type DirectApiProtocol = z.infer<typeof DirectApiProtocolSchema>;

export const MODEL_INPUT_MODALITIES = ["text", "image", "video", "pdf"] as const;
export const ModelInputModalitySchema = z.enum(MODEL_INPUT_MODALITIES);
export type ModelInputModality = z.infer<typeof ModelInputModalitySchema>;

export const ModelCapabilitiesSchema = z
  .object({
    structuredOutput: z.boolean().default(false),
    nativeWebSearch: z.boolean().default(false),
    midConversationSystem: z.boolean().default(false),
  })
  .strict();
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export const ReasoningLevelTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, "Reasoning level must be alphanumeric (._- allowed)");

export const ReasoningParamMappingSchema = z.record(z.string(), z.unknown());
export type ReasoningParamMapping = z.infer<typeof ReasoningParamMappingSchema>;

export const ThinkingConfigSchema = z
  .object({
    mode: z.enum(["none", "effort", "budget", "enabled"]).default("none"),
    effort: ReasoningLevelTokenSchema.optional(),
    budgetTokens: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ThinkingConfig = z.infer<typeof ThinkingConfigSchema>;

export const ModelTargetSchema = z
  .object({
    harnessId: HarnessIdSchema,
    providerId: z.string().min(1).max(128),
    modelId: z.string().min(1).max(256),
    thinking: ThinkingConfigSchema.optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    contextWindow: z.number().int().positive().optional(),
    vision: z.boolean().optional(),
    inputModalities: z.array(ModelInputModalitySchema).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
  })
  .strict();
export type ModelTarget = z.infer<typeof ModelTargetSchema>;

export const ProviderModelEntrySchema = z
  .object({
    id: z.string().min(1).max(256),
    enabled: z.boolean().default(true),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    vision: z.boolean().default(false),
    inputModalities: z.array(ModelInputModalitySchema).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningLevels: z.array(ReasoningLevelTokenSchema).optional(),
    reasoningParamMapping: ReasoningParamMappingSchema.optional(),
  })
  .strict();
export type ProviderModelEntry = z.infer<typeof ProviderModelEntrySchema>;

export const ProviderProfileSchema = z
  .object({
    id: z.string().min(1).max(128),
    displayName: z.string().min(1).max(128),
    protocol: DirectApiProtocolSchema,
    baseUrl: z.string().url().max(1_024),
    apiKey: z.string().max(512).optional(),
    apiKeyEnvVar: z.string().max(128).optional(),
    defaultModel: z.string().min(1).max(256),
    models: z.array(ProviderModelEntrySchema).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    thinking: ThinkingConfigSchema.optional(),
    vision: z.boolean().default(false),
    source: z.string().max(64).optional(),
  })
  .strict();
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export const PermissionCeilingSchema = z.enum(["read-only", "workspace-write", "workspace-exec"]);
export type PermissionCeiling = z.infer<typeof PermissionCeilingSchema>;

export const PermissionPolicySchema = z.enum(["ask", "auto-edit", "full-auto", "read-only"]);
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

/** Authoritative total order for runtime permission delegation: `read-only < ask < auto-edit < full-auto`. */
export const PERMISSION_POLICY_RANK: Readonly<Record<PermissionPolicy, number>> = {
  "read-only": 0,
  ask: 1,
  "auto-edit": 2,
  "full-auto": 3,
};

/** Enforces monotonic permission delegation strictly on `PermissionPolicy` (`child <= parent`). */
export function canDelegatePermissionPolicy(
  parentPolicy: PermissionPolicy,
  childPolicy: PermissionPolicy,
): boolean {
  return PERMISSION_POLICY_RANK[childPolicy] <= PERMISSION_POLICY_RANK[parentPolicy];
}

/** Clamps a requested permission policy so it never exceeds `ceiling`. */
export function clampPermissionPolicy(
  requested: PermissionPolicy,
  ceiling: PermissionPolicy,
): PermissionPolicy {
  return PERMISSION_POLICY_RANK[requested] <= PERMISSION_POLICY_RANK[ceiling]
    ? requested
    : ceiling;
}

/** Maps a `PermissionPolicy` onto its runtime `PermissionCeiling`. */
export function permissionPolicyToCeiling(policy: PermissionPolicy): PermissionCeiling {
  if (policy === "read-only") return "read-only";
  if (policy === "full-auto") return "workspace-exec";
  return "workspace-write";
}

export const HarnessTransportSchema = z.enum([
  "acp-stdio",
  "zcode-app-server",
  "host-mcp-pull",
  "claude-stream-json",
  "codex-app-server",
]);
export type HarnessTransport = z.infer<typeof HarnessTransportSchema>;

export const SessionRecordSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    harnessId: HarnessIdSchema,
    runtimeTier: AdapterTierSchema,
    modelTarget: ModelTargetSchema,
    nativeSessionId: z.string().max(256).optional(),
    nativeDeepLink: z.string().max(512).optional(),
    cwd: z.string().min(1).max(1_024),
    workspaceMode: z.enum(["inherit", "share", "branch"]).default("inherit"),
    workspacePath: z.string().max(1_024).optional(),
    status: z.enum(["idle", "running", "waiting", "completed", "failed", "cancelled"]),
    mode: z.string().max(64).optional(),
    scopeId: z.string().max(256).optional(),
    parentSessionId: z.string().max(256).optional(),
    bridgeTaskId: z.string().max(128).optional(),
    role: z.string().max(128).optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export interface AdapterCapabilities {
  readonly harnessId: HarnessId;
  readonly displayName: string;
  readonly tiers: readonly AdapterTier[];
  readonly nativeRuntimeAvailable: boolean;
  readonly nativeUiPushAvailable: boolean;
  readonly supportsNativeDeepLink: boolean;
  readonly ownedModelPrefixes: readonly string[];
  /**
   * Optional marker for adapters that own no long-lived local process or in-memory cached OAuth token
   * (so `usage_limit`/`auth` failures do not require process teardown before credential refresh).
   */
  readonly statelessRuntime?: boolean;
}

export interface SpawnSessionInput {
  sessionId: string;
  cwd: string;
  modelTarget: ModelTarget;
  systemPrompt?: string;
  permission?: PermissionCeiling;
  permissionPolicy?: PermissionPolicy;
  disallowedTools?: readonly string[];
  parentSessionId?: string;
  role?: string;
  /** Additional sanitized environment variables injected into the spawned child process. */
  envOverrides?: Record<string, string>;
}

export interface ResumeSessionInput {
  sessionId: string;
  nativeSessionId: string;
  cwd: string;
  modelTarget?: ModelTarget;
  permission?: PermissionCeiling;
  permissionPolicy?: PermissionPolicy;
  parentSessionId?: string;
  role?: string;
  /** Additional sanitized environment variables injected into the resumed child process. */
  envOverrides?: Record<string, string>;
  /**
   * When true (strictly for native Agent Harness sessions participating in `plexus-group` or
   * attached non-destructively via `plexus-bridge` `attached_native`), the adapter MUST skip
   * Plexus session isolation and MUST NOT impose any permission policy, sandbox downgrade, or
   * tool denylist onto the native session.
   */
  nativeUnrestricted?: boolean;
  /**
   * When true (for Plexus-owned workflow actor sessions), the adapter MUST resume strictly
   * inside the isolated Plexus overlay and MUST NEVER fall back to user desktop transports
   * (such as native desktop ACP, Sidecar, Connect, or desktop CLI).
   */
  nativeIsolatedOnly?: boolean;
}

export interface ForkSessionInput {
  sourceSessionId: string;
  sourceNativeSessionId: string;
  newSessionId: string;
  cwd: string;
  modelTarget?: ModelTarget;
  permission?: PermissionCeiling;
  permissionPolicy?: PermissionPolicy;
  parentSessionId?: string;
  role?: string;
  /** Optional native turn identifier to fork through (inclusive) when supported by the runtime. */
  lastTurnId?: string;
  /** Additional sanitized environment variables injected into the forked child process. */
  envOverrides?: Record<string, string>;
}

export interface SendTurnAttachmentFile {
  name: string;
  mimeType?: string;
  size?: number;
  path?: string;
  textContent?: string;
  base64Data?: string;
}

export interface SendTurnInput {
  sessionId: string;
  prompt: string;
  images?: Array<{ mimeType: string; base64Data: string; name?: string; size?: number }>;
  files?: SendTurnAttachmentFile[];
  skills?: string[];
  outputSchema?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface RuntimePermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface RuntimePermissionRequest {
  requestId: string;
  sessionId: string;
  parentSessionId?: string;
  title: string;
  toolCall?: Record<string, unknown>;
  options: RuntimePermissionOption[];
}

export type RuntimePermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface RuntimeUserInputOption {
  label: string;
  description?: string;
  value?: string;
}

export interface RuntimeUserInputQuestion {
  id: string;
  header?: string;
  question: string;
  options?: RuntimeUserInputOption[];
  allowOther?: boolean;
  isSecret?: boolean;
  multiSelect?: boolean;
  inputType?: "text" | "choice" | "confirm" | "number" | "boolean";
}

export interface RuntimeUserInputRequest {
  requestId: string;
  sessionId: string;
  parentSessionId?: string;
  turnId?: string;
  itemId?: string;
  title: string;
  prompt?: string;
  questions: RuntimeUserInputQuestion[];
  isBlocking: boolean;
  autoResolutionMs?: number | null;
}

export interface RuntimeUserInputAnswerEntry {
  answers: string[];
}

export type RuntimeUserInputResponse =
  | { outcome: "answered"; answers: Record<string, RuntimeUserInputAnswerEntry> }
  | { outcome: "cancelled" };

export type RuntimeEvent =
  | { kind: "token"; data: Record<string, unknown> }
  | { kind: "reasoning"; data: Record<string, unknown> }
  | { kind: "tool_start"; data: Record<string, unknown> }
  | { kind: "tool_end"; data: Record<string, unknown> }
  | { kind: "usage"; data: Record<string, unknown> }
  | { kind: "runtime_request"; data: Record<string, unknown> }
  | { kind: "user_questions"; data: Record<string, unknown> }
  | { kind: "status"; data: Record<string, unknown> };

export interface TurnOutcome {
  status: "completed" | "failed" | "cancelled";
  text: string;
  nativeSessionId?: string;
  lastReasoning?: string;
  stopReason?: string;
  toolCallCount?: number;
  structuredResult?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  modelRequestCount?: number;
  usageSource?: "provider" | "context_estimate";
  error?: string;
  errorClass?: RuntimeErrorKind;
  runtimeError?: RuntimeError;
}

export const ModelReasoningEffortSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ModelReasoningEffort = z.infer<typeof ModelReasoningEffortSchema>;

export const RuntimeCatalogModelSchema = z
  .object({
    value: z.string().min(1).max(512),
    providerId: z.string().min(1).max(128),
    providerLabel: z.string().max(128).optional(),
    modelId: z.string().min(1).max(256),
    label: z.string().min(1).max(256),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    inputModalities: z.array(ModelInputModalitySchema).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    reasoningLevels: z.array(ReasoningLevelTokenSchema).optional(),
    source: z.enum(["native", "provider", "observed"]),
  })
  .strict();
export type RuntimeCatalogModel = z.infer<typeof RuntimeCatalogModelSchema>;

export interface RuntimeDriver {
  readonly harnessId: HarnessId;
  readonly tier: AdapterTier;
  isAvailable(): Promise<boolean>;
  ownsModel(target: ModelTarget): boolean;
  /**
   * Optional zero-side-effect runtime model discovery (read-only CLI / config / cached session).
   * Must never create throwaway conversations or mutate user runtime files.
   */
  listModels?(opts?: { refresh?: boolean }): Promise<RuntimeCatalogModel[]>;
  spawnSession(input: SpawnSessionInput): Promise<SessionRecord>;
  resumeSession?(input: ResumeSessionInput): Promise<SessionRecord>;
  /**
   * Optional native lossless session fork (e.g. Codex `thread/fork`, ACP `session/fork`,
   * Claude `--resume <id> --fork-session`, ZCode `session/fork`).
   * Callers fall back cleanly to transcript copy + `ContextHandoff` when unimplemented or unsupported.
   */
  forkSession?(input: ForkSessionInput): Promise<SessionRecord>;
  sendTurn(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome>;
  /**
   * Optional native turn retry/regenerate hook for runtimes supporting in-place retry
   * without appending a duplicate prompt entry into native session history.
   */
  retryLastTurn?(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome>;
  /**
   * Optional live mid-turn steering hook. Returning `false` explicitly indicates steering is
   * unsupported or no steerable active turn exists, allowing callers to fall back cleanly to
   * serialized queueing or generation-guarded preemption without dropping messages.
   */
  steerTurn?(sessionId: string, prompt: string): Promise<boolean | void>;
  respondRequest?(requestId: string, decision: RuntimePermissionDecision): Promise<void>;
  cancelSession(sessionId: string): Promise<void>;
  terminateSession?(sessionId: string): Promise<void>;
  getSessionStatus(sessionId: string): Promise<SessionRecord | undefined>;
  dispose?(): Promise<void> | void;
  [Symbol.asyncDispose]?(): Promise<void>;
}

export interface UiSurfacePlugin {
  readonly harnessId: HarnessId;
  readonly surfaceType: "mcp-app" | "sidecar" | "cordis" | "tui-stream" | "standalone-only";
  describeManifest(): Record<string, unknown>;
}

export interface StaticAdapterDescriptor {
  readonly harnessId: HarnessId;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly ownedModelPrefixes: readonly string[];
  ownsModel(target: ModelTarget): boolean;
}

export interface HarnessAdapter {
  capabilities(): Promise<AdapterCapabilities>;
  /** Pure synchronous, zero-I/O static descriptor used by resume/amend preflight without probing. */
  staticDescriptor?(): StaticAdapterDescriptor;
  runtime: RuntimeDriver;
  uiSurface?: UiSurfacePlugin;
  dispose?(): Promise<void> | void;
  [Symbol.asyncDispose]?(): Promise<void>;
}

export const HarnessModelInjectionSchema = z
  .object({
    mode: z.enum(["none", "openai-env", "anthropic-env", "gemini-env"]).default("none"),
    baseUrlEnv: z.string().max(128).optional(),
    apiKeyEnv: z.string().max(128).optional(),
    modelEnv: z.string().max(128).optional(),
  })
  .strict();
export type HarnessModelInjection = z.infer<typeof HarnessModelInjectionSchema>;

export const HarnessProfileSchema = z
  .object({
    id: HarnessIdSchema,
    displayName: z.string().min(1).max(128),
    transport: HarnessTransportSchema.default("acp-stdio"),
    command: z.string().max(512).default(""),
    args: z.array(z.string().max(256)).default([]),
    cwd: z.string().max(1_024).optional(),
    env: z.record(z.string(), z.string()).optional(),
    modelInjection: HarnessModelInjectionSchema.default({ mode: "none" }),
    permissionPolicy: PermissionPolicySchema.default("auto-edit"),
    advertiseFsWrite: z.boolean().default(false),
    injectPlexusMcp: z.boolean().default(true),
    enabled: z.boolean().default(true),
    defaultForExternalModels: z.boolean().default(false),
  })
  .strict();
export type HarnessProfile = z.infer<typeof HarnessProfileSchema>;

export interface HarnessProbeResult {
  ok: boolean;
  harnessId: HarnessId;
  transport: HarnessTransport;
  commandFound: boolean;
  protocolVersion?: number | string;
  agentInfo?: { name?: string; version?: string; title?: string };
  error?: string;
}

export const AppearanceSettingsSchema = z
  .object({
    theme: z.enum(["slate", "obsidian", "light"]).default("slate"),
    motion: z.enum(["full", "subtle", "reduced"]).default("full"),
    density: z.enum(["comfortable", "compact"]).default("comfortable"),
  })
  .strict();
export type AppearanceSettings = z.infer<typeof AppearanceSettingsSchema>;

export const RuntimeModelCatalogEntrySchema = z
  .object({
    harnessId: HarnessIdSchema,
    displayName: z.string().min(1).max(128),
    transport: HarnessTransportSchema.optional(),
    available: z.boolean(),
    isDefaultExternal: z.boolean(),
    models: z.array(RuntimeCatalogModelSchema),
    probeError: z.string().max(1_024).optional(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RuntimeModelCatalogEntry = z.infer<typeof RuntimeModelCatalogEntrySchema>;

export const RuntimeModelCatalogResponseSchema = z
  .object({
    runtimes: z.array(RuntimeModelCatalogEntrySchema),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RuntimeModelCatalogResponse = z.infer<typeof RuntimeModelCatalogResponseSchema>;

export interface ParsedModelRef {
  harnessId?: string;
  providerId: string;
  modelId: string;
  effort?: string;
  baseValue: string;
  canonical: string;
}

const MODEL_EFFORT_SUFFIX_RE = /\$([a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;

const STANDARD_REASONING_KEYS = new Set([
  "off",
  "disabled",
  "enabled",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "*",
  "default",
]);

const FORBIDDEN_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalizes model input modalities so `"text"` is always included first and `"image"` stays
 * synchronized with legacy `vision: true` declarations when `inputModalities` is absent.
 */
export function normalizeModelInputModalities(input?: {
  inputModalities?: readonly ModelInputModality[];
  vision?: boolean;
}): ModelInputModality[] {
  const present = new Set<ModelInputModality>(["text"]);
  if (input?.inputModalities && input.inputModalities.length > 0) {
    for (const mod of input.inputModalities) {
      if ((MODEL_INPUT_MODALITIES as readonly string[]).includes(mod)) {
        present.add(mod);
      }
    }
  } else if (input?.vision) {
    present.add("image");
  }
  return MODEL_INPUT_MODALITIES.filter((mod) => present.has(mod));
}

/**
 * Deduplicates reasoning levels case-insensitively while strictly preserving user-defined
 * low-to-high ordering.
 */
export function normalizeOrderedReasoningLevels(
  levels?: readonly string[],
): string[] | undefined {
  if (!levels || levels.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of levels) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export interface ResolvedProviderModelConfig {
  id: string;
  enabled: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities: ModelInputModality[];
  vision: boolean;
  capabilities: ModelCapabilities;
  reasoningLevels?: string[];
  reasoningParamMapping?: ReasoningParamMapping;
}

/**
 * Resolves effective per-model configuration by overlaying a matching `ProviderModelEntry`
 * onto provider-level defaults.
 */
export function resolveProviderModelConfig(
  profile: ProviderProfile | undefined,
  modelId: string,
): ResolvedProviderModelConfig | undefined {
  if (!profile) return undefined;
  const targetId = modelId.trim();
  const entry = profile.models?.find(
    (m) => m.id === targetId || `${profile.id}/${m.id}` === targetId,
  );
  const inputModalities = normalizeModelInputModalities(
    entry
      ? { inputModalities: entry.inputModalities, vision: entry.vision }
      : { vision: profile.vision },
  );
  const reasoningLevels = normalizeOrderedReasoningLevels(entry?.reasoningLevels);
  const contextWindow = entry?.contextWindow ?? profile.contextWindow;
  const maxOutputTokens = entry?.maxOutputTokens ?? profile.maxOutputTokens;
  const capabilities: ModelCapabilities = {
    structuredOutput: entry?.capabilities?.structuredOutput ?? false,
    nativeWebSearch: entry?.capabilities?.nativeWebSearch ?? false,
    midConversationSystem: entry?.capabilities?.midConversationSystem ?? false,
  };
  return {
    id: entry?.id ?? (targetId || profile.defaultModel),
    enabled: entry?.enabled ?? true,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    inputModalities,
    vision: inputModalities.includes("image"),
    capabilities,
    ...(reasoningLevels ? { reasoningLevels } : {}),
    ...(entry?.reasoningParamMapping
      ? { reasoningParamMapping: entry.reasoningParamMapping }
      : {}),
  };
}

function substituteReasoningTemplate(value: unknown, level: string): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*(?:reasoningLevel|level)\s*\}\}/g, level);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteReasoningTemplate(item, level));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
      out[k] = substituteReasoningTemplate(v, level);
    }
    return out;
  }
  return value;
}

function containsReasoningPlaceholder(value: unknown): boolean {
  if (typeof value === "string") {
    return /\{\{\s*(?:reasoningLevel|level)\s*\}\}/.test(value);
  }
  if (Array.isArray(value)) {
    return value.some(containsReasoningPlaceholder);
  }
  if (isPlainObject(value)) {
    return Object.values(value).some(containsReasoningPlaceholder);
  }
  return false;
}

/**
 * Pure, zero-eval resolver for declarative `reasoningParamMapping` JSON objects.
 * Supports both per-level keyed objects (`{ "low": {...}, "max": {...}, "*": {...} }`)
 * and direct payload templates (`{ "output_config": { "effort": "{{reasoningLevel}}" } }`).
 */
export function resolveReasoningRequestParams(
  mapping: ReasoningParamMapping | undefined,
  level: string | undefined,
  configuredLevels?: readonly string[],
): Record<string, unknown> | undefined {
  if (!mapping || !isPlainObject(mapping)) return undefined;
  const entries = Object.entries(mapping).filter(([k]) => !FORBIDDEN_MERGE_KEYS.has(k));
  if (entries.length === 0) return undefined;
  const rawLevel = level?.trim();
  if (!rawLevel) return undefined;
  const normalizedLevel = rawLevel.toLowerCase();

  // 1. Direct level-keyed match (case-insensitive)
  for (const [key, val] of entries) {
    if (key.toLowerCase() === normalizedLevel && isPlainObject(val)) {
      return substituteReasoningTemplate(val, rawLevel) as Record<string, unknown>;
    }
  }

  // 2. Wildcard / default branch inside a level-keyed map
  for (const fallbackKey of ["*", "default"]) {
    const found = entries.find(([k, v]) => k.toLowerCase() === fallbackKey && isPlainObject(v));
    if (found) {
      return substituteReasoningTemplate(found[1], rawLevel) as Record<string, unknown>;
    }
  }

  // 3. Detect level-keyed maps so unmatched levels never leak level keys into API payloads
  const configuredSet = new Set(
    (configuredLevels ?? []).map((lvl) => lvl.trim().toLowerCase()).filter(Boolean),
  );
  const looksLikeLevelMap = entries.every(
    ([k, v]) =>
      isPlainObject(v) &&
      (STANDARD_REASONING_KEYS.has(k.toLowerCase()) || configuredSet.has(k.toLowerCase())),
  );
  if (looksLikeLevelMap) {
    return undefined;
  }

  // 4. Direct payload or template object (omit when explicitly turned off)
  if (normalizedLevel === "off" || normalizedLevel === "disabled") {
    return undefined;
  }
  if (containsReasoningPlaceholder(mapping) || entries.length > 0) {
    return substituteReasoningTemplate(mapping, rawLevel) as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Immutable prototype-safe deep merge for plain JSON objects.
 */
export function deepMergePlainObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
    const prev = out[key];
    if (isPlainObject(prev) && isPlainObject(val)) {
      out[key] = deepMergePlainObjects(prev, val);
    } else if (Array.isArray(val)) {
      out[key] = [...val];
    } else if (isPlainObject(val)) {
      out[key] = deepMergePlainObjects({}, val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

export function formatModelRef(parts: {
  harnessId?: string;
  providerId?: string;
  modelId: string;
  effort?: string;
}): string {
  const modelId = parts.modelId.trim();
  if (!modelId) return "";
  const harnessId = parts.harnessId?.trim();
  const providerId = parts.providerId?.trim();
  const effort = parts.effort?.trim().toLowerCase();
  const effortSuffix = effort ? `$${effort}` : "";

  if (harnessId) {
    const prov = providerId || harnessId;
    return `${harnessId}:${prov}/${modelId}${effortSuffix}`;
  }
  if (providerId && providerId !== "default") {
    return `${providerId}/${modelId}${effortSuffix}`;
  }
  return `${modelId}${effortSuffix}`;
}

export function parseModelRef(
  raw: string,
  opts?: {
    knownHarnessIds?: readonly string[];
    defaultExternalHarnessId?: string;
    knownProviderIds?: readonly string[];
  },
): ParsedModelRef {
  const knownHarnesses = new Set((opts?.knownHarnessIds ?? []).map((x) => x.trim()).filter(Boolean));
  const knownProviders = new Set((opts?.knownProviderIds ?? []).map((x) => x.trim()).filter(Boolean));
  const defaultExternal = opts?.defaultExternalHarnessId?.trim() || undefined;

  let trimmed = raw.trim();
  if (!trimmed) {
    return {
      ...(defaultExternal ? { harnessId: defaultExternal } : {}),
      providerId: defaultExternal ?? "default",
      modelId: "",
      baseValue: "",
      canonical: "",
    };
  }

  let effort: string | undefined;
  const effMatch = MODEL_EFFORT_SUFFIX_RE.exec(trimmed);
  if (effMatch?.[1] && effMatch.index > 0) {
    effort = effMatch[1].toLowerCase();
    trimmed = trimmed.slice(0, effMatch.index).trim();
  }

  let harnessId: string | undefined;
  let providerId = "default";
  let modelId = trimmed;

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      harnessId = trimmed.slice(0, colonIdx).trim();
      providerId = harnessId;
      modelId = trimmed.slice(colonIdx + 1).trim();
    } else {
      harnessId = defaultExternal;
      providerId = "default";
      modelId = trimmed;
    }
  } else {
    const head = trimmed.slice(0, slashIdx).trim();
    const rest = trimmed.slice(slashIdx + 1).trim();
    const colonIdx = head.indexOf(":");
    if (colonIdx > 0) {
      harnessId = head.slice(0, colonIdx).trim();
      providerId = head.slice(colonIdx + 1).trim() || harnessId;
      modelId = rest;
    } else if (knownHarnesses.has(head) && !knownProviders.has(head)) {
      harnessId = head;
      providerId = head;
      modelId = rest;
    } else {
      harnessId = defaultExternal;
      providerId = head;
      modelId = rest;
    }
  }

  const baseValue = formatModelRef({ harnessId, providerId, modelId });
  const canonical = formatModelRef({ harnessId, providerId, modelId, effort });
  return {
    ...(harnessId ? { harnessId } : {}),
    providerId,
    modelId,
    ...(effort ? { effort } : {}),
    baseValue,
    canonical,
  };
}
