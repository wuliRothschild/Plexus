import { join } from "node:path";
import { parseDocument } from "yaml";
import { HostFiles, cordisRows, jsonObject, managedBlock, object, readText, rows, section, toml, type Fields } from "./host-files.js";
import type { HostIntegrationSpec } from "./host-integrations.js";

const events = ["SessionStart", "PreToolUse"] as const;
const hermesEvents = ["pre_llm_call", "pre_tool_call"] as const;
const hermesLegacyEvents = ["on_session_start"] as const;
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
    if (spec.id === "hermes") {
      const doc = parseDocument(text);
      if (doc.errors.length) return false;
      const root = doc.toJS({ maxAliasCount: 100 });
      if (!root || typeof root !== "object" || Array.isArray(root)) return false;
      const hooksVal = (root as Fields).hooks;
      if (!hooksVal || typeof hooksVal !== "object" || Array.isArray(hooksVal)) return false;
      const hooksObj = hooksVal as Fields;
      return hermesEvents.every((evt) =>
        Array.isArray(hooksObj[evt]) &&
        rows(hooksObj[evt], evt).some((h) => managedHook(h, spec.id)),
      );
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
  files: HostFiles,
  spec: HostIntegrationSpec,
  home: string,
  enable: boolean,
  cliEntry?: string,
  env?: NodeJS.ProcessEnv,
): void {
  const path = spec.hooksPath(home, env);
  const text = files.read(path);
  const host = spec.id;
  if (host !== "codex") {
    pruneLegacy(files, join(spec.configRoot(home, env), "hooks.json"));
    if (host === "hermes") {
      pruneLegacy(files, join(home, ".hermes", "hooks.json"));
    }
  }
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
  if (host === "hermes") {
    const doc = parseDocument(text.trim() ? text : "{}\n");
    if (doc.errors.length) {
      throw new Error("Invalid Hermes config.yaml: " + doc.errors[0]!.message);
    }
    const existingRoot = text.trim() ? doc.toJS({ maxAliasCount: 100 }) : {};
    const rootObj = existingRoot === null ? {} : object(existingRoot, "Hermes config.yaml");
    const existingHooks =
      rootObj.hooks !== undefined && rootObj.hooks !== null
        ? object(rootObj.hooks, "hooks")
        : undefined;
    if (!enable && !existingHooks) return;
    let changed = false;
    for (const legacyEvt of hermesLegacyEvents) {
      const currentList =
        existingHooks && Object.hasOwn(existingHooks, legacyEvt) && existingHooks[legacyEvt] != null
          ? rows(existingHooks[legacyEvt], legacyEvt)
          : [];
      const kept = currentList.filter((h) => !managedHook(h, host));
      if (kept.length !== currentList.length) {
        changed = true;
        if (kept.length > 0) doc.setIn(["hooks", legacyEvt], kept);
        else doc.deleteIn(["hooks", legacyEvt]);
      }
    }
    for (const evt of hermesEvents) {
      const currentList =
        existingHooks && Object.hasOwn(existingHooks, evt) && existingHooks[evt] != null
          ? rows(existingHooks[evt], evt)
          : [];
      const kept = currentList.filter((h) => !managedHook(h, host));
      if (enable) {
        const nextEntry: Record<string, unknown> = {
          command: cmd,
          ...(evt === "pre_tool_call" ? { matcher: spec.subagentToolMatcher } : {}),
          timeout: 5,
        };
        const nextList = [...kept, nextEntry];
        if (JSON.stringify(currentList) !== JSON.stringify(nextList)) {
          doc.setIn(["hooks", evt], nextList);
          changed = true;
        }
      } else if (kept.length !== currentList.length) {
        changed = true;
        if (kept.length > 0) doc.setIn(["hooks", evt], kept);
        else doc.deleteIn(["hooks", evt]);
      }
    }
    if (!enable && changed) {
      const afterHooks = doc.getIn(["hooks"]) as { items?: unknown[] } | undefined;
      if (afterHooks && Array.isArray(afterHooks.items) && afterHooks.items.length === 0) {
        doc.deleteIn(["hooks"]);
      }
    }
    if (changed) {
      const serialized = doc.toString();
      files.set(path, serialized.trim() ? serialized : undefined);
    }
    return;
  }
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
