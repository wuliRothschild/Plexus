import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AdapterCapabilities, HarnessAdapter, RuntimeDriver, SessionRecord } from "@plexus/protocol";
import { GroupService, KanbanService, PlexusDaemon, resolvePlexusPaths } from "@plexus/core";
import { installBridgeSkill, removeBridgeSkill, runCli } from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeFakeHarness(harnessId: string): HarnessAdapter {
  const sessions = new Map<string, SessionRecord>();
  const runtime: RuntimeDriver = {
    harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: () => true,
    spawnSession: async (input) => {
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: `nat_${input.sessionId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      sessions.set(input.sessionId, rec);
      return rec;
    },
    sendTurn: async (input) => ({ status: "completed", text: `cli-ok:${input.prompt}` }),
    cancelSession: async () => {},
    getSessionStatus: async (id) => sessions.get(id),
  };
  return {
    capabilities: async (): Promise<AdapterCapabilities> => ({
      harnessId,
      displayName: harnessId,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [`${harnessId}/`],
    }),
    runtime,
  };
}

describe("@plexus/cli zero-ceremony universal bridge commands & non-invasive skill installer", () => {
  it("never auto-starts offline daemon on `plexus pending` or `plexus wait`", async () => {
    const homeDir = makeTempDir("plexus-cli-offline-");
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) };

    const codePending = await runCli(["pending", "--home", homeDir], io, {});
    expect(codePending).toBe(0);
    expect(out).toEqual([]);
    expect(existsSync(join(homeDir, "daemon.lock"))).toBe(false);

    const codeWait = await runCli(["wait", "--home", homeDir], io, {});
    expect(codeWait).toBe(4);
    expect(existsSync(join(homeDir, "daemon.lock"))).toBe(false);
  });

  it("installs and removes ONLY SKILL.md without touching any host config files", async () => {
    const fakeHome = makeTempDir("plexus-skill-home-");
    const claudeDir = join(fakeHome, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, "settings.json");
    const originalSettings = JSON.stringify({ permissions: { allow: ["Read"] } }, null, 2);
    writeFileSync(settingsPath, originalSettings, "utf8");

    const installed = installBridgeSkill("all", { homeDir: fakeHome, env: {} });
    expect(installed.affected.map((a) => a.target).sort()).toEqual(["agents", "claude"]);
    const skillPath = join(claudeDir, "skills", "plexus-bridge", "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    expect(readFileSync(skillPath, "utf8")).toContain("name: plexus-bridge");
    // Host config file MUST remain byte-for-byte untouched!
    expect(readFileSync(settingsPath, "utf8")).toBe(originalSettings);

    const removed = removeBridgeSkill("all", { homeDir: fakeHome, env: {} });
    expect(removed.affected.map((a) => a.target).sort()).toEqual(["agents", "claude"]);
    expect(existsSync(skillPath)).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe(originalSettings);

    // Bridged subagent cannot install/remove skills or stop daemon or spoof --caller
    const subEnv = { PLEXUS_BRIDGE_TASK_ID: "bt_sub_1" };
    expect(() => installBridgeSkill("claude", { homeDir: fakeHome, env: subEnv })).toThrow(/not permitted/i);
    await expect(runCli(["daemon", "stop"], { stdout: () => {}, stderr: () => {} }, subEnv)).rejects.toThrow(
      /not permitted/i,
    );
    await expect(runCli(["gc"], { stdout: () => {}, stderr: () => {} }, subEnv)).rejects.toThrow(
      /not permitted/i,
    );
    await expect(
      runCli(["status", "--caller", "user"], { stdout: () => {}, stderr: () => {} }, subEnv),
    ).rejects.toThrow(/cannot impersonate/i);
  });

  it("runs spawn -> wait (0) -> inbox -> result -> wait (4) -> gc cleanly through CLI", async () => {
    const homeDir = makeTempDir("plexus-cli-live-");
    const cwd = makeTempDir("plexus-cli-cwd-");
    const paths = resolvePlexusPaths({ plexusHome: homeDir });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    daemon.registerAdapter(makeFakeHarness("codex"), "codex");
    const info = await daemon.start();
    cleanups.push(() => daemon.stop());

    const run = async (args: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(
        [...args, "--url", info.url, "--token", info.token],
        { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
        { CLAUDE_CODE_SESSION_ID: "cli-lead-9" },
      );
      return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    };

    const sp = await run(["spawn", "codex", "review diff", "--name", "rev", "--tier", "read", "--cwd", cwd]);
    expect(sp.code).toBe(0);
    expect(JSON.parse(sp.stdout).task.name).toBe("rev");

    const w0 = await run(["wait", "--timeout", "2s"]);
    expect(w0.code).toBe(0);

    const pend = await run(["pending", "--json"]);
    expect(pend.code).toBe(0);
    expect(JSON.parse(pend.stdout).count).toBeGreaterThanOrEqual(1);

    const ib = await run(["inbox"]);
    expect(ib.code).toBe(0);
    expect(ib.stdout).toContain("cli-ok:review diff");

    const res = await run(["result", "rev"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("cli-ok:review diff");

    const w4 = await run(["wait", "--timeout", "100ms"]);
    expect(w4.code).toBe(4);

    const gc = await run(["gc"]);
    expect(gc.code).toBe(0);
    expect(JSON.parse(gc.stdout).removed.length).toBe(1);

    // Guide in `native` mode must NOT tell agents that omitted spawn uses default target
    const guideNative = await run(["guide", "--host", "agy", "--home", homeDir]);
    expect(guideNative.code).toBe(0);
    expect(guideNative.stdout).toContain("plexus wait");
    expect(guideNative.stdout).toContain("Routing mode: native");
    expect(guideNative.stdout).not.toContain("uses configured default target");

    // Saving defaultTarget while staying in `native` mode preserves preset but STILL rejects omitted spawn target
    const cfgNative = await run([
      "config",
      "subagent",
      "--home",
      homeDir,
      "--mode",
      "native",
      "--default",
      "codex:codex/gpt-5.3-codex$high",
      "--tier",
      "read",
    ]);
    expect(cfgNative.code).toBe(0);
    await expect(run(["spawn", "omitted target in native mode", "--cwd", cwd])).rejects.toThrow(
      /mode is .*native/i,
    );

    // Switch to `plexus_default`: guide + omitted spawn + PreToolUse hook align immediately
    const cfg = await run([
      "config",
      "subagent",
      "--home",
      homeDir,
      "--mode",
      "plexus_default",
      "--default",
      "codex:codex/gpt-5.3-codex$high",
      "--tier",
      "read",
    ]);
    expect(cfg.code).toBe(0);
    expect(JSON.parse(cfg.stdout).subagentRouting.defaultTarget).toBe("codex:codex/gpt-5.3-codex$high");

    const guideDefault = await run(["guide", "--host", "agy", "--home", homeDir]);
    expect(guideDefault.code).toBe(0);
    expect(guideDefault.stdout).toContain("Routing mode: plexus_default");
    expect(guideDefault.stdout).toContain("codex:codex/gpt-5.3-codex$high");

    const defaultSpawn = await run(["spawn", "audit via default target", "--cwd", cwd]);
    expect(defaultSpawn.code).toBe(0);
    const spawnedTask = JSON.parse(defaultSpawn.stdout).task;
    expect(spawnedTask.harnessId).toBe("codex");
    expect(spawnedTask.tier).toBe("read");

    const hookOut = await run([
      "routing",
      "hook",
      "--home",
      homeDir,
      "--host",
      "antigravity",
      "--payload",
      JSON.stringify({
        hookEventName: "PreToolUse",
        lastUserInput: "review code",
        toolCall: { name: "invoke_subagent", args: { TypeName: "research" } },
      }),
    ]);
    expect(hookOut.code).toBe(0);
    expect(JSON.parse(hookOut.stdout).decision).toBe("deny");

    // Bridged subagent anti-recursion on CLI routing hook -> allows/abstains
    const subOut: string[] = [];
    const subCode = await runCli(
      [
        "routing",
        "hook",
        "--home",
        homeDir,
        "--host",
        "antigravity",
        "--payload",
        JSON.stringify({
          hookEventName: "PreToolUse",
          lastUserInput: "review code",
          toolCall: { name: "invoke_subagent", args: { TypeName: "research" } },
        }),
      ],
      { stdout: (l) => subOut.push(l), stderr: () => {} },
      { PLEXUS_BRIDGE_TASK_ID: spawnedTask.taskId },
    );
    expect(subCode).toBe(0);
    expect(JSON.parse(subOut.join("\n")).decision).toBe("allow");

    // CLI group rename-member & remove end-to-end
    const kanban = new KanbanService(daemon);
    const groups = new GroupService(daemon, kanban);
    kanban.registerRoutes(daemon);
    groups.registerRoutes(daemon);
    const createdGroup = groups.createGroup({
      name: "CLI Group",
      cwd,
      members: [{ harnessId: "codex", nativeSessionId: "nat-cli-1", alias: "codex-1" }],
    });
    const renamed = await run(["group", "rename-member", createdGroup.id, "codex-1", "reviewer", "--role", "QA"]);
    expect(renamed.code).toBe(0);
    expect(JSON.parse(renamed.stdout).member).toMatchObject({ alias: "reviewer", role: "QA" });

    const removed = await run(["group", "remove", createdGroup.id, "reviewer"]);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.stdout).group.members).toHaveLength(0);

    // v0.1.7 CLI commands: fallbackCwd when --cwd omitted, get, history, stop, attach/detach, group read pagination
    const noCwdSpawn = await run(["spawn", "codex", "fallback cwd check", "--name", "fb-worker", "--no-report"]);
    expect(noCwdSpawn.code).toBe(0);
    const fbTask = JSON.parse(noCwdSpawn.stdout).task;
    expect(fbTask.reportOnTurnEnd).toBe(false);
    expect(fbTask.cwd.toLowerCase()).toBe(process.cwd().toLowerCase());
    await run(["wait", "--task", "fb-worker", "--wait-all", "--timeout", "10s"]);

    const getRes = await run(["get", "fb-worker", "--reply-offset", "0", "--reply-limit", "5"]);
    expect(getRes.code).toBe(0);
    const getBody = JSON.parse(getRes.stdout);
    expect(getBody.reply).toBe("cli-o");
    expect(getBody.replyHasMore).toBe(true);
    expect(getBody.task.lastResult).toBeUndefined();

    const histRes = await run(["history", "fb-worker", "--limit", "5"]);
    expect(histRes.code).toBe(0);
    expect(JSON.parse(histRes.stdout).turns.length).toBeGreaterThanOrEqual(1);

    const stopRes = await run(["stop", "fb-worker"]);
    expect(stopRes.code).toBe(0);
    expect(JSON.parse(stopRes.stdout).stopped).toContain(fbTask.taskId);

    const attachRes = await run(["attach", "--harness", "kettu", "--native-session", "kettu-cli-attach-1", "--name", "ext-cli"]);
    expect(attachRes.code).toBe(0);
    expect(JSON.parse(attachRes.stdout).origin).toBe("attached_native");

    const detachRes = await run(["detach", "ext-cli"]);
    expect(detachRes.code).toBe(0);
    expect(JSON.parse(detachRes.stdout).ok).toBe(true);

    // Paginated group read via CLI (--seq --body-offset --body-limit)
    const longMsg = `HEAD_${"Z".repeat(500)}_TAIL`;
    const posted = groups.postMessage(createdGroup.id, { fromKind: "user", body: longMsg });
    const gPage = await run([
      "group",
      "read",
      createdGroup.id,
      "--seq",
      String(posted.message.seq),
      "--body-offset",
      "0",
      "--body-limit",
      "50",
    ]);
    expect(gPage.code).toBe(0);
    const gPageBody = JSON.parse(gPage.stdout);
    expect(gPageBody.body).toHaveLength(50);
    expect(gPageBody.bodyHasMore).toBe(true);
  });
});
