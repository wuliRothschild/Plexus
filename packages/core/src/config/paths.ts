import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";

export interface ResolvePlexusPathsOptions {
  plexusHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  userHomeDir?: string;
  cwd?: string;
}

export interface PlexusPaths {
  readonly homeDir: string;
  readonly configDir: string;
  readonly logsDir: string;
  readonly dbPath: string;
  readonly lockPath: string;
  readonly lockDbPath: string;
  readonly tokenPath: string;
  readonly worktreesDir: string;
  readonly workflowRunsDir: string;
  readonly harnessStateDir: string;
  readonly groupAttachmentsDir: string;
  readonly sessionAttachmentsDir: string;
  readonly savedWorkflowsGlobalDir: string;
  readonly providersConfigPath: string;
  readonly harnessesConfigPath: string;
  readonly settingsConfigPath: string;
}

export function resolvePlexusPaths(options: ResolvePlexusPathsOptions = {}): PlexusPaths {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const userHome = options.userHomeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();

  const explicitHome = options.plexusHome?.trim() || env.PLEXUS_HOME?.trim();
  let homeDir: string;
  if (explicitHome && explicitHome.length > 0) {
    homeDir = resolve(explicitHome);
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local");
    homeDir = join(localAppData, "Plexus");
  } else if (platform === "darwin") {
    homeDir = join(userHome, "Library", "Application Support", "Plexus");
  } else {
    const xdgData = env.XDG_DATA_HOME?.trim() || join(userHome, ".local", "share");
    homeDir = join(xdgData, "plexus");
  }

  const explicitConfig = env.PLEXUS_CONFIG_DIR?.trim();
  let configDir: string;
  if (explicitConfig && explicitConfig.length > 0) {
    configDir = resolve(explicitConfig);
  } else if (explicitHome && explicitHome.length > 0) {
    configDir = join(homeDir, "config");
  } else if (platform === "win32" || platform === "darwin") {
    configDir = join(homeDir, "config");
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(userHome, ".config");
    configDir = join(xdgConfig, "plexus");
  }

  return {
    homeDir,
    configDir,
    logsDir: join(homeDir, "logs"),
    dbPath: join(homeDir, "plexus.db"),
    lockPath: join(homeDir, "daemon.lock.json"),
    lockDbPath: join(homeDir, "daemon.lock.db"),
    tokenPath: join(homeDir, "daemon.token"),
    worktreesDir: join(homeDir, "worktrees"),
    workflowRunsDir: join(homeDir, "workflow-runs"),
    harnessStateDir: join(homeDir, "harness-state"),
    groupAttachmentsDir: join(homeDir, "group-attachments"),
    sessionAttachmentsDir: join(homeDir, "session-attachments"),
    savedWorkflowsGlobalDir: join(configDir, "workflows"),
    providersConfigPath: join(configDir, "providers.json"),
    harnessesConfigPath: join(configDir, "harnesses.json"),
    settingsConfigPath: join(configDir, "settings.json"),
  };
}

export function projectSavedWorkflowsDir(cwd: string): string {
  return join(resolve(cwd), ".plexus", "workflows");
}

/**
 * Normalizes a workspace path into a comparison key that respects case-sensitivity semantics:
 * - Explicit POSIX paths (`/...`, excluding UNC `//...`) ALWAYS preserve case across all OSes.
 * - On non-Windows hosts, ALL resolved paths preserve case.
 * - On Windows, explicit Windows drive/UNC paths (`C:\...`, `\\server\share`) and relative paths
 *   normalize separators and compare case-insensitively.
 */
export function normalizeWorkspacePathKey(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const normalized = posix.normalize(trimmed);
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  }
  const isWindowsDriveOrUnc = /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\/.test(trimmed);
  if (isWindowsDriveOrUnc) {
    const normalized = win32.normalize(trimmed);
    const trimmedTrailing =
      normalized.length > 3 ? normalized.replace(/[\\/]+$/, "") : normalized;
    return trimmedTrailing.toLowerCase();
  }
  const resolved = resolve(trimmed);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}
