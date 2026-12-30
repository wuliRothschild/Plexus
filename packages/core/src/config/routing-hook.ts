import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PersistedAppSettingsSchema,
  defaultPersistedAppSettings,
  type PersistedAppSettings,
  type SubagentRoutingPolicy,
} from "@plexus/protocol";
import { resolvePlexusPaths, type PlexusPaths } from "./paths.js";

export interface RoutingHookInput {
  hookEventName?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  last_user_input?: string;
  session_id?: string;
  extra?: Record<string, unknown>;
  conversationId?: string;
  lastUserInput?: string;
  cwd?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface RecordedTurnIntent {
  explicitNative: boolean;
  explicitPlexus: boolean;
  updatedAt: number;
  turnId?: string;
}

const TURN_INTENT_TTL_MS = 30 * 60_000;
const TURN_INTENT_MAX_ENTRIES = 64;
const inMemoryTurnIntents = new Map<string, RecordedTurnIntent>();

function extractUserMessageText(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        parts.push(item.trim());
      } else if (item && typeof item === "object") {
        const text = (item as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) {
          parts.push(text.trim());
        }
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return undefined;
}

function turnIntentFilePath(paths: PlexusPaths, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return join(paths.homeDir, "hook-turn-intent", `${hash}.json`);
}

function pruneTurnIntentDir(dir: string, cutoff: number): void {
  try {
    const entries = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = join(dir, name);
        try {
          return { full, mtimeMs: statSync(full).mtimeMs };
        } catch {
          return undefined;
        }
      })
      .filter((e): e is { full: string; mtimeMs: number } => Boolean(e));
    if (entries.length <= TURN_INTENT_MAX_ENTRIES && entries.every((e) => e.mtimeMs >= cutoff)) {
      return;
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < entries.length; i += 1) {
      if (i >= TURN_INTENT_MAX_ENTRIES || entries[i]!.mtimeMs < cutoff) {
        try {
          unlinkSync(entries[i]!.full);
        } catch {
          // Ignore concurrent unlink by another hook process.
        }
      }
    }
  } catch {
    // Best-effort pruning only.
  }
}

function writePerKeyTurnIntent(paths: PlexusPaths, key: string, signal: RecordedTurnIntent): void {
  const dir = join(paths.homeDir, "hook-turn-intent");
  const filePath = turnIntentFilePath(paths, key);
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(signal), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
    pruneTurnIntentDir(dir, Date.now() - TURN_INTENT_TTL_MS);
  } catch {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }
}

function readPerKeyTurnIntent(paths: PlexusPaths, key: string): RecordedTurnIntent | undefined {
  const filePath = turnIntentFilePath(paths, key);
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Partial<RecordedTurnIntent>;
    if (
      typeof rec.explicitNative === "boolean" &&
      typeof rec.explicitPlexus === "boolean" &&
      typeof rec.updatedAt === "number"
    ) {
      return rec as RecordedTurnIntent;
    }
  } catch {
    // Ignore malformed or concurrently rotated file.
  }
  return undefined;
}

function recordTurnIntent(
  hostId: string,
  sessionId: string,
  turnId: string | undefined,
  userPrompt: string,
  extraNativeModelTokens: readonly string[] | undefined,
  paths?: PlexusPaths,
): void {
  const normalizedHost = hostId.trim().toLowerCase();
  const signal: RecordedTurnIntent = {
    explicitNative: isExplicitNativeHostRequest(normalizedHost, userPrompt, extraNativeModelTokens),
    explicitPlexus: EXPLICIT_PLEXUS_RE.test(userPrompt),
    updatedAt: Date.now(),
    ...(turnId ? { turnId } : {}),
  };
  const exactKey = turnId ? `${normalizedHost}::${sessionId}::${turnId}` : undefined;
  const latestKey = `${normalizedHost}::${sessionId}::__latest__`;
  if (exactKey) inMemoryTurnIntents.set(exactKey, signal);
  inMemoryTurnIntents.set(latestKey, signal);
  while (inMemoryTurnIntents.size > TURN_INTENT_MAX_ENTRIES * 2) {
    const oldest = inMemoryTurnIntents.keys().next().value;
    if (oldest === undefined) break;
    inMemoryTurnIntents.delete(oldest);
  }
  if (paths) {
    // Write independent per-key atomic files so concurrent hook processes never overwrite each other.
    if (exactKey) writePerKeyTurnIntent(paths, exactKey, signal);
    writePerKeyTurnIntent(paths, latestKey, signal);
  }
}

function lookupTurnIntent(
  hostId: string,
  sessionId: string,
  turnId: string | undefined,
  paths?: PlexusPaths,
): RecordedTurnIntent | undefined {
  const normalizedHost = hostId.trim().toLowerCase();
  const key = turnId
    ? `${normalizedHost}::${sessionId}::${turnId}`
    : `${normalizedHost}::${sessionId}::__latest__`;
  const cutoff = Date.now() - TURN_INTENT_TTL_MS;
  const mem = inMemoryTurnIntents.get(key);
  if (mem && mem.updatedAt >= cutoff) return mem;
  if (paths) {
    const disk = readPerKeyTurnIntent(paths, key);
    if (disk && disk.updatedAt >= cutoff) {
      inMemoryTurnIntents.set(key, disk);
      return disk;
    }
  }
  return undefined;
}

export interface PreToolUseHookOutput {
  decision: "allow" | "deny";
  reason?: string;
}

export interface SessionStartHookOutput {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
}

export const BUILTIN_SUBAGENT_TOOL_NAMES = new Set([
  "invoke_subagent",
  "agent",
  "task",
  "spawn_agent",
  "spawnagent",
  "subagent_spawn",
  "subagent",
  "delegate_task",
]);

/**
 * Native runtime/model signal patterns per host harness.
 * Used strictly in `plexus_default` mode so that when a user explicitly asks for
 * a model/runtime native to the currently active host, native subagent execution passes through.
 */
const HOST_NATIVE_SIGNALS: Record<string, readonly RegExp[]> = {
  antigravity: [
    /\b(antigravity|agy)\b/i,
    /\bgemini[\s_-]*[0-9]/i,
    /原生\s*(antigravity|agy|子代理)/i,
  ],
  codex: [/\bcodex\b/i, /\bgpt-\d/i, /\bo[34]-/i],
  claude: [/\bclaude\b/i, /\b(sonnet|opus|haiku)\b/i],
  dsh: [/\bdsh\b/i, /\bdeepseek\b/i],
  zcode: [/\bzcode\b/i],
  "kimi-code": [/\bkimi\b/i, /\bmoonshot\b/i],
  hermes: [/\bhermes\b/i, /原生\s*(hermes|子代理)/i],
  opencode: [/\bopencode\b/i],
};

const EXPLICIT_PLEXUS_RE = /\bplexus\b/i;

/**
 * Loads `PersistedAppSettings` directly from disk in <10ms without starting `PlexusDaemon`.
 * Fails safe to defaults if the file does not exist or cannot be parsed.
 */
export function readPersistedSettingsOffline(
  paths?: PlexusPaths,
  env: NodeJS.ProcessEnv = process.env,
): PersistedAppSettings {
  const resolved = paths ?? resolvePlexusPaths({ env });
  if (!existsSync(resolved.settingsConfigPath)) {
    return defaultPersistedAppSettings();
  }
  try {
    const raw = readFileSync(resolved.settingsConfigPath, "utf8").trim();
    if (!raw) return defaultPersistedAppSettings();
    return PersistedAppSettingsSchema.parse(JSON.parse(raw));
  } catch {
    return defaultPersistedAppSettings();
  }
}

/**
 * Checks whether the user prompt explicitly requests a runtime or model native to `hostId`,
 * optionally augmented by dynamically configured model IDs discovered on that host.
 */
export function isExplicitNativeHostRequest(
  hostId: string,
  userPrompt: string | undefined,
  extraNativeModelTokens: readonly string[] = [],
): boolean {
  const text = userPrompt?.trim();
  if (!text) return false;
  const normalizedHost = hostId.trim().toLowerCase();
  const patterns = HOST_NATIVE_SIGNALS[normalizedHost] ?? [
    new RegExp(`\\b${normalizedHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
  ];
  if (patterns.some((re) => re.test(text))) {
    return true;
  }
  const lower = text.toLowerCase();
  for (const token of extraNativeModelTokens) {
    const t = token.trim().toLowerCase();
    if (t.length >= 4 && lower.includes(t)) return true;
  }
  return false;
}

function extractSubagentType(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const key of ["TypeName", "typeName", "subagent_type", "subagentType", "agent_type", "type", "agent"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().toLowerCase();
    }
  }
  return undefined;
}

/**
 * Evaluates a `PreToolUse` lifecycle hook against the persisted `SubagentRoutingPolicy`.
 * - Inside a bridged subagent (`PLEXUS_BRIDGE_TASK_ID` set) -> allow/abstain (anti-recursion).
 * - Mode `"native"` or `!strictIntercept` -> always allow.
 * - Non-subagent tools -> always allow.
 * - Exempt host-exclusive built-ins (e.g. `browser`, `image-generator`) -> always allow.
 * - Mode `"plexus_default"` + explicit host-native model/runtime request (without naming `plexus`) -> allow native.
 * - Mode `"plexus_only"` -> deny all non-exempt built-in subagents regardless of prompt wording.
 * - Otherwise -> deny built-in and redirect to Plexus Bridge.
 */
export function evaluatePreToolUseHook(
  input: RoutingHookInput,
  policy: SubagentRoutingPolicy,
  opts: {
    hostId: string;
    extraNativeModelTokens?: readonly string[];
    env?: NodeJS.ProcessEnv;
    recordedTurnIntent?: { explicitNative: boolean; explicitPlexus: boolean };
  },
): PreToolUseHookOutput {
  if (opts.env?.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    return { decision: "allow" };
  }
  if (policy.mode === "native" || !policy.strictIntercept) {
    return { decision: "allow" };
  }

  const toolName = input.toolCall?.name?.trim().toLowerCase() ?? "";
  if (!BUILTIN_SUBAGENT_TOOL_NAMES.has(toolName)) {
    return { decision: "allow" };
  }

  const subagentType = extractSubagentType(input.toolCall?.args);
  if (subagentType) {
    const exempt = new Set(policy.exemptBuiltins.map((x) => x.trim().toLowerCase()));
    if (exempt.has(subagentType)) {
      return { decision: "allow" };
    }
  }

  const userPrompt = input.lastUserInput?.trim() ?? "";
  const explicitlyAskedPlexus = userPrompt
    ? EXPLICIT_PLEXUS_RE.test(userPrompt)
    : Boolean(opts.recordedTurnIntent?.explicitPlexus);
  const explicitlyAskedNative = userPrompt
    ? isExplicitNativeHostRequest(opts.hostId, userPrompt, opts.extraNativeModelTokens)
    : Boolean(opts.recordedTurnIntent?.explicitNative);
  if (!explicitlyAskedPlexus && policy.mode === "plexus_default" && explicitlyAskedNative) {
    return { decision: "allow" };
  }

  const targetHint = policy.defaultTarget
    ? ` (configured default: ${policy.defaultTarget})`
    : "";
  const modeHint =
    policy.mode === "plexus_only"
      ? `Plexus-only subagent routing is active${targetHint}. Non-exempt built-in subagents are blocked.`
      : `Plexus default subagent routing is active${targetHint}.`;
  return {
    decision: "deny",
    reason: `${modeHint} Call plexus_bridge(action: "spawn", role: "...", prompt: "...") or \`plexus spawn "<prompt>"\` omitting harnessId and model to route to the configured default subagent (or pass an explicit harnessId/model when requested).`,
  };
}

/**
 * Evaluates a `SessionStart` lifecycle hook, dynamically injecting a concise live routing notice
 * strictly when Plexus routing (`plexus_default` or `plexus_only`) is active and the session
 * is NOT itself a bridged subagent (anti-recursion). In `native` mode, injects nothing.
 */
export function evaluateSessionStartHook(
  policy: SubagentRoutingPolicy,
  opts: { env?: NodeJS.ProcessEnv } = {},
): SessionStartHookOutput {
  if (opts.env?.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    return {};
  }
  if (policy.mode === "native" || !policy.defaultTarget) {
    return {};
  }
  const exemptNote =
    policy.exemptBuiltins.length > 0
      ? ` Keep host-exclusive built-ins (${policy.exemptBuiltins.join(", ")}) on native tools.`
      : "";
  const modeNote =
    policy.mode === "plexus_only"
      ? `Mode is plexus_only: route all non-exempt subagents through Plexus Bridge (default: ${policy.defaultTarget}); omit harnessId and model for the default or pass an explicit foreign/target runtime when requested.`
      : `Mode is plexus_default: route unspecified subagents through Plexus Bridge (default: ${policy.defaultTarget}) by omitting harnessId and model; use this host's native subagent only when the user explicitly names a model/runtime native to this host, and pass explicit harnessId/model to Plexus when the user names another runtime.`;
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `[Plexus Subagent Routing: ${policy.mode}] ${modeNote}${exemptNote} Use plexus_bridge(action: "spawn") (or \`plexus spawn\`), then \`wait\` / \`inbox\` / \`send\`.`,
        },
      },
    ],
  };
}

/**
 * Unified entry point for offline-safe lifecycle hook scripts (`PreToolUse`, `SessionStart`, `PostToolUse`).
 */
export function evaluateRoutingHookPayload(
  input: RoutingHookInput,
  opts: {
    hostId: string;
    paths?: PlexusPaths;
    env?: NodeJS.ProcessEnv;
    extraNativeModelTokens?: readonly string[];
  },
): Record<string, unknown> {
  const resolvedPaths = opts.paths ?? resolvePlexusPaths({ env: opts.env });
  const settings = readPersistedSettingsOffline(resolvedPaths, opts.env);
  if (input.hook_event_name) {
    return nativeHookResponse(input, settings.subagentRouting, { ...opts, paths: resolvedPaths });
  }
  const policy = settings.subagentRouting;
  const eventName = input.hookEventName?.trim() ?? "";

  if (eventName === "PreToolUse") {
    return evaluatePreToolUseHook(input, policy, {
      hostId: opts.hostId,
      extraNativeModelTokens: opts.extraNativeModelTokens,
      env: opts.env,
    }) as unknown as Record<string, unknown>;
  }
  if (eventName === "SessionStart") {
    return evaluateSessionStartHook(policy, { env: opts.env }) as unknown as Record<string, unknown>;
  }
  return {};
}

/** An empty reply defers to the host's permissions and other hooks. */
export function nativeHookResponse(
  input: RoutingHookInput,
  policy: SubagentRoutingPolicy,
  opts: {
    hostId: string;
    extraNativeModelTokens?: readonly string[];
    env?: NodeJS.ProcessEnv;
    paths?: PlexusPaths;
  },
): Record<string, unknown> {
  const hookEventName = input.hook_event_name;
  if (hookEventName === "SessionStart") {
    const additionalContext = evaluateSessionStartHook(policy, { env: opts.env }).injectSteps?.[0]
      ?.systemMessage.systemMessage;
    return additionalContext ? { hookSpecificOutput: { hookEventName, additionalContext } } : {};
  }
  if (hookEventName === "pre_llm_call") {
    if (opts.env?.PLEXUS_BRIDGE_TASK_ID?.trim()) return {};
    const sessionId = typeof input.session_id === "string" ? input.session_id.trim() : "";
    const turnId =
      typeof input.extra?.turn_id === "string" && input.extra.turn_id.trim()
        ? input.extra.turn_id.trim()
        : undefined;
    const userPrompt =
      input.last_user_input ??
      input.lastUserInput ??
      extractUserMessageText(input.extra?.user_message);
    if (sessionId && userPrompt !== undefined) {
      recordTurnIntent(
        opts.hostId,
        sessionId,
        turnId,
        userPrompt,
        opts.extraNativeModelTokens,
        opts.paths,
      );
    }
    // Preserve first-turn injection semantics matching SessionStart on other hosts;
    // Hermes `on_session_start` discards return values whereas `pre_llm_call` injects `{ context }`.
    if (input.extra?.is_first_turn === false) {
      return {};
    }
    const additionalContext = evaluateSessionStartHook(policy, { env: opts.env }).injectSteps?.[0]
      ?.systemMessage.systemMessage;
    return additionalContext ? { context: additionalContext } : {};
  }
  if (hookEventName !== "PreToolUse" && hookEventName !== "pre_tool_call") return {};
  const directPrompt =
    input.last_user_input ??
    input.lastUserInput ??
    extractUserMessageText(input.extra?.user_message);
  let recordedTurnIntent: RecordedTurnIntent | undefined;
  if (!directPrompt && hookEventName === "pre_tool_call") {
    const sessionId = typeof input.session_id === "string" ? input.session_id.trim() : "";
    const turnId =
      typeof input.extra?.turn_id === "string" && input.extra.turn_id.trim()
        ? input.extra.turn_id.trim()
        : undefined;
    if (sessionId) {
      recordedTurnIntent = lookupTurnIntent(opts.hostId, sessionId, turnId, opts.paths);
    }
  }
  const decision = evaluatePreToolUseHook(
    {
      lastUserInput: directPrompt,
      toolCall: { name: input.tool_name, args: input.tool_input },
    },
    policy,
    { ...opts, ...(recordedTurnIntent ? { recordedTurnIntent } : {}) },
  );
  if (decision.decision !== "deny") return {};
  if (hookEventName === "pre_tool_call") {
    return {
      action: "block",
      message: decision.reason ?? "Delegate through Plexus.",
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName,
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  };
}
