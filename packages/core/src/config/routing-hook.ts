import { existsSync, readFileSync } from "node:fs";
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
  conversationId?: string;
  lastUserInput?: string;
  cwd?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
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
    /\b(hydrogen|neon)\b/i,
    /原生\s*(antigravity|agy|子代理)/i,
  ],
  codex: [/\bcodex\b/i, /\bgpt-\d/i, /\bo[34]-/i, /\bastra[\s_-]*[0-9]/i],
  claude: [/\bclaude\b/i, /\b(sonnet|opus|haiku)\b/i],
  dsh: [/\bdsh\b/i, /\bdeepseek\b/i],
  zcode: [/\bzcode\b/i],
  "kimi-code": [/\bkimi\b/i, /\bmoonshot\b/i],
  hermes: [/\bhermes\b/i],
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

  const userPrompt = input.lastUserInput ?? "";
  const explicitlyAskedPlexus = EXPLICIT_PLEXUS_RE.test(userPrompt);
  if (
    !explicitlyAskedPlexus &&
    policy.mode === "plexus_default" &&
    isExplicitNativeHostRequest(opts.hostId, userPrompt, opts.extraNativeModelTokens)
  ) {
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
  const settings = readPersistedSettingsOffline(opts.paths, opts.env);
  if (input.hook_event_name) {
    return nativeHookResponse(input, settings.subagentRouting, opts);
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
  },
): Record<string, unknown> {
  const hookEventName = input.hook_event_name;
  if (hookEventName === "SessionStart") {
    const additionalContext = evaluateSessionStartHook(policy, { env: opts.env }).injectSteps?.[0]
      ?.systemMessage.systemMessage;
    return additionalContext ? { hookSpecificOutput: { hookEventName, additionalContext } } : {};
  }
  if (hookEventName !== "PreToolUse") return {};
  const decision = evaluatePreToolUseHook(
    {
      lastUserInput: input.last_user_input ?? input.lastUserInput,
      toolCall: { name: input.tool_name, args: input.tool_input },
    },
    policy,
    opts,
  );
  if (decision.decision !== "deny") return {};
  return {
    hookSpecificOutput: {
      hookEventName,
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  };
}
