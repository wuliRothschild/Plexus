import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PermissionPolicy } from "@plexus/protocol";

function resolveUserHome(env: NodeJS.ProcessEnv = process.env, explicitHome?: string): string {
  return (
    explicitHome?.trim() ||
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    homedir()
  );
}

function readAntigravityUserSettings(
  env: NodeJS.ProcessEnv = process.env,
  explicitHome?: string,
): Record<string, unknown> | undefined {
  const userHome = resolveUserHome(env, explicitHome);
  const configPath = join(userHome, ".gemini", "config", "config.json");
  if (!existsSync(configPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const settings = parsed?.userSettings;
    return settings && typeof settings === "object"
      ? (settings as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strictly read-only inspection of the active host's permission preset so
 * spawned subagent sessions inherit the main agent's exact authority without
 * ever mutating host configuration files.
 */
export function detectHostPermissionPolicy(
  env: NodeJS.ProcessEnv = process.env,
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
