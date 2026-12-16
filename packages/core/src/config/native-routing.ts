import { join } from "node:path";
import { HostFiles, cordisRows, jsonObject, managedBlock, readText, rows, section, toml, type Fields } from "./host-files.js";
import type { HostIntegrationSpec } from "./host-integrations.js";

const events = ["SessionStart", "PreToolUse"] as const;
const legacyKey = "plexus-subagent-routing";
const plugin = new URL("./dsh-plugin.js", import.meta.url).href;
const dshId = "plexus-routing";

function commandLine(entry: string): string {
  if (process.platform === "win32") {
    if (/["%\r\n]/.test(entry)) throw new Error("Unsafe hook command path");
    return '"' + entry + '"';
  }
  return "'" + entry.replaceAll("'", "'\\''") + "'";
}

function managedHook(hook: Fields, host: string): boolean {
  if (typeof hook.command !== "string") return false;
  const suffix = " routing hook --host " + host;
  if (hook.type === "process") {
    return /(?:^|[\\/])node(?:\.exe)?$/i.test(hook.command) && Array.isArray(hook.args) &&
      hook.args.length === 5 && " " + hook.args.slice(1).join(" ") === suffix;
  }
  return hook.command === "plexus" + suffix ||
    (/^node ["']/.test(hook.command) && hook.command.endsWith(suffix));
}

function pruneLegacy(files: HostFiles, path: string): void {
  const text = files.read(path);
  if (!text) return;
  const obj = jsonObject(text);
  if (!Object.hasOwn(obj, legacyKey)) return;
  delete obj[legacyKey];
  if (Object.keys(obj).length) files.json(path, obj);
  else files.set(path, undefined);
}

function hookGroups(eventsMap: Fields, event: string): Fields[] {
  return Object.hasOwn(eventsMap, event) ? rows(eventsMap[event], event) : [];
}

function matchEvent(host: string, event: string, hooks: Fields[]): boolean {
  return hooks.some((h) => h.event === event && managedHook(h, host));
}

export function nativeHooksCurrent(spec: HostIntegrationSpec, path: string): boolean {
  const text = readText(path);
  if (!text) return false;
  try {
    if (spec.id === "dsh") {
      return cordisRows(text).some((r) => r.id === dshId && r.name === plugin && r.disabled !== true);
    }
    if (spec.id === "kimi-code") {
      const hooks = rows(toml(text).hooks ?? [], "hooks");
      return events.every((e) => matchEvent(spec.id, e, hooks));
    }
    const doc = jsonObject(text);
    const hooks = section(doc, "hooks");
    if (hooks.enabled === false || legacyKey in doc) return false;
    const eventMap = spec.id === "zcode" ? section(hooks, "events") : hooks;
    return events.every((e) => hookGroups(eventMap, e).some((group) =>
      rows(group.hooks, "hooks").some((h) => h.enabled !== false && managedHook(h, spec.id))));
  } catch {
    return false;
  }
}

export function stageNativeHooks(
  files: HostFiles, spec: HostIntegrationSpec, home: string, enable: boolean, cliEntry?: string,
): void {
  const path = spec.hooksPath(home);
  const text = files.read(path);
  const host = spec.id;
  if (host !== "codex") pruneLegacy(files, join(spec.configRoot(home), "hooks.json"));
  if (!enable && !text) return;

  if (host === "dsh") {
    const rest = managedBlock(text, "routing");
    const remaining = cordisRows(rest);
    if (remaining.some((row) => row.id === dshId)) throw new Error("Cordis plugin id already in use: " + dshId);
    const body = "- insert:\n    - id: " + dshId + "\n      name: " + JSON.stringify(plugin);
    const updated = managedBlock(text, "routing", enable ? body : undefined);
    if (enable && !cordisRows(updated).some((r) => r.id === dshId && r.name === plugin)) {
      throw new Error("Cannot append plugin to Cordis patch");
    }
    if (updated !== text) files.set(path, updated || undefined);
    return;
  }

  const cmd = (cliEntry ? "node " + commandLine(cliEntry) : "plexus") +
    " routing hook --host " + host;
  if (host === "kimi-code") {
    const rest = managedBlock(text, "routing");
    const others = rows(toml(rest).hooks ?? [], "hooks");
    if (enable && others.some((h) => managedHook(h, host))) throw new Error("Kimi has unmanaged Plexus hooks");
    const body = events.map((event) => [
      "[[hooks]]", "event = " + JSON.stringify(event),
      ...(event === "PreToolUse" ? ["matcher = " + JSON.stringify(spec.subagentToolMatcher)] : []),
      "command = " + JSON.stringify(cmd), "timeout = 5",
    ].join("\n")).join("\n\n");
    const next = managedBlock(text, "routing", enable ? body : undefined);
    const parsedHooks = rows(toml(next).hooks ?? [], "hooks");
    if (parsedHooks.length !== others.length + (enable ? events.length : 0)) throw new Error("Kimi hook conflict");
    if (next !== text) files.set(path, next || undefined);
    return;
  }

  const root = jsonObject(text);
  if (host === "codex") delete root[legacyKey];
  if (!enable && !root.hooks) {
    if (Object.keys(root).length) files.json(path, root);
    else if (text.includes(legacyKey)) files.set(path, undefined);
    return;
  }
  const hooks = section(root, "hooks");
  const zcode = host === "zcode";
  if (zcode && enable && hooks.enabled === undefined) hooks.enabled = true;
  const eventMap = zcode ? section(hooks, "events") : hooks;
  const invocation = zcode && cliEntry
    ? { type: "process", command: process.execPath, args: [cliEntry, "routing", "hook", "--host", host], timeoutMs: 5000 }
    : { type: "command", command: cmd, timeout: 5 };
  for (const event of events) {
    const groups: Fields[] = [];
    for (const group of hookGroups(eventMap, event)) {
      const existing = rows(group.hooks, "hooks");
      const kept = existing.filter((hook) => !managedHook(hook, host));
      if (kept.length === existing.length) groups.push(group);
      else if (kept.length) groups.push({ ...group, hooks: kept });
    }
    if (enable) groups.push({
      ...(event === "PreToolUse" ? { matcher: spec.subagentToolMatcher } : {}),
      hooks: [invocation],
    });
    if (groups.length) eventMap[event] = groups;
    else delete eventMap[event];
  }
  if (zcode && !Object.keys(eventMap).length) delete hooks.events;
  if (!Object.keys(hooks).length) delete root.hooks;
  if (!Object.keys(root).length) files.set(path, undefined);
  else files.json(path, root);
}
