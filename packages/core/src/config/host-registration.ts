import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { cordisRows, HostFiles, jsonObject, managedBlock, object, readText, rows, section, toml, type Fields } from "./host-files.js";
import { HOST_INTEGRATION_SPECS } from "./host-integrations.js";
import { nativeHooksCurrent, stageNativeHooks } from "./native-routing.js";

export const installableHosts = ["codex", "zcode", "kimi-code", "dsh", "hermes"] as const;
export type InstallableHost = (typeof installableHosts)[number];

/**
 * Single source of truth for canonical Plexus MCP server launch environment across all hosts/ADEs.
 * Stamps explicit host identity (`PLEXUS_HOST`) and disables env-proxy hijacking for localhost loopback.
 */
export function buildCanonicalMcpEnv(hostId: string): Record<string, string> {
  const normalized = hostId.trim().toLowerCase();
  return {
    PLEXUS_HOST: normalized,
    NODE_USE_ENV_PROXY: "0",
    ...(normalized === "kettu" ? { KETTU_MCP_SESSION: "1" } : {}),
  };
}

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
  const env = opts.env ?? process.env;
  const root = spec.configRoot(home, env);
  const mcp = {
    codex: "config.toml",
    zcode: "cli/config.json",
    "kimi-code": "mcp.json",
    dsh: "cordis.patch.yml",
    hermes: "config.yaml",
  }[opts.host];
  return { spec, home, env, root, mcp: join(root, mcp) };
}

function parseYamlRoot(text: string, label: string): Fields {
  if (!text.trim()) return {};
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`Invalid ${label}: ${doc.errors[0]!.message}`);
  const parsed = doc.toJS({ maxAliasCount: 100 }) as unknown;
  return parsed === null ? {} : object(parsed, label);
}

function readMcp(host: InstallableHost, text: string): Fields | undefined {
  if (host === "dsh") {
    const found = cordisRows(text).filter((r) =>
      r.name === "@deepseek-ai/dsh-mcp-client" && (r.config as Fields | undefined)?.serverName === "plexus");
    if (found.length > 1) throw new Error("Duplicate Plexus MCP clients in Cordis patch");
    return found[0] && { ...object(found[0].config, "MCP client"), disabled: found[0].disabled };
  }
  if (host === "hermes") {
    const config = parseYamlRoot(text, "Hermes config.yaml");
    const servers = section(config, "mcp_servers");
    return Object.hasOwn(servers, "plexus") ? object(servers.plexus, "Plexus MCP") : undefined;
  }
  const config = host === "codex" ? toml(text) : jsonObject(text);
  const servers = host === "codex" ? section(config, "mcp_servers")
    : host === "zcode" ? section(section(config, "mcp"), "servers") : section(config, "mcpServers");
  return Object.hasOwn(servers, "plexus") ? object(servers.plexus, "Plexus MCP") : undefined;
}

function mcpEnvState(
  row: Fields,
  host: InstallableHost,
): "configured" | "outdated" | "conflict" {
  const canonical = buildCanonicalMcpEnv(host);
  const rawEnv = row.env;
  if (rawEnv !== undefined && (typeof rawEnv !== "object" || rawEnv === null || Array.isArray(rawEnv))) {
    return "conflict";
  }
  const existingEnv = (rawEnv as Record<string, unknown> | undefined) ?? {};
  let missingAny = false;
  for (const [k, expected] of Object.entries(canonical)) {
    const actual = existingEnv[k];
    if (actual === undefined) {
      missingAny = true;
    } else if (String(actual) !== expected) {
      return "conflict";
    }
  }
  return missingAny ? "outdated" : "configured";
}

function mcpState(opts: RegistrationOptions, text: string) {
  const row = readMcp(opts.host, text);
  if (!row) return "missing";
  if (row.disabled === true || row.enabled === false) return "disabled";
  if (row.url || typeof row.command !== "string") return "conflict";
  if (/^plexus-mcp(?:\.cmd|\.exe)?$/i.test(row.command) && !row.args) {
    return mcpEnvState(row, opts.host);
  }
  if (!/^node(?:\.exe)?$/i.test(basename(row.command)) || !Array.isArray(row.args) ||
      row.args.length !== 1 || typeof row.args[0] !== "string" || resolve(row.args[0]) !== resolve(opts.mcpEntry)) return "conflict";
  if (row.command !== basename(row.command) && !existsSync(row.command)) return "broken";
  return existsSync(opts.mcpEntry) ? mcpEnvState(row, opts.host) : "broken";
}

function stageHermesExternalSkillsDir(opts: RegistrationOptions, files: HostFiles): void {
  const { mcp, home } = paths(opts);
  const text = files.read(mcp);
  const doc = parseDocument(text.trim() ? text : "{}\n");
  if (doc.errors.length) throw new Error("Invalid Hermes config.yaml: " + doc.errors[0]!.message);
  const rootObj = text.trim() ? parseYamlRoot(text, "Hermes config.yaml") : {};
  const canonicalSkillsDir = join(home, ".agents", "skills");
  const skillsObj =
    rootObj.skills !== undefined && rootObj.skills !== null ? object(rootObj.skills, "skills") : {};
  const existingDirs = Array.isArray(skillsObj.external_dirs)
    ? skillsObj.external_dirs.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  if (existingDirs.some((d) => norm(d) === norm(canonicalSkillsDir))) return;
  doc.setIn(["skills", "external_dirs"], [...existingDirs, canonicalSkillsDir]);
  files.set(mcp, doc.toString());
}

function findTomlInlineEnvCloseIndex(sectionBody: string): {
  openIdx: number;
  closeIdx: number;
} | undefined {
  const envAssign = /(?:^|\r?\n)[ \t]*env[ \t]*=[ \t]*\{/m.exec(sectionBody);
  if (!envAssign) return undefined;
  const openIdx = envAssign.index + envAssign[0].length - 1;
  let depth = 0;
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = openIdx; i < sectionBody.length; i += 1) {
    const ch = sectionBody[i]!;
    if (inQuote) {
      if (inQuote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (inQuote === '"' && ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "#") {
      while (i < sectionBody.length && sectionBody[i] !== "\n") i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { openIdx, closeIdx: i };
    }
  }
  return undefined;
}

function mergeEnvIntoCodexToml(
  text: string,
  row: Fields,
  canonicalEnv: Record<string, string>,
): string {
  const existingEnv =
    row.env && typeof row.env === "object" && !Array.isArray(row.env)
      ? ({ ...(row.env as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const missingPairs = Object.entries(canonicalEnv).filter(([k]) => existingEnv[k] === undefined);
  if (missingPairs.length === 0) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);

  // 1. Existing `[mcp_servers.plexus.env]` table (managed OR unmanaged) -> insert ONLY missing keys
  //    right below its header so arrays (`disabled_tools`), nested tables, and comments stay untouched.
  const envHeaderIdx = lines.findIndex((l) => /^\s*\[mcp_servers\.plexus\.env\]\s*(?:#.*)?$/.test(l));
  if (envHeaderIdx !== -1) {
    const insertLines = missingPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
    lines.splice(envHeaderIdx + 1, 0, ...insertLines);
    return lines.join(eol);
  }

  // 2. Existing inline `env = { ... }` inside `[mcp_servers.plexus]` -> splice ONLY missing keys before `}`.
  const plexusHeaderMatch = /(?:^|\r?\n)[ \t]*\[mcp_servers\.plexus\][ \t]*(?:#[^\r\n]*)?(?=\r?\n|$)/.exec(text);
  if (plexusHeaderMatch) {
    const sectionStart = plexusHeaderMatch.index + plexusHeaderMatch[0].length;
    const nextHeaderMatch = /\r?\n[ \t]*\[[^\]]+\]/.exec(text.slice(sectionStart));
    const sectionEnd = nextHeaderMatch ? sectionStart + nextHeaderMatch.index : text.length;
    const sectionBody = text.slice(sectionStart, sectionEnd);
    const inlineSpan = findTomlInlineEnvCloseIndex(sectionBody);
    if (inlineSpan) {
      const inner = sectionBody.slice(inlineSpan.openIdx + 1, inlineSpan.closeIdx);
      const trimmedInner = inner.trim();
      const missingInline = missingPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ");
      const replacement =
        trimmedInner.length === 0
          ? `{ ${missingInline} }`
          : `{ ${trimmedInner.replace(/,\s*$/, "")}, ${missingInline} }`;
      const absOpen = sectionStart + inlineSpan.openIdx;
      const absClose = sectionStart + inlineSpan.closeIdx + 1;
      return text.slice(0, absOpen) + replacement + text.slice(absClose);
    }
  }

  // 3. Managed block without `[mcp_servers.plexus.env]` -> append sub-table right before `# plexus:mcp:end`
  //    preserving every existing line inside the managed block (including `disabled_tools` arrays & nested tables).
  const managedEndIdx = lines.indexOf("# plexus:mcp:end");
  if (lines.indexOf("# plexus:mcp:start") !== -1 && managedEndIdx !== -1) {
    const subTableLines = [
      "",
      "[mcp_servers.plexus.env]",
      ...missingPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    ];
    lines.splice(managedEndIdx, 0, ...subTableLines);
    return lines.join(eol);
  }

  // 4. Unmanaged `[mcp_servers.plexus]` without any env table -> append managed `[mcp_servers.plexus.env]` block.
  const envBlock = [
    "[mcp_servers.plexus.env]",
    ...missingPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
  ].join("\n");
  return managedBlock(text, "mcp", envBlock);
}

function mergeEnvIntoDshCordisYaml(
  text: string,
  row: Fields,
  canonicalEnv: Record<string, string>,
): string {
  const existingEnv =
    row.env && typeof row.env === "object" && !Array.isArray(row.env)
      ? ({ ...(row.env as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const mergedEnv = { ...existingEnv, ...canonicalEnv };
  if (text.includes("# plexus:mcp:start") && text.includes("# plexus:mcp:end")) {
    const { disabled: _disabled, ...restConfig } = row;
    const updatedConfig = { ...restConfig, env: mergedEnv };
    return managedBlock(
      text,
      "mcp",
      "- insert:\n    - id: plexus-mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: " +
        JSON.stringify(updatedConfig),
    );
  }
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error("Invalid Cordis patch: " + doc.errors[0]!.message);
  const parsed = doc.toJS({ maxAliasCount: 100 }) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Invalid Cordis patch structure");
  for (let i = 0; i < parsed.length; i += 1) {
    const patch = parsed[i] as Record<string, unknown> | null;
    if (!patch || typeof patch !== "object") continue;
    if (Array.isArray(patch.insert)) {
      for (let j = 0; j < patch.insert.length; j += 1) {
        const entry = patch.insert[j] as Record<string, unknown> | null;
        if (
          entry?.name === "@deepseek-ai/dsh-mcp-client" &&
          (entry.config as Record<string, unknown> | undefined)?.serverName === "plexus"
        ) {
          doc.setIn([i, "insert", j, "config", "env"], mergedEnv);
          return doc.toString();
        }
      }
    } else if (
      patch.name === "@deepseek-ai/dsh-mcp-client" &&
      (patch.config as Record<string, unknown> | undefined)?.serverName === "plexus"
    ) {
      doc.setIn([i, "config", "env"], mergedEnv);
      return doc.toString();
    }
  }
  throw new Error("Could not locate existing plexus-mcp entry in Cordis patch");
}

function stageMcp(opts: RegistrationOptions, files: HostFiles): void {
  const { mcp, home } = paths(opts);
  const text = files.read(mcp);
  const state = mcpState(opts, text);
  if (state === "configured") return;
  if (state !== "missing" && state !== "outdated") {
    throw new Error("Plexus MCP " + state + " in " + mcp);
  }
  const canonicalEnv = buildCanonicalMcpEnv(opts.host);

  if (state === "outdated") {
    const existingRow = readMcp(opts.host, text)!;
    const existingEnv =
      existingRow.env && typeof existingRow.env === "object" && !Array.isArray(existingRow.env)
        ? ({ ...(existingRow.env as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    const mergedEnv = { ...existingEnv, ...canonicalEnv };
    if (opts.host === "codex") {
      files.set(mcp, mergeEnvIntoCodexToml(text, existingRow, canonicalEnv));
    } else if (opts.host === "dsh") {
      files.set(mcp, mergeEnvIntoDshCordisYaml(text, existingRow, canonicalEnv));
    } else if (opts.host === "hermes") {
      const doc = parseDocument(text.trim() ? text : "{}\n");
      if (doc.errors.length) throw new Error("Invalid Hermes config.yaml: " + doc.errors[0]!.message);
      doc.setIn(["mcp_servers", "plexus", "env"], mergedEnv);
      files.set(mcp, doc.toString());
    } else {
      const root = jsonObject(text);
      const servers =
        opts.host === "zcode"
          ? section(section(root, "mcp"), "servers")
          : section(root, "mcpServers");
      const current = object(servers.plexus, "Plexus MCP");
      servers.plexus = { ...current, env: mergedEnv };
      files.json(mcp, root);
    }
    if (mcpState(opts, files.read(mcp)) !== "configured") {
      throw new Error("Invalid MCP registration: " + mcp);
    }
    return;
  }

  const server = {
    command: process.execPath,
    args: [resolve(opts.mcpEntry)],
    env: canonicalEnv,
  };
  if (opts.host === "codex") {
    const envLines = Object.entries(server.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
    const block = [
      "[mcp_servers.plexus]",
      "command = " + JSON.stringify(server.command),
      "args = " + JSON.stringify(server.args),
      "",
      "[mcp_servers.plexus.env]",
      ...envLines,
    ].join("\n");
    files.set(mcp, managedBlock(text, "mcp", block));
  } else if (opts.host === "dsh") {
    if (cordisRows(text).some((row) => row.id === "plexus-mcp")) throw new Error("Cordis id plexus-mcp already in use");
    const config = { serverName: "plexus", transport: "stdio", ...server, toolCallTimeoutMs: 450000 };
    files.set(mcp, managedBlock(text, "mcp", "- insert:\n    - id: plexus-mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n      config: " + JSON.stringify(config)));
  } else if (opts.host === "hermes") {
    const doc = parseDocument(text.trim() ? text : "{}\n");
    if (doc.errors.length) throw new Error("Invalid Hermes config.yaml: " + doc.errors[0]!.message);
    doc.setIn(["mcp_servers", "plexus"], server);
    files.set(mcp, doc.toString());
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
  const { spec, home, env, mcp, root } = paths(opts);
  const issues = bundledFiles(opts).filter(({ src, dest }) =>
    !existsSync(dest) || !readFileSync(src).equals(readFileSync(dest)));
  return {
    host: opts.host,
    root,
    plugin: pluginState(opts),
    mcp: mcpState(opts, readText(mcp)),
    hooks: nativeHooksCurrent(spec, spec.hooksPath(home, env)),
    skills: opts.skills.length,
    missingOrChanged: issues.map(({ dest }) => dest),
  };
}

export function registerHost(opts: RegistrationOptions) {
  if ((opts.env ?? process.env).PLEXUS_BRIDGE_TASK_ID?.trim()) throw new Error("Bridged subagents cannot install host integrations");
  const { home, env, spec } = paths(opts);
  if (!existsSync(opts.cliEntry) || !existsSync(opts.mcpEntry) || !opts.skills.length) {
    throw new Error("Build the Plexus workspace before registering hosts");
  }
  const plugin = pluginState(opts);
  if (plugin === "disabled" || plugin === "broken") throw new Error(opts.host + " Plexus plugin " + plugin);
  const files = new HostFiles();
  stageMcp(opts, files);
  stageNativeHooks(files, spec, home, true, opts.cliEntry, env);
  if (opts.host === "hermes") {
    stageHermesExternalSkillsDir(opts, files);
  }
  for (const { src, dest } of bundledFiles(opts)) {
    if (!existsSync(dest)) files.set(dest, readFileSync(src, "utf8"));
    else if (!readFileSync(src).equals(readFileSync(dest))) throw new Error("Local skill differs from bundled version: " + dest);
  }
  return { changed: files.commit(), ...inspectRegistration(opts) };
}

export const localPluginId = "plexus@plexus-local";

function pluginState(opts: RegistrationOptions) {
  const { spec, home, env, root } = paths(opts);
  if (opts.host === "dsh" || opts.host === "hermes") {
    return nativeHooksCurrent(spec, spec.hooksPath(home, env)) ? "registered" : "missing";
  }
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
