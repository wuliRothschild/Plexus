import { HostFiles } from "./host-files.js";
import { nativeHooksCurrent, stageNativeHooks } from "./native-routing.js";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PLEXUS_HOOK_KEY = "plexus-subagent-routing";

export type SupportedHostId =
  | "antigravity"
  | "zcode"
  | "codex"
  | "kimi-code"
  | "dsh"
  | "hermes"
  | "claude"
  | "opencode";

export interface HostIntegrationSpec {
  readonly id: SupportedHostId;
  readonly displayName: string;
  readonly subagentToolMatcher: string;
  readonly configRoot: (home: string, env?: NodeJS.ProcessEnv) => string;
  readonly hooksPath: (home: string, env?: NodeJS.ProcessEnv) => string;
  readonly hookStyle: "antigravity" | "claude-settings" | "native";
}

/**
 * Expands `~` home prefix and `$VAR` / `${VAR}` / `%VAR%` environment references
 * matching Hermes Agent's official `os.path.expanduser(os.path.expandvars(path))` semantics.
 */
export function expandHostHomePath(
  rawPath: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const envLookup = (name: string): string | undefined => {
    if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
    if (platform === "win32") {
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === lower) return v;
      }
    }
    return undefined;
  };
  let expanded = rawPath.trim();
  if (platform === "win32") {
    expanded = expanded.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name: string) => {
      const val = envLookup(name);
      return val !== undefined ? val : match;
    });
  }
  expanded = expanded.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const val = envLookup((braced ?? bare)!);
      return val !== undefined ? val : match;
    },
  );
  if (expanded === "~") {
    return resolve(home);
  }
  if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    return resolve(join(home, expanded.slice(2)));
  }
  return resolve(expanded);
}

/**
 * Resolves Hermes Agent's real profile root across platforms (matching `hermes_constants.py`):
 * explicit `HERMES_HOME` (expanded via `expandHostHomePath`) -> Windows `%LOCALAPPDATA%/hermes` (or `<home>/AppData/Local/hermes`) -> `~/.hermes`.
 */
export function resolveHermesConfigRoot(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.HERMES_HOME?.trim();
  if (explicit) return expandHostHomePath(explicit, home, env, platform);
  if (platform === "win32") {
    const useLocalAppData =
      Boolean(env.LOCALAPPDATA?.trim()) &&
      resolve(home).toLowerCase() === resolve(homedir()).toLowerCase();
    const winRoot = useLocalAppData
      ? join(env.LOCALAPPDATA!.trim(), "hermes")
      : join(home, "AppData", "Local", "hermes");
    const legacyRoot = join(home, ".hermes");
    if (existsSync(join(winRoot, "config.yaml")) || existsSync(winRoot) || !existsSync(legacyRoot)) {
      return winRoot;
    }
    return legacyRoot;
  }
  return join(home, ".hermes");
}

export const HOST_INTEGRATION_SPECS: readonly HostIntegrationSpec[] = [
  {
    id: "antigravity",
    displayName: "Antigravity",
    subagentToolMatcher: "invoke_subagent",
    configRoot: (h) => join(h, ".gemini", "config"),
    hooksPath: (h) => join(h, ".gemini", "config", "plugins", "plexus", "hooks.json"),
    hookStyle: "antigravity",
  },
  {
    id: "zcode",
    displayName: "ZCode",
    subagentToolMatcher: "^(Agent|Task|Subagent|SpawnAgent|agent|task|spawn_agent|invoke_subagent)$",
    configRoot: (h) => join(h, ".zcode"),
    hooksPath: (h) => join(h, ".zcode", "cli", "config.json"),
    hookStyle: "native",
  },
  {
    id: "codex",
    displayName: "Codex",
    subagentToolMatcher: "^(spawn_agent|agent|task)$",
    configRoot: (h) => join(h, ".codex"),
    hooksPath: (h) => join(h, ".codex", "hooks.json"),
    hookStyle: "native",
  },
  {
    id: "kimi-code",
    displayName: "Kimi Code",
    subagentToolMatcher: "^(Agent|Task|Subagent|SpawnAgent|agent|task|spawn_agent|invoke_subagent)$",
    configRoot: (h) => join(h, ".kimi-code"),
    hooksPath: (h) => join(h, ".kimi-code", "config.toml"),
    hookStyle: "native",
  },
  {
    id: "dsh",
    displayName: "DeepSeek Harness (DSH)",
    subagentToolMatcher: "invoke_subagent|agent|task|spawn_agent",
    configRoot: (h) => join(h, ".dsh"),
    hooksPath: (h) => join(h, ".dsh", "cordis.patch.yml"),
    hookStyle: "native",
  },
  {
    id: "hermes",
    displayName: "Hermes",
    subagentToolMatcher: "^(delegate_task|invoke_subagent|agent|task|spawn_agent|subagent)$",
    configRoot: (h, env) => resolveHermesConfigRoot(h, env),
    hooksPath: (h, env) => join(resolveHermesConfigRoot(h, env), "config.yaml"),
    hookStyle: "native",
  },
  {
    id: "claude",
    displayName: "Claude Code",
    subagentToolMatcher: "Agent|Task",
    configRoot: (h) => join(h, ".claude"),
    hooksPath: (h) => join(h, ".claude", "settings.json"),
    hookStyle: "claude-settings",
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    subagentToolMatcher: "task|agent|subagent",
    configRoot: (h) => join(h, ".config", "opencode"),
    hooksPath: (h) => join(h, ".config", "opencode", "hooks.json"),
    hookStyle: "antigravity",
  },
];

export interface HostIntegrationStatus {
  id: SupportedHostId;
  displayName: string;
  detected: boolean;
  hooksPath: string;
  hooksSynced: boolean;
}

export interface HostSyncResult {
  action: "sync" | "disable";
  hosts: HostIntegrationStatus[];
}

function resolveDefaultCliEntry(): string | undefined {
  try {
    let cursor = resolve(dirname(fileURLToPath(import.meta.url)));
    for (let i = 0; i < 6; i += 1) {
      const candidate = join(cursor, "packages", "cli", "dist", "index.js");
      if (existsSync(candidate)) return candidate;
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  } catch {
    // Fall back to global `plexus` executable.
  }
  return undefined;
}

function buildHookCommand(spec: HostIntegrationSpec, cliEntry?: string): string {
  if (spec.id === "antigravity" && !cliEntry) {
    return `node ./hooks/plexus-routing-hook.mjs --host ${spec.id}`;
  }
  const resolvedEntry = cliEntry ?? resolveDefaultCliEntry();
  if (resolvedEntry) {
    return `node "${resolvedEntry}" routing hook --host ${spec.id}`;
  }
  return `plexus routing hook --host ${spec.id}`;
}

function isManagedClaudeHookEntry(entry: unknown): boolean {
  const s = JSON.stringify(entry);
  return s.includes("routing hook --host") || s.includes("plexus-routing-hook");
}

function upsertHooksFile(spec: HostIntegrationSpec, hooksFilePath: string, command: string): void {
  mkdirSync(dirname(hooksFilePath), { recursive: true });
  let root: Record<string, unknown> = {};
  if (existsSync(hooksFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(hooksFilePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      root = {};
    }
  }

  if (spec.hookStyle === "claude-settings") {
    const hooksObj =
      root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
        ? { ...(root.hooks as Record<string, unknown>) }
        : {};
    const existingStart = Array.isArray(hooksObj.SessionStart) ? [...hooksObj.SessionStart] : [];
    const filteredStart = existingStart.filter((entry) => !isManagedClaudeHookEntry(entry));
    filteredStart.push({
      hooks: [{ type: "command", command, timeout: 5 }],
    });
    hooksObj.SessionStart = filteredStart;

    const existingPre = Array.isArray(hooksObj.PreToolUse) ? [...hooksObj.PreToolUse] : [];
    const filteredPre = existingPre.filter((entry) => !isManagedClaudeHookEntry(entry));
    filteredPre.push({
      matcher: spec.subagentToolMatcher,
      hooks: [{ type: "command", command, timeout: 5 }],
    });
    hooksObj.PreToolUse = filteredPre;
    root.hooks = hooksObj;
  } else {
    root[PLEXUS_HOOK_KEY] = {
      enabled: true,
      SessionStart: [{ type: "command", command, timeout: 5 }],
      PreToolUse: [
        {
          matcher: spec.subagentToolMatcher,
          hooks: [{ type: "command", command, timeout: 5 }],
        },
      ],
    };
  }

  writeFileSync(hooksFilePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
}

function removeHooksFileEntry(spec: HostIntegrationSpec, hooksFilePath: string): void {
  if (!existsSync(hooksFilePath)) return;
  let root: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(hooksFilePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    root = { ...(parsed as Record<string, unknown>) };
  } catch {
    return;
  }

  if (spec.hookStyle === "claude-settings") {
    const hooksObj =
      root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
        ? { ...(root.hooks as Record<string, unknown>) }
        : undefined;
    if (!hooksObj) return;
    let changed = false;
    for (const eventName of ["SessionStart", "PreToolUse"] as const) {
      if (!Array.isArray(hooksObj[eventName])) continue;
      const before = hooksObj[eventName] as unknown[];
      const kept = before.filter((entry) => !isManagedClaudeHookEntry(entry));
      if (kept.length !== before.length) {
        changed = true;
        if (kept.length === 0) delete hooksObj[eventName];
        else hooksObj[eventName] = kept;
      }
    }
    if (!changed) return;
    if (Object.keys(hooksObj).length === 0) {
      delete root.hooks;
    } else {
      root.hooks = hooksObj;
    }
    writeFileSync(hooksFilePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    return;
  }

  if (!(PLEXUS_HOOK_KEY in root)) return;
  delete root[PLEXUS_HOOK_KEY];
  if (Object.keys(root).length === 0) {
    rmSync(hooksFilePath, { force: true });
  } else {
    writeFileSync(hooksFilePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
  }
}

function isHooksSynced(spec: HostIntegrationSpec, hooksFilePath: string): boolean {
  if (!existsSync(hooksFilePath)) return false;
  try {
    const raw = readFileSync(hooksFilePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (spec.hookStyle === "claude-settings") {
      const hooksObj =
        parsed.hooks && typeof parsed.hooks === "object" && !Array.isArray(parsed.hooks)
          ? (parsed.hooks as Record<string, unknown>)
          : undefined;
      if (!hooksObj) return false;
      const hasEvent = (name: "SessionStart" | "PreToolUse") =>
        Array.isArray(hooksObj[name]) &&
        hooksObj[name].some((entry) => isManagedClaudeHookEntry(entry));
      return hasEvent("SessionStart") && hasEvent("PreToolUse");
    }
    return PLEXUS_HOOK_KEY in parsed;
  } catch {
    return false;
  }
}

function resolveSpecsForTarget(
  target: string,
  home: string,
  env?: NodeJS.ProcessEnv,
): readonly HostIntegrationSpec[] {
  const normalized = target.trim().toLowerCase();
  if (!normalized || normalized === "all") {
    return HOST_INTEGRATION_SPECS.filter((s) => existsSync(s.configRoot(home, env)));
  }
  const aliases: Record<string, SupportedHostId> = {
    agy: "antigravity",
    kimi: "kimi-code",
    kimicode: "kimi-code",
  };
  const resolvedId = aliases[normalized] ?? normalized;
  const found = HOST_INTEGRATION_SPECS.find((s) => s.id === resolvedId);
  if (!found) {
    throw new Error(
      `Unsupported host "${target}". Valid hosts: all, ${HOST_INTEGRATION_SPECS.map((s) => s.id).join(", ")}`,
    );
  }
  return [found];
}

export function inspectHostIntegrations(
  opts: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): HostIntegrationStatus[] {
  const home = resolve(opts.homeDir ?? homedir());
  const env = opts.env ?? process.env;
  return HOST_INTEGRATION_SPECS.map((spec) => {
    const hooksPath = spec.hooksPath(home, env);
    const detected = existsSync(spec.configRoot(home, env));
    const hooksSynced =
      spec.hookStyle === "native" ? nativeHooksCurrent(spec, hooksPath) : isHooksSynced(spec, hooksPath);
    return {
      id: spec.id,
      displayName: spec.displayName,
      detected,
      hooksPath,
      hooksSynced,
    };
  });
}

/**
 * Installs runtime-only routing hooks (`SessionStart` + `PreToolUse` / DSH Cordis plugin / Hermes `config.yaml` hooks)
 * so host behavior follows `settings.json` (`subagentRouting`) live with zero static `AGENTS.md` / `CLAUDE.md` edits.
 */
export function syncHostIntegrations(
  target = "all",
  opts: { homeDir?: string; cliEntry?: string; env?: NodeJS.ProcessEnv } = {},
): HostSyncResult {
  const env = opts.env ?? process.env;
  if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    throw new Error("Bridged subagents are not permitted to modify host routing integrations");
  }
  const home = resolve(opts.homeDir ?? homedir());
  const specs = resolveSpecsForTarget(target, home, env);
  const files = new HostFiles();

  for (const spec of specs) {
    const hooksPath = spec.hooksPath(home, env);
    if (spec.hookStyle === "native") {
      stageNativeHooks(files, spec, home, true, opts.cliEntry ?? resolveDefaultCliEntry(), env);
      continue;
    }
    const cmd = buildHookCommand(spec, spec.id === "antigravity" ? undefined : opts.cliEntry);
    upsertHooksFile(spec, hooksPath, cmd);
  }

  files.commit();
  return {
    action: "sync",
    hosts: inspectHostIntegrations({ homeDir: home, env }),
  };
}

/**
 * Cleanly removes Plexus-managed runtime hooks without touching any `AGENTS.md` / `CLAUDE.md` files.
 */
export function disableHostIntegrations(
  target = "all",
  opts: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): HostSyncResult {
  const env = opts.env ?? process.env;
  if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    throw new Error("Bridged subagents are not permitted to modify host routing integrations");
  }
  const home = resolve(opts.homeDir ?? homedir());
  const specs = resolveSpecsForTarget(target, home, env);
  const files = new HostFiles();

  for (const spec of specs) {
    const hooksPath = spec.hooksPath(home, env);
    if (spec.hookStyle === "native") stageNativeHooks(files, spec, home, false, undefined, env);
    else removeHooksFileEntry(spec, hooksPath);
  }
  files.commit();

  return {
    action: "disable",
    hosts: inspectHostIntegrations({ homeDir: home, env }),
  };
}

function hashDirectoryContents(dir: string): string {
  const h = createHash("sha256");
  const walk = (cur: string, rel = "") => {
    for (const ent of readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(cur, ent.name);
      const key = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        h.update(`D:${key}\n`);
        walk(full, key);
      } else if (ent.isFile()) {
        h.update(`F:${key}:`);
        h.update(readFileSync(full));
        h.update("\n");
      }
    }
  };
  walk(dir);
  return h.digest("hex");
}

export interface ConsolidateSkillsResult {
  canonicalRoot: string;
  installedBundled: string[];
  mergedFromLegacy: Array<{ source: string; skill: string }>;
  removedLegacyDuplicates: Array<{ source: string; skill: string }>;
  skippedConflicts: Array<{ source: string; skill: string; reason: string }>;
}

/**
 * Converges user skill directories onto `~/.agents/skills/` as the sole canonical source
 * natively discovered by Antigravity, ZCode, and Codex:
 * 1. Writes bundled Plexus skills cleanly into `~/.agents/skills/<name>/`.
 * 2. Merges any skill present only in legacy roots (`~/.zcode/skills`, `~/.gemini/config/skills`)
 *    into `~/.agents/skills/`.
 * 3. Removes legacy duplicate directories ONLY after verifying SHA-256 byte-for-byte parity
 *    against `~/.agents/skills/<name>` (never deletes unverified or conflicting user skills).
 */
export function consolidateCanonicalSkills(opts: {
  homeDir?: string;
  bundledSkillDirs?: readonly { name: string; dir: string }[];
  legacyRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
} = {}): ConsolidateSkillsResult {
  const env = opts.env ?? process.env;
  if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    throw new Error("Bridged subagents are not permitted to consolidate host skill directories");
  }
  const home = resolve(opts.homeDir ?? homedir());
  const canonicalRoot = join(home, ".agents", "skills");
  mkdirSync(canonicalRoot, { recursive: true });

  const installedBundled: string[] = [];
  for (const skill of opts.bundledSkillDirs ?? []) {
    const dst = join(canonicalRoot, skill.name);
    rmSync(dst, { recursive: true, force: true });
    cpSync(skill.dir, dst, { recursive: true, force: true });
    installedBundled.push(skill.name);
  }

  const legacyRoots = opts.legacyRoots ?? [
    join(home, ".zcode", "skills"),
    join(home, ".gemini", "config", "skills"),
  ];

  const mergedFromLegacy: Array<{ source: string; skill: string }> = [];
  const removedLegacyDuplicates: Array<{ source: string; skill: string }> = [];
  const skippedConflicts: Array<{ source: string; skill: string; reason: string }> = [];

  for (const legacyDir of legacyRoots) {
    if (!existsSync(legacyDir)) continue;
    for (const entry of readdirSync(legacyDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcPath = join(legacyDir, entry.name);
      const dstPath = join(canonicalRoot, entry.name);

      if (!existsSync(dstPath)) {
        cpSync(srcPath, dstPath, { recursive: true, force: true });
        mergedFromLegacy.push({ source: legacyDir, skill: entry.name });
      }

      const srcHash = hashDirectoryContents(srcPath);
      const dstHash = hashDirectoryContents(dstPath);
      if (srcHash === dstHash) {
        rmSync(srcPath, { recursive: true, force: true });
        removedLegacyDuplicates.push({ source: legacyDir, skill: entry.name });
      } else {
        skippedConflicts.push({
          source: legacyDir,
          skill: entry.name,
          reason: "content_differs_from_canonical",
        });
      }
    }
  }

  return {
    canonicalRoot,
    installedBundled: installedBundled.sort(),
    mergedFromLegacy,
    removedLegacyDuplicates,
    skippedConflicts,
  };
}
