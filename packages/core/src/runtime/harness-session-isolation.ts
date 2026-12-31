import { randomBytes } from "node:crypto";
import {
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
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
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import {
  DSH_MAX_TIMER_DELAY_MS,
  resolveProviderModelConfig,
  type HarnessProfile,
  type PermissionPolicy,
  type ProviderProfile,
} from "@plexus/protocol";
import { resolveHermesConfigRoot } from "../config/host-integrations.js";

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
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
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
  /** Explicit host-owned auth/token files pruned from isolated overlay if removed from host source dir. */
  readonly pruneHostTokenFiles: readonly string[];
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
    pruneHostTokenFiles: ["auth.json", "credentials.json", "oauth.json", "token.json"],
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
    pruneHostTokenFiles: ["auth.json", "credentials.json"],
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
    pruneHostTokenFiles: ["auth.json", "credentials.json", ".env"],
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
    pruneHostTokenFiles: [".credentials.json", "credentials.json", "oauth.json"],
  },
};

const OPENCODE_AUTH_FILES = ["auth.json", "account.json"] as const;
const MAX_EXACT_BYTE_COMPARE_BYTES = 1024 * 1024;

/**
 * Single-source host config root resolver shared across isolation, discovery, and integrations.
 * Respects `HERMES_HOME` / Windows `%LOCALAPPDATA%\hermes`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
 * `KIMI_CODE_HOME`, OpenCode `XDG_DATA_HOME` / Windows `%LOCALAPPDATA%\opencode`, and Antigravity
 * `~/.gemini`, with a strict self-alias guard falling back to un-isolated user home whenever an
 * inherited process env var already points inside `harnessStateDir`.
 */
export function resolveHostHarnessConfigRoot(
  family: "hermes" | "codex" | "claude" | "kimi-code" | "opencode" | "antigravity",
  userHome: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  harnessStateDir?: string,
): string {
  const isInsideStateDir = (candidate: string): boolean => {
    if (!harnessStateDir?.trim()) return false;
    try {
      const realState = resolveNearestExistingRealpath(harnessStateDir);
      const realCand = resolveNearestExistingRealpath(candidate);
      return isSameOrNestedPath(realCand, realState);
    } catch {
      return isSameOrNestedPath(candidate, harnessStateDir);
    }
  };

  if (family === "hermes") {
    const resolved = resolveHermesConfigRoot(userHome, baseEnv, platform);
    if (!isInsideStateDir(resolved)) return resolved;
    // Inherited isolated HERMES_HOME: fall back to un-isolated user home Hermes root.
    const cleanEnv = { ...baseEnv };
    delete cleanEnv.HERMES_HOME;
    return resolveHermesConfigRoot(userHome, cleanEnv, platform);
  }
  if (family === "codex") {
    const envDir = baseEnv.CODEX_HOME?.trim();
    if (envDir && !isInsideStateDir(envDir)) return resolve(envDir);
    return join(userHome, ".codex");
  }
  if (family === "claude") {
    const envDir = baseEnv.CLAUDE_CONFIG_DIR?.trim();
    if (envDir && !isInsideStateDir(envDir)) return resolve(envDir);
    return join(userHome, ".claude");
  }
  if (family === "kimi-code") {
    const envDir = baseEnv.KIMI_CODE_HOME?.trim();
    if (envDir && !isInsideStateDir(envDir)) return resolve(envDir);
    return join(userHome, ".kimi-code");
  }
  if (family === "opencode") {
    const xdgData = baseEnv.XDG_DATA_HOME?.trim();
    if (xdgData && !isInsideStateDir(xdgData)) {
      return join(resolve(xdgData), "opencode");
    }
    const defaultPosix = join(userHome, ".local", "share", "opencode");
    if (platform === "win32") {
      const winLocal = join(
        baseEnv.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local"),
        "opencode",
      );
      if (existsSync(winLocal) || !existsSync(defaultPosix)) {
        return winLocal;
      }
    }
    return defaultPosix;
  }
  return join(userHome, ".gemini");
}

/**
 * Universal pre-write / pre-delete safety barrier enforced across ALL 6 isolated overlay families
 * (`antigravity`, `codex`, `claude`, `kimi-code`, `hermes`, `opencode`) BEFORE any `mkdirSync`,
 * file copy, or `pruneIfDeletedOnSource` unlink — rejecting symlinks, Windows directory junctions,
 * root escapes, and realpath overlap with user host config directories.
 */
export function assertIsolatedOverlayTargetSafe(opts: {
  harnessStateRoot: string;
  targetRoot: string;
  protectedSourceDirs: readonly string[];
  targetPath?: string;
}): void {
  const stateRoot = resolve(opts.harnessStateRoot);
  const targetRoot = resolve(opts.targetRoot);
  assertNoSymlinkSegments(stateRoot, targetRoot);
  if (opts.targetPath) {
    assertNoSymlinkSegments(stateRoot, resolve(opts.targetPath));
  }
  const realTarget = resolveNearestExistingRealpath(opts.targetPath ?? targetRoot);
  const realState = resolveNearestExistingRealpath(stateRoot);
  if (!isSameOrNestedPath(realTarget, realState)) {
    throw new Error(
      `Refusing isolated overlay target "${opts.targetPath ?? targetRoot}" whose realpath escapes "${stateRoot}"`,
    );
  }
  for (const srcDir of opts.protectedSourceDirs) {
    if (!srcDir?.trim()) continue;
    const realSrc = resolveNearestExistingRealpath(srcDir);
    if (isSameOrNestedPath(realTarget, realSrc) || isSameOrNestedPath(realSrc, realTarget)) {
      throw new Error(
        `Refusing isolated overlay target "${opts.targetPath ?? targetRoot}" that aliases protected source directory "${srcDir}"`,
      );
    }
  }
}

/**
 * Atomic, byte-accurate credential/config file synchronizer eliminating 1s mtime fuzz:
 * - Files <= 1 MiB compare exact bytes (`Buffer.compare`), so same-second credential swaps ALWAYS sync immediately!
 * - Files > 1 MiB compare exact `size` and exact `mtimeMs`.
 * - Writes via unique temp file + `renameSync` (never truncating or partially writing live token files).
 * - Refuses symlink/junction destinations strictly.
 */
export function syncOverlayFileIfChanged(
  srcPath: string,
  dstPath: string,
  safety?: {
    harnessStateRoot: string;
    targetRoot: string;
    protectedSourceDirs: readonly string[];
  },
): boolean {
  if (!existsSync(srcPath)) return false;
  if (safety) {
    assertIsolatedOverlayTargetSafe({
      harnessStateRoot: safety.harnessStateRoot,
      targetRoot: safety.targetRoot,
      protectedSourceDirs: safety.protectedSourceDirs,
      targetPath: dstPath,
    });
  }
  let srcStat;
  try {
    srcStat = statSync(srcPath);
    if (!srcStat.isFile()) return false;
  } catch {
    return false;
  }

  let needsCopy = true;
  try {
    const dstLstat = lstatSync(dstPath);
    if (dstLstat.isSymbolicLink()) {
      throw new Error(`Refusing symlink destination "${dstPath}" during overlay sync`);
    }
    if (dstLstat.isFile() && dstLstat.size === srcStat.size) {
      if (srcStat.size <= MAX_EXACT_BYTE_COMPARE_BYTES) {
        const srcBuf = readFileSync(srcPath);
        const dstBuf = readFileSync(dstPath);
        if (Buffer.compare(srcBuf, dstBuf) === 0) {
          needsCopy = false;
        }
      } else if (dstLstat.mtimeMs === srcStat.mtimeMs) {
        needsCopy = false;
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      if (err instanceof Error && err.message.startsWith("Refusing symlink")) {
        throw err;
      }
      // Fall through to rewrite unreadable destination cleanly.
    }
  }

  if (!needsCopy) return false;
  mkdirSync(dirname(dstPath), { recursive: true });
  const tmpPath = `${dstPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    copyFileSync(srcPath, tmpPath);
    utimesSync(tmpPath, srcStat.atime, srcStat.mtime);
    renameSync(tmpPath, dstPath);
    return true;
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    return false;
  }
}

/**
 * Safely prunes a stale isolated copy of an explicit host-owned token file ONLY when
 * `assertIsolatedOverlayTargetSafe` passes, the host source directory exists, the host source file
 * was removed, and the isolated target is a non-symlink regular file.
 */
function pruneIfDeletedOnSource(opts: {
  sourceDir: string;
  srcPath: string;
  dstPath: string;
  safety: {
    harnessStateRoot: string;
    targetRoot: string;
    protectedSourceDirs: readonly string[];
  };
}): boolean {
  assertIsolatedOverlayTargetSafe({
    ...opts.safety,
    targetPath: opts.dstPath,
  });
  if (!existsSync(opts.sourceDir) || existsSync(opts.srcPath) || !existsSync(opts.dstPath)) {
    return false;
  }
  try {
    const st = lstatSync(opts.dstPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    unlinkSync(opts.dstPath);
    return true;
  } catch {
    return false;
  }
}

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
 * Enforces universal junction/symlink safety before ANY directory creation, copy, or token prune,
 * and uses atomic byte-accurate file sync so same-second token refreshes propagate immediately.
 */
export function syncIsolatedHarnessOverlay(opts: {
  sourceDir: string;
  targetDir: string;
  harnessStateRoot?: string;
  excludeNames: ReadonlySet<string>;
  excludePatterns: readonly RegExp[];
  pruneHostTokenFiles?: readonly string[];
  platform?: NodeJS.Platform;
}): void {
  const platform = opts.platform ?? process.platform;
  const sourceRoot = resolve(opts.sourceDir);
  const targetRoot = resolve(opts.targetDir);
  const safety = {
    harnessStateRoot: resolve(opts.harnessStateRoot ?? dirname(targetRoot)),
    targetRoot,
    protectedSourceDirs: [sourceRoot],
  };

  // Pre-write safety check MUST execute BEFORE `mkdirSync(targetRoot)` or any copy/prune!
  assertIsolatedOverlayTargetSafe(safety);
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
      try {
        syncOverlayFileIfChanged(srcPath, dstPath, safety);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Refusing")) {
          throw err;
        }
        // Skip transient locked files cleanly.
      }
    }
  }

  // Safely prune isolated copies of explicit host-owned token filenames when removed from host source dir.
  for (const tokenFile of opts.pruneHostTokenFiles ?? []) {
    pruneIfDeletedOnSource({
      sourceDir: sourceRoot,
      srcPath: join(sourceRoot, tokenFile),
      dstPath: join(targetRoot, tokenFile),
      safety,
    });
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

export const PLEXUS_DSH_GATEWAY_API_KEY_ENV = "PLEXUS_GATEWAY_API_KEY";
export const ANTIGRAVITY_ISOLATED_APP_DATA_NAME = "antigravity-plexus";

const ANTIGRAVITY_GEMINI_AUTH_FILES = [
  "google_accounts.json",
  "installation_id",
  "jetski-standalone-oauth-token",
  "oauth_creds.json",
  "settings.json",
] as const;

const ANTIGRAVITY_GEMINI_PRUNE_TOKEN_FILES = [
  "google_accounts.json",
  "jetski-standalone-oauth-token",
  "oauth_creds.json",
] as const;

const ANTIGRAVITY_APP_AUTH_SOURCES = [
  {
    subdir: "antigravity-acp",
    files: ["acp_token.json", "settings.json"],
    pruneFiles: ["acp_token.json"],
  },
  {
    subdir: "antigravity-cli",
    files: [
      "antigravity-oauth-token",
      "antigravity-oauth-token-unified",
      "installation_id",
      "settings.json",
    ],
    pruneFiles: ["antigravity-oauth-token", "antigravity-oauth-token-unified"],
  },
] as const;

function isSameOrNestedPath(child: string, parent: string): boolean {
  const normChild =
    process.platform === "win32" || process.platform === "darwin"
      ? resolve(child).toLowerCase()
      : resolve(child);
  const normParent =
    process.platform === "win32" || process.platform === "darwin"
      ? resolve(parent).toLowerCase()
      : resolve(parent);
  if (normChild === normParent) return true;
  const rel = relative(normParent, normChild);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function resolveNearestExistingRealpath(targetPath: string): string {
  const abs = resolve(targetPath);
  const uncreated: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) {
      return abs;
    }
    uncreated.unshift(basename(cur));
    cur = parent;
  }
  const realBase = realpathSync(cur);
  return uncreated.length > 0 ? join(realBase, ...uncreated) : realBase;
}

function assertNoSymlinkSegments(baseDir: string, targetPath: string): void {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Target path "${resolvedTarget}" escapes isolated root "${resolvedBase}"`);
  }
  if (existsSync(resolvedBase) && lstatSync(resolvedBase).isSymbolicLink()) {
    throw new Error(`Refusing symlink isolated root "${resolvedBase}"`);
  }
  if (!rel) return;
  const segments = rel.split(/[\\/]/).filter(Boolean);
  let cur = resolvedBase;
  for (const seg of segments) {
    cur = join(cur, seg);
    if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) {
      throw new Error(`Refusing symlink target path "${cur}"`);
    }
  }
}

function resolveAntigravityIsolatedOverlayPaths(opts: {
  harnessStateDir: string;
  harnessId?: string;
  userHomeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): {
  userHome: string;
  safeId: string;
  harnessStateRoot: string;
  sourceGeminiDir: string;
  isolatedGeminiDir: string;
  isolatedAppDataDir: string;
  isolatedBrainDir: string;
  appDataDirName: string;
} {
  const userHome = resolveUserHome(opts.baseEnv, opts.userHomeDir);
  const safeId = sanitizePathSegment(opts.harnessId ?? "antigravity", "antigravity");
  const harnessStateRoot = resolve(opts.harnessStateDir);
  const sourceGeminiDir = join(userHome, ".gemini");
  const isolatedGeminiDir = resolve(harnessStateRoot, safeId, "gemini");
  const isolatedAppDataDir = join(isolatedGeminiDir, ANTIGRAVITY_ISOLATED_APP_DATA_NAME);
  const isolatedBrainDir = join(isolatedAppDataDir, "brain");
  return {
    userHome,
    safeId,
    harnessStateRoot,
    sourceGeminiDir,
    isolatedGeminiDir,
    isolatedAppDataDir,
    isolatedBrainDir,
    appDataDirName: ANTIGRAVITY_ISOLATED_APP_DATA_NAME,
  };
}

/**
 * Side-effect-free pre-write validation guaranteeing that neither `harnessStateRoot` nor any
 * existing directory segment leading to `isolatedAppDataDir` / `isolatedBrainDir` / subdirs
 * is a symbolic link or Windows junction, and that the resolved realpath of the isolated
 * overlay never aliases or overlaps the user's `~/.gemini` source directories.
 */
function assertAntigravityOverlayPathsSafe(
  paths: ReturnType<typeof resolveAntigravityIsolatedOverlayPaths>,
  extraTargets: readonly string[] = [],
): void {
  // Check every existing path segment from harnessStateRoot down to overlay & extra targets.
  assertNoSymlinkSegments(paths.harnessStateRoot, paths.isolatedGeminiDir);
  assertNoSymlinkSegments(paths.harnessStateRoot, paths.isolatedAppDataDir);
  assertNoSymlinkSegments(paths.harnessStateRoot, paths.isolatedBrainDir);
  for (const extra of extraTargets) {
    assertNoSymlinkSegments(paths.harnessStateRoot, extra);
  }

  // Verify realpath separation against `~/.gemini` and its Antigravity user subdirectories
  // BEFORE creating any directory or copying any auth file.
  const realIsolatedGemini = resolveNearestExistingRealpath(paths.isolatedGeminiDir);
  const realIsolatedAppData = resolveNearestExistingRealpath(paths.isolatedAppDataDir);
  const protectedSourceDirs = [
    paths.sourceGeminiDir,
    join(paths.sourceGeminiDir, "antigravity"),
    join(paths.sourceGeminiDir, "antigravity-cli"),
    join(paths.sourceGeminiDir, "antigravity-acp"),
  ];
  for (const srcDir of protectedSourceDirs) {
    const realSrc = resolveNearestExistingRealpath(srcDir);
    if (
      isSameOrNestedPath(realIsolatedGemini, realSrc) ||
      isSameOrNestedPath(realSrc, realIsolatedGemini) ||
      isSameOrNestedPath(realIsolatedAppData, realSrc) ||
      isSameOrNestedPath(realSrc, realIsolatedAppData)
    ) {
      throw new Error(
        `Refusing Antigravity isolated overlay "${paths.isolatedAppDataDir}" that aliases user source directory "${srcDir}"`,
      );
    }
  }
}

/**
 * Provisions a private Antigravity `--gemini-dir` / `--app-data-dir` overlay under
 * `<harnessStateDir>/<harnessId>/gemini/antigravity-plexus` copying only read-only auth
 * metadata from `~/.gemini` so Plexus-owned Antigravity sessions stay completely invisible
 * to Antigravity Desktop UI while retaining OAuth credentials.
 */
export function ensureAntigravityIsolatedOverlay(opts: {
  harnessStateDir: string;
  harnessId?: string;
  userHomeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): {
  isolatedGeminiDir: string;
  isolatedAppDataDir: string;
  isolatedBrainDir: string;
  appDataDirName: string;
} {
  const paths = resolveAntigravityIsolatedOverlayPaths(opts);
  // Pre-write safety check MUST run BEFORE any mkdirSync or auth file copy.
  assertAntigravityOverlayPathsSafe(paths);

  mkdirSync(paths.isolatedBrainDir, { recursive: true });

  const protectedDirs = [
    paths.sourceGeminiDir,
    join(paths.sourceGeminiDir, "antigravity"),
    join(paths.sourceGeminiDir, "antigravity-cli"),
    join(paths.sourceGeminiDir, "antigravity-acp"),
  ];
  const geminiSafety = {
    harnessStateRoot: paths.harnessStateRoot,
    targetRoot: paths.isolatedGeminiDir,
    protectedSourceDirs: protectedDirs,
  };
  const appSafety = {
    harnessStateRoot: paths.harnessStateRoot,
    targetRoot: paths.isolatedAppDataDir,
    protectedSourceDirs: protectedDirs,
  };

  for (const fileName of ANTIGRAVITY_GEMINI_AUTH_FILES) {
    syncOverlayFileIfChanged(
      join(paths.sourceGeminiDir, fileName),
      join(paths.isolatedGeminiDir, fileName),
      geminiSafety,
    );
  }
  for (const tokenName of ANTIGRAVITY_GEMINI_PRUNE_TOKEN_FILES) {
    pruneIfDeletedOnSource({
      sourceDir: paths.sourceGeminiDir,
      srcPath: join(paths.sourceGeminiDir, tokenName),
      dstPath: join(paths.isolatedGeminiDir, tokenName),
      safety: geminiSafety,
    });
  }
  for (const src of ANTIGRAVITY_APP_AUTH_SOURCES) {
    const srcSubdir = join(paths.sourceGeminiDir, src.subdir);
    for (const fileName of src.files) {
      const dstPath = join(paths.isolatedAppDataDir, fileName);
      if (fileName === "settings.json" && existsSync(dstPath)) continue;
      syncOverlayFileIfChanged(join(srcSubdir, fileName), dstPath, appSafety);
    }
    for (const tokenName of src.pruneFiles) {
      pruneIfDeletedOnSource({
        sourceDir: srcSubdir,
        srcPath: join(srcSubdir, tokenName),
        dstPath: join(paths.isolatedAppDataDir, tokenName),
        safety: appSafety,
      });
    }
  }

  return {
    isolatedGeminiDir: paths.isolatedGeminiDir,
    isolatedAppDataDir: paths.isolatedAppDataDir,
    isolatedBrainDir: paths.isolatedBrainDir,
    appDataDirName: paths.appDataDirName,
  };
}
const DSH_VALID_MODALITIES = new Set(["text", "image"]);
const DSH_STANDARD_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DSH_GEMINI_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;

export interface CreateDshRuntimeProviderPatchOptions {
  harnessStateDir: string;
  harnessId?: string;
  sessionId: string;
  provider: ProviderProfile;
  targetModelId: string;
  gatewayBaseUrl: string;
  apiKeyEnvVar?: string;
  streamIdleTimeoutMs?: number;
  profileArgs?: readonly string[];
  baseEnv?: NodeJS.ProcessEnv;
  userHomeDir?: string;
}

export interface DshRuntimeProviderPatchResult {
  readonly patchPath: string;
  readonly apiKeyEnvVar: string;
  readonly api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
  readonly gatewayBaseUrl: string;
  readonly cleanup: () => void;
}

function mapProtocolToDshPiAi(
  protocol: ProviderProfile["protocol"],
  gatewayRoot: string,
): {
  api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
  baseURL: string;
} {
  switch (protocol) {
    case "openai":
      return { api: "openai-completions", baseURL: `${gatewayRoot}/v1` };
    case "openai-responses":
      return { api: "openai-responses", baseURL: `${gatewayRoot}/v1` };
    case "anthropic":
      return { api: "anthropic-messages", baseURL: gatewayRoot };
    case "gemini":
      return { api: "google-generative-ai", baseURL: `${gatewayRoot}/v1beta` };
  }
}

function extractDshProfileNameFromArgs(args?: readonly string[]): string {
  if (!args) return "acp";
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--profile" && typeof args[i + 1] === "string" && args[i + 1]!.trim()) {
      const candidate = args[i + 1]!.trim();
      return /[/\\]/.test(candidate) || candidate === ".." ? "acp" : candidate;
    }
    if (a.startsWith("--profile=")) {
      const candidate = a.slice("--profile=".length).trim();
      if (candidate) return /[/\\]/.test(candidate) || candidate === ".." ? "acp" : candidate;
    }
  }
  return "acp";
}

/**
 * Strictly read-only helper that preserves an existing DSH profile's `compat:` sub-map
 * for the same provider ID and wire protocol so user-tuned wire compatibility flags survive
 * Plexus Gateway projection without hardcoding vendor-specific quirks.
 */
function readNativeDshProviderCompatLines(opts: {
  profileArgs?: readonly string[];
  providerId: string;
  expectedApi: string;
  userHome: string;
}): string[] {
  const profileName = extractDshProfileNameFromArgs(opts.profileArgs);
  const patchPath = join(opts.userHome, ".dsh", "profiles", profileName, "cordis.patch.yml");
  if (!existsSync(patchPath)) return [];
  let content: string;
  try {
    content = readFileSync(patchPath, "utf8");
  } catch {
    return [];
  }

  const lines = content.split(/\r?\n/);
  let providersIndent = -1;
  let provIndent = -1;
  let inTargetProvider = false;
  let targetApiMatches: boolean | undefined;
  let compatIndent = -1;
  const rawCompatLines: Array<{ indent: number; content: string }> = [];

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/#.*$/, "");
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    const trimmed = withoutComment.trim();

    if (providersIndent === -1) {
      if (trimmed === "providers:") providersIndent = indent;
      continue;
    }
    if (indent <= providersIndent && !trimmed.startsWith("-")) {
      if (inTargetProvider) break;
      providersIndent = -1;
      provIndent = -1;
      continue;
    }
    if (compatIndent !== -1 && indent <= compatIndent) {
      compatIndent = -1;
    }
    if (provIndent === -1 || indent === provIndent) {
      const pMatch = /^([^:\s][^:]*):\s*$/.exec(trimmed);
      if (pMatch && !trimmed.startsWith("-")) {
        if (inTargetProvider) break;
        provIndent = indent;
        const name = pMatch[1]!.trim().replace(/^["']|["']$/g, "");
        inTargetProvider = name === opts.providerId;
        targetApiMatches = undefined;
        compatIndent = -1;
        continue;
      }
    }
    if (!inTargetProvider || indent <= provIndent) continue;

    if (compatIndent !== -1 && indent > compatIndent) {
      rawCompatLines.push({ indent, content: trimmed });
      continue;
    }
    const apiMatch = /^api:\s*(.+)$/.exec(trimmed);
    if (apiMatch?.[1]) {
      const val = apiMatch[1].trim().replace(/^["']|["']$/g, "");
      targetApiMatches = val === opts.expectedApi;
      continue;
    }
    if (trimmed === "compat:") {
      compatIndent = indent;
    }
  }

  if (rawCompatLines.length === 0 || targetApiMatches === false) return [];
  const minIndent = Math.min(...rawCompatLines.map((l) => l.indent));
  return rawCompatLines.map((l) => `${" ".repeat(Math.max(0, l.indent - minIndent))}${l.content}`);
}

/**
 * Generates a session-scoped DSH official `--patch` YAML overlay that projects a Plexus-configured
 * `ProviderProfile` through `@deepseek-ai/dsh-llm-pi-ai/provider` (pointing at Plexus `ModelGateway`
 * via an ephemeral session token env var) and sets `- id: acp` boot `provider`/`model` so DSH's
 * `resolveModelInfo()` and ACP `initialize` `promptCapabilities.image` stay 100% faithful to
 * Plexus `providers.json` without touching `~/.dsh/`.
 */
export function createDshRuntimeProviderPatch(
  opts: CreateDshRuntimeProviderPatchOptions,
): DshRuntimeProviderPatchResult {
  const safeHarnessId = sanitizePathSegment(opts.harnessId ?? "dsh", "dsh");
  const safeSessionId = sanitizePathSegment(opts.sessionId, "session");
  const patchDir = resolve(opts.harnessStateDir, safeHarnessId, "runtime-patches");
  mkdirSync(patchDir, { recursive: true });
  const patchPath = join(
    patchDir,
    `${safeSessionId}-${randomBytes(4).toString("hex")}.yml`,
  );

  const daemonBase = opts.gatewayBaseUrl.replace(/\/+$/, "");
  const gatewayRoot = `${daemonBase}/gateway/${encodeURIComponent(opts.provider.id)}`;
  const { api, baseURL } = mapProtocolToDshPiAi(opts.provider.protocol, gatewayRoot);
  const apiKeyEnvVar = opts.apiKeyEnvVar?.trim() || PLEXUS_DSH_GATEWAY_API_KEY_ENV;
  const rawIdle = opts.streamIdleTimeoutMs;
  const streamIdleTimeoutMs =
    rawIdle === undefined || !Number.isFinite(rawIdle) || rawIdle <= 0
      ? DSH_MAX_TIMER_DELAY_MS
      : Math.min(DSH_MAX_TIMER_DELAY_MS, Math.max(1_000, Math.round(rawIdle)));
  const targetModelId =
    opts.targetModelId.trim().toLowerCase() === "default" || !opts.targetModelId.trim()
      ? opts.provider.defaultModel
      : opts.targetModelId.trim();

  const modelIds: string[] = [];
  const seen = new Set<string>();
  const addModelId = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    modelIds.push(trimmed);
  };
  if (opts.provider.models && opts.provider.models.length > 0) {
    for (const m of opts.provider.models) {
      if (m.enabled !== false) addModelId(m.id);
    }
  } else {
    addModelId(opts.provider.defaultModel);
  }
  addModelId(targetModelId);

  const userHome = resolveUserHome(opts.baseEnv, opts.userHomeDir);
  const nativeCompatLines = readNativeDshProviderCompatLines({
    profileArgs: opts.profileArgs,
    providerId: opts.provider.id,
    expectedApi: api,
    userHome,
  });

  const yamlLines: string[] = [
    "- id: acp",
    "  config:",
    `    provider: ${JSON.stringify(opts.provider.id)}`,
    `    model: ${JSON.stringify(targetModelId)}`,
    "- insert:",
    "    - id: plexus-gateway-provider",
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    "      config:",
    `        provider: ${JSON.stringify(opts.provider.id)}`,
    `        displayName: ${JSON.stringify(opts.provider.displayName || opts.provider.id)}`,
    `        apiKeyEnv: ${JSON.stringify(apiKeyEnvVar)}`,
    `        api: ${JSON.stringify(api)}`,
    `        baseURL: ${JSON.stringify(baseURL)}`,
    `        streamIdleTimeoutMs: ${streamIdleTimeoutMs}`,
  ];

  if (nativeCompatLines.length > 0) {
    yamlLines.push("        compat:");
    for (const line of nativeCompatLines) {
      yamlLines.push(`          ${line}`);
    }
  }

  yamlLines.push("        models:");
  const allowedEfforts: readonly string[] =
    api === "google-generative-ai" ? DSH_GEMINI_EFFORTS : DSH_STANDARD_EFFORTS;
  const allowOffEffort = api !== "google-generative-ai";

  for (const id of modelIds) {
    const resolved = resolveProviderModelConfig(opts.provider, id);
    yamlLines.push(`          - id: ${JSON.stringify(id)}`);
    if (resolved?.contextWindow !== undefined && resolved.contextWindow > 0) {
      yamlLines.push(`            contextWindow: ${Math.round(resolved.contextWindow)}`);
    }
    if (resolved?.maxOutputTokens !== undefined && resolved.maxOutputTokens > 0) {
      yamlLines.push(`            maxTokens: ${Math.round(resolved.maxOutputTokens)}`);
    }
    const rawMods = resolved?.inputModalities ?? (opts.provider.vision ? ["text", "image"] : ["text"]);
    const dshInput = Array.from(
      new Set(rawMods.filter((m) => DSH_VALID_MODALITIES.has(m))),
    );
    if (dshInput.length === 0) dshInput.push("text");
    yamlLines.push("            input:");
    for (const mod of dshInput) {
      yamlLines.push(`              - ${mod}`);
    }

    const configuredLevels = (resolved?.reasoningLevels ?? []).map((l) => l.trim().toLowerCase());
    const validNonOff = allowedEfforts.filter((level) => configuredLevels.includes(level));
    if (validNonOff.length > 0) {
      yamlLines.push("            reasoningEfforts:");
      if (allowOffEffort) {
        yamlLines.push("              off: null");
      }
      for (const level of validNonOff) {
        yamlLines.push(`              ${level}: ${level}`);
      }
    }
  }
  yamlLines.push("");

  atomicWriteTextIfChanged(patchPath, yamlLines.join("\n"));

  const cleanup = () => {
    try {
      if (existsSync(patchPath)) unlinkSync(patchPath);
    } catch {
      // Ignore best-effort runtime patch cleanup errors.
    }
  };

  return {
    patchPath,
    apiKeyEnvVar,
    api,
    gatewayBaseUrl: baseURL,
    cleanup,
  };
}

/**
 * Removes orphaned per-session DSH runtime patch files left behind by an abrupt crash.
 */
export function pruneStaleDshRuntimePatches(
  harnessStateDir: string,
  harnessId = "dsh",
  maxAgeMs = 24 * 60 * 60_000,
): number {
  const safeHarnessId = sanitizePathSegment(harnessId, "dsh");
  const patchDir = resolve(harnessStateDir, safeHarnessId, "runtime-patches");
  if (!existsSync(patchDir)) return 0;
  let removed = 0;
  const now = Date.now();
  try {
    for (const entry of readdirSync(patchDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".yml")) continue;
      const fullPath = join(patchDir, entry.name);
      try {
        const st = statSync(fullPath);
        if (now - st.mtimeMs >= maxAgeMs) {
          unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore individual entry failure.
      }
    }
  } catch {
    // Ignore directory read error.
  }
  return removed;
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
    const hermesRoot = resolveHostHarnessConfigRoot(
      "hermes",
      userHome,
      baseEnv,
      platform,
      stateRoot,
    );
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
      harnessStateRoot: stateRoot,
      excludeNames: spec.excludeNames,
      excludePatterns: spec.excludePatterns,
      pruneHostTokenFiles: spec.pruneHostTokenFiles,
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
    const sourceDir = resolveHostHarnessConfigRoot(
      family,
      userHome,
      baseEnv,
      platform,
      stateRoot,
    );
    const targetDir = join(stateRoot, safeId);
    syncIsolatedHarnessOverlay({
      sourceDir,
      targetDir,
      harnessStateRoot: stateRoot,
      excludeNames: spec.excludeNames,
      excludePatterns: spec.excludePatterns,
      pruneHostTokenFiles: spec.pruneHostTokenFiles,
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
    const targetOpencodeDir = join(dataDir, "opencode");
    const sourceOpencodeDataDir = resolveHostHarnessConfigRoot(
      "opencode",
      userHome,
      baseEnv,
      platform,
      stateRoot,
    );
    const opencodeSafety = {
      harnessStateRoot: stateRoot,
      targetRoot: targetOpencodeDir,
      protectedSourceDirs: [sourceOpencodeDataDir, join(userHome, ".config", "opencode")],
    };
    assertIsolatedOverlayTargetSafe(opencodeSafety);
    mkdirSync(targetOpencodeDir, { recursive: true });
    for (const authFile of OPENCODE_AUTH_FILES) {
      syncOverlayFileIfChanged(
        join(sourceOpencodeDataDir, authFile),
        join(targetOpencodeDir, authFile),
        opencodeSafety,
      );
      pruneIfDeletedOnSource({
        sourceDir: sourceOpencodeDataDir,
        srcPath: join(sourceOpencodeDataDir, authFile),
        dstPath: join(targetOpencodeDir, authFile),
        safety: opencodeSafety,
      });
    }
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
      sourceHomeDir: sourceOpencodeDataDir,
    };
  }

  if (family === "antigravity") {
    const hasExplicitGeminiDir = baseArgs.some(
      (a) =>
        a === "--gemini-dir" ||
        a === "--gemini_dir" ||
        a.startsWith("--gemini-dir=") ||
        a.startsWith("--gemini_dir="),
    );
    const hasExplicitAppDataDir = baseArgs.some(
      (a) =>
        a === "--app-data-dir" ||
        a === "--app_data_dir" ||
        a.startsWith("--app-data-dir=") ||
        a.startsWith("--app_data_dir="),
    );
    if (hasExplicitGeminiDir || hasExplicitAppDataDir) {
      return { family, kind: "none", args: baseArgs, envOverrides: {} };
    }
    const overlay = ensureAntigravityIsolatedOverlay({
      harnessStateDir: stateRoot,
      harnessId: safeId,
      userHomeDir: userHome,
      baseEnv,
    });
    return {
      family,
      kind: "overlay-home",
      args: [
        ...baseArgs,
        "--gemini-dir",
        overlay.isolatedGeminiDir,
        "--app-data-dir",
        overlay.appDataDirName,
      ],
      envOverrides: {},
      isolatedStateDir: overlay.isolatedAppDataDir,
      isolatedSessionsDir: overlay.isolatedBrainDir,
      sourceHomeDir: join(userHome, ".gemini"),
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

export interface TryMigrateLegacyAntigravityOwnedSessionOptions {
  nativeSessionId: string;
  plexusOwnedNativeSession: boolean;
  harnessStateDir?: string;
  harnessId?: string;
  userHomeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  profileArgs?: readonly string[];
}

export interface TryMigrateLegacyAntigravityOwnedSessionResult {
  migrated: boolean;
  alreadyComplete?: boolean;
  sourceDir?: string;
  reason?: string;
}

const antigravityMigrationLocks = new Map<string, Promise<TryMigrateLegacyAntigravityOwnedSessionResult>>();

function copyRegularTreeNoSymlinks(srcDir: string, dstDir: string): void {
  const srcStat = lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink source "${srcDir}"`);
  }
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink "${srcPath}" during Antigravity session migration`);
    }
    if (st.isDirectory()) {
      copyRegularTreeNoSymlinks(srcPath, dstPath);
    } else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
    }
  }
}

function publishFileNonClobber(stagedPath: string, finalPath: string): void {
  try {
    linkSync(stagedPath, finalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing target file "${finalPath}"`);
    }
    if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
      copyFileSync(stagedPath, finalPath, fsConstants.COPYFILE_EXCL);
      return;
    }
    throw err;
  }
}

function inspectExistingTargetReadOnly(targetDbPath: string, targetPbPath: string): string {
  if (existsSync(targetDbPath)) {
    try {
      const st = lstatSync(targetDbPath);
      if (st.isSymbolicLink()) return "unsafe_target_symlink";
      if (st.isFile()) {
        let roDb: DatabaseSync | undefined;
        try {
          roDb = new DatabaseSync(targetDbPath, { readOnly: true });
          const checkRow = roDb.prepare(`PRAGMA quick_check`).get() as Record<string, unknown> | undefined;
          const firstVal = checkRow ? Object.values(checkRow)[0] : undefined;
          return String(firstVal ?? "").toLowerCase() === "ok"
            ? "existing_target_present_without_marker"
            : "existing_target_corrupt_without_marker";
        } catch {
          return "existing_target_corrupt_without_marker";
        } finally {
          try {
            roDb?.close();
          } catch {
            // Ignore close error.
          }
        }
      }
    } catch {
      return "existing_target_present_without_marker";
    }
  }
  if (existsSync(targetPbPath)) {
    try {
      const st = lstatSync(targetPbPath);
      if (st.isSymbolicLink()) return "unsafe_target_symlink";
    } catch {
      // Ignore stat error.
    }
    return "existing_target_present_without_marker";
  }
  return "existing_target_sidecar_present_without_marker";
}

async function runLegacyAntigravityOwnedSessionMigration(
  opts: TryMigrateLegacyAntigravityOwnedSessionOptions,
): Promise<TryMigrateLegacyAntigravityOwnedSessionResult> {
  const nativeId = opts.nativeSessionId.trim();
  if (!opts.plexusOwnedNativeSession) {
    return { migrated: false, reason: "not_plexus_owned" };
  }
  if (!STRICT_NATIVE_ID_RE.test(nativeId)) {
    return { migrated: false, reason: "invalid_native_id" };
  }
  if (!opts.harnessStateDir?.trim()) {
    return { migrated: false, reason: "isolation_not_configured" };
  }
  const profileArgs = opts.profileArgs ?? [];
  const hasExplicitDirFlag = profileArgs.some(
    (a) =>
      a === "--gemini-dir" ||
      a === "--gemini_dir" ||
      a.startsWith("--gemini-dir=") ||
      a.startsWith("--gemini_dir=") ||
      a === "--app-data-dir" ||
      a === "--app_data_dir" ||
      a.startsWith("--app-data-dir=") ||
      a.startsWith("--app_data_dir="),
  );
  if (hasExplicitDirFlag) {
    return { migrated: false, reason: "explicit_dir_override" };
  }

  const baseEnv = opts.baseEnv ?? process.env;
  const userHome = resolveUserHome(baseEnv, opts.userHomeDir);
  const safeId = sanitizePathSegment(opts.harnessId ?? "antigravity", "antigravity");
  // Compute pure overlay paths and enforce ALL symlink/junction/realpath overlap checks
  // STRICTLY BEFORE `ensureAntigravityIsolatedOverlay` executes any mkdirSync or file copy.
  const overlayPaths = resolveAntigravityIsolatedOverlayPaths({
    harnessStateDir: resolve(opts.harnessStateDir),
    harnessId: safeId,
    userHomeDir: userHome,
    baseEnv,
  });

  const targetConversationsDir = join(overlayPaths.isolatedAppDataDir, "conversations");
  const targetAnnotationsDir = join(overlayPaths.isolatedAppDataDir, "annotations");
  const targetBrainDir = overlayPaths.isolatedBrainDir;
  const markerDir = join(overlayPaths.isolatedAppDataDir, ".plexus-migrated");
  const markerPath = join(markerDir, `${nativeId}.done`);
  const targetDbPath = join(targetConversationsDir, `${nativeId}.db`);
  const targetPbPath = join(targetConversationsDir, `${nativeId}.pb`);
  const targetWalPath = `${targetDbPath}-wal`;
  const targetShmPath = `${targetDbPath}-shm`;

  try {
    assertAntigravityOverlayPathsSafe(overlayPaths, [
      targetConversationsDir,
      targetDbPath,
      targetPbPath,
      targetAnnotationsDir,
      targetBrainDir,
      markerDir,
      markerPath,
    ]);
  } catch (err) {
    return {
      migrated: false,
      reason: err instanceof Error ? err.message : "unsafe_target_symlink",
    };
  }

  if (existsSync(markerPath) && (existsSync(targetDbPath) || existsSync(targetPbPath))) {
    return { migrated: false, alreadyComplete: true, reason: "already_migrated" };
  }

  // Strictly non-destructive: NEVER delete or overwrite an existing target DB/PB/WAL/SHM
  // just because a `.done` marker is absent.
  if (
    existsSync(targetDbPath) ||
    existsSync(targetPbPath) ||
    existsSync(targetWalPath) ||
    existsSync(targetShmPath)
  ) {
    const reason = inspectExistingTargetReadOnly(targetDbPath, targetPbPath);
    return { migrated: false, reason };
  }

  // Strictly read-only source candidates (NEVER move or delete user source files).
  const candidateRoots = [
    join(userHome, ".gemini", "antigravity-cli"),
    join(userHome, ".gemini", "antigravity"),
  ];
  let matchedSourceRoot: string | undefined;
  let sourceKind: "db" | "pb" | undefined;
  let sourceConvPath: string | undefined;

  for (const root of candidateRoots) {
    const dbCandidate = join(root, "conversations", `${nativeId}.db`);
    if (existsSync(dbCandidate)) {
      const st = lstatSync(dbCandidate);
      if (!st.isSymbolicLink() && st.isFile()) {
        matchedSourceRoot = root;
        sourceKind = "db";
        sourceConvPath = dbCandidate;
        break;
      }
    }
    const pbCandidate = join(root, "conversations", `${nativeId}.pb`);
    if (existsSync(pbCandidate)) {
      const st = lstatSync(pbCandidate);
      if (!st.isSymbolicLink() && st.isFile()) {
        matchedSourceRoot = root;
        sourceKind = "pb";
        sourceConvPath = pbCandidate;
        break;
      }
    }
  }

  if (!matchedSourceRoot || !sourceKind || !sourceConvPath) {
    return { migrated: false, reason: "source_not_found" };
  }

  // Only provision the isolated overlay AFTER pre-write path safety and source availability pass.
  let overlay: ReturnType<typeof ensureAntigravityIsolatedOverlay>;
  try {
    overlay = ensureAntigravityIsolatedOverlay({
      harnessStateDir: resolve(opts.harnessStateDir),
      harnessId: safeId,
      userHomeDir: userHome,
      baseEnv,
    });
  } catch (err) {
    return {
      migrated: false,
      reason: err instanceof Error ? err.message : "unsafe_target_symlink",
    };
  }

  // Double-check realpath separation now that both source and isolated target roots exist.
  try {
    const realTargetRoot = realpathSync(overlay.isolatedAppDataDir);
    const realSourceRoot = realpathSync(matchedSourceRoot);
    if (
      isSameOrNestedPath(realTargetRoot, realSourceRoot) ||
      isSameOrNestedPath(realSourceRoot, realTargetRoot)
    ) {
      return { migrated: false, reason: "unsafe_target_aliases_source" };
    }
  } catch {
    return { migrated: false, reason: "unsafe_target_realpath_check_failed" };
  }

  const stagingRoot = join(
    overlay.isolatedAppDataDir,
    `.plexus-migrate-${nativeId}-${randomBytes(4).toString("hex")}`,
  );
  const publishedPaths: string[] = [];

  try {
    mkdirSync(stagingRoot, { recursive: true });
    const stagedConvDir = join(stagingRoot, "conversations");
    const stagedAnnDir = join(stagingRoot, "annotations");
    const stagedBrainDir = join(stagingRoot, "brain");
    mkdirSync(stagedConvDir, { recursive: true });

    // 1) Consistent read-only snapshot of conversation DB using official SQLite Online Backup API
    //    (skipping raw .db-wal/.db-shm copies entirely) + PRAGMA quick_check integrity verification.
    let stagedConvTargetFile: string;
    let finalConvTargetFile: string;
    if (sourceKind === "db") {
      stagedConvTargetFile = join(stagedConvDir, `${nativeId}.db`);
      finalConvTargetFile = targetDbPath;
      let srcDb: DatabaseSync | undefined;
      try {
        srcDb = new DatabaseSync(sourceConvPath, { readOnly: true });
        await sqliteBackup(srcDb, stagedConvTargetFile);
      } finally {
        try {
          srcDb?.close();
        } catch {
          // Ignore close error.
        }
      }
      // Verify backup integrity before publishing anything.
      let checkDb: DatabaseSync | undefined;
      try {
        checkDb = new DatabaseSync(stagedConvTargetFile, { readOnly: true });
        const checkRow = checkDb.prepare(`PRAGMA quick_check`).get() as Record<string, unknown> | undefined;
        const firstVal = checkRow ? Object.values(checkRow)[0] : undefined;
        if (String(firstVal ?? "").toLowerCase() !== "ok") {
          throw new Error(`SQLite quick_check failed for staged backup of "${nativeId}"`);
        }
      } finally {
        try {
          checkDb?.close();
        } catch {
          // Ignore close error.
        }
      }
    } else {
      stagedConvTargetFile = join(stagedConvDir, `${nativeId}.pb`);
      finalConvTargetFile = targetPbPath;
      copyFileSync(sourceConvPath, stagedConvTargetFile);
    }

    // 2) Stage optional annotations/<id>.* (regular files only, rejecting symlinks).
    const stagedAnnotations: Array<{ staged: string; final: string }> = [];
    const srcAnnDir = join(matchedSourceRoot, "annotations");
    if (existsSync(srcAnnDir) && !lstatSync(srcAnnDir).isSymbolicLink()) {
      for (const name of readdirSync(srcAnnDir)) {
        if (name === nativeId || name.startsWith(`${nativeId}.`)) {
          const srcPath = join(srcAnnDir, name);
          const st = lstatSync(srcPath);
          if (st.isSymbolicLink()) {
            throw new Error(`Refusing symlink annotation "${srcPath}"`);
          }
          if (st.isFile()) {
            mkdirSync(stagedAnnDir, { recursive: true });
            const stagedPath = join(stagedAnnDir, name);
            copyFileSync(srcPath, stagedPath);
            stagedAnnotations.push({ staged: stagedPath, final: join(targetAnnotationsDir, name) });
          }
        }
      }
    }

    // 3) Stage optional brain/<id>/ tree (regular files/dirs only, rejecting symlinks).
    const srcBrainPath = join(matchedSourceRoot, "brain", nativeId);
    let stagedBrainPath: string | undefined;
    const finalBrainPath = join(targetBrainDir, nativeId);
    if (existsSync(srcBrainPath)) {
      const st = lstatSync(srcBrainPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink brain directory "${srcBrainPath}"`);
      }
      if (st.isDirectory()) {
        stagedBrainPath = join(stagedBrainDir, nativeId);
        copyRegularTreeNoSymlinks(srcBrainPath, stagedBrainPath);
      }
    }

    // 4) Publish in strict order: annotations -> brain -> conversations -> completion marker.
    //    NEVER clobber or unlink any pre-existing target file or WAL/SHM; track ONLY paths
    //    proven to be freshly created by THIS transaction so rollback is strictly safe.
    mkdirSync(targetAnnotationsDir, { recursive: true });
    assertNoSymlinkSegments(overlay.isolatedAppDataDir, targetAnnotationsDir);
    for (const item of stagedAnnotations) {
      if (!existsSync(item.final)) {
        publishFileNonClobber(item.staged, item.final);
        publishedPaths.push(item.final);
      }
    }

    if (stagedBrainPath && !existsSync(finalBrainPath)) {
      mkdirSync(targetBrainDir, { recursive: true });
      assertNoSymlinkSegments(overlay.isolatedAppDataDir, finalBrainPath);
      renameSync(stagedBrainPath, finalBrainPath);
      publishedPaths.push(finalBrainPath);
    }

    mkdirSync(targetConversationsDir, { recursive: true });
    assertNoSymlinkSegments(overlay.isolatedAppDataDir, finalConvTargetFile);
    if (
      existsSync(finalConvTargetFile) ||
      existsSync(`${finalConvTargetFile}-wal`) ||
      existsSync(`${finalConvTargetFile}-shm`)
    ) {
      throw new Error(`Existing target conversation artifact detected before publish for "${nativeId}"`);
    }
    publishFileNonClobber(stagedConvTargetFile, finalConvTargetFile);
    publishedPaths.push(finalConvTargetFile);

    mkdirSync(markerDir, { recursive: true });
    assertNoSymlinkSegments(overlay.isolatedAppDataDir, markerPath);
    writeFileSync(
      markerPath,
      JSON.stringify({ nativeSessionId: nativeId, sourceDir: matchedSourceRoot, migratedAt: Date.now() }) + "\n",
      { encoding: "utf8", flag: "wx" },
    );
    publishedPaths.push(markerPath);

    return { migrated: true, sourceDir: matchedSourceRoot };
  } catch (err) {
    // Roll back ONLY target paths freshly created during THIS failed transaction
    // (never touching any pre-existing files).
    for (let i = publishedPaths.length - 1; i >= 0; i -= 1) {
      try {
        rmSync(publishedPaths[i]!, { recursive: true, force: true });
      } catch {
        // Ignore rollback cleanup error.
      }
    }
    return {
      migrated: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      rmSync(stagingRoot, { recursive: true, force: true });
    } catch {
      // Ignore staging cleanup error.
    }
  }
}

/**
 * Serialized, read-only-source, SQLite-Online-Backup migration for Plexus-owned Antigravity
 * sessions created prior to `antigravity-plexus` overlay isolation. Never moves or modifies
 * files in `~/.gemini/antigravity*`.
 */
export async function tryMigrateLegacyAntigravityOwnedSession(
  opts: TryMigrateLegacyAntigravityOwnedSessionOptions,
): Promise<TryMigrateLegacyAntigravityOwnedSessionResult> {
  const key = `${opts.harnessStateDir ?? ""}:${opts.nativeSessionId.trim()}`;
  const inFlight = antigravityMigrationLocks.get(key);
  if (inFlight) return inFlight;
  const promise = runLegacyAntigravityOwnedSessionMigration(opts).finally(() => {
    if (antigravityMigrationLocks.get(key) === promise) {
      antigravityMigrationLocks.delete(key);
    }
  });
  antigravityMigrationLocks.set(key, promise);
  return promise;
}
