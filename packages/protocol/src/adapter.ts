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

export const ThinkingConfigSchema = z
  .object({
    mode: z.enum(["none", "effort", "budget", "enabled"]).default("none"),
    effort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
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
    reasoningLevels: z.array(z.string()).optional(),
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

export const HarnessTransportSchema = z.enum(["acp-stdio", "zcode-app-server", "host-mcp-pull"]);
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
    parentSessionId: z.string().max(256).optional(),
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
}

export interface SendTurnAttachmentFile {
  name: string;
  mimeType?: string;
  size?: number;
  path?: string;
  textContent?: string;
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

export type RuntimeEvent =
  | { kind: "token"; data: Record<string, unknown> }
  | { kind: "reasoning"; data: Record<string, unknown> }
  | { kind: "tool_start"; data: Record<string, unknown> }
  | { kind: "tool_end"; data: Record<string, unknown> }
  | { kind: "usage"; data: Record<string, unknown> }
  | { kind: "runtime_request"; data: Record<string, unknown> }
  | { kind: "status"; data: Record<string, unknown> };

export interface TurnOutcome {
  status: "completed" | "failed" | "cancelled";
  text: string;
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
    reasoningLevels: z.array(z.string().min(1).max(32)).optional(),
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
  steerTurn?(sessionId: string, prompt: string): Promise<void>;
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

export interface HarnessAdapter {
  capabilities(): Promise<AdapterCapabilities>;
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

const MODEL_EFFORT_SUFFIX_RE = /\$(off|minimal|low|medium|high|xhigh|max)$/i;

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
