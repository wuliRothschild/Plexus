import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  HarnessRegistryStore,
  expandHostHomePath,
  inspectRegistration,
  installableHosts,
  localPluginId,
  registerHost,
  resolveExecutableCommand,
  type InstallableHost,
  type PlexusPaths,
  type RegistrationOptions,
} from "@plexus/core";
import { listBundledSkills } from "@plexus/skills";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const market = join(root, "adapters", "hosts");
const pluginPath = join(market, "plugins", "plexus");
const marketplace = "plexus-local";

function run(command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  const execCmd = isWinCmd ? env.ComSpec || env.COMSPEC || "cmd.exe" : command;
  const execArgs = isWinCmd ? ["/d", "/s", "/c", command, ...args] : args;
  return execFileSync(execCmd, execArgs, {
    env,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
}

/** Resolves a host CLI command via Plexus's unified executable resolver (including Windows Store Codex & npm global shims). */
export function resolvePluginHostCommand(
  host: "codex" | "kimi" | "zcode",
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { command: string; prefixArgs: string[] } | undefined {
  if (host === "codex" && platform === "win32") {
    const userHome = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
    const appDataNpm = env.APPDATA?.trim() ? join(env.APPDATA.trim(), "npm") : join(userHome, "AppData", "Roaming", "npm");
    const searchDirs = [
      ...(env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean),
      appDataNpm,
    ];
    const npmCli = searchDirs
      .map((dir) => join(dir, "node_modules/@openai/codex/bin/codex.js"))
      .find(existsSync);
    if (npmCli) {
      return { command: process.execPath, prefixArgs: [npmCli] };
    }
  }
  const resolved = resolveExecutableCommand(host, env, platform);
  if (!resolved) return undefined;
  return { command: resolved, prefixArgs: [] };
}

/** The ephemeral server supplies its own token over a private pipe and never opens a browser. */
async function installKimi(env: NodeJS.ProcessEnv) {
  const kimiCmd = resolvePluginHostCommand("kimi", env)?.command ?? "kimi";
  const child = spawn(kimiCmd, ["web", "--no-open", "--json", "--port", "0"], {
    env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => child.kill(), 35_000);
  let close: (() => Promise<unknown>) | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"), once(child, "exit").then(() => { throw new Error("Kimi server exited before startup"); }),
    ]);
    const ready = JSON.parse(line) as { origin: string; token: string };
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(ready.origin) || !ready.token) throw new Error("Invalid Kimi endpoint");
    const post = (path: string, body: object) => fetch(ready.origin + "/api/v1/" + path, {
      method: "POST", redirect: "error", headers: {
        Authorization: "Bearer " + ready.token, "Content-Type": "application/json",
      }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    close = () => post("shutdown", {});
    const res = await post("plugins", { source: pluginPath });
    if (!res.ok || (await res.json() as { code: number }).code !== 0) {
      throw new Error("Kimi rejected local plugin. Use /plugins install " + pluginPath);
    }
  } finally {
    lines.close();
    if (close) await close().catch(() => undefined);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill(), 2000);
      await once(child, "exit");
      clearTimeout(timer);
    }
    clearTimeout(timeout);
  }
}

async function installPlugin(host: InstallableHost, env: NodeJS.ProcessEnv, paths: PlexusPaths) {
  if (host === "dsh" || host === "hermes") return; // Managed natively via Cordis / config.yaml registration.
  if (host === "kimi-code") return installKimi(env);
  if (host === "codex") {
    const resolved = resolvePluginHostCommand("codex", env);
    if (!resolved) {
      throw new Error(
        "Could not locate codex executable on PATH, %APPDATA%\\npm, or WindowsApps\\OpenAI.Codex_*",
      );
    }
    const codex = (...args: string[]) =>
      run(resolved.command, [...resolved.prefixArgs, "plugin", ...args], env);
    const sources = JSON.parse(codex("marketplace", "list", "--json")).marketplaces as {name: string; root: string}[];
    const source = sources.find((item) => item.name === marketplace);
    if (!source) codex("marketplace", "add", market);
    else if (resolve(source.root) !== resolve(market)) throw new Error("Codex marketplace name already in use");
    codex("add", localPluginId);
    return;
  }
  const entry = new HarnessRegistryStore(paths.harnessesConfigPath).get("zcode")?.args?.[0];
  const resolvedZcode = resolvePluginHostCommand("zcode", env);
  const zcode = (...args: string[]) =>
    entry && /[\\/]zcode\.cjs$/i.test(entry) && existsSync(entry)
      ? run(process.execPath, [entry, "plugins", ...args], env)
      : run(resolvedZcode?.command ?? "zcode", [...(resolvedZcode?.prefixArgs ?? []), "plugins", ...args], env);
  const sources = JSON.parse(zcode("marketplace", "list", "--json")) as {id:string; source:{path?:string}}[];
  const source = sources.find((s) => s.id === marketplace);
  if (!source) zcode("marketplace", "add", market, "--scope", "user");
  else if (!source.source.path || resolve(source.source.path) !== resolve(market)) {
    throw new Error("ZCode marketplace name already in use");
  }
  zcode("install", localPluginId, "--scope", "user");
}

export async function nativePlugins(
  action: "install" | "status", target: string, env: NodeJS.ProcessEnv, paths: PlexusPaths,
) {
  if (action === "install" && env.PLEXUS_BRIDGE_TASK_ID?.trim()) throw new Error("Cannot install plugins in a bridged subagent");
  const selected = installableHosts.filter((h) => target === "all" || target === h || (target === "kimi" && h === "kimi-code"));
  if (!selected.length) throw new Error("Unsupported plugin target: " + target);
  const results = [];
  for (const host of selected) {
    const homeDir = homedir();
    const override = host === "codex" ? env.CODEX_HOME : host === "kimi-code" ? env.KIMI_CODE_HOME :
      host === "dsh" ? env.DSH_HOME : host === "hermes" ? env.HERMES_HOME : undefined;
    const opts: RegistrationOptions = {
      host, cliEntry: join(root, "packages/cli/dist/index.js"), mcpEntry: join(root, "packages/mcp/dist/index.js"),
      skills: listBundledSkills(), env, homeDir,
    };
    const before = inspectRegistration(opts);
    const normCmp = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    const resolvedOverride = override?.trim() ? expandHostHomePath(override, homeDir, env) : undefined;
    if (resolvedOverride && normCmp(resolvedOverride) !== normCmp(before.root)) {
      throw new Error(host + " uses an alternate home. Run from the user profile to manage global registration.");
    }
    if (target === "all" && !existsSync(before.root)) continue;
    if (action === "status") {
      results.push(before);
      continue;
    }
    const { changed, plugin } = registerHost(opts);
    if (plugin !== "registered") await installPlugin(host, env, paths);
    results.push({ ...inspectRegistration(opts), changed });
  }
  const ok = results.length > 0 && results.every((r) =>
    r.plugin === "registered" && r.mcp === "configured" && r.hooks && !r.missingOrChanged.length);
  return { ok, hosts: results };
}
