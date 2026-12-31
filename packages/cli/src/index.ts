#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AntigravityHarnessAdapter, installAntigravityPlugin } from "@plexus/adapter-antigravity";
import {
  AppSettingsStore,
  DEFAULT_DAEMON_PORT,
  GroupService,
  PlexusDaemon,
  PlexusDatabase,
  KanbanService,
  TeamworkService,
  WorkflowRunService,
  WorkspaceManager,
  computeDaemonBuildHash,
  consolidateCanonicalSkills,
  disableHostIntegrations,
  evaluateRoutingHookPayload,
  inspectHostIntegrations,
  isProcessAlive,
  migrateLegacyDshSessions,
  readDaemonConnection,
  readDaemonLock,
  readPersistedSettingsOffline,
  resolvePlexusPaths,
  syncHostIntegrations,
  type PlexusPaths,
} from "@plexus/core";

import {
  resolveCallerFromEnv,
  type BridgePermissionTier,
  type SubagentRoutingMode,
  type SubagentRoutingPolicy,
} from "@plexus/protocol";
import { listBundledSkills } from "@plexus/skills";
import { nativePlugins } from "./native-plugins.js";
import { renderBridgeGuide } from "./guide.js";
import {
  installBridgeSkill,
  removeBridgeSkill,
} from "./skill-installer.js";

export { installBridgeSkill, removeBridgeSkill, KNOWN_BRIDGE_SKILL_TARGETS } from "./skill-installer.js";
export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface DaemonClientTarget {
  url: string;
  token: string;
}

const SHORT_FLAG_MAP: Record<string, string> = {
  "-f": "file",
  "-n": "name",
  "-m": "model",
  "-t": "tier",
  "-c": "caller",
  "-e": "effort",
};

function parseFlags(args: string[]): {
  positional: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multiFlags: Record<string, string[]> = {};
  const pushFlag = (key: string, value: string | boolean) => {
    flags[key] = value;
    if (typeof value === "string") {
      const bucket = multiFlags[key] ?? [];
      bucket.push(value);
      multiFlags[key] = bucket;
    }
  };
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token in SHORT_FLAG_MAP) {
      const key = SHORT_FLAG_MAP[token]!;
      const next = args[i + 1];
      if (next !== undefined && (next === "-" || !next.startsWith("-"))) {
        pushFlag(key, next);
        i += 1;
      } else {
        pushFlag(key, true);
      }
      continue;
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      pushFlag(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      continue;
    }
    const key = token.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      pushFlag(key, next);
      i += 1;
    } else {
      pushFlag(key, true);
    }
  }
  return { positional, flags, multiFlags };
}

function readPromptInput(
  positionalParts: readonly string[],
  flags: Record<string, string | boolean>,
): string | undefined {
  const filePath = flagStr(flags, "file");
  if (filePath) {
    return filePath === "-" ? readFileSync(0, "utf8") : readFileSync(filePath, "utf8");
  }
  const inlineFlag = flagStr(flags, "prompt") ?? flagStr(flags, "message") ?? flagStr(flags, "answer");
  if (inlineFlag !== undefined) return inlineFlag;
  if (positionalParts.length === 1 && positionalParts[0] === "-") {
    return readFileSync(0, "utf8");
  }
  const joined = positionalParts.join(" ").trim();
  return joined || undefined;
}

function parseDurationMs(raw?: string): number | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(trimmed);
  if (!match) throw new Error(`Invalid duration "${raw}" (use ms, s, m, or h)`);
  const num = Number(match[1]);
  const unit = match[2];
  if (unit === "ms") return Math.round(num);
  if (unit === "s") return Math.round(num * 1_000);
  if (unit === "m") return Math.round(num * 60_000);
  return Math.round(num * 3_600_000);
}

function parseTaskFilterFlags(multiFlags: Record<string, string[]>): string[] | undefined {
  const raw = [...(multiFlags.task ?? []), ...(multiFlags.tasks ?? [])];
  if (raw.length === 0) return undefined;
  const out = raw
    .flatMap((entry) => entry.split(","))
    .map((x) => x.trim())
    .filter(Boolean);
  return out.length > 0 ? out : undefined;
}

function flagStr(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function flagJson<T = Record<string, unknown>>(
  flags: Record<string, string | boolean>,
  name: string,
): T | undefined {
  const s = flagStr(flags, name);
  return s ? (JSON.parse(s) as T) : undefined;
}

async function stopDaemonGracefully(
  target: DaemonClientTarget,
  ifIdle = false,
): Promise<{ ok: boolean; status: number }> {
  try {
    const res = await fetch(`${target.url}/api/shutdown${ifIdle ? "?ifIdle=1" : ""}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(4_000),
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function waitForDaemonExit(paths: PlexusPaths, pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = isProcessAlive(pid);
    const lock = readDaemonLock(paths.lockPath);
    if (!alive && !lock) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isProcessAlive(pid);
}

async function resolveTarget(
  flags: Record<string, string | boolean>,
  paths: PlexusPaths,
  autoAttach = false,
  io?: CliIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DaemonClientTarget> {
  const explicitUrl = flagStr(flags, "url") ?? env.PLEXUS_URL;
  const explicitToken = flagStr(flags, "token") ?? env.PLEXUS_TOKEN;
  if (explicitUrl && explicitToken) {
    return { url: explicitUrl.replace(/\/+$/, ""), token: explicitToken };
  }

  const existing = readDaemonConnection(paths);
  if (existing) {
    if (autoAttach) {
      const expectedHash = computeDaemonBuildHash();
      let remoteHash: string | undefined;
      try {
        const res = await fetch(`${existing.url}/api/health`, {
          headers: { Authorization: `Bearer ${existing.token}` },
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const info = (await res.json()) as { buildHash?: string };
          remoteHash = info.buildHash;
        }
      } catch {
        remoteHash = undefined;
      }

      if (remoteHash && remoteHash !== expectedHash) {
        const stopped = await stopDaemonGracefully(
          { url: existing.url, token: existing.token },
          true,
        );
        if (stopped.ok) {
          await waitForDaemonExit(paths, existing.lock.pid);
        } else if (stopped.status === 409) {
          io?.stderr(
            `[plexus] Running daemon uses older build (${remoteHash.slice(0, 8)} != ${expectedHash.slice(0, 8)}) with active runs; reusing existing daemon.`,
          );
          return { url: existing.url, token: existing.token };
        }
      } else {
        return { url: existing.url, token: existing.token };
      }
    } else {
      return { url: existing.url, token: existing.token };
    }
  }

  const rechecked = readDaemonConnection(paths);
  if (rechecked) {
    return { url: rechecked.url, token: rechecked.token };
  }

  if (!autoAttach) {
    throw new Error(
      `Plexus daemon is not running under ${paths.homeDir}. Start it with "plexus daemon start" or pass --url / --token.`,
    );
  }

  // Spawn detached daemon process with stderr routed to a bounded diagnostic log file.
  let stderrFd: number | undefined;
  try {
    mkdirSync(paths.logsDir, { recursive: true });
    const stderrLogPath = join(paths.logsDir, "daemon-stderr.log");
    if (existsSync(stderrLogPath) && statSync(stderrLogPath).size > 1_048_576) {
      truncateSync(stderrLogPath, 0);
    }
    stderrFd = openSync(stderrLogPath, "a");
  } catch {
    stderrFd = undefined;
  }
  const child = spawn(process.execPath, [resolveCliSelfEntry(), "daemon", "start"], {
    detached: true,
    stdio: stderrFd !== undefined ? ["ignore", "ignore", stderrFd] : "ignore",
    env: { ...process.env, PLEXUS_HOME: paths.homeDir },
    windowsHide: true,
  });
  if (stderrFd !== undefined) {
    try {
      closeSync(stderrFd);
    } catch {
      // Ignore parent FD close error.
    }
  }
  child.unref();

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const conn = readDaemonConnection(paths);
    if (conn) return { url: conn.url, token: conn.token };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for auto-started Plexus daemon under ${paths.homeDir}`);
}

function resolveCliSelfEntry(): string {
  return fileURLToPath(import.meta.url);
}

async function apiRequest(
  target: DaemonClientTarget,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<unknown> {
  const res = await fetch(`${target.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${target.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(extraHeaders ?? {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(`Daemon API ${method} ${path} failed (${res.status}): ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

export async function runCli(
  argv: string[],
  io: CliIo = { stdout: (l) => console.log(l), stderr: (l) => console.error(l) },
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const { positional, flags, multiFlags } = parseFlags(argv);
  const group = positional[0];
  const action = positional[1];
  const paths = resolvePlexusPaths({
    env: {
      ...env,
      ...(flagStr(flags, "home") ? { PLEXUS_HOME: flagStr(flags, "home") } : {}),
    },
  });

  if (!group || group === "help" || flags.help) {
    io.stdout(
      [
        "Usage: plexus <command> [args] [--flags]",
        "Bridge:   spawn | send | wait | inbox | status | result | cancel | ask | reply | tell | approve | deny | pending | models | guide | config | routing | gc | skill",
        "Local plugins: plugin install <antigravity|kettu|codex|zcode|kimi-code|dsh|all> | plugin status [host|all]",
        "Platform: daemon | plugin | workflow | kanban | group | team | message | session | artifact | adapters | harnesses | providers",
      ].join("\n"),
    );
    return 0;
  }

  if (group === "guide") {
    const settings = readPersistedSettingsOffline(paths, env);
    io.stdout(renderBridgeGuide(flagStr(flags, "host") ?? action, settings.subagentRouting));
    return 0;
  }

  if (group === "config" && action === "subagent") {
    if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
      throw new Error("Bridged subagents are not permitted to modify subagent routing config");
    }
    const modeFlag = flagStr(flags, "mode") as SubagentRoutingMode | undefined;
    const defaultFlag = flagStr(flags, "default") ?? flagStr(flags, "target");
    const tierFlag = flagStr(flags, "tier") as BridgePermissionTier | undefined;
    const strictFlag = flagStr(flags, "strict");
    const exemptFlag = flagStr(flags, "exempt");
    const hasUpdates = Boolean(
      modeFlag || defaultFlag !== undefined || tierFlag || strictFlag !== undefined || exemptFlag !== undefined,
    );

    const store = new AppSettingsStore(paths.settingsConfigPath);
    if (!hasUpdates) {
      io.stdout(JSON.stringify({ ok: true, subagentRouting: store.get().subagentRouting }, null, 2));
      return 0;
    }

    const current = store.get().subagentRouting;
    const nextPolicy: SubagentRoutingPolicy = {
      ...current,
      ...(modeFlag ? { mode: modeFlag } : {}),
      ...(defaultFlag !== undefined ? { defaultTarget: defaultFlag.trim() || undefined } : {}),
      ...(tierFlag ? { defaultTier: tierFlag } : {}),
      ...(strictFlag !== undefined ? { strictIntercept: strictFlag !== "false" && strictFlag !== "0" } : {}),
      ...(exemptFlag !== undefined
        ? {
            exemptBuiltins: exemptFlag
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          }
        : {}),
    };

    const explicitUrl = flagStr(flags, "url") ?? env.PLEXUS_URL;
    const explicitToken = flagStr(flags, "token") ?? env.PLEXUS_TOKEN;
    const conn =
      explicitUrl && explicitToken
        ? { url: explicitUrl.replace(/\/+$/, ""), token: explicitToken }
        : readDaemonConnection(paths);
    if (conn) {
      const updated = await apiRequest(
        { url: conn.url, token: conn.token },
        "PUT",
        "/api/settings/subagent-routing",
        nextPolicy,
      );
      io.stdout(JSON.stringify({ ok: true, ...(updated as Record<string, unknown>) }, null, 2));
      return 0;
    }

    const saved = store.updateSubagentRouting(nextPolicy);
    io.stdout(JSON.stringify({ ok: true, subagentRouting: saved }, null, 2));
    return 0;
  }

  if (group === "routing") {
    if (action === "hook") {
      const hostId = flagStr(flags, "host") ?? positional[2] ?? "antigravity";
      const rawStdin = flagStr(flags, "payload") ?? readFileSync(0, "utf8");
      const payload = rawStdin.trim() ? (JSON.parse(rawStdin) as Record<string, unknown>) : {};
      const output = evaluateRoutingHookPayload(payload, { hostId, paths, env });
      io.stdout(JSON.stringify(output));
      return 0;
    }
    if (action === "status") {
      const hosts = inspectHostIntegrations({
        ...(flagStr(flags, "home-dir") ? { homeDir: resolve(flagStr(flags, "home-dir")!) } : {}),
        env,
      });
      io.stdout(JSON.stringify({ ok: true, hosts }, null, 2));
      return 0;
    }
    if (action === "sync" || action === "enable") {
      const targetHost = positional[2] ?? "all";
      const synced = syncHostIntegrations(targetHost, {
        ...(flagStr(flags, "home-dir") ? { homeDir: resolve(flagStr(flags, "home-dir")!) } : {}),
        ...(flagStr(flags, "cli-entry") ? { cliEntry: resolve(flagStr(flags, "cli-entry")!) } : {}),
        env,
      });
      io.stdout(JSON.stringify({ ok: true, ...synced }, null, 2));
      return 0;
    }
    if (action === "disable" || action === "remove") {
      const targetHost = positional[2] ?? "all";
      const disabled = disableHostIntegrations(targetHost, {
        ...(flagStr(flags, "home-dir") ? { homeDir: resolve(flagStr(flags, "home-dir")!) } : {}),
        env,
      });
      io.stdout(JSON.stringify({ ok: true, ...disabled }, null, 2));
      return 0;
    }
    throw new Error(`Unknown routing subcommand: ${action ?? "(missing)"}. Expected status, sync, disable, or hook.`);
  }

  if (group === "skill") {
    if (action === "consolidate") {
      const bundled = listBundledSkills().map((s) => ({ name: s.name, dir: s.dir }));
      const consolidated = consolidateCanonicalSkills({
        ...(flagStr(flags, "home-dir") ? { homeDir: resolve(flagStr(flags, "home-dir")!) } : {}),
        bundledSkillDirs: bundled,
        env,
      });
      io.stdout(JSON.stringify({ ok: true, ...consolidated }, null, 2));
      return 0;
    }
    if (action === "install") {
      const targetName = positional[2] ?? "all";
      const installed = installBridgeSkill(targetName, {
        ...(flagStr(flags, "home-dir") ? { homeDir: resolve(flagStr(flags, "home-dir")!) } : {}),
        ...(flagStr(flags, "dir") ? { customSkillsDir: resolve(flagStr(flags, "dir")!) } : {}),
        env,
      });
      io.stdout(JSON.stringify({ ok: true, ...installed }, null, 2));
      return 0;
    }
    if (action === "remove" || action === "uninstall") {
      const targetName = positional[2] ?? "all";
      const removed = removeBridgeSkill(targetName, {
        ...(flagStr(flags, "home-dir") ? { homeDir: resolve(flagStr(flags, "home-dir")!) } : {}),
        ...(flagStr(flags, "dir") ? { customSkillsDir: resolve(flagStr(flags, "dir")!) } : {}),
        env,
      });
      io.stdout(JSON.stringify({ ok: true, ...removed }, null, 2));
      return 0;
    }
    throw new Error(`Unknown skill subcommand: ${action ?? "(missing)"}. Expected install or remove.`);
  }

  // Zero-side-effect fast path: `plexus pending` MUST NEVER auto-start an offline daemon.
  if (group === "pending") {
    const caller = resolveCallerFromEnv(env, flagStr(flags, "caller")).raw;
    const explicitUrl = flagStr(flags, "url") ?? env.PLEXUS_URL;
    const explicitToken = flagStr(flags, "token") ?? env.PLEXUS_TOKEN;
    const conn =
      explicitUrl && explicitToken
        ? { url: explicitUrl.replace(/\/+$/, ""), token: explicitToken }
        : readDaemonConnection(paths);
    if (!conn) {
      if (flags.json === true) {
        io.stdout(JSON.stringify({ ok: true, caller, count: 0, lines: [], hint: "" }));
      }
      return 0;
    }
    try {
      const maxLines = flagStr(flags, "max-lines") ?? "10";
      const res = await fetch(
        `${conn.url}/api/bridge/pending?caller=${encodeURIComponent(caller)}&maxLines=${encodeURIComponent(maxLines)}`,
        {
          headers: {
            Authorization: `Bearer ${conn.token}`,
            "X-Plexus-Caller": caller,
          },
          signal: AbortSignal.timeout(1_500),
        },
      );
      if (!res.ok) return 0;
      const data = (await res.json()) as { count?: number; lines?: string[]; hint?: string };
      if (flags.json === true) {
        io.stdout(JSON.stringify(data, null, 2));
      } else if (data.count && data.count > 0) {
        if (data.lines?.length) io.stdout(data.lines.join("\n"));
        if (data.hint) io.stdout(data.hint);
      }
      return 0;
    } catch {
      return 0;
    }
  }

  if (group === "plugin") {
    const targetName = positional[2];
    if (targetName === "kettu") {
      const repoRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
      const kettuPluginDir = resolve(repoRootDir, "adapters", "kettu-plugin");
      const manifestPath = join(kettuPluginDir, "plugin.json");
      const scriptPath = join(kettuPluginDir, "sh.kettu", "main.js");
      // Store machine-specific entry paths strictly under user PLEXUS_HOME (never inside the repo tree).
      const pathsManifestPath = join(paths.homeDir, "kettu-plugin-paths.json");

      if (action === "install") {
        if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
          throw new Error("Cannot install plugins in a bridged subagent");
        }
        if (!existsSync(manifestPath) || !existsSync(scriptPath)) {
          throw new Error(`Kettu plugin directory is incomplete at ${kettuPluginDir}`);
        }
        mkdirSync(paths.homeDir, { recursive: true });
        const mcpEntry = resolve(repoRootDir, "packages", "mcp", "dist", "index.js");
        const cliEntry = resolve(repoRootDir, "packages", "cli", "dist", "index.js");
        const cardsDir = resolve(repoRootDir, "apps", "web", "dist-cards");
        writeFileSync(
          pathsManifestPath,
          `${JSON.stringify({ mcpEntry, cliEntry, cardsDir }, null, 2)}\n`,
          "utf8",
        );
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              plugin: "kettu",
              pluginDir: kettuPluginDir,
              pathsFile: pathsManifestPath,
              defaultDaemonUrl: `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`,
              tokenPath: paths.tokenPath,
              nextSteps: [
                `Install local plugin folder in Kettu: ${kettuPluginDir}`,
                `Set the "Plexus Daemon Token" secret in Kettu plugin settings from: ${paths.tokenPath}`,
              ],
            },
            null,
            2,
          ),
        );
        return 0;
      }

      if (action === "status") {
        let daemonOnline = false;
        let kettuBridgeOnline = false;
        let bridgeCount = 0;
        const conn = readDaemonConnection(paths);
        if (conn) {
          try {
            const res = await fetch(`${conn.url}/api/host/bridges`, {
              headers: { Authorization: `Bearer ${conn.token}` },
              signal: AbortSignal.timeout(2_000),
            });
            if (res.ok) {
              daemonOnline = true;
              const data = (await res.json()) as {
                bridges?: Array<{ hostKind?: string; status?: string }>;
              };
              const kettuBridges = (data.bridges ?? []).filter((b) => b.hostKind === "kettu");
              bridgeCount = kettuBridges.length;
              kettuBridgeOnline = kettuBridges.some((b) => b.status === "online");
            }
          } catch {
            daemonOnline = false;
          }
        }
        const ok = existsSync(manifestPath) && existsSync(scriptPath);
        io.stdout(
          JSON.stringify(
            {
              ok,
              plugin: "kettu",
              pluginDir: kettuPluginDir,
              manifestPresent: existsSync(manifestPath),
              scriptPresent: existsSync(scriptPath),
              pathsConfigured: existsSync(pathsManifestPath),
              daemonOnline,
              kettuBridgeOnline,
              bridgeCount,
            },
            null,
            2,
          ),
        );
        return ok ? 0 : 1;
      }
      throw new Error(`Unknown plugin subcommand: ${action}`);
    }

    if (action === "status" || (action === "install" && targetName && targetName !== "antigravity")) {
      const result = await nativePlugins(action, targetName ?? "all", env, paths);
      io.stdout(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (action === "install") {
      const which = targetName ?? "antigravity";
      if (which !== "antigravity") {
        throw new Error(`Unsupported plugin target: ${which}`);
      }
      const targetArg = flagStr(flags, "target");
      const installed = installAntigravityPlugin({
        ...(targetArg ? { targetDir: resolve(targetArg) } : {}),
      });
      io.stdout(JSON.stringify({ ok: true, plugin: "antigravity", ...installed }, null, 2));
      return 0;
    }
    throw new Error(`Unknown plugin subcommand: ${action}`);
  }

  if (group === "daemon" && action === "fingerprint") {
    io.stdout(JSON.stringify({ buildHash: computeDaemonBuildHash() }));
    return 0;
  }

  if (group === "daemon" && action === "stop") {
    if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
      throw new Error("Bridged subagents are not permitted to stop PlexusDaemon");
    }
    const existing = readDaemonConnection(paths);
    if (!existing) {
      io.stdout(JSON.stringify({ ok: true, stopped: false, reason: "not_running" }));
      return 0;
    }
    const res = await stopDaemonGracefully(
      { url: existing.url, token: existing.token },
      false,
    );
    const exited = res.ok ? await waitForDaemonExit(paths, existing.lock.pid) : false;
    io.stdout(
      JSON.stringify({
        ok: true,
        stopped: exited || !isProcessAlive(existing.lock.pid),
        pid: existing.lock.pid,
      }),
    );
    return 0;
  }

  if ((group === "session" || group === "sessions") && action === "migrate-isolated") {
    const dryRun = flags["dry-run"] === true;
    const harnessId = flagStr(flags, "harness") ?? "dsh";
    const db = new PlexusDatabase({ dbPath: paths.dbPath });
    try {
      const rows = db
        .prepare(
          `SELECT DISTINCT native_session_id
           FROM plexus_sessions
           WHERE LOWER(harness_id) = LOWER(?) AND native_session_id IS NOT NULL AND TRIM(native_session_id) != ''`,
        )
        .all(harnessId) as unknown as Array<{ native_session_id: string }>;
      const ownedIds = rows.map((r) => r.native_session_id);
      const report = migrateLegacyDshSessions({
        plexusOwnedSessionIds: ownedIds,
        harnessStateDir: paths.harnessStateDir,
        harnessId,
        dryRun,
      });
      io.stdout(JSON.stringify({ ok: true, harnessId, ownedInDb: ownedIds.length, ...report }, null, 2));
      return 0;
    } finally {
      db.close();
    }
  }

  if (group === "daemon" && action === "start") {
    const explicitPortRaw = flagStr(flags, "port") ?? env.PLEXUS_PORT;
    const hasExplicitPort = explicitPortRaw !== undefined && explicitPortRaw.trim() !== "";
    const port = hasExplicitPort ? Number(explicitPortRaw) : DEFAULT_DAEMON_PORT;
    const explicitUiDir = flagStr(flags, "ui-dir") ?? env.PLEXUS_UI_DIR;
    const defaultUiDir = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../apps/web/dist",
    );
    const staticUiDir = explicitUiDir ?? (existsSync(defaultUiDir) ? defaultUiDir : undefined);

    const daemon = new PlexusDaemon({
      paths,
      port,
      fallbackToEphemeralPort: !hasExplicitPort,
      enableLock: true,
      staticUiDir,
      inheritHostPermissions: true,
    });
    let antigravityWrapped: ReturnType<typeof daemon.registerBuiltinAdapter> | undefined;
    antigravityWrapped = daemon.registerBuiltinAdapter(
      new AntigravityHarnessAdapter({
        getRuntimeContext: () => daemon.getAntigravityRuntimeContext(),
        harnessStateDir: daemon.paths.harnessStateDir,
        onBeforeFileWrite: (sessionId, absPath) => {
          daemon.turnRollback.recordBeforeWrite(sessionId, absPath);
        },
        onPermissionRequest: (req, signal) => daemon.routeRuntimePermissionRequest(req, signal),
        onUserInputRequest: (req, signal) => daemon.routeRuntimeUserInputRequest(req, signal),
        ...daemon.createRuntimeLifecycleHooks(() => antigravityWrapped),
      }),
      "antigravity",
    );
    await daemon.syncConfiguredHarnesses();

    const workflows = new WorkflowRunService(daemon);
    const kanban = new KanbanService(daemon);
    const workspaces = new WorkspaceManager(daemon);
    const team = new TeamworkService(daemon);
    const groups = new GroupService(daemon, kanban);
    workflows.registerRoutes(daemon);
    kanban.registerRoutes(daemon);
    workspaces.registerRoutes(daemon);
    team.registerRoutes(daemon, { workflows, kanban });
    groups.registerRoutes(daemon);
    daemon.registerActiveWorkCounter(() => groups.activeTurnCount);
    daemon.registerBeforeStop(() => groups.dispose());
    let stopping = false;
    const stopDaemon = async (trigger = "shutdown") => {
      if (stopping) return;
      stopping = true;
      daemon.logger.info("daemon.exit.begin", {
        trigger,
        activeWorkCount: daemon.getActiveWorkCount(),
      });
      await daemon.stop();
      process.exit(0);
    };
    daemon.setShutdownHandler(() => stopDaemon("api_shutdown"));
    const info = await daemon.start();
    io.stdout(
      JSON.stringify({
        ok: true,
        ...info,
        homeDir: paths.homeDir,
        staticUiDir: staticUiDir ?? null,
        adapters: daemon.listAdapters().map((a) => a.harnessId),
      }),
    );

    process.on("uncaughtException", (err) => {
      daemon.logger.recordCrash("uncaughtException", err, {
        activeWorkCount: daemon.getActiveWorkCount(),
      });
      try {
        io.stderr(`[plexus-daemon] FATAL uncaughtException: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      } catch {
        // Ignore stderr write errors.
      }
      process.exit(1);
    });
    process.on("unhandledRejection", (reason) => {
      daemon.logger.recordCrash("unhandledRejection", reason, {
        activeWorkCount: daemon.getActiveWorkCount(),
      });
      try {
        io.stderr(`[plexus-daemon] unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
      } catch {
        // Ignore stderr write errors.
      }
    });
    process.once("SIGINT", () => {
      daemon.logger.info("daemon.signal", {
        signal: "SIGINT",
        activeWorkCount: daemon.getActiveWorkCount(),
      });
      void stopDaemon("SIGINT");
    });
    process.once("SIGTERM", () => {
      daemon.logger.info("daemon.signal", {
        signal: "SIGTERM",
        activeWorkCount: daemon.getActiveWorkCount(),
      });
      void stopDaemon("SIGTERM");
    });
    await new Promise(() => {});
    return 0;
  }

  const BRIDGE_COMMANDS = new Set([
    "run",
    "spawn",
    "send",
    "get",
    "history",
    "switch-agent",
    "stop",
    "attach",
    "detach",
    "fork",
    "branch",
    "wake",
    "wait",
    "inbox",
    "merge",
    "status",
    "result",
    "cancel",
    "ask",
    "reply",
    "tell",
    "approve",
    "deny",
    "models",
    "gc",
  ]);

  if (BRIDGE_COMMANDS.has(group)) {
    const caller = resolveCallerFromEnv(env, flagStr(flags, "caller")).raw;
    const nativeHint = !env.PLEXUS_BRIDGE_TASK_ID?.trim()
      ? (env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
          env.CODEX_THREAD_ID?.trim() ||
          env.CLAUDE_CODE_SESSION_ID?.trim() ||
          env.ZCODE_SESSION_ID?.trim() ||
          env.DSH_SESSION_ID?.trim() ||
          env.KIMI_SESSION_ID?.trim() ||
          env.OPENCODE_SESSION_ID?.trim() ||
          undefined)
      : undefined;
    const callerHeaders: Record<string, string> = {
      "X-Plexus-Caller": caller,
      ...(nativeHint ? { "X-Plexus-Native-Session-Id": nativeHint } : {}),
    };

    if (group === "gc" && env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
      throw new Error("Bridged subagents are not permitted to run gc");
    }

    // `wait` on an offline daemon has no active tasks and no unread events -> exit code 4 cleanly.
    if (group === "wait") {
      const explicitUrl = flagStr(flags, "url") ?? env.PLEXUS_URL;
      const explicitToken = flagStr(flags, "token") ?? env.PLEXUS_TOKEN;
      const conn =
        explicitUrl && explicitToken
          ? { url: explicitUrl.replace(/\/+$/, ""), token: explicitToken }
          : readDaemonConnection(paths);
      if (!conn) {
        if (flags.json === true) {
          io.stdout(JSON.stringify({ ok: true, status: "idle_empty", exitCode: 4, caller, count: 0, lines: [], hint: "" }));
        }
        return 4;
      }
      const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
      const taskIds = parseTaskFilterFlags(multiFlags);
      const waitAll = flags["wait-all"] === true || flags.all === true;
      const includeResults = flags["include-results"] === true || flags.results === true;
      const consumeInbox = flags["consume-inbox"] === true || flags.consume === true;
      const waited = (await apiRequest(
        { url: conn.url, token: conn.token },
        "POST",
        "/api/bridge/wait",
        {
          caller,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(taskIds ? { taskIds } : {}),
          ...(waitAll ? { waitAll: true } : {}),
          ...(includeResults ? { includeResults: true } : {}),
          ...(consumeInbox ? { consumeInbox: true } : {}),
        },
        callerHeaders,
      )) as { exitCode: number; lines?: string[]; hint?: string };
      if (flags.json === true) {
        io.stdout(JSON.stringify(waited, null, 2));
      } else {
        if (waited.lines?.length) io.stdout(waited.lines.join("\n"));
        if (waited.hint) io.stdout(waited.hint);
      }
      return waited.exitCode;
    }

    const bridgeAutoAttach =
      flags["no-auto-attach"] === true ? false : flags["auto-attach"] !== false;
    const bridgeTarget = await resolveTarget(flags, paths, bridgeAutoAttach, io, env);

    switch (group) {
      case "run":
      case "spawn": {
        let harnessId = flagStr(flags, "harness");
        let promptPositional = positional.slice(1);
        const HARNESS_TOKEN_RE = /^[a-z0-9][a-z0-9_-]*$/;
        if (!harnessId && positional[1] && HARNESS_TOKEN_RE.test(positional[1])) {
          const hasExplicitFileOrPrompt = Boolean(flagStr(flags, "file") || flagStr(flags, "prompt"));
          if (positional.length >= 3 || hasExplicitFileOrPrompt) {
            harnessId = positional[1];
            promptPositional = positional.slice(2);
          }
        }
        const prompt = readPromptInput(promptPositional, flags);
        if (!prompt) throw new Error(`plexus ${group} requires a prompt (positional, -f <file>, or -)`);
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        const waitTimeoutMs = parseDurationMs(flagStr(flags, "wait-timeout"));
        const workspaceModeRaw =
          flagStr(flags, "workspace-mode") ?? (flags.worktree === true ? "worktree" : undefined);
        const explicitCwd = flagStr(flags, "cwd");
        const maxInlineRaw = flagStr(flags, "max-inline-chars");
        const payload = {
          ...(harnessId ? { harnessId } : {}),
          prompt,
          ...(explicitCwd ? { cwd: resolve(explicitCwd) } : { fallbackCwd: resolve(process.cwd()) }),
          ...(workspaceModeRaw ? { workspaceMode: workspaceModeRaw } : {}),
          caller,
          ...(flagStr(flags, "owner-host") ? { ownerHost: flagStr(flags, "owner-host") } : {}),
          ...(flagStr(flags, "owner-session") ? { ownerSessionId: flagStr(flags, "owner-session") } : {}),
          ...(flagStr(flags, "name") ? { name: flagStr(flags, "name") } : {}),
          ...(flagStr(flags, "role") ? { role: flagStr(flags, "role") } : {}),
          ...(flagStr(flags, "tier") ? { tier: flagStr(flags, "tier") as BridgePermissionTier } : {}),
          ...(flagStr(flags, "permission-policy") ? { permissionPolicy: flagStr(flags, "permission-policy") } : {}),
          ...(flagStr(flags, "model") ? { model: flagStr(flags, "model") } : {}),
          ...(flagStr(flags, "effort") ? { effort: flagStr(flags, "effort") } : {}),
          ...(flagStr(flags, "system") ? { systemPrompt: flagStr(flags, "system") } : {}),
          ...(flags["no-report"] === true ? { report: false } : flags.report === true ? { report: true } : {}),
          ...(flagStr(flags, "reply-delivery") ? { replyDelivery: flagStr(flags, "reply-delivery") } : {}),
          ...(maxInlineRaw !== undefined ? { maxInlineChars: Number(maxInlineRaw) } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(group === "run" && waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
        };
        const res = (await apiRequest(
          bridgeTarget,
          "POST",
          group === "run" ? "/api/bridge/run" : "/api/bridge/spawn",
          payload,
          callerHeaders,
        )) as { result?: string };
        if (group === "run" && flags.json !== true && flags.raw === true) {
          io.stdout(res.result ?? "");
        } else {
          io.stdout(JSON.stringify(res, null, 2));
        }
        return 0;
      }
      case "merge": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus merge requires <taskId|alias> [--dry-run] [--discard] [--no-cleanup]");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/merge`,
          {
            caller,
            ...(flags["dry-run"] === true ? { dryRun: true } : {}),
            ...(flags.discard === true ? { discard: true } : {}),
            ...(flags["no-cleanup"] === true ? { cleanup: false } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "send": {
        const ref = positional[1];
        if (!ref) {
          throw new Error(
            "plexus send requires <taskId|alias> [prompt] [--now] [--no-report] [--tier read|work|full] [--permission-policy ...]",
          );
        }
        const prompt = readPromptInput(positional.slice(2), flags);
        const tier = flagStr(flags, "tier") as BridgePermissionTier | undefined;
        const permissionPolicy = flagStr(flags, "permission-policy");
        if (!prompt && !tier && !permissionPolicy) {
          throw new Error("plexus send requires a prompt, --tier, or --permission-policy");
        }
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        const maxInlineRaw = flagStr(flags, "max-inline-chars");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/send`,
          {
            caller,
            ...(prompt ? { prompt } : {}),
            ...(tier ? { tier } : {}),
            ...(permissionPolicy ? { permissionPolicy } : {}),
            ...(flags.now === true ? { now: true } : {}),
            ...(flags["no-report"] === true ? { report: false } : flags.report === true ? { report: true } : {}),
            ...(flagStr(flags, "reply-delivery") ? { replyDelivery: flagStr(flags, "reply-delivery") } : {}),
            ...(maxInlineRaw !== undefined ? { maxInlineChars: Number(maxInlineRaw) } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "get": {
        const ref = positional[1];
        if (!ref) {
          throw new Error(
            "plexus get requires <taskId|alias> [--event-seq <n>] [--reply-offset <n>] [--reply-limit <n>]",
          );
        }
        const qs = new URLSearchParams();
        qs.set("caller", caller);
        qs.set("view", "get");
        if (flagStr(flags, "event-seq")) qs.set("eventSeq", flagStr(flags, "event-seq")!);
        if (flagStr(flags, "reply-offset")) qs.set("replyOffset", flagStr(flags, "reply-offset")!);
        if (flagStr(flags, "reply-limit")) qs.set("replyLimit", flagStr(flags, "reply-limit")!);
        const res = (await apiRequest(
          bridgeTarget,
          "GET",
          `/api/bridge/tasks/${encodeURIComponent(ref)}?${qs.toString()}`,
          undefined,
          callerHeaders,
        )) as { reply?: string };
        if (flags.raw === true && flags.json !== true) {
          io.stdout(res.reply ?? "");
        } else {
          io.stdout(JSON.stringify(res, null, 2));
        }
        return 0;
      }
      case "history": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus history requires <taskId|alias> [--before-turn <n>] [--limit <n>]");
        const qs = new URLSearchParams();
        qs.set("caller", caller);
        if (flagStr(flags, "before-turn")) qs.set("beforeTurn", flagStr(flags, "before-turn")!);
        if (flagStr(flags, "limit")) qs.set("limit", flagStr(flags, "limit")!);
        const res = await apiRequest(
          bridgeTarget,
          "GET",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/history?${qs.toString()}`,
          undefined,
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "switch-agent": {
        const ref = positional[1];
        if (!ref) {
          throw new Error(
            "plexus switch-agent requires <taskId|alias> [prompt] [--harness <id>] [--model <ref>] [--effort <lvl>]",
          );
        }
        const prompt = readPromptInput(positional.slice(2), flags);
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        const maxInlineRaw = flagStr(flags, "max-inline-chars");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/switch-agent`,
          {
            caller,
            ...(flagStr(flags, "harness") ? { harnessId: flagStr(flags, "harness") } : {}),
            ...(flagStr(flags, "model") ? { model: flagStr(flags, "model") } : {}),
            ...(flagStr(flags, "effort") ? { effort: flagStr(flags, "effort") } : {}),
            ...(flags["no-summarize"] === true ? { summarize: false } : {}),
            ...(prompt ? { prompt } : {}),
            ...(flagStr(flags, "tier") ? { tier: flagStr(flags, "tier") as BridgePermissionTier } : {}),
            ...(flagStr(flags, "permission-policy") ? { permissionPolicy: flagStr(flags, "permission-policy") } : {}),
            ...(flags["no-report"] === true ? { report: false } : flags.report === true ? { report: true } : {}),
            ...(flagStr(flags, "reply-delivery") ? { replyDelivery: flagStr(flags, "reply-delivery") } : {}),
            ...(maxInlineRaw !== undefined ? { maxInlineChars: Number(maxInlineRaw) } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "stop": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus stop requires <taskId|alias> [--no-cascade]");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/stop`,
          {
            caller,
            cascade: flags["no-cascade"] !== true,
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "attach": {
        const sessionId = flagStr(flags, "session");
        const harnessId = flagStr(flags, "harness");
        const nativeSessionId = flagStr(flags, "native-session");
        if (!sessionId && !(harnessId && nativeSessionId)) {
          throw new Error(
            "plexus attach requires either --session <plexusSessionId> or (--harness <id> --native-session <id>)",
          );
        }
        const explicitCwd = flagStr(flags, "cwd");
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        const maxInlineRaw = flagStr(flags, "max-inline-chars");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          "/api/bridge/attach",
          {
            caller,
            ...(flagStr(flags, "owner-host") ? { ownerHost: flagStr(flags, "owner-host") } : {}),
            ...(flagStr(flags, "owner-session") ? { ownerSessionId: flagStr(flags, "owner-session") } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(harnessId ? { harnessId } : {}),
            ...(nativeSessionId ? { nativeSessionId } : {}),
            ...(flagStr(flags, "name") ? { name: flagStr(flags, "name") } : {}),
            ...(flagStr(flags, "role") ? { role: flagStr(flags, "role") } : {}),
            ...(explicitCwd ? { cwd: resolve(explicitCwd) } : { fallbackCwd: resolve(process.cwd()) }),
            ...(flags["no-report"] === true ? { report: false } : flags.report === true ? { report: true } : {}),
            ...(flagStr(flags, "reply-delivery") ? { replyDelivery: flagStr(flags, "reply-delivery") } : {}),
            ...(maxInlineRaw !== undefined ? { maxInlineChars: Number(maxInlineRaw) } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "detach": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus detach requires <taskId|alias>");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/detach`,
          { caller },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "fork":
      case "branch": {
        const ref = positional[1];
        if (!ref) {
          throw new Error(
            `plexus ${group} requires <taskId|alias> [prompt] [--harness <id>] [--model <ref>] [--worktree] [--name <alias>]`,
          );
        }
        const prompt = readPromptInput(positional.slice(2), flags);
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        const workspaceModeRaw =
          flagStr(flags, "workspace-mode") ?? (flags.worktree === true ? "worktree" : undefined);
        const upToTurnRaw = flagStr(flags, "up-to-turn");
        const upToSeqRaw = flagStr(flags, "up-to-seq");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/fork`,
          {
            caller,
            ...(flagStr(flags, "harness") ? { harnessId: flagStr(flags, "harness") } : {}),
            ...(flagStr(flags, "name") ? { name: flagStr(flags, "name") } : {}),
            ...(flagStr(flags, "role") ? { role: flagStr(flags, "role") } : {}),
            ...(prompt ? { prompt } : {}),
            ...(flagStr(flags, "model") ? { model: flagStr(flags, "model") } : {}),
            ...(flagStr(flags, "effort") ? { effort: flagStr(flags, "effort") } : {}),
            ...(flagStr(flags, "tier") ? { tier: flagStr(flags, "tier") as BridgePermissionTier } : {}),
            ...(flagStr(flags, "cwd") ? { cwd: resolve(flagStr(flags, "cwd")!) } : {}),
            ...(workspaceModeRaw ? { workspaceMode: workspaceModeRaw } : {}),
            ...(upToTurnRaw !== undefined ? { upToTurn: Number(upToTurnRaw) } : {}),
            ...(upToSeqRaw !== undefined ? { upToSeq: Number(upToSeqRaw) } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "wake": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus wake requires <taskId|alias> [prompt]");
        const prompt = readPromptInput(positional.slice(2), flags);
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/wake`,
          {
            caller,
            ...(prompt ? { prompt } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "inbox": {
        const maxTokensRaw = flagStr(flags, "max-tokens");
        const taskIds = parseTaskFilterFlags(multiFlags);
        const res = (await apiRequest(
          bridgeTarget,
          "POST",
          "/api/bridge/inbox",
          {
            caller,
            ...(maxTokensRaw ? { maxTokens: Number(maxTokensRaw) } : {}),
            ...(taskIds ? { taskIds } : {}),
          },
          callerHeaders,
        )) as { formatted?: string };
        if (flags.json === true) {
          io.stdout(JSON.stringify(res, null, 2));
        } else if (res.formatted) {
          io.stdout(res.formatted);
        }
        return 0;
      }
      case "status": {
        const ref = positional[1];
        const statusFilter = flagStr(flags, "status");
        const taskIds = parseTaskFilterFlags(multiFlags);
        const activeOnly = flags.active === true || flags["active-only"] === true;
        const limit = flagStr(flags, "limit");
        const qs = new URLSearchParams();
        qs.set("caller", caller);
        if (statusFilter) qs.set("status", statusFilter);
        if (taskIds && taskIds.length > 0) qs.set("taskIds", taskIds.join(","));
        if (activeOnly) qs.set("activeOnly", "1");
        if (limit) qs.set("limit", limit);
        const path = ref
          ? `/api/bridge/tasks/${encodeURIComponent(ref)}?caller=${encodeURIComponent(caller)}`
          : `/api/bridge/tasks?${qs.toString()}`;
        const res = await apiRequest(bridgeTarget, "GET", path, undefined, callerHeaders);
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "result": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus result requires <taskId|alias>");
        const res = (await apiRequest(
          bridgeTarget,
          "GET",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/result?caller=${encodeURIComponent(caller)}`,
          undefined,
          callerHeaders,
        )) as { result?: string };
        if (flags.json === true) {
          io.stdout(JSON.stringify(res, null, 2));
        } else {
          io.stdout(res.result ?? "");
        }
        return 0;
      }
      case "cancel": {
        const ref = positional[1];
        if (!ref) throw new Error("plexus cancel requires <taskId|alias>");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/tasks/${encodeURIComponent(ref)}/cancel`,
          { caller },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "ask": {
        const question = readPromptInput(positional.slice(1), flags);
        if (!question) throw new Error("plexus ask requires a question");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          "/api/bridge/ask",
          {
            caller,
            question,
            ...(flagStr(flags, "context") ? { context: flagStr(flags, "context") } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "reply": {
        const qid = positional[1];
        if (!qid) throw new Error("plexus reply requires <qid> (<answer> | --answers <json> | --cancel)");
        const answer = readPromptInput(positional.slice(2), flags);
        const answers = flagJson(flags, "answers") as Record<string, string[]> | undefined;
        const cancel = flags.cancel === true;
        if (!answer && !answers && !cancel) {
          throw new Error("plexus reply requires an answer, --answers <json>, or --cancel");
        }
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/questions/${encodeURIComponent(qid)}/reply`,
          {
            caller,
            ...(answer ? { answer } : {}),
            ...(answers ? { answers } : {}),
            ...(cancel ? { cancel: true } : {}),
          },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "tell": {
        const targetTask = positional[1];
        if (!targetTask) throw new Error("plexus tell requires <targetTask|alias> <message>");
        const message = readPromptInput(positional.slice(2), flags);
        if (!message) throw new Error("plexus tell requires a message");
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          "/api/bridge/tell",
          { caller, targetTask, message },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "approve":
      case "deny": {
        const reqId = positional[1];
        if (!reqId) throw new Error(`plexus ${group} requires <reqId>`);
        const reason = flagStr(flags, "reason") ?? (positional.slice(2).join(" ").trim() || undefined);
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          `/api/bridge/approvals/${encodeURIComponent(reqId)}/${group}`,
          { caller, ...(reason ? { reason } : {}) },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "models": {
        const qs = new URLSearchParams();
        qs.set("refresh", flags.refresh === true ? "1" : "0");
        if (flagStr(flags, "harness")) qs.set("harnessId", flagStr(flags, "harness")!);
        if (flags.compact === true) qs.set("compact", "1");
        const res = await apiRequest(
          bridgeTarget,
          "GET",
          `/api/models/catalog?${qs.toString()}`,
          undefined,
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
      case "gc": {
        const olderThanMs = parseDurationMs(flagStr(flags, "older-than"));
        const res = await apiRequest(
          bridgeTarget,
          "POST",
          "/api/bridge/gc",
          { caller, ...(olderThanMs !== undefined ? { olderThanMs } : {}) },
          callerHeaders,
        );
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }
    }
  }

  const target = await resolveTarget(flags, paths, flags["auto-attach"] === true, io, env);

  let result: unknown;
  if (group === "daemon" && action === "status") {
    result = await apiRequest(target, "GET", "/api/health");
  } else if (group === "workflow") {
    const cwd = flagStr(flags, "cwd") ?? process.cwd();
    const scriptText =
      flagStr(flags, "script") ??
      (flagStr(flags, "file") ? readFileSync(flagStr(flags, "file")!, "utf8") : undefined);
    switch (action) {
      case "prepare":
        result = await apiRequest(target, "POST", "/api/workflows/prepare", {
          cwd,
          scriptText,
          savedWorkflowId: flagStr(flags, "hub-id"),
          subagentModel: flagStr(flags, "subagent-model"),
          ...(flagStr(flags, "owner-host") ? { ownerHost: flagStr(flags, "owner-host") } : {}),
          ...(flagStr(flags, "parent-session")
            ? { parentSessionId: flagStr(flags, "parent-session") }
            : {}),
          ...(flagStr(flags, "owner-label") ? { ownerLabel: flagStr(flags, "owner-label") } : {}),
          args: flagJson(flags, "args"),
        });
        break;
      case "launch":
        result = await apiRequest(target, "POST", "/api/workflows/launch", {
          cwd,
          scriptText,
          savedWorkflowId: flagStr(flags, "hub-id"),
          name: flagStr(flags, "name"),
          subagentModel: flagStr(flags, "subagent-model"),
          ...(flagStr(flags, "owner-host") ? { ownerHost: flagStr(flags, "owner-host") } : {}),
          ...(flagStr(flags, "parent-session")
            ? { parentSessionId: flagStr(flags, "parent-session") }
            : {}),
          ...(flagStr(flags, "owner-label") ? { ownerLabel: flagStr(flags, "owner-label") } : {}),
          args: flagJson(flags, "args"),
          maxConcurrency: flagStr(flags, "concurrency")
            ? Number(flagStr(flags, "concurrency"))
            : undefined,
          confirmed: flags.confirm === true || flags.confirmed === true,
        });
        break;
      case "list":
        result = await apiRequest(target, "GET", "/api/workflows");
        break;
      case "status":
        result = await apiRequest(target, "GET", `/api/workflows/${encodeURIComponent(positional[2]!)}`);
        break;
      case "resume":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/resume`,
          { maxConcurrency: flagStr(flags, "concurrency") ? Number(flagStr(flags, "concurrency")) : undefined },
        );
        break;
      case "amend":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/amend`,
          { scriptText, subagentModel: flagStr(flags, "subagent-model") },
        );
        break;
      case "fill-hole":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/holes/${encodeURIComponent(positional[3]!)}/fill`,
          { body: flagStr(flags, "body") ?? flagStr(flags, "code") ?? scriptText },
        );
        break;
      case "set-owner": {
        const approvalId = flagStr(flags, "approval");
        const runId = positional[2];
        const ownerHost = flagStr(flags, "host") ?? flagStr(flags, "owner-host");
        const ownerSessionId = flagStr(flags, "session") ?? flagStr(flags, "owner-session");
        const ownerLabel = flagStr(flags, "label") ?? flagStr(flags, "owner-label");
        if (!ownerHost || !ownerSessionId) {
          throw new Error(
            "workflow set-owner requires --host <hostKind> and --session <sessionId>",
          );
        }
        if (approvalId && !runId) {
          result = await apiRequest(
            target,
            "PATCH",
            `/api/workflows/pending-approvals/${encodeURIComponent(approvalId)}/owner`,
            {
              ownerHost,
              ownerSessionId,
              ...(ownerLabel ? { ownerLabel } : {}),
            },
          );
        } else {
          if (!runId) {
            throw new Error(
              "workflow set-owner requires <runId> (or --approval <approvalId>) --host <host> --session <id>",
            );
          }
          const expectedVerRaw = flagStr(flags, "expected-version");
          const replayPending =
            flags["no-replay-pending"] === true
              ? false
              : flags["replay-pending"] === true
                ? true
                : undefined;
          result = await apiRequest(
            target,
            "PATCH",
            `/api/workflows/${encodeURIComponent(runId)}/owner`,
            {
              ownerHost,
              ownerSessionId,
              ...(ownerLabel ? { ownerLabel } : {}),
              ...(flags.notify === true ? { notifyNewOwner: true } : {}),
              ...(replayPending !== undefined ? { replayPending } : {}),
              ...(expectedVerRaw !== undefined ? { expectedOwnerVersion: Number(expectedVerRaw) } : {}),
            },
          );
        }
        break;
      }
      case "stop": {
        const rawReason = flagStr(flags, "reason");
        const reason =
          rawReason === "model" || rawReason === "interrupted" || rawReason === "user"
            ? rawReason
            : "user";
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/stop`,
          { reason, source: "cli" },
        );
        break;
      }
      case "delete":
        result = await apiRequest(
          target,
          "DELETE",
          `/api/workflows/${encodeURIComponent(positional[2]!)}`,
        );
        break;
      case "hub":
        result = await apiRequest(target, "GET", `/api/workflows/hub?cwd=${encodeURIComponent(cwd)}`);
        break;
      default:
        throw new Error(`Unknown workflow subcommand: ${action}`);
    }
  } else if (group === "kanban") {
    switch (action) {
      case "boards":
        result = await apiRequest(target, "GET", "/api/kanban/boards");
        break;
      case "create-board":
        result = await apiRequest(target, "POST", "/api/kanban/boards", {
          name: flagStr(flags, "name") ?? positional[2] ?? "Sprint Board",
          cwd: flagStr(flags, "cwd") ?? process.cwd(),
          policy: { readOnlyCoordinator: flags["read-only-coordinator"] === true },
        });
        break;
      case "create-card": {
        const modelRaw = flagStr(flags, "model");
        const dependsRaw = flagStr(flags, "depends-on");
        const acceptanceRaw = flagStr(flags, "acceptance");
        const workspaceMode = flagStr(flags, "workspace-mode");
        let targetSpec: { harnessId: string; providerId: string; modelId: string } | undefined;
        if (modelRaw?.trim()) {
          const t = modelRaw.trim();
          const s = t.indexOf("/");
          if (s === -1) targetSpec = { harnessId: "default", providerId: "default", modelId: t };
          else {
            const h = t.slice(0, s);
            const m = t.slice(s + 1);
            if (h.includes(":")) {
              const [hid, pid] = h.split(":", 2);
              targetSpec = { harnessId: hid || "default", providerId: pid || hid || "default", modelId: m };
            } else {
              targetSpec = { harnessId: h, providerId: h, modelId: m };
            }
          }
        }
        const dependsOn = dependsRaw ? dependsRaw.split(",").map((v) => v.trim()).filter(Boolean) : undefined;
        let acceptanceCriteria: string[] | undefined;
        if (acceptanceRaw) {
          acceptanceCriteria = acceptanceRaw.trim().startsWith("[")
            ? (JSON.parse(acceptanceRaw) as string[])
            : acceptanceRaw.split(",").map((v) => v.trim()).filter(Boolean);
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/boards/${encodeURIComponent(flagStr(flags, "board")!)}/cards`,
          {
            title: flagStr(flags, "title") ?? positional[2],
            description: flagStr(flags, "desc") ?? "",
            column: flagStr(flags, "column") ?? "Ready",
            ...(workspaceMode ? { workspaceMode } : {}),
            ...(dependsOn ? { dependsOn } : {}),
            ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
            ...(targetSpec ? { target: targetSpec } : {}),
          },
        );
        break;
      }
      case "move":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/cards/${encodeURIComponent(positional[2]!)}/move`,
          { column: positional[3] },
        );
        break;
      case "claim":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/cards/${encodeURIComponent(positional[2]!)}/claim`,
          { workerSessionId: flagStr(flags, "worker") ?? "cli-worker" },
        );
        break;
      case "release":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/cards/${encodeURIComponent(positional[2]!)}/release`,
          { targetColumn: flagStr(flags, "column") ?? "Review" },
        );
        break;
      case "reclaim":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/boards/${encodeURIComponent(positional[2]!)}/reclaim`,
          {},
        );
        break;
      case "mention":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/boards/${encodeURIComponent(positional[2]!)}/mention`,
          {
            fromSessionId: flagStr(flags, "from") ?? "cli",
            message: flagStr(flags, "message") ?? positional.slice(3).join(" "),
          },
        );
        break;
      default:
        throw new Error(`Unknown kanban subcommand: ${action}`);
    }
  } else if (group === "group") {
    switch (action) {
      case "discover": {
        const qs = new URLSearchParams();
        if (flagStr(flags, "harness")) qs.set("harnessId", flagStr(flags, "harness")!);
        if (flagStr(flags, "query") ?? flagStr(flags, "q")) {
          qs.set("q", (flagStr(flags, "query") ?? flagStr(flags, "q"))!);
        }
        if (flagStr(flags, "limit")) qs.set("limit", flagStr(flags, "limit")!);
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        result = await apiRequest(target, "GET", `/api/groups/native-sessions${suffix}`);
        break;
      }
      case "list":
        result = await apiRequest(target, "GET", "/api/groups");
        break;
      case "create":
        result = await apiRequest(target, "POST", "/api/groups", {
          name: flagStr(flags, "name") ?? positional[2] ?? "新群聊",
          cwd: resolve(flagStr(flags, "cwd") ?? process.cwd()),
          ...(flagStr(flags, "board") ? { boardId: flagStr(flags, "board") } : {}),
          ...(flagStr(flags, "members") ? { members: flagJson(flags, "members") } : {}),
        });
        break;
      case "get": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group get requires <groupId>");
        const qs = new URLSearchParams();
        if (flagStr(flags, "after-seq")) qs.set("afterSeq", flagStr(flags, "after-seq")!);
        if (flagStr(flags, "channel")) qs.set("channel", flagStr(flags, "channel")!);
        if (flagStr(flags, "limit")) qs.set("limit", flagStr(flags, "limit")!);
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        result = await apiRequest(target, "GET", `/api/groups/${encodeURIComponent(groupId)}${suffix}`);
        break;
      }
      case "rename": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        const name = flagStr(flags, "name") ?? positional[3];
        if (!groupId || !name) throw new Error("group rename requires <groupId> <name>");
        result = await apiRequest(target, "PATCH", `/api/groups/${encodeURIComponent(groupId)}`, { name });
        break;
      }
      case "delete": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group delete requires <groupId>");
        result = await apiRequest(target, "DELETE", `/api/groups/${encodeURIComponent(groupId)}`);
        break;
      }
      case "add": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        const harnessId = flagStr(flags, "harness") ?? positional[3];
        const nativeSessionId = flagStr(flags, "session") ?? positional[4];
        if (!groupId || !harnessId || !nativeSessionId) {
          throw new Error("group add requires <groupId> --harness <harnessId> --session <nativeSessionId>");
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/groups/${encodeURIComponent(groupId)}/members`,
          {
            harnessId,
            nativeSessionId,
            ...(flagStr(flags, "alias") ? { alias: flagStr(flags, "alias") } : {}),
            ...(flagStr(flags, "title") ? { title: flagStr(flags, "title") } : {}),
            ...(flagStr(flags, "cwd") ? { cwd: resolve(flagStr(flags, "cwd")!) } : {}),
            ...(flagStr(flags, "role") ? { role: flagStr(flags, "role") } : {}),
            ...(flagStr(flags, "project-id") ? { projectId: flagStr(flags, "project-id") } : {}),
          },
        );
        break;
      }
      case "rename-member": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        const oldAlias = flagStr(flags, "alias") ?? positional[3];
        const newAlias = flagStr(flags, "new-alias") ?? positional[4];
        const role = flagStr(flags, "role");
        if (!groupId || !oldAlias || !newAlias) {
          throw new Error("group rename-member requires <groupId> <oldAlias> <newAlias>");
        }
        result = await apiRequest(
          target,
          "PATCH",
          `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(oldAlias)}`,
          {
            alias: newAlias,
            ...(role !== undefined ? { role } : {}),
          },
        );
        break;
      }
      case "remove": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        const alias = flagStr(flags, "alias") ?? positional[3];
        if (!groupId || !alias) throw new Error("group remove requires <groupId> <alias>");
        result = await apiRequest(
          target,
          "DELETE",
          `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(alias)}`,
        );
        break;
      }
      case "post": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group post requires <groupId> <message>");
        const body = readPromptInput(positional.slice(3), flags);
        if (!body) throw new Error("group post requires a message body");
        const fromAlias = flagStr(flags, "from");
        result = await apiRequest(
          target,
          "POST",
          `/api/groups/${encodeURIComponent(groupId)}/messages`,
          {
            channel: flagStr(flags, "channel") ?? "main",
            fromKind: flagStr(flags, "from-kind") ?? (fromAlias ? "member" : "user"),
            ...(fromAlias ? { fromAlias } : {}),
            body,
          },
        );
        break;
      }
      case "read": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group read requires <groupId>");
        const qs = new URLSearchParams();
        if (flagStr(flags, "seq")) qs.set("seq", flagStr(flags, "seq")!);
        if (flagStr(flags, "body-offset")) qs.set("bodyOffset", flagStr(flags, "body-offset")!);
        if (flagStr(flags, "body-limit")) qs.set("bodyLimit", flagStr(flags, "body-limit")!);
        if (flagStr(flags, "after-seq")) qs.set("afterSeq", flagStr(flags, "after-seq")!);
        if (flagStr(flags, "channel")) qs.set("channel", flagStr(flags, "channel")!);
        if (flagStr(flags, "limit")) qs.set("limit", flagStr(flags, "limit")!);
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        result = await apiRequest(
          target,
          "GET",
          `/api/groups/${encodeURIComponent(groupId)}/messages${suffix}`,
        );
        break;
      }
      case "wait": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group wait requires <groupId>");
        const timeoutMs = parseDurationMs(flagStr(flags, "timeout"));
        result = await apiRequest(
          target,
          "POST",
          `/api/groups/${encodeURIComponent(groupId)}/wait`,
          {
            ...(flagStr(flags, "alias") ? { alias: flagStr(flags, "alias") } : {}),
            ...(flagStr(flags, "channel") ? { channel: flagStr(flags, "channel") } : {}),
            ...(flagStr(flags, "since-seq") ? { sinceSeq: Number(flagStr(flags, "since-seq")) } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          },
        );
        break;
      }
      case "pause": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group pause requires <groupId>");
        result = await apiRequest(target, "POST", `/api/groups/${encodeURIComponent(groupId)}/pause`, {});
        break;
      }
      case "resume": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group resume requires <groupId>");
        result = await apiRequest(target, "POST", `/api/groups/${encodeURIComponent(groupId)}/resume`, {});
        break;
      }
      case "channel": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        const op = flagStr(flags, "op") ?? positional[3] ?? "create";
        const channel = flagStr(flags, "channel") ?? positional[4];
        if (!groupId || !channel) throw new Error("group channel requires <groupId> <op> <channel>");
        result = await apiRequest(
          target,
          "POST",
          `/api/groups/${encodeURIComponent(groupId)}/channels`,
          {
            op,
            channel,
            ...(flagStr(flags, "topic") ? { topic: flagStr(flags, "topic") } : {}),
            ...(flagStr(flags, "alias") ? { alias: flagStr(flags, "alias") } : {}),
          },
        );
        break;
      }
      case "dispatch-card": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        const cardId = flagStr(flags, "card") ?? positional[3];
        const memberAlias = flagStr(flags, "member") ?? flagStr(flags, "alias") ?? positional[4];
        if (!groupId || !cardId || !memberAlias) {
          throw new Error("group dispatch-card requires <groupId> <cardId> <memberAlias>");
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/groups/${encodeURIComponent(groupId)}/dispatch-card`,
          { cardId, memberAlias, ...(flagStr(flags, "note") ? { note: flagStr(flags, "note") } : {}) },
        );
        break;
      }
      case "reset-guard": {
        const groupId = flagStr(flags, "group") ?? positional[2];
        if (!groupId) throw new Error("group reset-guard requires <groupId>");
        result = await apiRequest(
          target,
          "POST",
          `/api/groups/${encodeURIComponent(groupId)}/loop-guard/reset`,
          {},
        );
        break;
      }
      default:
        throw new Error(`Unknown group subcommand: ${action}`);
    }
  } else if (group === "team") {
    switch (action) {
      case "list":
        result = await apiRequest(target, "GET", "/api/teamwork/runs");
        break;
      case "create":
        result = await apiRequest(target, "POST", "/api/teamwork/runs", {
          title: flagStr(flags, "title") ?? positional[2] ?? "Team Run",
          cwd: flagStr(flags, "cwd") ?? process.cwd(),
          specProvider: flagStr(flags, "spec-provider") ?? flagStr(flags, "spec"),
          ...(flagStr(flags, "stages") ? { stages: flagJson(flags, "stages") } : {}),
          ...(flagStr(flags, "initial-stage") ? { initialStage: flagStr(flags, "initial-stage") } : {}),
        });
        break;
      case "assign": {
        const teamRunId = flagStr(flags, "run") ?? positional[2];
        const name = flagStr(flags, "name") ?? positional[3];
        const role = flagStr(flags, "role") ?? positional[4];
        if (!teamRunId || !name || !role) {
          throw new Error("team assign requires <teamRunId> --name <name> --role <role>");
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(teamRunId)}/roles`,
          { id: name, name, role },
        );
        break;
      }
      case "gate":
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(positional[2]!)}/gates`,
          {
            gateId: flagStr(flags, "gate") ?? positional[3],
            passed: flags.fail !== true,
            evidence: flagStr(flags, "evidence"),
          },
        );
        break;
      case "advance":
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(positional[2]!)}/advance`,
          {},
        );
        break;
      case "loop-back": {
        const teamRunId = flagStr(flags, "run") ?? positional[2];
        const targetStage = flagStr(flags, "to") ?? flagStr(flags, "target") ?? positional[3];
        if (!teamRunId || !targetStage) {
          throw new Error("team loop-back requires <teamRunId> --to <stageId>");
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(teamRunId)}/loop-back`,
          { targetStage, ...(flagStr(flags, "reason") ? { reason: flagStr(flags, "reason") } : {}) },
        );
        break;
      }
      default:
        throw new Error(`Unknown team subcommand: ${action}`);
    }
  } else if (group === "message") {
    if (action === "send") {
      result = await apiRequest(target, "POST", "/api/messages", {
        scope: flagStr(flags, "scope") ?? "global",
        kind: flagStr(flags, "kind") ?? "peer_send",
        fromSessionId: flagStr(flags, "from") ?? "cli",
        toSessionId: flagStr(flags, "to"),
        body: flagStr(flags, "body") ?? positional.slice(2).join(" "),
      });
    } else if (action === "list") {
      result = await apiRequest(
        target,
        "GET",
        `/api/messages${flagStr(flags, "scope") ? `?scope=${encodeURIComponent(flagStr(flags, "scope")!)}` : ""}`,
      );
    } else if (action === "reply") {
      result = await apiRequest(
        target,
        "POST",
        `/api/escalations/${encodeURIComponent(positional[2]!)}/reply`,
        { answer: flagStr(flags, "answer") ?? positional.slice(3).join(" ") },
      );
    } else {
      throw new Error(`Unknown message subcommand: ${action}`);
    }
  } else if (group === "session" && action === "list") {
    result = await apiRequest(target, "GET", "/api/sessions");
  } else if (group === "artifact" && action === "list") {
    result = await apiRequest(target, "GET", "/api/artifacts");
  } else if (group === "adapters" && action === "list") {
    result = await apiRequest(target, "GET", "/api/adapters");
  } else if (group === "harnesses") {
    if (action === "list") {
      result = await apiRequest(target, "GET", "/api/harnesses");
    } else if (action === "probe") {
      const id = flagStr(flags, "id") ?? positional[2];
      if (!id) throw new Error("harnesses probe requires <harnessId>");
      result = await apiRequest(target, "POST", `/api/harnesses/${encodeURIComponent(id)}/probe`, {});
    } else {
      throw new Error(`Unknown harnesses subcommand: ${action}`);
    }
  } else if (group === "providers") {
    if (action === "list") {
      result = await apiRequest(target, "GET", "/api/providers");
    } else if (action === "upsert") {
      const id = flagStr(flags, "id") ?? positional[2];
      if (!id) throw new Error("providers upsert requires --id <providerId>");
      const protocol = flagStr(flags, "protocol") ?? "openai";
      const baseUrl = flagStr(flags, "base-url");
      const defaultModel = flagStr(flags, "model");
      if (!baseUrl || !defaultModel) {
        throw new Error("providers upsert requires --base-url <url> and --model <modelId>");
      }
      result = await apiRequest(target, "PUT", `/api/providers/${encodeURIComponent(id)}`, {
        displayName: flagStr(flags, "name") ?? id,
        protocol,
        baseUrl,
        defaultModel,
        ...(flagStr(flags, "api-key-env") ? { apiKeyEnvVar: flagStr(flags, "api-key-env") } : {}),
        ...(flagStr(flags, "api-key") ? { apiKey: flagStr(flags, "api-key") } : {}),
      });
    } else if (action === "remove") {
      const id = flagStr(flags, "id") ?? positional[2];
      if (!id) throw new Error("providers remove requires <providerId>");
      result = await apiRequest(target, "DELETE", `/api/providers/${encodeURIComponent(id)}`);
    } else {
      throw new Error(`Unknown providers subcommand: ${action}`);
    }
  } else {
    throw new Error(`Unsupported command: ${group} ${action ?? ""}`);
  }

  io.stdout(JSON.stringify(result, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
