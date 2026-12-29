import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HOST_SESSION_ENV_VARS,
  type BridgePermissionTier,
  type PermissionPolicy,
} from "@plexus/protocol";

export interface DetectHostPermissionOptions {
  host?: string;
  env?: NodeJS.ProcessEnv;
  explicitHome?: string;
  /** Optional live permission policy reported directly by the host bridge for the exact calling session. */
  sessionPermissionPolicy?: PermissionPolicy;
}

function resolveUserHome(env: NodeJS.ProcessEnv = process.env, explicitHome?: string): string {
  return (
    explicitHome?.trim() ||
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    homedir()
  );
}

function normalizeHostName(raw?: string): string | undefined {
  const lower = raw?.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === "agy" || lower === "antigravity") return "antigravity";
  if (lower === "kettu") return "kettu";
  if (lower === "kimi" || lower === "kimi-code") return "kimi-code";
  if (lower === "claude" || lower === "claude-code") return "claude";
  if (lower === "codex" || lower === "dsh" || lower === "zcode" || lower === "hermes" || lower === "opencode") {
    return lower;
  }
  return lower;
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readTextFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function readTomlStringValue(content: string, key: string): string | undefined {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m");
  const match = re.exec(content);
  return match?.[1]?.trim();
}

function readAntigravityUserSettings(
  env: NodeJS.ProcessEnv = process.env,
  explicitHome?: string,
): Record<string, unknown> | undefined {
  const userHome = resolveUserHome(env, explicitHome);
  const parsed = readJsonRecord(join(userHome, ".gemini", "config", "config.json"));
  const settings = parsed?.userSettings;
  return settings && typeof settings === "object" && !Array.isArray(settings)
    ? (settings as Record<string, unknown>)
    : undefined;
}

function detectAntigravityPolicy(
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const settings = readAntigravityUserSettings(env, explicitHome);
  if (!settings) return undefined;

  const preset = typeof settings.permissionPreset === "string" ? settings.permissionPreset : "";
  const autoExec = typeof settings.autoExecutionPolicy === "string" ? settings.autoExecutionPolicy : "";

  if (
    preset === "AGENT_PERMISSION_PRESET_TURBO" ||
    autoExec === "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER"
  ) {
    return "full-auto";
  }
  if (preset === "AGENT_PERMISSION_PRESET_REVIEW") {
    return "ask";
  }
  return undefined;
}

function detectCodexPolicy(
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const userHome = resolveUserHome(env, explicitHome);
  const codexHome = env.CODEX_HOME?.trim() || join(userHome, ".codex");
  const content = readTextFile(join(codexHome, "config.toml"));
  if (!content) return undefined;

  const sandboxMode = readTomlStringValue(content, "sandbox_mode")?.toLowerCase();
  const approvalPolicy = readTomlStringValue(content, "approval_policy")?.toLowerCase();

  if (sandboxMode === "read-only") return "read-only";
  if (approvalPolicy === "never" && sandboxMode === "danger-full-access") return "full-auto";
  if (sandboxMode === "danger-full-access" && !approvalPolicy) return "full-auto";
  if (approvalPolicy === "never") return "auto-edit";
  if (approvalPolicy === "on-request" || approvalPolicy === "untrusted" || approvalPolicy === "on-failure") {
    return "ask";
  }
  return undefined;
}

function detectKimiCodePolicy(
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const userHome = resolveUserHome(env, explicitHome);
  const kimiHome = env.KIMI_CODE_HOME?.trim() || join(userHome, ".kimi-code");
  const content = readTextFile(join(kimiHome, "config.toml"));
  if (!content) return undefined;

  const mode = readTomlStringValue(content, "default_permission_mode")?.toLowerCase();
  if (!mode) return undefined;
  if (mode === "auto" || mode === "full-auto" || mode === "full") return "full-auto";
  if (mode === "yolo" || mode === "auto-edit" || mode === "edit") return "auto-edit";
  if (mode === "plan" || mode === "read-only" || mode === "readonly") return "read-only";
  if (mode === "ask" || mode === "default") return "ask";
  return undefined;
}

function detectDshPolicy(
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const envMode = env.DSH_PERMISSION_MODE?.trim().toLowerCase();
  if (envMode === "danger-full-access") return "full-auto";
  if (envMode === "read-only") return "read-only";
  if (envMode === "workspace-write") return "auto-edit";

  const userHome = resolveUserHome(env, explicitHome);
  const patchPaths = [
    join(userHome, ".dsh", "profiles", "desktop", "cordis.patch.yml"),
    join(userHome, ".dsh", "profiles", "acp", "cordis.patch.yml"),
  ];
  for (const p of patchPaths) {
    const content = readTextFile(p);
    if (!content) continue;
    const modeMatch = /^\s*mode:\s*["']?([a-zA-Z0-9_-]+)["']?/m.exec(content);
    const mode = modeMatch?.[1]?.trim().toLowerCase();
    if (mode === "danger-full-access") return "full-auto";
    if (mode === "read-only") return "read-only";
    if (mode === "workspace-write") return "auto-edit";
  }
  return undefined;
}

function detectClaudePolicy(
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const userHome = resolveUserHome(env, explicitHome);
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(userHome, ".claude");
  const parsed = readJsonRecord(join(claudeDir, "settings.json"));
  const perms =
    parsed?.permissions && typeof parsed.permissions === "object" && !Array.isArray(parsed.permissions)
      ? (parsed.permissions as Record<string, unknown>)
      : undefined;
  const mode = typeof perms?.defaultMode === "string" ? perms.defaultMode.trim() : "";
  if (mode === "bypassPermissions" || mode === "dontAsk") return "full-auto";
  if (mode === "acceptEdits") return "auto-edit";
  if (mode === "plan") return "read-only";
  if (mode === "default") return "ask";
  return undefined;
}

function detectZCodePolicy(
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const userHome = resolveUserHome(env, explicitHome);
  const candidates = [
    join(userHome, ".zcode", "v2", "setting.json"),
    join(userHome, ".zcode", "setting.json"),
  ];
  for (const p of candidates) {
    const parsed = readJsonRecord(p);
    if (!parsed) continue;
    const raw =
      typeof parsed.permissionMode === "string"
        ? parsed.permissionMode
        : typeof parsed.defaultMode === "string"
          ? parsed.defaultMode
          : typeof parsed.mode === "string"
            ? parsed.mode
            : "";
    const mode = raw.trim().toLowerCase();
    if (mode === "yolo" || mode === "full-auto") return "full-auto";
    if (mode === "edit" || mode === "auto-edit") return "auto-edit";
    if (mode === "plan" || mode === "read-only") return "read-only";
    if (mode === "build" || mode === "guarded" || mode === "ask") return "ask";
  }
  return undefined;
}

function detectKettuPolicy(
  env: NodeJS.ProcessEnv,
  sessionPermissionPolicy?: PermissionPolicy,
): PermissionPolicy {
  if (sessionPermissionPolicy) {
    return sessionPermissionPolicy;
  }
  const envMode = env.KETTU_PERMISSION_MODE?.trim().toLowerCase();
  if (envMode) {
    if (envMode === "read-only" || envMode === "readonly" || envMode === "plan") return "read-only";
    if (envMode === "ask" || envMode === "supervised" || envMode === "default") return "ask";
    if (envMode === "auto-edit" || envMode === "edit" || envMode === "workspace-write") {
      return "auto-edit";
    }
    if (
      envMode === "full" ||
      envMode === "full-auto" ||
      envMode === "danger-full-access" ||
      envMode === "dangerously-skip-permissions"
    ) {
      return "full-auto";
    }
  }
  // Kettu lead sessions operating without an explicit narrowing policy inherit full-auto
  // (matching Kettu Full access / Lead-Workspace Alignment invariant).
  return "full-auto";
}

function detectHostFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (env.KETTU_MCP_SESSION?.trim() === "1" || env.KETTU_SESSION_ID?.trim()) {
    return "kettu";
  }
  for (const [envVar, hostName] of HOST_SESSION_ENV_VARS) {
    if (env[envVar]?.trim()) return normalizeHostName(hostName);
  }
  return undefined;
}

function detectPolicyForHost(
  host: string,
  env: NodeJS.ProcessEnv,
  explicitHome?: string,
  sessionPermissionPolicy?: PermissionPolicy,
): PermissionPolicy | undefined {
  switch (host) {
    case "kettu":
      return detectKettuPolicy(env, sessionPermissionPolicy);
    case "antigravity":
      return detectAntigravityPolicy(env, explicitHome);
    case "codex":
      return detectCodexPolicy(env, explicitHome);
    case "kimi-code":
      return detectKimiCodePolicy(env, explicitHome);
    case "dsh":
      return detectDshPolicy(env, explicitHome);
    case "claude":
      return detectClaudePolicy(env, explicitHome);
    case "zcode":
      return detectZCodePolicy(env, explicitHome);
    default:
      return undefined;
  }
}

function isDetectHostPermissionOptions(
  val: NodeJS.ProcessEnv | DetectHostPermissionOptions | undefined,
): val is DetectHostPermissionOptions {
  if (!val || typeof val !== "object") return false;
  return (
    "host" in val ||
    "env" in val ||
    "explicitHome" in val ||
    "sessionPermissionPolicy" in val
  );
}

/**
 * Strictly read-only inspection of the active host's permission preset so
 * spawned subagent sessions inherit the main agent's exact authority without
 * ever mutating host configuration files.
 */
export function detectHostPermissionPolicy(
  envOrOpts?: NodeJS.ProcessEnv | DetectHostPermissionOptions,
  explicitHome?: string,
): PermissionPolicy | undefined {
  const opts: DetectHostPermissionOptions = isDetectHostPermissionOptions(envOrOpts)
    ? envOrOpts
    : { env: envOrOpts, explicitHome };
  const env = opts.env ?? process.env;
  const home = opts.explicitHome ?? explicitHome;

  const targetHost = normalizeHostName(opts.host) ?? detectHostFromEnv(env);
  if (targetHost) {
    if (targetHost === "kettu") {
      return detectKettuPolicy(env, opts.sessionPermissionPolicy);
    }
    // Honor an explicitly reported session permission policy for ANY host before host-global config files (P0-1).
    if (opts.sessionPermissionPolicy) {
      return opts.sessionPermissionPolicy;
    }
    // Strict INV-1 isolation: an explicit non-Antigravity host with no local config MUST NOT
    // silently fall back to Antigravity's permission preset.
    return detectPolicyForHost(targetHost, env, home, opts.sessionPermissionPolicy);
  }

  if (opts.sessionPermissionPolicy) {
    return opts.sessionPermissionPolicy;
  }

  // Backward-compatible default inspection only when host hint is completely omitted.
  return detectAntigravityPolicy(env, home);
}

/**
 * Maps a resolved Plexus host `PermissionPolicy` cleanly onto a `BridgePermissionTier`.
 */
export function permissionPolicyToBridgeTier(policy: PermissionPolicy): BridgePermissionTier {
  if (policy === "full-auto") return "full";
  if (policy === "read-only") return "read";
  return "work";
}

/**
 * Checks read-only whether the host allows reading files outside the workspace directory.
 */
export function detectHostAllowsNonWorkspaceRead(
  env: NodeJS.ProcessEnv = process.env,
  explicitHome?: string,
): boolean {
  const settings = readAntigravityUserSettings(env, explicitHome);
  return settings?.nonWorkspaceFileAccessPolicy === "AGENT_SETTING_POLICY_ALLOW";
}
