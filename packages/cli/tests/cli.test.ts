import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GroupService,
  KanbanService,
  PlexusDaemon,
  TeamworkService,
  WorkflowRunService,
  resolvePlexusPaths,
} from "@plexus/core";
import { runCli } from "../src/index.js";
import { resolvePluginHostCommand } from "../src/native-plugins.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("@plexus/cli smoke suite", () => {
  it("connects via lockfile/token and executes workflow, kanban, team, and message subcommands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-cli-test-"));
    tempDirs.push(dir);
    const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: dir } });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: true });
    daemons.push(daemon);

    const wf = new WorkflowRunService(daemon);
    const kb = new KanbanService(daemon);
    const team = new TeamworkService(daemon);
    const groups = new GroupService(daemon, kb);
    wf.registerRoutes(daemon);
    kb.registerRoutes(daemon);
    team.registerRoutes(daemon, { workflows: wf, kanban: kb });
    groups.registerRoutes(daemon);
    daemon.registerBeforeStop(() => groups.dispose());
    await daemon.start();

    const invoke = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...argv, "--home", dir], {
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      });
      expect(code).toBe(0);
      expect(err).toEqual([]);
      return JSON.parse(out.join("\n")) as Record<string, unknown>;
    };

    const health = await invoke(["daemon", "status"]);
    expect(health.ok).toBe(true);

    const boardRes = await invoke(["kanban", "create-board", "--name", "CLI Sprint", "--cwd", dir]);
    const boardId = (boardRes.board as { id: string }).id;
    const cardRes = await invoke([
      "kanban",
      "create-card",
      "--board",
      boardId,
      "--title",
      "Ship CLI",
    ]);
    expect((cardRes.card as { title: string }).title).toBe("Ship CLI");

    const teamRes = await invoke(["team", "create", "--title", "CLI Team", "--cwd", dir]);
    expect((teamRes.run as { specProvider: string }).specProvider).toBe("none");
    const teamRunId = (teamRes.run as { id: string }).id;
    const assignRes = await invoke(["team", "assign", teamRunId, "--name", "Lead", "--role", "lead"]);
    expect((assignRes.run as { roster: Array<{ name: string }> }).roster[0]!.name).toBe("Lead");

    const harnessesRes = await invoke(["harnesses", "list"]);
    expect(Array.isArray(harnessesRes.harnesses)).toBe(true);

    const msgRes = await invoke([
      "message",
      "send",
      "--scope",
      `kanban:${boardId}`,
      "--body",
      "Ping @worker-1",
    ]);
    expect((msgRes.message as { mentions: string[] }).mentions).toEqual(["worker-1"]);

    const upsertRes = await invoke([
      "providers",
      "upsert",
      "--id",
      "example-provider",
      "--protocol",
      "openai",
      "--base-url",
      "https://api.example.com/v1",
      "--model",
      "model-alpha",
      "--api-key",
      "sk-cli-synthetic",
    ]);
    expect((upsertRes.provider as { id: string }).id).toBe("example-provider");
    expect((upsertRes.provider as { apiKey?: string }).apiKey).toBe("••••••••");

    const listProvRes = await invoke(["providers", "list"]);
    expect((listProvRes.providers as Array<{ id: string }>).map((p) => p.id)).toContain(
      "example-provider",
    );

    const adaptersRes = await invoke(["adapters", "list"]);
    expect(Array.isArray(adaptersRes.adapters)).toBe(true);

    const removeRes = await invoke(["providers", "remove", "example-provider"]);
    expect(removeRes.removed).toBe(true);

    const groupRes = await invoke(["group", "create", "--name", "CLI Group", "--cwd", dir]);
    const groupId = (groupRes.group as { id: string }).id;
    expect(groupId).toMatch(/^grp_/);
    const groupAddRes = await invoke([
      "group",
      "add",
      groupId,
      "--harness",
      "codex",
      "--session",
      "cli-native-1",
      "--alias",
      "codex-1",
    ]);
    expect((groupAddRes.member as { alias: string }).alias).toBe("codex-1");
    const groupListRes = await invoke(["group", "list"]);
    expect((groupListRes.groups as Array<{ id: string }>).some((g) => g.id === groupId)).toBe(true);

    const pluginTarget = join(dir, "installed-plugin");
    const plugRes = await invoke(["plugin", "install", "antigravity", "--target", pluginTarget]);
    expect(plugRes.ok).toBe(true);
    expect(plugRes.copiedSkills).toEqual([
      "plexus-bridge",
      "plexus-dynamic-workflow",
      "plexus-group",
      "plexus-kanban-swarm",
      "plexus-teamwork",
    ]);
  });

  it("resolves Windows Store OpenAI.Codex executable cleanly when codex is not on PATH", () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-store-codex-"));
    tempDirs.push(dir);
    const winApps = join(dir, "WindowsApps");
    const pkgBinDir = join(winApps, "OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0", "app", "resources");
    mkdirSync(pkgBinDir, { recursive: true });
    const codexExe = join(pkgBinDir, "codex.exe");
    writeFileSync(codexExe, "store-codex");

    const resolved = resolvePluginHostCommand(
      "codex",
      {
        PATH: "",
        PATHEXT: ".EXE;.CMD",
        APPDATA: join(dir, "Roaming"),
        LOCALAPPDATA: join(dir, "Local"),
        USERPROFILE: dir,
        PLEXUS_WINDOWS_APPS_DIR: winApps,
      },
      "win32",
    );
    expect(resolved).toEqual({ command: codexExe, prefixArgs: [] });
  });
});
