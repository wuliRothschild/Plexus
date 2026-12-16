import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { cordisRows, HostFiles, jsonObject, managedBlock, object, readText, rows, section, toml, type Fields } from "./host-files.js";
import { HOST_INTEGRATION_SPECS } from "./host-integrations.js";
import { nativeHooksCurrent, stageNativeHooks } from "./native-routing.js";

export const installableHosts = ["codex", "zcode", "kimi-code", "dsh"] as const;
export type InstallableHost = (typeof installableHosts)[number];

export interface RegistrationOptions {
  host: InstallableHost;
  cliEntry: string;
  mcpEntry: string;
  skills: readonly { name: string; dir: string }[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function paths(opts: RegistrationOptions) {
  const spec = HOST_INTEGRATION_SPECS.find((s) => s.id === opts.host);
  if (!spec || spec.hookStyle !== "native") throw new Error("Unknown native host: " + opts.host);
  const home = resolve(opts.homeDir ?? homedir());
  const root = spec.configRoot(home);
  const mcp = {
    codex: "config.toml", zcode: "cli/config.json", "kimi-code": "mcp.json", dsh: "cordis.patch.yml",
  }[opts.host];
  return { spec, home, root, mcp: join(root, mcp) };
}

function readMcp(host: InstallableHost, text: string): Fields | undefined {
  if (host === "dsh") {
    const found = cordisRows(text).filter((r) =>
      r.name === "@deepseek-ai/dsh-mcp-client" && (r.config as Fields | undefined)?.serverName === "plexus");
    if (found.length > 1) throw new Error("Duplicate Plexus MCP clients in Cordis patch");
    return found[0] && { ...object(found[0].config, "MCP client"), disabled: found[0].disabled };
  }
  const config = host === "codex" ? toml(text) : jsonObject(text);
  const servers = host === "codex" ? section(config, "mcp_servers")
    : host === "zcode" ? section(section(config, "mcp"), "servers") : section(config, "mcpServers");
  return Object.hasOwn(servers, "plexus") ? object(servers.plexus, "Plexus MCP") : undefined;
}

function mcpState(opts: RegistrationOptions, text: string) {
  const row = readMcp(opts.host, text);
  if (!row) return "missing";
  if (row.disabled === true || row.enabled === false) return "disabled";
  if (row.url || typeof row.command !== "string") return "conflict";
  if (/^plexus-mcp(?:\.cmd|\.exe)?$/i.test(row.command) && !row.args) return "configured";
  if (!/^node(?:\.exe)?$/i.test(basename(row.command)) || !Array.isArray(row.args) ||
      row.args.length !== 1 || typeof row.args[0] !== "string" || resolve(row.args[0]) !== resolve(opts.mcpEntry)) return "conflict";
  if (row.command !== basename(row.command) && !existsSync(row.command)) return "broken";
  return existsSync(opts.mcpEntry) ? "configured" : "broken";
}

function stageMcp(opts: RegistrationOptions, files: HostFiles): void {
  const { mcp, home } = paths(opts);
  const text = files.read(mcp);
  const state = mcpState(opts, text);
  if (state === "configured") return;
  if (state !== "missing") throw new Error("Plexus MCP " + state + " in " + mcp);
  const server = { command: process.execPath, args: [resolve(opts.mcpEntry)] };
  if (opts.host === "codex") {
    const block = ["[mcp_servers.plexus]", "command = " + JSON.stringify(server.command),
      "args = " + JSON.stringify(server.args)].join("\n");
    files.set(mcp, managedBlock(text, "mcp", block));
  } else if (opts.host === "dsh") {
    if (cordisRows(text).some((row) => row.id === "plexus-mcp")) throw new Error("Cordis id plexus-mcp already in use");
    const config = { serverName: "plexus", transport: "stdio", ...server, toolCallTimeoutMs: 450000 };
    files.set(mcp, managedBlock(text, "mcp", "- insert:\n    - id: plexus-mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: " + JSON.stringify(config)));
  } else {
    const root = jsonObject(text);
    if (opts.host === "zcode") {
      const servers = section(section(root, "mcp"), "servers");
      const fallback = join(home, ".agents", "mcp.json");
      if (!Object.keys(servers).length && existsSync(fallback)) {
        const inherited = section(jsonObject(readText(fallback)), "mcpServers");
        if (Object.keys(inherited).length) throw new Error("Merge inherited .agents/mcp.json into ZCode before creating its first server");
      }
      servers.plexus = { type: "stdio", ...server };
    } else {
      section(root, "mcpServers").plexus = server;
    }
    files.json(mcp, root);
  }
  if (mcpState(opts, files.read(mcp)) !== "configured") throw new Error("Invalid MCP registration: " + mcp);
}

function bundledFiles(opts: RegistrationOptions): Array<{ src: string; dest: string }> {
  const { home } = paths(opts);
  return opts.skills.flatMap((skill) => {
    if (!/^plexus-[a-z-]+$/.test(skill.name)) throw new Error("Unexpected skill name");
    return readdirSync(skill.dir, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const src = join(entry.parentPath, entry.name);
        const dest = join(home, ".agents", "skills", skill.name, src.slice(resolve(skill.dir).length + 1));
        return { src, dest };
      });
  });
}

export function inspectRegistration(opts: RegistrationOptions) {
  const { spec, home, mcp, root } = paths(opts);
  const issues = bundledFiles(opts).filter(({ src, dest }) =>
    !existsSync(dest) || !readFileSync(src).equals(readFileSync(dest)));
  return {
    host: opts.host,
    root,
    plugin: pluginState(opts),
    mcp: mcpState(opts, readText(mcp)),
    hooks: nativeHooksCurrent(spec, spec.hooksPath(home)),
    skills: opts.skills.length,
    missingOrChanged: issues.map(({ dest }) => dest),
  };
}

export function registerHost(opts: RegistrationOptions) {
  if ((opts.env ?? process.env).PLEXUS_BRIDGE_TASK_ID?.trim()) throw new Error("Bridged subagents cannot install host integrations");
  const { home, spec } = paths(opts);
  if (!existsSync(opts.cliEntry) || !existsSync(opts.mcpEntry) || !opts.skills.length) {
    throw new Error("Build the Plexus workspace before registering hosts");
  }
  const plugin = pluginState(opts);
  if (plugin === "disabled" || plugin === "broken") throw new Error(opts.host + " Plexus plugin " + plugin);
  const files = new HostFiles();
  stageMcp(opts, files);
  stageNativeHooks(files, spec, home, true, opts.cliEntry);
  for (const { src, dest } of bundledFiles(opts)) {
    if (!existsSync(dest)) files.set(dest, readFileSync(src, "utf8"));
    else if (!readFileSync(src).equals(readFileSync(dest))) throw new Error("Local skill differs from bundled version: " + dest);
  }
  return { changed: files.commit(), ...inspectRegistration(opts) };
}

export const localPluginId = "plexus@plexus-local";

function pluginState(opts: RegistrationOptions) {
  const { spec, home, root } = paths(opts);
  if (opts.host === "dsh") return nativeHooksCurrent(spec, spec.hooksPath(home)) ? "registered" : "missing";
  if (opts.host === "codex") {
    const config = toml(readText(join(root, "config.toml")));
    const record = section(config, "plugins")[localPluginId];
    if (!record) return "missing";
    if (object(record, localPluginId).enabled === false) return "disabled";
    const cache = join(root, "plugins", "cache", "plexus-local", "plexus");
    return existsSync(cache) && readdirSync(cache).some((v) => existsSync(join(cache, v, "plugin.json")))
      ? "registered" : "missing";
  }
  const kimi = opts.host === "kimi-code";
  const index = kimi ? join(root, "plugins", "installed.json") : join(root, "cli", "plugins", "installed_plugins.json");
  const entries = jsonObject(readText(index)).plugins ?? [];
  const plugin = rows(entries, "plugins").find((p) => p.id === (kimi ? "plexus" : localPluginId));
  if (!plugin) return "missing";
  const enabled = kimi ? plugin.enabled :
    section(section(jsonObject(readText(join(root, "cli", "config.json"))), "plugins"), "enabledPlugins")[localPluginId];
  if (enabled === false) return "disabled";
  const dir = kimi ? plugin.root : plugin.installPath;
  return typeof dir === "string" && existsSync(join(dir, kimi ? "kimi.plugin.json" : ".zcode-plugin/plugin.json"))
    ? "registered" : "broken";
}
