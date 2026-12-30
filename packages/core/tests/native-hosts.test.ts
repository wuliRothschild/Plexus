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

  it("hermes enforces native, plexus_default, plexus_only, first-turn pre_llm_call context, per-turn native intent correlation, and anti-recursion", () => {
    const plexusHome = mkdtempSync(join(tmpdir(), "plexus-hermes-hooks-"));
    homes.push(plexusHome);
    const hookPaths = resolvePlexusPaths({ plexusHome });
    const opts = { hostId: "hermes", paths: hookPaths };

    // 1. First-turn `pre_llm_call` injects routing context; subsequent turns (`is_first_turn: false`) do NOT re-inject.
    expect(
      nativeHookResponse(
        {
          hook_event_name: "pre_llm_call",
          session_id: "hermes-sess-1",
          extra: { turn_id: "t1", is_first_turn: true, user_message: "Review this PR" },
        },
        policy,
        opts,
      ),
    ).toMatchObject({ context: expect.stringContaining("plexus_default") });
    expect(
      nativeHookResponse(
        {
          hook_event_name: "pre_llm_call",
          session_id: "hermes-sess-1",
          extra: { turn_id: "t2", is_first_turn: false, user_message: "Use native Hermes subagent for this" },
        },
        policy,
        opts,
      ),
    ).toEqual({});

    // 2. Real Hermes `pre_tool_call` omits top-level `last_user_input`:
    //    - Turn t1 ("Review this PR") -> blocks `delegate_task` in `plexus_default`.
    //    - Turn t2 ("Use native Hermes subagent for this") -> allows `delegate_task` in `plexus_default`,
    //      still blocks in `plexus_only`, and allows in `native` or inside bridged subagent.
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-sess-1", extra: { turn_id: "t1" } },
        policy,
        opts,
      ),
    ).toMatchObject({ action: "block" });
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-sess-1", extra: { turn_id: "t2" } },
        policy,
        opts,
      ),
    ).toEqual({});
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-sess-1", extra: { turn_id: "t2" } },
        { ...policy, mode: "plexus_only" },
        opts,
      ),
    ).toMatchObject({ action: "block" });
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-sess-1", extra: { turn_id: "t1" } },
        { ...policy, mode: "native" },
        opts,
      ),
    ).toEqual({});
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_llm_call", session_id: "hermes-sess-2", extra: { turn_id: "t1", is_first_turn: true, user_message: "hi" } },
        { ...policy, mode: "native" },
        opts,
      ),
    ).toEqual({});
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-sess-1", extra: { turn_id: "t1" } },
        { ...policy, mode: "plexus_only" },
        { ...opts, env: { PLEXUS_BRIDGE_TASK_ID: "bt_h1" } },
      ),
    ).toEqual({});

    // Cross-process concurrency: two distinct `(session_id, turn_id)` intents write disjoint files
    // under `hook-turn-intent/` so concurrent Hermes hook processes never clobber each other.
    expect(
      nativeHookResponse(
        {
          hook_event_name: "pre_llm_call",
          session_id: "hermes-concurrent-B",
          extra: { turn_id: "tb", is_first_turn: false, user_message: "Use native Hermes subagent" },
        },
        policy,
        opts,
      ),
    ).toEqual({});
    expect(
      nativeHookResponse(
        {
          hook_event_name: "pre_llm_call",
          session_id: "hermes-concurrent-A",
          extra: { turn_id: "ta", is_first_turn: false, user_message: "Review diff" },
        },
        policy,
        opts,
      ),
    ).toEqual({});
    const intentFiles = readdirSync(join(plexusHome, "hook-turn-intent")).filter((f) => f.endsWith(".json"));
    expect(intentFiles.length).toBeGreaterThanOrEqual(4);
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-concurrent-B", extra: { turn_id: "tb" } },
        policy,
        opts,
      ),
    ).toEqual({});
    expect(
      nativeHookResponse(
        { hook_event_name: "pre_tool_call", tool_name: "delegate_task", session_id: "hermes-concurrent-A", extra: { turn_id: "ta" } },
        policy,
        opts,
      ),
    ).toMatchObject({ action: "block" });
  });
});

import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach } from "vitest";
import { parseDocument } from "yaml";
import { resolvePlexusPaths } from "../src/config/paths.js";
import {
  expandHostHomePath,
  inspectHostIntegrations,
  syncHostIntegrations,
  disableHostIntegrations,
  resolveHermesConfigRoot,
} from "../src/config/host-integrations.js";
import { cordisRows, toml } from "../src/config/host-files.js";
import { apply } from "../src/config/dsh-plugin.js";

const homes: string[] = [];
function profile() {
  const home = mkdtempSync(join(tmpdir(), "plexus native "));
  homes.push(home);
  for (const path of [".zcode/cli", ".dsh", ".kimi-code", ".codex"]) mkdirSync(join(home, path), { recursive: true });
  mkdirSync(resolveHermesConfigRoot(home, {}), { recursive: true });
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
    const hermes = join(resolveHermesConfigRoot(homeDir, {}), "config.yaml");
    writeFileSync(codex, JSON.stringify({ "plexus-subagent-routing": {}, hooks: { PreToolUse: [base] } }));
    writeFileSync(zcode, JSON.stringify({ mcp: { servers: { example: {} } }, hooks: { enabled: true, events: { PreToolUse: [base] } } }));
    writeFileSync(join(homeDir, ".zcode/hooks.json"), JSON.stringify({ "plexus-subagent-routing": {} }));
    mkdirSync(join(homeDir, ".hermes"), { recursive: true });
    writeFileSync(join(homeDir, ".hermes/hooks.json"), JSON.stringify({ "plexus-subagent-routing": {} }));
    const oldKimi = '# custom\n[[hooks]]\nevent="PreToolUse"\ncommand="safety"\n';
    writeFileSync(kimi, oldKimi);
    const oldDsh = "# comment\n- insert:\n    - id: other\n      name: another-plugin\n";
    writeFileSync(dsh, oldDsh);
    const oldHermes = "# user hermes config\nmcp_servers: {}\nhooks:\n  pre_tool_call:\n    - command: safety\n      matcher: bash\n      timeout: 5\n";
    writeFileSync(hermes, oldHermes);
    const files = [codex, zcode, kimi, dsh, hermes];
    const read = (f: string) => readFileSync(f, "utf8");
    syncHostIntegrations("all", options);
    const first = files.map(read);
    syncHostIntegrations("all", options);
    expect(files.map(read)).toEqual(first);
    expect(inspectHostIntegrations(options).filter((h) => h.hooksSynced)).toHaveLength(5);
    expect(existsSync(join(homeDir, ".zcode/hooks.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".hermes/hooks.json"))).toBe(false);
    // Sync MUST NEVER create or touch any host AGENTS.md / CLAUDE.md files.
    for (const rel of [".zcode/AGENTS.md", ".codex/AGENTS.md", ".kimi-code/AGENTS.md", ".dsh/AGENTS.md", ".hermes/AGENTS.md"]) {
      expect(existsSync(join(homeDir, rel))).toBe(false);
    }
    expect(JSON.parse(read(codex)).hooks.PreToolUse).toHaveLength(2);
    expect(JSON.parse(read(zcode)).hooks.events.SessionStart[0].hooks[0].type).toBe("process");
    expect(toml(read(kimi)).hooks).toHaveLength(3);
    expect(cordisRows(read(dsh))).toHaveLength(2);
    const hermesDoc = parseDocument(read(hermes)).toJS() as { hooks?: { pre_tool_call?: unknown[]; pre_llm_call?: unknown[]; on_session_start?: unknown[] } };
    expect(hermesDoc.hooks?.pre_tool_call).toHaveLength(2);
    expect(hermesDoc.hooks?.pre_llm_call).toHaveLength(1);
    expect(hermesDoc.hooks?.on_session_start).toBeUndefined();
    disableHostIntegrations("all", options);
    expect(read(kimi)).toBe(oldKimi);
    expect(read(dsh)).toBe(oldDsh);
    expect(JSON.parse(read(codex))).toEqual({ hooks: { PreToolUse: [base] } });
    expect(JSON.parse(read(zcode))).toEqual({ mcp: { servers: { example: {} } }, hooks: { enabled: true, events: { PreToolUse: [base] } } });
    const hermesAfterDisable = parseDocument(read(hermes)).toJS() as { hooks?: { pre_tool_call?: unknown[]; pre_llm_call?: unknown[] } };
    expect(hermesAfterDisable.hooks?.pre_tool_call).toHaveLength(1);
    expect(hermesAfterDisable.hooks?.pre_llm_call).toBeUndefined();
  });

  it("expands ~ and env vars in HERMES_HOME identically to official hermes_constants.py", () => {
    const fakeHome = profile();
    expect(
      resolveHermesConfigRoot(fakeHome, { HERMES_HOME: "~/.hermes/profiles/work" }, "linux"),
    ).toBe(resolve(join(fakeHome, ".hermes", "profiles", "work")));
    expect(
      resolveHermesConfigRoot(
        fakeHome,
        { USERPROFILE: fakeHome, HERMES_HOME: "%USERPROFILE%\\.hermes\\work" },
        "win32",
      ),
    ).toBe(resolve(join(fakeHome, ".hermes", "work")));
    expect(
      expandHostHomePath("$CUSTOM_ROOT/hermes-prof", fakeHome, { CUSTOM_ROOT: fakeHome }, "linux"),
    ).toBe(resolve(join(fakeHome, "hermes-prof")));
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

import { registerHost, inspectRegistration, installableHosts, buildCanonicalMcpEnv } from "../src/config/host-registration.js";
import { fileURLToPath } from "node:url";

describe("host registration", () => {
  const cliEntry = fileURLToPath(import.meta.url);
  const mcpEntry = fileURLToPath(new URL("./bridge-and-drivers.test.ts", import.meta.url));
  const skills = [{ name: "plexus-bridge", dir: fileURLToPath(new URL("../../skills/skills/plexus-bridge", import.meta.url)) }];
  for (const host of installableHosts) {
    it("installs one unified service with canonical MCP env in " + host + " and detects an identical rerun", () => {
      const homeDir = profile();
      const opts = { host, homeDir, cliEntry, mcpEntry, skills, env: {} };
      expect(inspectRegistration(opts).mcp).toBe("missing");
      expect(registerHost(opts)).toMatchObject({ mcp: "configured", hooks: true, missingOrChanged: [] });
      expect(registerHost(opts).changed).toEqual([]);
      if (host === "hermes") {
        const cfg = parseDocument(readFileSync(join(resolveHermesConfigRoot(homeDir, {}), "config.yaml"), "utf8")).toJS() as {
          mcp_servers?: { plexus?: { env?: Record<string, string> } };
          skills?: { external_dirs?: string[] };
        };
        expect(cfg.mcp_servers?.plexus?.env).toEqual(buildCanonicalMcpEnv("hermes"));
        expect(cfg.skills?.external_dirs).toContain(join(homeDir, ".agents", "skills"));
      }
      disableHostIntegrations(host, { homeDir, env: {} });
      expect(inspectRegistration(opts)).toMatchObject({ mcp: "configured", hooks: false });
      expect(() => registerHost({ ...opts, env: { PLEXUS_BRIDGE_TASK_ID: "child" } })).toThrow(/Bridged/);
    });
  }

  it("incrementally upgrades missing canonical env while retaining user options and blocks conflicts", () => {
    const homeDir = profile();
    const opts = { host: "kimi-code" as const, homeDir, cliEntry, mcpEntry, skills, env: {} };
    const kimiPath = join(homeDir, ".kimi-code/mcp.json");
    const server = { command: process.execPath, args: [mcpEntry], env: { EXAMPLE: "local" } };
    writeFileSync(
      kimiPath,
      JSON.stringify({ mcpServers: { plexus: server, existing: { command: "other" } } }),
    );
    // Outdated (missing PLEXUS_HOST / NODE_USE_ENV_PROXY), NOT falsely reported as configured.
    expect(inspectRegistration(opts).mcp).toBe("outdated");
    // Conflicting mcpEntry still fails before touching any file.
    expect(() => registerHost({ ...opts, mcpEntry: cliEntry })).toThrow(/conflict/);
    expect(existsSync(join(homeDir, ".kimi-code/config.toml"))).toBe(false);
    // Re-registering merges canonical env while keeping EXAMPLE: "local" and sibling `existing`.
    const reg = registerHost(opts);
    expect(reg.mcp).toBe("configured");
    const afterKimi = JSON.parse(readFileSync(kimiPath, "utf8")) as {
      mcpServers: { plexus: { env: Record<string, string> }; existing: { command: string } };
    };
    expect(afterKimi.mcpServers.plexus.env).toEqual({
      EXAMPLE: "local",
      PLEXUS_HOST: "kimi-code",
      NODE_USE_ENV_PROXY: "0",
    });
    expect(afterKimi.mcpServers.existing).toEqual({ command: "other" });
    expect(registerHost(opts).changed).toEqual([]);

    // Conflicting PLEXUS_HOST value is flagged as conflict instead of silently overwritten.
    writeFileSync(
      kimiPath,
      JSON.stringify({
        mcpServers: {
          plexus: { command: process.execPath, args: [mcpEntry], env: { PLEXUS_HOST: "other" } },
        },
      }),
    );
    expect(inspectRegistration(opts).mcp).toBe("conflict");
    expect(() => registerHost(opts)).toThrow(/conflict/);

    // Unmanaged Codex `[mcp_servers.plexus]` & DSH `cordis.patch.yml` also upgrade cleanly preserving comments & options.
    const codexPath = join(homeDir, ".codex/config.toml");
    // Managed Codex block with array options (`disabled_tools`) MUST preserve `disabled_tools` verbatim.
    writeFileSync(
      codexPath,
      `# plexus:mcp:start\n[mcp_servers.plexus]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(mcpEntry)}]\ndisabled_tools = ["plexus_bridge"]\n# plexus:mcp:end\n`,
    );
    expect(inspectRegistration({ ...opts, host: "codex" }).mcp).toBe("outdated");
    expect(registerHost({ ...opts, host: "codex" }).mcp).toBe("configured");
    expect(toml(readFileSync(codexPath, "utf8")).mcp_servers).toMatchObject({
      plexus: {
        disabled_tools: ["plexus_bridge"],
        env: buildCanonicalMcpEnv("codex"),
      },
    });

    // Unmanaged Codex `[mcp_servers.plexus]` with `command = "plexus-mcp"` and inline `env = { EXAMPLE = "local" }` upgrades cleanly.
    writeFileSync(
      codexPath,
      `# user codex\n[mcp_servers.plexus]\ncommand = "plexus-mcp"\ndisabled_tools = ["plexus_group"]\nenv = { EXAMPLE = "local" }\n`,
    );
    expect(inspectRegistration({ ...opts, host: "codex" }).mcp).toBe("outdated");
    expect(registerHost({ ...opts, host: "codex" }).mcp).toBe("configured");
    expect(toml(readFileSync(codexPath, "utf8")).mcp_servers).toMatchObject({
      plexus: {
        command: "plexus-mcp",
        disabled_tools: ["plexus_group"],
        env: { EXAMPLE: "local", ...buildCanonicalMcpEnv("codex") },
      },
    });

    // Valid TOML quoted keys, spaced headers, multiline inline tables, dotted keys & nested inline tables all upgrade cleanly.
    const tomlVariants: Array<{ name: string; content: string; expectExample: boolean }> = [
      {
        name: "quoted plexus header + bare inline env",
        content: `[mcp_servers."plexus"]\ncommand = "plexus-mcp"\nenv = { EXAMPLE = "local" }\n`,
        expectExample: true,
      },
      {
        name: "quoted plexus header + quoted inline env key + multiline comment",
        content: `[mcp_servers.'plexus']\ncommand = "plexus-mcp"\n"env" = {\n  EXAMPLE = "local" # keep me\n}\n`,
        expectExample: true,
      },
      {
        name: "spaced dotted env table header",
        content: `[mcp_servers . "plexus"]\ncommand = "plexus-mcp"\n[mcp_servers . plexus . env]\nEXAMPLE = "local"\n`,
        expectExample: true,
      },
      {
        name: "dotted env key inside quoted plexus table",
        content: `[mcp_servers."plexus"]\ncommand = "plexus-mcp"\nenv.EXAMPLE = "local"\n`,
        expectExample: true,
      },
      {
        name: "nested inline plexus table under [mcp_servers]",
        content: `[mcp_servers]\nplexus = { command = "plexus-mcp", env = { EXAMPLE = "local" } }\n`,
        expectExample: true,
      },
      {
        name: "nested inline plexus table without env under [mcp_servers]",
        content: `[mcp_servers]\nplexus = { command = "plexus-mcp" }\n`,
        expectExample: false,
      },
      {
        name: "dotted env nested inline table with leading UTF-8 BOM",
        content: `\uFEFF[mcp_servers."plexus"]\ncommand = "plexus-mcp"\nenv.nested = { EXAMPLE = "local" }\n`,
        expectExample: false,
      },
    ];
    for (const variant of tomlVariants) {
      writeFileSync(codexPath, variant.content);
      expect(inspectRegistration({ ...opts, host: "codex" }).mcp, variant.name).toBe("outdated");
      expect(registerHost({ ...opts, host: "codex" }).mcp, variant.name).toBe("configured");
      expect(toml(readFileSync(codexPath, "utf8")).mcp_servers, variant.name).toMatchObject({
        plexus: {
          command: "plexus-mcp",
          env: variant.expectExample
            ? { EXAMPLE: "local", ...buildCanonicalMcpEnv("codex") }
            : buildCanonicalMcpEnv("codex"),
        },
      });
      // Re-running is an idempotent no-op.
      expect(registerHost({ ...opts, host: "codex" }).changed, variant.name).toEqual([]);
    }

    // Managed block followed immediately by user-owned keys on `[mcp_servers.plexus]` (comments are
    // NOT table boundaries in TOML): `disabled_tools` MUST remain on `plexus`, NEVER swallowed by `env`.
    writeFileSync(
      codexPath,
      `# plexus:mcp:start\n[mcp_servers.plexus]\ncommand = "plexus-mcp"\n# plexus:mcp:end\ndisabled_tools = ["plexus_bridge"]\n\n[other_section]\nflag = true\n`,
    );
    expect(inspectRegistration({ ...opts, host: "codex" }).mcp).toBe("outdated");
    expect(registerHost({ ...opts, host: "codex" }).mcp).toBe("configured");
    const afterTrailingKey = toml(readFileSync(codexPath, "utf8"));
    expect(afterTrailingKey).toEqual({
      mcp_servers: {
        plexus: {
          command: "plexus-mcp",
          disabled_tools: ["plexus_bridge"],
          env: buildCanonicalMcpEnv("codex"),
        },
      },
      other_section: { flag: true },
    });

    // TOML 1.1 escapes (`\e`, `\xHH`) in inline env tables and multiline strings upgrade cleanly.
    writeFileSync(
      codexPath,
      `# plexus:mcp:start\n[mcp_servers.plexus]\ncommand = "plexus-mcp"\nenv = { COLOR = "\\e[32m", HEX = "\\x41" }\n# plexus:mcp:end\n`,
    );
    expect(inspectRegistration({ ...opts, host: "codex" }).mcp).toBe("outdated");
    expect(registerHost({ ...opts, host: "codex" }).mcp).toBe("configured");
    expect(toml(readFileSync(codexPath, "utf8")).mcp_servers).toEqual({
      plexus: {
        command: "plexus-mcp",
        env: { COLOR: "\x1b[32m", HEX: "A", ...buildCanonicalMcpEnv("codex") },
      },
    });

    // Conflicting inline env key (even under quoted table/key) is still rejected cleanly.
    writeFileSync(
      codexPath,
      `[mcp_servers."plexus"]\ncommand = "plexus-mcp"\n"env" = { PLEXUS_HOST = "other" }\n`,
    );
    expect(inspectRegistration({ ...opts, host: "codex" }).mcp).toBe("conflict");
    expect(() => registerHost({ ...opts, host: "codex" })).toThrow(/conflict/);

    const dshPath = join(homeDir, ".dsh/cordis.patch.yml");
    writeFileSync(
      dshPath,
      `# user dsh\n- insert:\n    - id: plexus-mcp\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: plexus\n        transport: stdio\n        command: ${JSON.stringify(process.execPath)}\n        args:\n          - ${JSON.stringify(mcpEntry)}\n        toolCallTimeoutMs: 450000\n`,
    );
    expect(inspectRegistration({ ...opts, host: "dsh" }).mcp).toBe("outdated");
    expect(registerHost({ ...opts, host: "dsh" }).mcp).toBe("configured");
    const dshEntry = cordisRows(readFileSync(dshPath, "utf8")).find((r) => r.id === "plexus-mcp");
    expect((dshEntry?.config as Record<string, unknown>)?.env).toEqual(buildCanonicalMcpEnv("dsh"));
    expect((dshEntry?.config as Record<string, unknown>)?.toolCallTimeoutMs).toBe(450000);
  });
});
