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

const CODEX_MCP_ROOT_PATH = ["mcp_servers"] as const;
const CODEX_PLEXUS_PATH = ["mcp_servers", "plexus"] as const;
const CODEX_PLEXUS_ENV_PATH = ["mcp_servers", "plexus", "env"] as const;

function tomlPathEquals(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((seg, idx) => seg === b[idx]);
}

function tomlPathStartsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return path.length >= prefix.length && prefix.every((seg, idx) => path[idx] === seg);
}

function formatTomlKeySegment(segment: string): string {
  return /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment);
}

function skipTomlHorizontalWs(text: string, pos: number): number {
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
  return pos;
}

function skipTomlWsAndComments(text: string, pos: number): number {
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos += 1;
      continue;
    }
    if (ch === "#") {
      while (pos < text.length && text[pos] !== "\n") pos += 1;
      continue;
    }
    break;
  }
  return pos;
}

function findLineEndOffset(text: string, pos: number): number {
  while (pos < text.length && text[pos] !== "\r" && text[pos] !== "\n") pos += 1;
  return pos;
}

function readTomlBasicString(text: string, start: number): { value: string; end: number } | undefined {
  if (text[start] !== '"') return undefined;
  let value = "";
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"') return { value, end: i + 1 };
    if (ch === "\r" || ch === "\n") return undefined;
    if (ch === "\\") {
      i += 1;
      if (i >= text.length) return undefined;
      const esc = text[i]!;
      switch (esc) {
        case '"':
          value += '"';
          break;
        case "\\":
          value += "\\";
          break;
        case "b":
          value += "\b";
          break;
        case "f":
          value += "\f";
          break;
        case "n":
          value += "\n";
          break;
        case "r":
          value += "\r";
          break;
        case "t":
          value += "\t";
          break;
        case "e":
          value += "\x1b";
          break;
        case "x": {
          const hex = text.slice(i + 1, i + 3);
          if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return undefined;
          value += String.fromCodePoint(parseInt(hex, 16));
          i += 2;
          break;
        }
        case "u": {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined;
          const cp = parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
          value += String.fromCodePoint(cp);
          i += 4;
          break;
        }
        case "U": {
          const hex = text.slice(i + 1, i + 9);
          if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return undefined;
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
          value += String.fromCodePoint(cp);
          i += 8;
          break;
        }
        default:
          return undefined;
      }
      continue;
    }
    value += ch;
  }
  return undefined;
}

function readTomlLiteralString(text: string, start: number): { value: string; end: number } | undefined {
  if (text[start] !== "'") return undefined;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "'") return { value: text.slice(start + 1, i), end: i + 1 };
    if (ch === "\r" || ch === "\n") return undefined;
  }
  return undefined;
}

function readTomlKeyPath(text: string, start: number): { path: string[]; end: number } | undefined {
  const path: string[] = [];
  let pos = skipTomlHorizontalWs(text, start);
  while (pos < text.length) {
    let seg: string;
    const ch = text[pos]!;
    if (ch === '"') {
      const parsed = readTomlBasicString(text, pos);
      if (!parsed) return undefined;
      seg = parsed.value;
      pos = parsed.end;
    } else if (ch === "'") {
      const parsed = readTomlLiteralString(text, pos);
      if (!parsed) return undefined;
      seg = parsed.value;
      pos = parsed.end;
    } else {
      const bareStart = pos;
      while (pos < text.length && /[A-Za-z0-9_-]/.test(text[pos]!)) pos += 1;
      if (pos === bareStart) return undefined;
      seg = text.slice(bareStart, pos);
    }
    path.push(seg);
    const afterSeg = skipTomlHorizontalWs(text, pos);
    if (text[afterSeg] === ".") {
      pos = skipTomlHorizontalWs(text, afterSeg + 1);
      continue;
    }
    return { path, end: pos };
  }
  return undefined;
}

function scanTomlMultilineBasicString(text: string, start: number): number | undefined {
  let i = start + 3;
  // states match smol-toml: 0=normal, 1=after backslash, 2=ws-escape pre-newline, 3=ws-escape post-newline
  let state = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n" || (ch === "\r" && text[i + 1] === "\n")) {
      if (state) state = 3;
      i += ch === "\r" ? 2 : 1;
      continue;
    }
    if ((!state || state === 3) && ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      i += 3;
      let extra = 0;
      while (extra < 2 && text[i] === '"') {
        i += 1;
        extra += 1;
      }
      return i;
    }
    if (!state) {
      if (ch === "\\") state = 1;
      i += 1;
      continue;
    }
    if (state === 1) {
      if (ch === "x" || ch === "u" || ch === "U") {
        const len = ch === "x" ? 2 : ch === "u" ? 4 : 8;
        const hex = text.slice(i + 1, i + 1 + len);
        if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) return undefined;
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
        i += 1 + len;
        state = 0;
      } else if (ch === " " || ch === "\t") {
        state = 2;
        i += 1;
      } else if (ch === "b" || ch === "t" || ch === "n" || ch === "f" || ch === "r" || ch === "e" || ch === '"' || ch === "\\") {
        i += 1;
        state = 0;
      } else {
        return undefined;
      }
      continue;
    }
    if (ch !== " " && ch !== "\t") {
      if (state === 2) return undefined;
      state = ch === "\\" ? 1 : 0;
    }
    i += 1;
  }
  return undefined;
}

function scanTomlMultilineLiteralString(text: string, start: number): number | undefined {
  let i = start + 3;
  while (i < text.length) {
    if (text[i] === "'" && text[i + 1] === "'" && text[i + 2] === "'") {
      i += 3;
      let extra = 0;
      while (extra < 2 && text[i] === "'") {
        i += 1;
        extra += 1;
      }
      return i;
    }
    i += 1;
  }
  return undefined;
}

interface TomlValueSpan {
  start: number;
  end: number;
  kind: "inline_table" | "other";
}

function scanTomlValueSpan(text: string, start: number): TomlValueSpan | undefined {
  const pos = skipTomlHorizontalWs(text, start);
  if (pos >= text.length) return undefined;
  const ch = text[pos]!;
  if (ch === '"' && text[pos + 1] === '"' && text[pos + 2] === '"') {
    const end = scanTomlMultilineBasicString(text, pos);
    return end === undefined ? undefined : { start: pos, end, kind: "other" };
  }
  if (ch === "'" && text[pos + 1] === "'" && text[pos + 2] === "'") {
    const end = scanTomlMultilineLiteralString(text, pos);
    return end === undefined ? undefined : { start: pos, end, kind: "other" };
  }
  if (ch === '"') {
    const parsed = readTomlBasicString(text, pos);
    return parsed ? { start: pos, end: parsed.end, kind: "other" } : undefined;
  }
  if (ch === "'") {
    const parsed = readTomlLiteralString(text, pos);
    return parsed ? { start: pos, end: parsed.end, kind: "other" } : undefined;
  }
  if (ch === "[" || ch === "{") {
    const closeCh = ch === "[" ? "]" : "}";
    let depth = 0;
    let i = pos;
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
        const end = scanTomlMultilineBasicString(text, i);
        if (end === undefined) return undefined;
        i = end;
        continue;
      }
      if (c === "'" && text[i + 1] === "'" && text[i + 2] === "'") {
        const end = scanTomlMultilineLiteralString(text, i);
        if (end === undefined) return undefined;
        i = end;
        continue;
      }
      if (c === '"') {
        const parsed = readTomlBasicString(text, i);
        if (!parsed) return undefined;
        i = parsed.end;
        continue;
      }
      if (c === "'") {
        const parsed = readTomlLiteralString(text, i);
        if (!parsed) return undefined;
        i = parsed.end;
        continue;
      }
      if (c === "#") {
        while (i < text.length && text[i] !== "\n") i += 1;
        continue;
      }
      if (c === ch) depth += 1;
      else if (c === closeCh) {
        depth -= 1;
        if (depth === 0) {
          return { start: pos, end: i + 1, kind: ch === "{" ? "inline_table" : "other" };
        }
      }
      i += 1;
    }
    return undefined;
  }
  let end = pos;
  while (
    end < text.length &&
    text[end] !== "\r" &&
    text[end] !== "\n" &&
    text[end] !== "#" &&
    text[end] !== "," &&
    text[end] !== "}" &&
    text[end] !== "]"
  ) {
    end += 1;
  }
  while (end > pos && (text[end - 1] === " " || text[end - 1] === "\t")) end -= 1;
  return end > pos ? { start: pos, end, kind: "other" } : undefined;
}

interface TomlInlineEntry {
  keyPath: string[];
  value: TomlValueSpan;
}

function scanTomlInlineTableEntries(
  text: string,
  openBrace: number,
  closeBrace: number,
): { entries: TomlInlineEntry[]; ok: boolean } {
  const entries: TomlInlineEntry[] = [];
  let pos = skipTomlWsAndComments(text, openBrace + 1);
  while (pos < closeBrace) {
    const key = readTomlKeyPath(text, pos);
    if (!key) return { entries, ok: false };
    pos = skipTomlWsAndComments(text, key.end);
    if (text[pos] !== "=") return { entries, ok: false };
    pos = skipTomlWsAndComments(text, pos + 1);
    const value = scanTomlValueSpan(text, pos);
    if (!value || value.end > closeBrace) return { entries, ok: false };
    entries.push({ keyPath: key.path, value });
    pos = skipTomlWsAndComments(text, value.end);
    if (pos < closeBrace) {
      if (text[pos] !== ",") return { entries, ok: false };
      pos = skipTomlWsAndComments(text, pos + 1);
    }
  }
  return { entries, ok: pos === closeBrace };
}

function spliceInlineTablePairs(
  text: string,
  openBrace: number,
  closeBrace: number,
  pairTexts: readonly string[],
): string {
  const addition = pairTexts.join(", ");
  const scanned = scanTomlInlineTableEntries(text, openBrace, closeBrace);
  if (!scanned.ok) {
    throw new Error("Cannot safely merge canonical env into Codex config.toml inline table");
  }
  const { entries } = scanned;
  if (entries.length === 0) {
    return text.slice(0, openBrace) + `{ ${addition} }` + text.slice(closeBrace + 1);
  }
  const lastEnd = entries[entries.length - 1]!.value.end;
  const tailAfterLast = skipTomlWsAndComments(text, lastEnd);
  if (tailAfterLast < closeBrace && text[tailAfterLast] === ",") {
    const insertAt = tailAfterLast + 1;
    return text.slice(0, insertAt) + ` ${addition}` + text.slice(insertAt);
  }
  return text.slice(0, lastEnd) + `, ${addition}` + text.slice(lastEnd);
}

function mergeEnvIntoTomlInlineTable(
  text: string,
  openBrace: number,
  closeBrace: number,
  targetRelPath: readonly string[],
  missingPairs: ReadonlyArray<[string, string]>,
): string {
  if (targetRelPath.length === 0) {
    const pairTexts = missingPairs.map(([k, v]) => `${formatTomlKeySegment(k)} = ${JSON.stringify(v)}`);
    return spliceInlineTablePairs(text, openBrace, closeBrace, pairTexts);
  }
  const scanned = scanTomlInlineTableEntries(text, openBrace, closeBrace);
  if (!scanned.ok) {
    throw new Error("Cannot safely merge canonical env into Codex config.toml inline table");
  }
  const { entries } = scanned;
  for (const entry of entries) {
    if (
      entry.value.kind === "inline_table" &&
      tomlPathStartsWith(targetRelPath, entry.keyPath)
    ) {
      return mergeEnvIntoTomlInlineTable(
        text,
        entry.value.start,
        entry.value.end - 1,
        targetRelPath.slice(entry.keyPath.length),
        missingPairs,
      );
    }
  }
  const prefixText = targetRelPath.map(formatTomlKeySegment).join(".");
  if (entries.some((e) => tomlPathStartsWith(e.keyPath, targetRelPath))) {
    const dottedPairs = missingPairs.map(
      ([k, v]) => `${prefixText}.${formatTomlKeySegment(k)} = ${JSON.stringify(v)}`,
    );
    return spliceInlineTablePairs(text, openBrace, closeBrace, dottedPairs);
  }
  const envInline = missingPairs.map(([k, v]) => `${formatTomlKeySegment(k)} = ${JSON.stringify(v)}`).join(", ");
  return spliceInlineTablePairs(text, openBrace, closeBrace, [`${prefixText} = { ${envInline} }`]);
}

function tomlValueEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) {
    return a.toISOString() === b.toISOString();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => tomlValueEquals(item, b[idx]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.hasOwn(b as object, k)) return false;
      if (!tomlValueEquals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function findStandaloneCommentLineStart(text: string, marker: string): number {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\r?\\n)(${escaped})(?=\\r?\\n|$)`).exec(text);
  if (!match) return -1;
  return match.index + match[0].length - match[1]!.length;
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

  // Scan top-level TOML structure using true TOML 1.1 key-path semantics (handles quoted keys,
  // whitespace around dots, multiline strings/arrays, TOML 1.1 escapes, inline tables & dotted keys).
  let currentPath: string[] = [];
  let envTableHeaderLineEnd: number | undefined;
  let plexusTableEndOffset: number | undefined;
  let inlineTarget: { openBrace: number; closeBrace: number; relPath: readonly string[] } | undefined;
  let lastDottedEnvAssign: { lineEnd: number; relPrefix: string[] } | undefined;
  let scanOk = true;

  let pos = skipTomlWsAndComments(text, text.startsWith("\uFEFF") ? 1 : 0);
  while (pos < text.length) {
    if (text[pos] === "[") {
      const isArrayTable = text[pos + 1] === "[";
      const keyStart = pos + (isArrayTable ? 2 : 1);
      const parsedHeader = readTomlKeyPath(text, keyStart);
      if (!parsedHeader) {
        scanOk = false;
        break;
      }
      let after = skipTomlHorizontalWs(text, parsedHeader.end);
      if (text[after] !== "]") {
        scanOk = false;
        break;
      }
      after += 1;
      if (isArrayTable) {
        if (text[after] !== "]") {
          scanOk = false;
          break;
        }
        after += 1;
      }
      const lineEnd = findLineEndOffset(text, after);
      currentPath = parsedHeader.path;
      if (!isArrayTable) {
        if (tomlPathEquals(currentPath, CODEX_PLEXUS_ENV_PATH)) {
          envTableHeaderLineEnd = lineEnd;
        } else if (tomlPathEquals(currentPath, CODEX_PLEXUS_PATH)) {
          plexusTableEndOffset = lineEnd;
        }
      }
      pos = skipTomlWsAndComments(text, lineEnd);
      continue;
    }

    const parsedKey = readTomlKeyPath(text, pos);
    if (!parsedKey) {
      scanOk = false;
      break;
    }
    const eqPos = skipTomlHorizontalWs(text, parsedKey.end);
    if (text[eqPos] !== "=") {
      scanOk = false;
      break;
    }
    const valSpan = scanTomlValueSpan(text, eqPos + 1);
    if (!valSpan) {
      scanOk = false;
      break;
    }
    const lineEnd = findLineEndOffset(text, valSpan.end);
    const fullPath = [...currentPath, ...parsedKey.path];
    if (tomlPathEquals(currentPath, CODEX_PLEXUS_PATH)) {
      plexusTableEndOffset = lineEnd;
    }

    let matchedInlineRoot = false;
    if (valSpan.kind === "inline_table") {
      if (tomlPathEquals(fullPath, CODEX_PLEXUS_ENV_PATH)) {
        inlineTarget = { openBrace: valSpan.start, closeBrace: valSpan.end - 1, relPath: [] };
        matchedInlineRoot = true;
      } else if (tomlPathEquals(fullPath, CODEX_PLEXUS_PATH)) {
        inlineTarget = { openBrace: valSpan.start, closeBrace: valSpan.end - 1, relPath: ["env"] };
        matchedInlineRoot = true;
      } else if (tomlPathEquals(fullPath, CODEX_MCP_ROOT_PATH)) {
        inlineTarget = {
          openBrace: valSpan.start,
          closeBrace: valSpan.end - 1,
          relPath: ["plexus", "env"],
        };
        matchedInlineRoot = true;
      }
    }
    if (
      !matchedInlineRoot &&
      tomlPathStartsWith(fullPath, CODEX_PLEXUS_ENV_PATH) &&
      fullPath.length > CODEX_PLEXUS_ENV_PATH.length
    ) {
      const relPrefixLen = CODEX_PLEXUS_ENV_PATH.length - currentPath.length;
      if (relPrefixLen > 0) {
        lastDottedEnvAssign = {
          lineEnd,
          relPrefix: parsedKey.path.slice(0, relPrefixLen),
        };
      }
    }
    pos = skipTomlWsAndComments(text, lineEnd);
  }

  if (!scanOk) {
    throw new Error(
      `Cannot safely merge canonical env into Codex config.toml: unsupported TOML syntax near offset ${pos}`,
    );
  }

  let merged: string;
  if (envTableHeaderLineEnd !== undefined) {
    // 1. Existing `[mcp_servers.plexus.env]` table (any valid quoting/spacing) -> insert ONLY
    //    missing keys right beneath its header, preserving arrays (`disabled_tools`), tables & comments.
    const insertBlock = missingPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(eol);
    merged =
      text.slice(0, envTableHeaderLineEnd) +
      eol +
      insertBlock +
      text.slice(envTableHeaderLineEnd);
  } else if (inlineTarget !== undefined) {
    // 2. Existing inline table defining `env`, `plexus`, or `mcp_servers` -> splice missing keys in place.
    merged = mergeEnvIntoTomlInlineTable(
      text,
      inlineTarget.openBrace,
      inlineTarget.closeBrace,
      inlineTarget.relPath,
      missingPairs,
    );
  } else if (lastDottedEnvAssign !== undefined) {
    // 3. Existing dotted-key env entry (e.g. `env.EXAMPLE = "local"`) -> append sibling dotted keys
    //    right after it (TOML forbids reopening a dotted-key table with `[mcp_servers.plexus.env]`).
    const prefixText = lastDottedEnvAssign.relPrefix.map(formatTomlKeySegment).join(".");
    const insertBlock = missingPairs
      .map(([k, v]) => `${prefixText}.${k} = ${JSON.stringify(v)}`)
      .join(eol);
    merged =
      text.slice(0, lastDottedEnvAssign.lineEnd) +
      eol +
      insertBlock +
      text.slice(lastDottedEnvAssign.lineEnd);
  } else {
    // 4. Confirmed via complete scan that no `env` definition exists yet.
    //    Never treat `# plexus:mcp:end` comment as a TOML table boundary: only place the new
    //    `[mcp_servers.plexus.env]` inside the managed block if every statement of
    //    `[mcp_servers.plexus]` ends strictly BEFORE `# plexus:mcp:end`. Otherwise append right
    //    after the logical end of `[mcp_servers.plexus]` so trailing user keys (e.g.
    //    `disabled_tools = [...]`) stay on `mcp_servers.plexus` instead of being swallowed by `env`.
    const envLines = [
      "[mcp_servers.plexus.env]",
      ...missingPairs.map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    ].join(eol);
    const managedStartOffset = findStandaloneCommentLineStart(text, "# plexus:mcp:start");
    const managedEndOffset = findStandaloneCommentLineStart(text, "# plexus:mcp:end");
    if (
      managedStartOffset !== -1 &&
      managedEndOffset !== -1 &&
      managedStartOffset < managedEndOffset &&
      plexusTableEndOffset !== undefined &&
      plexusTableEndOffset > managedStartOffset &&
      plexusTableEndOffset < managedEndOffset
    ) {
      merged =
        text.slice(0, managedEndOffset) +
        eol +
        envLines +
        eol +
        text.slice(managedEndOffset);
    } else if (plexusTableEndOffset !== undefined) {
      merged =
        text.slice(0, plexusTableEndOffset) +
        eol +
        eol +
        envLines +
        text.slice(plexusTableEndOffset);
    } else if (managedStartOffset === -1 && managedEndOffset === -1) {
      merged = managedBlock(text, "mcp", envLines.replace(/\r\n/g, "\n"));
    } else {
      const sep = text.endsWith("\n") ? eol : eol + eol;
      merged = text + sep + envLines + eol;
    }
  }

  // Final semantic preservation oracle: re-parse full before/after TOML and prove that ONLY
  // `mcp_servers.plexus.env` gained `canonicalEnv` while every other table/key stayed identical.
  const expectedDoc = toml(text);
  const expectedServers = expectedDoc.mcp_servers as Fields;
  const expectedPlexus = expectedServers.plexus as Fields;
  const expectedEnv = Object.assign(
    Object.create(null) as Fields,
    expectedPlexus.env && typeof expectedPlexus.env === "object" && !Array.isArray(expectedPlexus.env)
      ? (expectedPlexus.env as Fields)
      : {},
    canonicalEnv,
  );
  expectedPlexus.env = expectedEnv;
  const actualDoc = toml(merged);
  if (!tomlValueEquals(actualDoc, expectedDoc)) {
    throw new Error("Codex config.toml env merge altered unrelated configuration");
  }
  return merged;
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
