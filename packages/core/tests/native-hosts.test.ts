import { describe, expect, it } from "vitest";
import { nativeHookResponse } from "../src/config/routing-hook.js";

describe("native delegation events", () => {
  const policy = {
    mode: "plexus_default" as const,
    strictIntercept: true,
    defaultTier: "read" as const,
    defaultTarget: "example:provider/model",
    exemptBuiltins: ["browser"],
  };
  for (const [hostId, tool_name] of [
    ["codex", "spawn_agent"],
    ["zcode", "Agent"],
    ["kimi-code", "Agent"],
  ] as const) {
    it(hostId + " enforces native, plexus_default, plexus_only, exemptBuiltins, and anti-recursion consistently", () => {
      const event = { hook_event_name: "PreToolUse", tool_name };
      const opts = { hostId };
      // plexus_default: blocks unrequested built-ins, allows exempt built-ins and explicit native requests
      expect(nativeHookResponse(event, policy, opts)).toMatchObject({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      });
      expect(nativeHookResponse({ ...event, tool_name: "mcp__plexus__plexus_bridge" }, policy, opts)).toEqual({});
      expect(nativeHookResponse({ ...event, tool_input: { agent_type: "browser" } }, policy, opts)).toEqual({});
      expect(nativeHookResponse({ ...event, last_user_input: "use " + hostId }, policy, opts)).toEqual({});
      expect(nativeHookResponse({ hook_event_name: "SessionStart" }, policy, opts)).toMatchObject({
        hookSpecificOutput: { additionalContext: expect.stringContaining("plexus_default") },
      });

      // native: abstains completely on BOTH SessionStart and PreToolUse even when defaultTarget is saved
      const nativePolicy = { ...policy, mode: "native" as const };
      expect(nativeHookResponse(event, nativePolicy, opts)).toEqual({});
      expect(nativeHookResponse({ hook_event_name: "SessionStart" }, nativePolicy, opts)).toEqual({});

      // plexus_only: denies non-exempt built-ins EVEN when user names host-native model, still allows exempt built-ins
      const onlyPolicy = { ...policy, mode: "plexus_only" as const };
      expect(nativeHookResponse({ ...event, last_user_input: "use " + hostId }, onlyPolicy, opts)).toMatchObject({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      });
      expect(nativeHookResponse({ ...event, tool_input: { agent_type: "browser" } }, onlyPolicy, opts)).toEqual({});
      expect(nativeHookResponse({ hook_event_name: "SessionStart" }, onlyPolicy, opts)).toMatchObject({
        hookSpecificOutput: { additionalContext: expect.stringContaining("plexus_only") },
      });

      // Anti-recursion: inside a bridged subagent (PLEXUS_BRIDGE_TASK_ID set), hooks abstain completely
      const subagentOpts = { hostId, env: { PLEXUS_BRIDGE_TASK_ID: "bt_child_1" } };
      expect(nativeHookResponse(event, onlyPolicy, subagentOpts)).toEqual({});
      expect(nativeHookResponse({ hook_event_name: "SessionStart" }, onlyPolicy, subagentOpts)).toEqual({});
    });
  }
});

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { inspectHostIntegrations, syncHostIntegrations, disableHostIntegrations } from "../src/config/host-integrations.js";
import { cordisRows, toml } from "../src/config/host-files.js";
import { apply } from "../src/config/dsh-plugin.js";

const homes: string[] = [];
function profile() {
  const home = mkdtempSync(join(tmpdir(), "plexus native "));
  homes.push(home);
  for (const path of [".zcode/cli", ".dsh", ".kimi-code", ".codex"]) mkdirSync(join(home, path), { recursive: true });
  return home;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("native profile lifecycle", () => {
  it("migrates only managed keys and preserves other services on disable", () => {
    const homeDir = profile();
    const options = { homeDir, env: {} };
    const base = { matcher: "Bash", hooks: [{ command: "safety", type: "command" }] };
    const codex = join(homeDir, ".codex/hooks.json");
    const zcode = join(homeDir, ".zcode/cli/config.json");
    const kimi = join(homeDir, ".kimi-code/config.toml");
    const dsh = join(homeDir, ".dsh/cordis.patch.yml");
    writeFileSync(codex, JSON.stringify({ "plexus-subagent-routing": {}, hooks: { PreToolUse: [base] } }));
    writeFileSync(zcode, JSON.stringify({ mcp: { servers: { example: {} } }, hooks: { enabled: true, events: { PreToolUse: [base] } } }));
    writeFileSync(join(homeDir, ".zcode/hooks.json"), JSON.stringify({ "plexus-subagent-routing": {} }));
    const oldKimi = '# custom\n[[hooks]]\nevent="PreToolUse"\ncommand="safety"\n';
    writeFileSync(kimi, oldKimi);
    const oldDsh = "# comment\n- insert:\n    - id: other\n      name: another-plugin\n";
    writeFileSync(dsh, oldDsh);
    const files = [codex, zcode, kimi, dsh];
    const read = (f: string) => readFileSync(f, "utf8");
    syncHostIntegrations("all", options);
    const first = files.map(read);
    syncHostIntegrations("all", options);
    expect(files.map(read)).toEqual(first);
    expect(inspectHostIntegrations(options).filter((h) => h.hooksSynced)).toHaveLength(4);
    expect(existsSync(join(homeDir, ".zcode/hooks.json"))).toBe(false);
    // Sync MUST NEVER create or touch any host AGENTS.md / CLAUDE.md files.
    for (const rel of [".zcode/AGENTS.md", ".codex/AGENTS.md", ".kimi-code/AGENTS.md", ".dsh/AGENTS.md"]) {
      expect(existsSync(join(homeDir, rel))).toBe(false);
    }
    expect(JSON.parse(read(codex)).hooks.PreToolUse).toHaveLength(2);
    expect(JSON.parse(read(zcode)).hooks.events.SessionStart[0].hooks[0].type).toBe("process");
    expect(toml(read(kimi)).hooks).toHaveLength(3);
    expect(cordisRows(read(dsh))).toHaveLength(2);
    disableHostIntegrations("all", options);
    expect(read(kimi)).toBe(oldKimi);
    expect(read(dsh)).toBe(oldDsh);
    expect(JSON.parse(read(codex))).toEqual({ hooks: { PreToolUse: [base] } });
    expect(JSON.parse(read(zcode))).toEqual({ mcp: { servers: { example: {} } }, hooks: { enabled: true, events: { PreToolUse: [base] } } });
  });

  it("never replaces invalid user settings", () => {
    const homeDir = profile();
    const path = join(homeDir, ".codex/hooks.json");
    writeFileSync(path, "{");
    expect(() => syncHostIntegrations("all", { homeDir })).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{");
    expect(existsSync(join(homeDir, ".zcode/cli/config.json"))).toBe(false);
  });

  it("enforces native, plexus_default, plexus_only, exemptBuiltins, and anti-recursion in DSH Cordis plugin", async () => {
    const plexusHome = mkdtempSync(join(tmpdir(), "plexus-dsh-cordis-"));
    homes.push(plexusHome);
    const { resolvePlexusPaths } = await import("../src/config/paths.js");
    const { AppSettingsStore } = await import("../src/config/settings.js");
    const paths = resolvePlexusPaths({ plexusHome });
    const store = new AppSettingsStore(paths.settingsConfigPath);

    let handler!: Parameters<Parameters<typeof apply>[0]["on"]>[1];
    apply({ on(event, fn) { expect(event).toBe("tools/execute"); handler = fn; } }, { paths, env: {} });

    // Unrelated tools always pass through
    expect(await handler({ name: "read", arguments: {} }, async () => "ok")).toBe("ok");

    // Mode native with saved defaultTarget -> allows native subagent
    store.updateSubagentRouting({
      mode: "native",
      defaultTarget: "codex:codex/gpt-5.3-codex$high",
      defaultTier: "work",
      strictIntercept: true,
      exemptBuiltins: ["browser"],
    });
    expect(await handler({ name: "subagent", arguments: { type: "research" } }, async () => "native-ok")).toBe("native-ok");

    // Mode plexus_default -> blocks non-exempt subagent, allows exempt browser
    store.updateSubagentRouting({
      mode: "plexus_default",
      defaultTarget: "codex:codex/gpt-5.3-codex$high",
      defaultTier: "work",
      strictIntercept: true,
      exemptBuiltins: ["browser"],
    });
    const blocked = (await handler({ name: "subagent", arguments: { type: "research" } }, async () => "no")) as { isError?: boolean };
    expect(blocked.isError).toBe(true);
    expect(await handler({ name: "subagent", arguments: { type: "browser" } }, async () => "browser-ok")).toBe("browser-ok");

    // Inside a bridged subagent (PLEXUS_BRIDGE_TASK_ID set) -> abstains to prevent recursive routing
    let childHandler!: Parameters<Parameters<typeof apply>[0]["on"]>[1];
    apply(
      { on(_event, fn) { childHandler = fn; } },
      { paths, env: { PLEXUS_BRIDGE_TASK_ID: "bt_dsh_child" } },
    );
    expect(await childHandler({ name: "subagent", arguments: { type: "research" } }, async () => "child-ok")).toBe("child-ok");
  });
});

import { registerHost, inspectRegistration, installableHosts } from "../src/config/host-registration.js";
import { fileURLToPath } from "node:url";

describe("host registration", () => {
  const cliEntry = fileURLToPath(import.meta.url);
  const mcpEntry = fileURLToPath(new URL("./bridge-and-drivers.test.ts", import.meta.url));
  const skills = [{ name: "plexus-bridge", dir: fileURLToPath(new URL("../../skills/skills/plexus-bridge", import.meta.url)) }];
  for (const host of installableHosts) {
    it("installs one service in " + host + " and detects an identical rerun", () => {
      const homeDir = profile();
      const opts = { host, homeDir, cliEntry, mcpEntry, skills, env: {} };
      expect(inspectRegistration(opts).mcp).toBe("missing");
      expect(registerHost(opts)).toMatchObject({ mcp: "configured", hooks: true, missingOrChanged: [] });
      expect(registerHost(opts).changed).toEqual([]);
      disableHostIntegrations(host, { homeDir, env: {} });
      expect(inspectRegistration(opts)).toMatchObject({ mcp: "configured", hooks: false });
      expect(() => registerHost({ ...opts, env: { PLEXUS_BRIDGE_TASK_ID: "child" } })).toThrow(/Bridged/);
    });
  }

  it("retains service options and blocks conflicting services before changing files", () => {
    const homeDir = profile();
    const opts = { host: "kimi-code" as const, homeDir, cliEntry, mcpEntry, skills, env: {} };
    const path = join(homeDir, ".kimi-code/mcp.json");
    const server = { command: process.execPath, args: [mcpEntry], env: { EXAMPLE: "local" } };
    const config = JSON.stringify({ mcpServers: { plexus: server, existing: { command: "other" } } });
    writeFileSync(path, config);
    expect(() => registerHost({ ...opts, mcpEntry: cliEntry })).toThrow(/conflict/);
    expect(existsSync(join(homeDir, ".kimi-code/config.toml"))).toBe(false);
    registerHost(opts);
    expect(readFileSync(path, "utf8")).toBe(config);
  });
});
