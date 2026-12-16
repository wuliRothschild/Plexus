import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { HarnessProfile, PermissionPolicy } from "@plexus/protocol";

export type HarnessIsolationFamily =
  | "dsh"
  | "zcode"
  | "kimi-code"
  | "codex"
  | "hermes"
  | "claude"
  | "opencode"
  | "antigravity"
  | "generic";

export type HarnessIsolationKind =
  | "dsh-patch"
  | "zcode-db"
  | "overlay-home"
  | "xdg-data"
  | "none";

export interface ResolveHarnessSessionIsolationOptions {
  profile: Pick<HarnessProfile, "id" | "command" | "args" | "transport" | "env">;
  harnessStateDir?: string;
  permissionPolicy?: PermissionPolicy;
  baseEnv?: NodeJS.ProcessEnv;
  userHomeDir?: string;
  platform?: NodeJS.Platform;
}

export interface HarnessSessionIsolationResult {
  readonly family: HarnessIsolationFamily;
  readonly kind: HarnessIsolationKind;
  readonly args: string[];
  readonly envOverrides: Record<string, string>;
  readonly isolatedStateDir?: string;
  readonly isolatedSessionsDir?: string;
  readonly patchPath?: string;
  readonly sourceHomeDir?: string;
}

const STRICT_NATIVE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const HERMES_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function resolveUserHome(env: NodeJS.ProcessEnv = process.env, explicitHome?: string): string {
  return (
    explicitHome?.trim() ||
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    homedir()
  );
}

function sanitizePathSegment(raw: string, fallback = "default"): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

function toYamlPath(filePath: string): string {
  return resolve(filePath).replace(/\\/g, "/");
}

function atomicWriteTextIfChanged(filePath: string, content: string): void {
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, "utf8") === content) return;
    } catch {
      // Rewrite if unreadable.
    }
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

function isConfinedPath(rootDir: string, candidatePath: string): boolean {
  const root = resolve(rootDir);
  const abs = resolve(candidatePath);
  const rel = relative(root, abs);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Classifies a harness profile purely from its transport, canonical ID, and executable basename.
 */
export function detectHarnessIsolationFamily(
  profile: Pick<HarnessProfile, "id" | "command" | "args" | "transport">,
): HarnessIsolationFamily {
  if (profile.transport === "zcode-app-server") return "zcode";
  if (profile.transport === "codex-app-server") return "codex";
  if (profile.transport === "claude-stream-json") return "claude";

  const id = profile.id.trim().toLowerCase();
  const cmdBase = basename(profile.command.trim()).toLowerCase();

  if (id === "dsh" || /^dsh(\.|$)/i.test(cmdBase)) return "dsh";
  if (
    id === "zcode" ||
    cmdBase.includes("zcode") ||
    profile.args.some((a) => basename(a).toLowerCase().includes("zcode"))
  ) {
    return "zcode";
  }
  if (id === "kimi-code" || id === "kimi" || /^kimi(-code)?(\.|$)/i.test(cmdBase)) {
    return "kimi-code";
  }
  if (id === "codex" || /^codex(\.|$)/i.test(cmdBase)) return "codex";
  if (id === "hermes" || /^hermes(\.|$)/i.test(cmdBase)) return "hermes";
  if (id === "claude" || id === "claude-code" || /^claude(\.|$)/i.test(cmdBase)) return "claude";
  if (id === "opencode" || /^opencode(\.|$)/i.test(cmdBase)) return "opencode";
  if (id === "antigravity" || id === "agy" || /^(antigravity|agy)(\.|$)/i.test(cmdBase)) {
    return "antigravity";
  }
  return "generic";
}

/**
 * Extracts and strips `-p <name>` / `--profile <name>` / `--profile=<name>` before `--`
 * so Hermes does not override `HERMES_HOME` back to `~/.hermes/profiles/<name>`.
 */
export function parseHermesProfileArgs(args: readonly string[]): {
  profileName?: string;
  strippedArgs: string[];
} {
  const strippedArgs: string[] = [];
  let profileName: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      strippedArgs.push(...args.slice(i));
      break;
    }
    if (!profileName && (token === "-p" || token === "--profile") && i + 1 < args.length) {
      const candidate = args[i + 1]!.trim();
      if (HERMES_PROFILE_NAME_RE.test(candidate)) {
        profileName = candidate.toLowerCase();
        i += 1;
        continue;
      }
    }
    if (!profileName && token.startsWith("--profile=")) {
      const candidate = token.slice("--profile=".length).trim();
      if (HERMES_PROFILE_NAME_RE.test(candidate)) {
        profileName = candidate.toLowerCase();
        continue;
      }
    }
    strippedArgs.push(token);
  }

  return { ...(profileName ? { profileName } : {}), strippedArgs };
}

function readHermesActiveProfile(hermesRootDir: string): string | undefined {
  const activePath = join(hermesRootDir, "active_profile");
  if (!existsSync(activePath)) return undefined;
  try {
    const raw = readFileSync(activePath, "utf8").replace(/^\uFEFF/, "").trim().toLowerCase();
    if (raw && raw !== "default" && HERMES_PROFILE_NAME_RE.test(raw)) {
      return raw;
    }
  } catch {
    // Ignore unreadable sticky profile marker.
  }
  return undefined;
}

interface OverlaySpec {
  readonly envVar: string;
  readonly excludeNames: ReadonlySet<string>;
  readonly excludePatterns: readonly RegExp[];
}

const COMMON_STATE_EXCLUDE_PATTERNS: readonly RegExp[] = [
  /\.sqlite(\b|-|$)/i,
  /\.db(-wal|-shm|-journal)?$/i,
  /\.lock$/i,
  /\.pid$/i,
  /\.log$/i,
];

const OVERLAY_SPECS: Record<"kimi-code" | "codex" | "hermes" | "claude", OverlaySpec> = {
  "kimi-code": {
    envVar: "KIMI_CODE_HOME",
    excludeNames: new Set([
      "sessions",
      "session_index.jsonl",
      "projects.json",
      "workspaces.json",
      "file-history",
      "user-history",
      "search-index",
      "locks",
      "logs",
      "cache",
      "tmp",
    ]),
    excludePatterns: COMMON_STATE_EXCLUDE_PATTERNS,
  },
  codex: {
    envVar: "CODEX_HOME",
    excludeNames: new Set([
      "sessions",
      "archived_sessions",
      "session_index.jsonl",
      "history.jsonl",
      "state",
      "rollout-migrations",
      "thread-writer-locks",
      "logs",
      "locks",
      "cache",
      "tmp",
    ]),
    excludePatterns: [
      ...COMMON_STATE_EXCLUDE_PATTERNS,
      /^\.codex-global-state/i,
      /^state_\d+\.sqlite/i,
    ],
  },
  hermes: {
    envVar: "HERMES_HOME",
    excludeNames: new Set([
      "sessions",
      "active_profile",
      "profiles",
      "logs",
      "locks",
      "cache",
      "scratch",
      "tmp",
      "cron",
    ]),
    excludePatterns: [
      ...COMMON_STATE_EXCLUDE_PATTERNS,
      /^gateway/i,
      /^state\.db/i,
      /^kanban\.db/i,
    ],
  },
  claude: {
    envVar: "CLAUDE_CONFIG_DIR",
    excludeNames: new Set([
      "projects",
      "history.jsonl",
      "session-env",
      "todos",
      "debug",
      "shell-snapshots",
      "paste-cache",
      "file-history",
      "statsig",
      "ide",
      "logs",
      "locks",
      "cache",
      "tmp",
    ]),
    excludePatterns: COMMON_STATE_EXCLUDE_PATTERNS,
  },
};

function isExcludedOverlayEntry(
  name: string,
  excludeNames: ReadonlySet<string>,
  excludePatterns: readonly RegExp[],
): boolean {
  const lower = name.toLowerCase();
  if (excludeNames.has(lower)) return true;
  return excludePatterns.some((re) => re.test(name));
}

/**
 * Maintains a read-only config/credential overlay under `targetDir` while keeping all
 * session databases, history files, and workspace indexes completely private to `targetDir`.
 * - Directories use Windows junctions / POSIX dir symlinks (zero elevation, zero duplication).
 * - Files use mtime/size-checked copies so child processes can never mutate host config files.
 */
export function syncIsolatedHarnessOverlay(opts: {
  sourceDir: string;
  targetDir: string;
  excludeNames: ReadonlySet<string>;
  excludePatterns: readonly RegExp[];
  platform?: NodeJS.Platform;
}): void {
  const platform = opts.platform ?? process.platform;
  const sourceRoot = resolve(opts.sourceDir);
  const targetRoot = resolve(opts.targetDir);
  mkdirSync(targetRoot, { recursive: true });
  if (!existsSync(sourceRoot)) return;

  let sourceEntries;
  try {
    sourceEntries = readdirSync(sourceRoot, { withFileTypes: true });
  } catch {
    return;
  }

  const validSourceNames = new Set<string>();
  for (const entry of sourceEntries) {
    if (isExcludedOverlayEntry(entry.name, opts.excludeNames, opts.excludePatterns)) {
      continue;
    }
    const srcPath = join(sourceRoot, entry.name);
    let srcStat;
    try {
      srcStat = statSync(srcPath);
    } catch {
      continue;
    }
    validSourceNames.add(entry.name);
    const dstPath = join(targetRoot, entry.name);

    if (srcStat.isDirectory()) {
      let alreadyLinked = false;
      try {
        const dstLstat = lstatSync(dstPath);
        if (dstLstat.isSymbolicLink()) {
          const existingTarget = resolve(dirname(dstPath), readlinkSync(dstPath));
          if (existingTarget.toLowerCase() === resolve(srcPath).toLowerCase()) {
            alreadyLinked = true;
          } else {
            unlinkSync(dstPath);
          }
        } else {
          // Do not overwrite a private real directory already created inside targetDir.
          continue;
        }
      } catch {
        // dstPath does not exist yet.
      }
      if (!alreadyLinked) {
        try {
          symlinkSync(resolve(srcPath), dstPath, platform === "win32" ? "junction" : "dir");
        } catch {
          // Fallback silently if filesystem disallows links on this volume.
        }
      }
      continue;
    }

    if (srcStat.isFile()) {
      let needsCopy = true;
      try {
        const dstLstat = lstatSync(dstPath);
        if (dstLstat.isSymbolicLink()) {
          unlinkSync(dstPath);
        } else if (
          dstLstat.isFile() &&
          dstLstat.size === srcStat.size &&
          Math.abs(dstLstat.mtimeMs - srcStat.mtimeMs) < 1_000
        ) {
          needsCopy = false;
        }
      } catch {
        // dstPath does not exist yet.
      }
      if (needsCopy) {
        try {
          copyFileSync(srcPath, dstPath);
          utimesSync(dstPath, srcStat.atime, srcStat.mtime);
        } catch {
          // Skip transient locked files cleanly.
        }
      }
    }
  }

  // Prune stale symlinks/junctions whose source directory disappeared.
  try {
    for (const dstEntry of readdirSync(targetRoot, { withFileTypes: true })) {
      if (validSourceNames.has(dstEntry.name)) continue;
      const dstPath = join(targetRoot, dstEntry.name);
      try {
        const st = lstatSync(dstPath);
        if (!st.isSymbolicLink()) continue;
        const linkTarget = resolve(dirname(dstPath), readlinkSync(dstPath));
        if (isConfinedPath(sourceRoot, linkTarget) && !existsSync(linkTarget)) {
          unlinkSync(dstPath);
        }
      } catch {
        // Ignore entries we cannot inspect.
      }
    }
  } catch {
    // Ignore target enumeration failure.
  }
}

function mapPermissionPolicyToDshMode(policy: PermissionPolicy): string {
  if (policy === "full-auto") return "danger-full-access";
  if (policy === "read-only") return "read-only";
  return "workspace-write";
}

/**
 * Generates DSH's official `--patch` YAML file redirecting session persistence and JSON storages
 * exclusively inside Plexus's `harness-state` tree without modifying `~/.dsh/`.
 */
export function ensureDshSessionIsolationPatch(opts: {
  harnessStateDir: string;
  harnessId?: string;
}): {
  isolatedStateDir: string;
  isolatedSessionsDir: string;
  isolatedStoragesDir: string;
  patchPath: string;
} {
  const safeId = sanitizePathSegment(opts.harnessId ?? "dsh", "dsh");
  const isolatedStateDir = resolve(opts.harnessStateDir, safeId);
  const isolatedSessionsDir = join(isolatedStateDir, "sessions");
  const isolatedStoragesDir = join(isolatedStateDir, "storages");
  const patchPath = join(isolatedStateDir, "session-isolation.yml");

  mkdirSync(isolatedSessionsDir, { recursive: true });
  mkdirSync(isolatedStoragesDir, { recursive: true });

  const yamlContent = [
    "- id: session-persistence-jsonl",
    "  config:",
    `    root: "${toYamlPath(isolatedSessionsDir)}"`,
    "- id: storage-json",
    "  config:",
    `    root: "${toYamlPath(isolatedStoragesDir)}"`,
    "",
  ].join("\n");
  atomicWriteTextIfChanged(patchPath, yamlContent);

  return {
    isolatedStateDir,
    isolatedSessionsDir,
    isolatedStoragesDir,
    patchPath,
  };
}

/**
 * Single source of truth for isolating native Agent Harness session storage under
 * `<PLEXUS_HOME>/harness-state/<harnessId>/` across all runtime drivers and probes.
 */
export function resolveHarnessSessionIsolation(
  opts: ResolveHarnessSessionIsolationOptions,
): HarnessSessionIsolationResult {
  const family = detectHarnessIsolationFamily(opts.profile);
  const baseArgs = [...opts.profile.args];
  const baseEnv = opts.baseEnv ?? process.env;
  const profileEnv = opts.profile.env ?? {};
  const platform = opts.platform ?? process.platform;
  const userHome = resolveUserHome(baseEnv, opts.userHomeDir);

  if (!opts.harnessStateDir?.trim()) {
    const envOverrides: Record<string, string> = {};
    if (family === "dsh" && opts.permissionPolicy && !profileEnv.DSH_PERMISSION_MODE?.trim()) {
      envOverrides.DSH_PERMISSION_MODE = mapPermissionPolicyToDshMode(opts.permissionPolicy);
    }
    return { family, kind: "none", args: baseArgs, envOverrides };
  }

  const safeId = sanitizePathSegment(opts.profile.id, family);
  const stateRoot = resolve(opts.harnessStateDir);

  if (family === "dsh") {
    const ensured = ensureDshSessionIsolationPatch({
      harnessStateDir: stateRoot,
      harnessId: safeId,
    });
    const normPatch = resolve(ensured.patchPath).toLowerCase();
    let hasOurPatch = false;
    for (let i = 0; i < baseArgs.length - 1; i += 1) {
      if (baseArgs[i] === "--patch" && resolve(baseArgs[i + 1]!).toLowerCase() === normPatch) {
        hasOurPatch = true;
        break;
      }
    }
    const args = hasOurPatch ? baseArgs : [...baseArgs, "--patch", ensured.patchPath];
    const envOverrides: Record<string, string> = {};
    if (opts.permissionPolicy && !profileEnv.DSH_PERMISSION_MODE?.trim()) {
      envOverrides.DSH_PERMISSION_MODE = mapPermissionPolicyToDshMode(opts.permissionPolicy);
    }
    return {
      family,
      kind: "dsh-patch",
      args,
      envOverrides,
      isolatedStateDir: ensured.isolatedStateDir,
      isolatedSessionsDir: ensured.isolatedSessionsDir,
      patchPath: ensured.patchPath,
      sourceHomeDir: join(userHome, ".dsh"),
    };
  }

  if (family === "zcode") {
    const isolatedStateDir = join(stateRoot, safeId);
    mkdirSync(isolatedStateDir, { recursive: true });
    const envOverrides: Record<string, string> = {};
    if (!profileEnv.ZCODE_SESSION_DB_PATH?.trim()) {
      envOverrides.ZCODE_SESSION_DB_PATH = join(isolatedStateDir, "db.sqlite");
    }
    return {
      family,
      kind: "zcode-db",
      args: baseArgs,
      envOverrides,
      isolatedStateDir,
      isolatedSessionsDir: isolatedStateDir,
      sourceHomeDir: join(userHome, ".zcode"),
    };
  }

  if (family === "hermes") {
    const spec = OVERLAY_SPECS.hermes;
    if (profileEnv[spec.envVar]?.trim()) {
      return { family, kind: "none", args: baseArgs, envOverrides: {} };
    }
    const parsed = parseHermesProfileArgs(baseArgs);
    const hermesRoot = join(userHome, ".hermes");
    const activeProfileName = parsed.profileName ?? readHermesActiveProfile(hermesRoot);
    const namedSourceDir =
      activeProfileName && activeProfileName !== "default"
        ? join(hermesRoot, "profiles", activeProfileName)
        : undefined;
    const sourceDir =
      namedSourceDir && existsSync(namedSourceDir) ? namedSourceDir : hermesRoot;
    const targetProfileSegment = sanitizePathSegment(activeProfileName ?? "default", "default");
    // Hermes trusts HERMES_HOME unconditionally when its immediate parent directory is named "profiles"
    // and no -p/--profile flag is passed on argv (`hermes_cli/main.py:_apply_profile_override`).
    const targetDir = join(stateRoot, safeId, "profiles", targetProfileSegment);
    syncIsolatedHarnessOverlay({
      sourceDir,
      targetDir,
      excludeNames: spec.excludeNames,
      excludePatterns: spec.excludePatterns,
      platform,
    });
    return {
      family,
      kind: "overlay-home",
      args: parsed.strippedArgs,
      envOverrides: { [spec.envVar]: targetDir },
      isolatedStateDir: targetDir,
      isolatedSessionsDir: join(targetDir, "sessions"),
      sourceHomeDir: sourceDir,
    };
  }

  if (family === "kimi-code" || family === "codex" || family === "claude") {
    const spec = OVERLAY_SPECS[family];
    if (profileEnv[spec.envVar]?.trim()) {
      return { family, kind: "none", args: baseArgs, envOverrides: {} };
    }
    const sourceDir =
      family === "kimi-code"
        ? join(userHome, ".kimi-code")
        : family === "codex"
          ? join(userHome, ".codex")
          : join(userHome, ".claude");
    const targetDir = join(stateRoot, safeId);
    syncIsolatedHarnessOverlay({
      sourceDir,
      targetDir,
      excludeNames: spec.excludeNames,
      excludePatterns: spec.excludePatterns,
      platform,
    });
    return {
      family,
      kind: "overlay-home",
      args: baseArgs,
      envOverrides: { [spec.envVar]: targetDir },
      isolatedStateDir: targetDir,
      isolatedSessionsDir: join(targetDir, family === "claude" ? "projects" : "sessions"),
      sourceHomeDir: sourceDir,
    };
  }

  if (family === "opencode") {
    if (profileEnv.XDG_DATA_HOME?.trim()) {
      return { family, kind: "none", args: baseArgs, envOverrides: {} };
    }
    const isolatedStateDir = join(stateRoot, safeId);
    const dataDir = join(isolatedStateDir, "data");
    mkdirSync(dataDir, { recursive: true });
    const envOverrides: Record<string, string> = {
      XDG_DATA_HOME: dataDir,
    };
    if (!profileEnv.XDG_CONFIG_HOME?.trim() && !baseEnv.XDG_CONFIG_HOME?.trim()) {
      envOverrides.XDG_CONFIG_HOME = join(userHome, ".config");
    }
    return {
      family,
      kind: "xdg-data",
      args: baseArgs,
      envOverrides,
      isolatedStateDir,
      isolatedSessionsDir: dataDir,
      sourceHomeDir: join(userHome, ".config", "opencode"),
    };
  }

  return { family, kind: "none", args: baseArgs, envOverrides: {} };
}

/**
 * Recursively collects all session IDs referenced inside `~/.dsh/storages/workspace.json`
 * so legacy migration NEVER moves or removes any user-created DSH workspace session.
 */
export function collectProtectedDshWorkspaceSessionIds(userHomeDir?: string): Set<string> {
  const userHome = resolveUserHome(process.env, userHomeDir);
  const workspacePath = join(userHome, ".dsh", "storages", "workspace.json");
  const ids = new Set<string>();
  if (!existsSync(workspacePath)) return ids;

  try {
    const parsed = JSON.parse(readFileSync(workspacePath, "utf8")) as unknown;
    const visit = (node: unknown) => {
      if (typeof node === "string") {
        const trimmed = node.trim();
        if (STRICT_NATIVE_ID_RE.test(trimmed)) {
          ids.add(trimmed);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (STRICT_NATIVE_ID_RE.test(k)) ids.add(k);
          visit(v);
        }
      }
    };
    visit(parsed);
  } catch {
    // If workspace.json cannot be parsed, callers stay conservative by not touching unknown files.
  }
  return ids;
}

export interface MigratedDshSessionEntry {
  readonly sessionId: string;
  readonly bucket: string;
  readonly sourcePath: string;
  readonly targetPath: string;
}

export interface MigrateLegacyDshSessionsOptions {
  plexusOwnedSessionIds: Iterable<string>;
  harnessStateDir: string;
  harnessId?: string;
  userHomeDir?: string;
  dryRun?: boolean;
}

export interface MigrateLegacyDshSessionsResult {
  readonly dryRun: boolean;
  readonly isolatedSessionsDir: string;
  readonly patchPath: string;
  readonly migrated: MigratedDshSessionEntry[];
  readonly alreadyMigrated: string[];
  readonly missingInSource: string[];
  readonly skippedProtected: string[];
  readonly unattachedNonPlexusCount: number;
  readonly projCacheMigratedCount: number;
}

/**
 * Losslessly migrates ONLY verified Plexus-owned DSH native session directories from
 * `~/.dsh/sessions/` into `<harnessStateDir>/<harnessId>/sessions/` using copy-verify-remove.
 * Strictly preserves `~/.dsh/storages/workspace.json` and all non-Plexus directories untouched.
 */
export function migrateLegacyDshSessions(
  opts: MigrateLegacyDshSessionsOptions,
): MigrateLegacyDshSessionsResult {
  const dryRun = opts.dryRun === true;
  const userHome = resolveUserHome(process.env, opts.userHomeDir);
  const safeId = sanitizePathSegment(opts.harnessId ?? "dsh", "dsh");
  const legacyDshRoot = join(userHome, ".dsh");
  const legacySessionsRoot = join(legacyDshRoot, "sessions");
  const legacyProjCachePath = join(legacyDshRoot, "storages", "session_projcache.json");

  const isolatedStateDir = resolve(opts.harnessStateDir, safeId);
  const isolatedSessionsDir = join(isolatedStateDir, "sessions");
  const isolatedStoragesDir = join(isolatedStateDir, "storages");
  const patchPath = join(isolatedStateDir, "session-isolation.yml");

  if (!dryRun) {
    ensureDshSessionIsolationPatch({
      harnessStateDir: opts.harnessStateDir,
      harnessId: safeId,
    });
  }

  const whitelist = new Set<string>();
  for (const rawId of opts.plexusOwnedSessionIds) {
    const trimmed = rawId.trim();
    if (STRICT_NATIVE_ID_RE.test(trimmed)) {
      whitelist.add(trimmed);
    }
  }

  const protectedIds = collectProtectedDshWorkspaceSessionIds(userHome);
  const migrated: MigratedDshSessionEntry[] = [];
  const alreadyMigrated: string[] = [];
  const skippedProtected: string[] = [];
  const foundInLegacy = new Set<string>();
  const migratedIds = new Set<string>();
  let unattachedNonPlexusCount = 0;

  if (existsSync(legacySessionsRoot)) {
    const buckets = readdirSync(legacySessionsRoot, { withFileTypes: true }).filter((d) =>
      d.isDirectory(),
    );
    for (const bucket of buckets) {
      const bucketSrcDir = join(legacySessionsRoot, bucket.name);
      if (!isConfinedPath(legacySessionsRoot, bucketSrcDir)) continue;
      let entries;
      try {
        entries = readdirSync(bucketSrcDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const sessionId = entry.name;
        const srcSessionDir = join(bucketSrcDir, sessionId);
        if (!isConfinedPath(legacySessionsRoot, srcSessionDir)) continue;

        if (protectedIds.has(sessionId)) {
          if (whitelist.has(sessionId)) {
            foundInLegacy.add(sessionId);
            skippedProtected.push(sessionId);
          }
          continue;
        }

        if (!whitelist.has(sessionId)) {
          unattachedNonPlexusCount += 1;
          continue;
        }

        foundInLegacy.add(sessionId);
        const dstBucketDir = join(isolatedSessionsDir, bucket.name);
        const dstSessionDir = join(dstBucketDir, sessionId);

        if (existsSync(dstSessionDir)) {
          alreadyMigrated.push(sessionId);
          migratedIds.add(sessionId);
          if (!dryRun) {
            try {
              const dstEntries = readdirSync(dstSessionDir);
              const srcEntries = readdirSync(srcSessionDir);
              if (dstEntries.length >= srcEntries.length) {
                rmSync(srcSessionDir, { recursive: true, force: true });
              }
            } catch {
              // Keep source intact if verification fails.
            }
          }
          continue;
        }

        if (!dryRun) {
          mkdirSync(dstBucketDir, { recursive: true });
          cpSync(srcSessionDir, dstSessionDir, { recursive: true, preserveTimestamps: true });
          const srcFiles = readdirSync(srcSessionDir);
          const dstFiles = readdirSync(dstSessionDir);
          if (dstFiles.length < srcFiles.length) {
            throw new Error(
              `Verification failed while migrating DSH session "${sessionId}": target file count mismatch`,
            );
          }
          rmSync(srcSessionDir, { recursive: true, force: true });
        }

        migrated.push({
          sessionId,
          bucket: bucket.name,
          sourcePath: srcSessionDir,
          targetPath: dstSessionDir,
        });
        migratedIds.add(sessionId);
      }

      if (!dryRun) {
        try {
          if (readdirSync(bucketSrcDir).length === 0) {
            rmSync(bucketSrcDir, { recursive: true, force: true });
          }
        } catch {
          // Ignore non-empty or busy directory.
        }
      }
    }
  }

  // Check if any remaining whitelisted IDs are already present under isolatedSessionsDir.
  const isolatedPresent = new Set<string>();
  if (existsSync(isolatedSessionsDir)) {
    for (const bucket of readdirSync(isolatedSessionsDir, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const bPath = join(isolatedSessionsDir, bucket.name);
      try {
        for (const entry of readdirSync(bPath, { withFileTypes: true })) {
          if (entry.isDirectory()) isolatedPresent.add(entry.name);
        }
      } catch {
        // Ignore unreadable bucket.
      }
    }
  }

  const missingInSource: string[] = [];
  for (const id of whitelist) {
    if (foundInLegacy.has(id)) continue;
    if (isolatedPresent.has(id)) {
      alreadyMigrated.push(id);
      migratedIds.add(id);
    } else {
      missingInSource.push(id);
    }
  }

  // Relocate ONLY migrated Plexus session projection caches:
  // 1) Per-session files under storages/session_projcache/sessions/<uuid>.json (and session-<uuid>.json)
  // 2) Cordis v3 table entries under storages/session_projcache.json (tables.sessions["session-<uuid>"] or flat keys)
  let projCacheMigratedCount = 0;
  const legacyProjCacheSessionsDir = join(legacyDshRoot, "storages", "session_projcache", "sessions");
  const isolatedProjCacheSessionsDir = join(isolatedStoragesDir, "session_projcache", "sessions");
  if (migratedIds.size > 0 && existsSync(legacyProjCacheSessionsDir)) {
    for (const id of migratedIds) {
      if (protectedIds.has(id)) continue;
      for (const fileName of [`${id}.json`, `session-${id}.json`]) {
        const srcFile = join(legacyProjCacheSessionsDir, fileName);
        if (!existsSync(srcFile) || !isConfinedPath(legacyProjCacheSessionsDir, srcFile)) continue;
        const dstFile = join(isolatedProjCacheSessionsDir, fileName);
        if (!dryRun) {
          mkdirSync(isolatedProjCacheSessionsDir, { recursive: true });
          const srcStat = statSync(srcFile);
          copyFileSync(srcFile, dstFile);
          utimesSync(dstFile, srcStat.atime, srcStat.mtime);
          if (existsSync(dstFile) && statSync(dstFile).size === srcStat.size) {
            unlinkSync(srcFile);
          }
        }
        projCacheMigratedCount += 1;
      }
    }
  }

  if (migratedIds.size > 0 && existsSync(legacyProjCachePath)) {
    try {
      const legacyRaw = JSON.parse(readFileSync(legacyProjCachePath, "utf8")) as unknown;
      if (legacyRaw && typeof legacyRaw === "object" && !Array.isArray(legacyRaw)) {
        const legacyObj = { ...(legacyRaw as Record<string, unknown>) };
        const hasV3SessionsTable =
          legacyObj.tables &&
          typeof legacyObj.tables === "object" &&
          !Array.isArray(legacyObj.tables) &&
          (legacyObj.tables as Record<string, unknown>).sessions &&
          typeof (legacyObj.tables as Record<string, unknown>).sessions === "object" &&
          !Array.isArray((legacyObj.tables as Record<string, unknown>).sessions);

        const extracted: Record<string, unknown> = {};
        let jsonMoved = 0;
        if (hasV3SessionsTable) {
          const tablesCopy = { ...(legacyObj.tables as Record<string, unknown>) };
          const sessionsCopy = { ...(tablesCopy.sessions as Record<string, unknown>) };
          for (const id of migratedIds) {
            if (protectedIds.has(id)) continue;
            for (const key of [id, `session-${id}`]) {
              if (Object.prototype.hasOwnProperty.call(sessionsCopy, key)) {
                extracted[key] = sessionsCopy[key];
                delete sessionsCopy[key];
                jsonMoved += 1;
              }
            }
          }
          tablesCopy.sessions = sessionsCopy;
          legacyObj.tables = tablesCopy;
        } else {
          for (const id of migratedIds) {
            if (protectedIds.has(id)) continue;
            for (const key of [id, `session-${id}`]) {
              if (Object.prototype.hasOwnProperty.call(legacyObj, key)) {
                extracted[key] = legacyObj[key];
                delete legacyObj[key];
                jsonMoved += 1;
              }
            }
          }
        }

        if (jsonMoved > 0) {
          projCacheMigratedCount += jsonMoved;
          if (!dryRun) {
            const isolatedProjCachePath = join(isolatedStoragesDir, "session_projcache.json");
            let isolatedObj: Record<string, unknown> = hasV3SessionsTable
              ? {
                  unit: legacyObj.unit ?? { name: "session_projcache", version: 3 },
                  global: null,
                  tables: { sessions: {} },
                }
              : {};
            if (existsSync(isolatedProjCachePath)) {
              try {
                const existing = JSON.parse(readFileSync(isolatedProjCachePath, "utf8")) as unknown;
                if (existing && typeof existing === "object" && !Array.isArray(existing)) {
                  isolatedObj = { ...(existing as Record<string, unknown>) };
                }
              } catch {
                // Keep fresh structure.
              }
            }
            if (hasV3SessionsTable) {
              const isoTables =
                isolatedObj.tables && typeof isolatedObj.tables === "object" && !Array.isArray(isolatedObj.tables)
                  ? { ...(isolatedObj.tables as Record<string, unknown>) }
                  : {};
              const isoSessions =
                isoTables.sessions && typeof isoTables.sessions === "object" && !Array.isArray(isoTables.sessions)
                  ? { ...(isoTables.sessions as Record<string, unknown>) }
                  : {};
              Object.assign(isoSessions, extracted);
              isoTables.sessions = isoSessions;
              isolatedObj.tables = isoTables;
            } else {
              Object.assign(isolatedObj, extracted);
            }
            atomicWriteTextIfChanged(
              isolatedProjCachePath,
              `${JSON.stringify(isolatedObj, null, 2)}\n`,
            );
            atomicWriteTextIfChanged(
              legacyProjCachePath,
              `${JSON.stringify(legacyObj, null, 2)}\n`,
            );
          }
        }
      }
    } catch {
      // Never corrupt legacy projcache if unreadable.
    }
  }

  return {
    dryRun,
    isolatedSessionsDir,
    patchPath,
    migrated,
    alreadyMigrated,
    missingInSource,
    skippedProtected,
    unattachedNonPlexusCount,
    projCacheMigratedCount,
  };
}
