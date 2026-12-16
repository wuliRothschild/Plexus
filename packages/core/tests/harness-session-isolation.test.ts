import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessAdapter,
  HarnessProfile,
  ModelTarget,
  SessionRecord,
  SpawnSessionInput,
} from "@plexus/protocol";
import {
  BridgeError,
  PlexusDaemon,
  cleanupPlexusOwnedNativeSessionArtifacts,
  detectHostPermissionPolicy,
  migrateLegacyDshSessions,
  parseHermesProfileArgs,
  permissionPolicyToBridgeTier,
  resolveHarnessSessionIsolation,
  resolvePlexusPaths,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release.
    }
  }
});

function makeProfile(overrides: Partial<HarnessProfile>): HarnessProfile {
  return {
    id: overrides.id ?? "dsh",
    displayName: overrides.displayName ?? "Test Harness",
    transport: overrides.transport ?? "acp-stdio",
    command: overrides.command ?? "dsh",
    args: overrides.args ?? ["--profile", "acp"],
    enabled: overrides.enabled ?? true,
    defaultForExternalModels: overrides.defaultForExternalModels ?? false,
    permissionPolicy: overrides.permissionPolicy ?? "ask",
    advertiseFsWrite: overrides.advertiseFsWrite ?? true,
    injectPlexusMcp: overrides.injectPlexusMcp ?? true,
    ...(overrides.env ? { env: overrides.env } : {}),
  };
}

describe("HarnessSessionIsolation across all harnesses", () => {
  it("isolates DSH via official --patch YAML and sets DSH_PERMISSION_MODE", () => {
    const root = makeTempDir("plexus-iso-dsh-");
    const stateDir = join(root, "harness-state");
    const home = join(root, "home");
    mkdirSync(join(home, ".dsh", "sessions"), { recursive: true });

    const res = resolveHarnessSessionIsolation({
      profile: makeProfile({ id: "dsh", command: "dsh.cmd", args: ["--profile", "acp"] }),
      harnessStateDir: stateDir,
      permissionPolicy: "full-auto",
      userHomeDir: home,
    });

    expect(res.family).toBe("dsh");
    expect(res.kind).toBe("dsh-patch");
    expect(res.patchPath).toBe(join(stateDir, "dsh", "session-isolation.yml"));
    expect(existsSync(res.patchPath!)).toBe(true);
    expect(res.args).toEqual(["--profile", "acp", "--patch", res.patchPath!]);
    expect(res.envOverrides.DSH_PERMISSION_MODE).toBe("danger-full-access");

    const yaml = readFileSync(res.patchPath!, "utf8");
    expect(yaml).toContain("id: session-persistence-jsonl");
    expect(yaml).toContain("id: storage-json");
    expect(yaml).toContain(resolve(stateDir, "dsh", "sessions").replace(/\\/g, "/"));
    expect(yaml).toContain(resolve(stateDir, "dsh", "storages").replace(/\\/g, "/"));

    // Idempotent when patch flag is already present; explicit env override respected.
    const second = resolveHarnessSessionIsolation({
      profile: makeProfile({
        id: "dsh",
        command: "dsh.cmd",
        args: res.args,
        env: { DSH_PERMISSION_MODE: "read-only" },
      }),
      harnessStateDir: stateDir,
      permissionPolicy: "full-auto",
      userHomeDir: home,
    });
    expect(second.args.filter((a) => a === "--patch")).toHaveLength(1);
    expect(second.envOverrides.DSH_PERMISSION_MODE).toBeUndefined();
  });

  it("isolates ZCode via ZCODE_SESSION_DB_PATH without touching ~/.zcode", () => {
    const root = makeTempDir("plexus-iso-zcode-");
    const stateDir = join(root, "harness-state");
    const home = join(root, "home");

    const res = resolveHarnessSessionIsolation({
      profile: makeProfile({
        id: "zcode",
        transport: "zcode-app-server",
        command: "ZCode.exe",
        args: ["zcode.cjs", "app-server", "--stdio"],
      }),
      harnessStateDir: stateDir,
      userHomeDir: home,
    });

    expect(res.family).toBe("zcode");
    expect(res.kind).toBe("zcode-db");
    expect(res.envOverrides.ZCODE_SESSION_DB_PATH).toBe(join(stateDir, "zcode", "db.sqlite"));
  });

  it("isolates Kimi Code, Codex, and Claude Code overlays while excluding session stores and preventing host mutation", () => {
    const root = makeTempDir("plexus-iso-overlays-");
    const stateDir = join(root, "harness-state");
    const home = join(root, "home");

    // Mock ~/.kimi-code
    mkdirSync(join(home, ".kimi-code", "sessions", "u1"), { recursive: true });
    mkdirSync(join(home, ".kimi-code", "skills", "demo"), { recursive: true });
    writeFileSync(join(home, ".kimi-code", "config.toml"), 'default_permission_mode = "auto"\n', "utf8");
    writeFileSync(join(home, ".kimi-code", "projects.json"), '{"x":1}\n', "utf8");
    writeFileSync(join(home, ".kimi-code", "session_index.jsonl"), "{}\n", "utf8");

    const kimi = resolveHarnessSessionIsolation({
      profile: makeProfile({ id: "kimi-code", command: "kimi.exe", args: ["acp"] }),
      harnessStateDir: stateDir,
      userHomeDir: home,
    });
    expect(kimi.envOverrides.KIMI_CODE_HOME).toBe(join(stateDir, "kimi-code"));
    expect(existsSync(join(stateDir, "kimi-code", "config.toml"))).toBe(true);
    expect(lstatSync(join(stateDir, "kimi-code", "skills")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(stateDir, "kimi-code", "sessions"))).toBe(false);
    expect(existsSync(join(stateDir, "kimi-code", "projects.json"))).toBe(false);
    expect(existsSync(join(stateDir, "kimi-code", "session_index.jsonl"))).toBe(false);

    // Mutating copied config in isolated home must NOT mutate user's real config.
    writeFileSync(join(stateDir, "kimi-code", "config.toml"), "mutated = true\n", "utf8");
    expect(readFileSync(join(home, ".kimi-code", "config.toml"), "utf8")).toContain("default_permission_mode");

    // Mock ~/.codex
    mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
    mkdirSync(join(home, ".codex", "archived_sessions"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'approval_policy = "never"\n', "utf8");
    writeFileSync(join(home, ".codex", "auth.json"), '{"ok":true}\n', "utf8");
    writeFileSync(join(home, ".codex", "state_5.sqlite"), "sqlite", "utf8");
    writeFileSync(join(home, ".codex", ".codex-global-state.json"), "{}", "utf8");
    writeFileSync(join(home, ".codex", "history.jsonl"), "{}", "utf8");

    const codex = resolveHarnessSessionIsolation({
      profile: makeProfile({
        id: "codex",
        transport: "codex-app-server",
        command: "codex",
        args: ["app-server"],
      }),
      harnessStateDir: stateDir,
      userHomeDir: home,
    });
    expect(codex.envOverrides.CODEX_HOME).toBe(join(stateDir, "codex"));
    expect(existsSync(join(stateDir, "codex", "config.toml"))).toBe(true);
    expect(existsSync(join(stateDir, "codex", "auth.json"))).toBe(true);
    expect(existsSync(join(stateDir, "codex", "sessions"))).toBe(false);
    expect(existsSync(join(stateDir, "codex", "archived_sessions"))).toBe(false);
    expect(existsSync(join(stateDir, "codex", "state_5.sqlite"))).toBe(false);
    expect(existsSync(join(stateDir, "codex", ".codex-global-state.json"))).toBe(false);
    expect(existsSync(join(stateDir, "codex", "history.jsonl"))).toBe(false);

    // Mock ~/.claude
    mkdirSync(join(home, ".claude", "projects", "p1"), { recursive: true });
    mkdirSync(join(home, ".claude", "commands"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), '{"permissions":{}}\n', "utf8");
    writeFileSync(join(home, ".claude", "history.jsonl"), "{}\n", "utf8");

    const claude = resolveHarnessSessionIsolation({
      profile: makeProfile({
        id: "claude",
        transport: "claude-stream-json",
        command: "claude",
        args: [],
      }),
      harnessStateDir: stateDir,
      userHomeDir: home,
    });
    expect(claude.envOverrides.CLAUDE_CONFIG_DIR).toBe(join(stateDir, "claude"));
    expect(existsSync(join(stateDir, "claude", "settings.json"))).toBe(true);
    expect(lstatSync(join(stateDir, "claude", "commands")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(stateDir, "claude", "projects"))).toBe(false);
    expect(existsSync(join(stateDir, "claude", "history.jsonl"))).toBe(false);
  });

  it("isolates Hermes under profiles/<name>, strips -p/--profile from child argv, and excludes state.db", () => {
    const root = makeTempDir("plexus-iso-hermes-");
    const stateDir = join(root, "harness-state");
    const home = join(root, "home");

    const workerSrc = join(home, ".hermes", "profiles", "worker");
    mkdirSync(join(workerSrc, "skills"), { recursive: true });
    writeFileSync(join(workerSrc, "config.yaml"), "model: test\n", "utf8");
    writeFileSync(join(workerSrc, ".env"), "KEY=val\n", "utf8");
    writeFileSync(join(workerSrc, "state.db"), "private-db", "utf8");
    writeFileSync(join(workerSrc, "state.db-wal"), "private-wal", "utf8");
    writeFileSync(join(workerSrc, "kanban.db"), "private-kanban", "utf8");

    expect(parseHermesProfileArgs(["-p", "worker", "acp"])).toEqual({
      profileName: "worker",
      strippedArgs: ["acp"],
    });
    expect(parseHermesProfileArgs(["--profile=Research", "acp"])).toEqual({
      profileName: "research",
      strippedArgs: ["acp"],
    });

    const hermes = resolveHarnessSessionIsolation({
      profile: makeProfile({ id: "hermes", command: "hermes.exe", args: ["-p", "worker", "acp"] }),
      harnessStateDir: stateDir,
      userHomeDir: home,
    });

    expect(hermes.family).toBe("hermes");
    expect(hermes.kind).toBe("overlay-home");
    expect(hermes.args).toEqual(["acp"]);
    const hermesHome = hermes.envOverrides.HERMES_HOME!;
    // Critical Hermes invariant: parent dir MUST be named "profiles" so Hermes trusts HERMES_HOME.
    expect(basename(dirname(hermesHome))).toBe("profiles");
    expect(basename(hermesHome)).toBe("worker");
    expect(existsSync(join(hermesHome, "config.yaml"))).toBe(true);
    expect(existsSync(join(hermesHome, ".env"))).toBe(true);
    expect(existsSync(join(hermesHome, "state.db"))).toBe(false);
    expect(existsSync(join(hermesHome, "state.db-wal"))).toBe(false);
    expect(existsSync(join(hermesHome, "kanban.db"))).toBe(false);
  });

  it("isolates OpenCode via XDG_DATA_HOME while preserving XDG_CONFIG_HOME", () => {
    const root = makeTempDir("plexus-iso-opencode-");
    const stateDir = join(root, "harness-state");
    const home = join(root, "home");

    const res = resolveHarnessSessionIsolation({
      profile: makeProfile({ id: "opencode", command: "opencode", args: ["acp"] }),
      harnessStateDir: stateDir,
      userHomeDir: home,
      baseEnv: {},
    });

    expect(res.family).toBe("opencode");
    expect(res.kind).toBe("xdg-data");
    expect(res.envOverrides.XDG_DATA_HOME).toBe(join(stateDir, "opencode", "data"));
    expect(res.envOverrides.XDG_CONFIG_HOME).toBe(join(home, ".config"));
  });
});

describe("Cross-host read-only permission inheritance and strict bridge cwd alignment", () => {
  it("detects host permission policies across Antigravity, Codex, Kimi Code, DSH, Claude, and ZCode", () => {
    const home = makeTempDir("plexus-host-perms-");

    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } }),
      "utf8",
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n',
      "utf8",
    );
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    writeFileSync(
      join(home, ".kimi-code", "config.toml"),
      'default_permission_mode = "plan"\n',
      "utf8",
    );
    mkdirSync(join(home, ".dsh", "profiles", "desktop"), { recursive: true });
    writeFileSync(
      join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml"),
      "- id: sandbox-policy\n  config:\n    mode: danger-full-access\n",
      "utf8",
    );
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
      "utf8",
    );
    mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
    writeFileSync(
      join(home, ".zcode", "v2", "setting.json"),
      JSON.stringify({ permissionMode: "yolo" }),
      "utf8",
    );

    expect(detectHostPermissionPolicy({ host: "agy", explicitHome: home, env: {} })).toBe("full-auto");
    expect(detectHostPermissionPolicy({ host: "codex", explicitHome: home, env: {} })).toBe("full-auto");
    expect(detectHostPermissionPolicy({ host: "kimi", explicitHome: home, env: {} })).toBe("read-only");
    expect(detectHostPermissionPolicy({ host: "dsh", explicitHome: home, env: {} })).toBe("full-auto");
    expect(detectHostPermissionPolicy({ host: "claude", explicitHome: home, env: {} })).toBe("auto-edit");
    expect(detectHostPermissionPolicy({ host: "zcode", explicitHome: home, env: {} })).toBe("full-auto");

    expect(permissionPolicyToBridgeTier("full-auto")).toBe("full");
    expect(permissionPolicyToBridgeTier("read-only")).toBe("read");
    expect(permissionPolicyToBridgeTier("auto-edit")).toBe("work");
    expect(permissionPolicyToBridgeTier("ask")).toBe("work");
  });

  it("enforces strict workspace cwd resolution, inherits parent cwd/tier, and cleans up isolated artifacts on gc", async () => {
    const plexusHome = makeTempDir("plexus-bridge-cwd-");
    const workspaceDir = makeTempDir("plexus-lead-ws-");
    const paths = resolvePlexusPaths({ plexusHome });
    const daemon = new PlexusDaemon({
      paths,
      enableLock: false,
      inheritHostPermissions: false,
    });

    const spawnedInputs: SpawnSessionInput[] = [];
    const sessions = new Map<string, SessionRecord>();
    let seq = 0;

    const fakeAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "dsh",
        displayName: "DSH",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["dsh"],
      }),
      runtime: {
        harnessId: "dsh",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (target: ModelTarget) => target.harnessId === "dsh",
        spawnSession: async (input) => {
          spawnedInputs.push(input);
          const nativeId = `dsh_sess_${String(++seq).padStart(8, "0")}`;
          // Create a simulated isolated DSH session directory on disk.
          const dir = join(paths.harnessStateDir, "dsh", "sessions", "--bucket--", nativeId);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "session.v4.jsonl.zstd"), "payload", "utf8");
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "dsh",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: nativeId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          sessions.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async () => ({ status: "completed", text: "ok" }),
        cancelSession: async () => {},
        getSessionStatus: async (id) => sessions.get(id),
      },
    };

    daemon.registerAdapter(fakeAdapter, "dsh");
    await daemon.start();

    try {
      // 1) Missing cwd with no active host context must fail fast with 400 (never silently use process.cwd()).
      await expect(
        daemon.bridge.spawn({ harnessId: "dsh", prompt: "Inspect repo", caller: "codex:t1" }),
      ).rejects.toMatchObject({ status: 400 });

      // 2) Registering active host workspace allows omitted cwd to resolve strictly to the lead workspace.
      daemon.upsertHostContext({ harnessId: "codex", conversationId: "t1", cwd: workspaceDir });
      const parent = await daemon.bridge.spawn({
        harnessId: "dsh",
        prompt: "Inspect repo",
        caller: "codex:t1",
        tier: "full",
      });
      expect(parent.cwd).toBe(resolve(workspaceDir));
      expect(parent.tier).toBe("full");

      // 3) Child task inherits parent cwd and tier when omitted.
      const child = await daemon.bridge.spawn({
        harnessId: "dsh",
        prompt: "Subtask",
        caller: `task:${parent.taskId}`,
      });
      expect(child.cwd).toBe(resolve(workspaceDir));
      expect(child.tier).toBe("full");

      // 4) Wait for turns to settle, then verify gc removes Plexus-owned isolated native session dir.
      await daemon.bridge.wait({ caller: `task:${parent.taskId}`, timeoutMs: 2_000 });
      await daemon.bridge.wait({ caller: "codex:t1", timeoutMs: 2_000 });

      const childSession = daemon.sessions.get(child.sessionId)!;
      const childNativeDir = join(
        paths.harnessStateDir,
        "dsh",
        "sessions",
        "--bucket--",
        childSession.nativeSessionId!,
      );
      expect(existsSync(childNativeDir)).toBe(true);

      const gcRes = daemon.bridge.gc({ caller: "user" });
      expect(gcRes.removed).toContain(child.taskId);
      expect(existsSync(childNativeDir)).toBe(false);
    } finally {
      await daemon.stop();
    }
  });
});

describe("Directory-aware native cleanup and lossless whitelisted DSH migration", () => {
  it("removes isolated session directories and prunes projcache without deleting user-owned sessions", () => {
    const root = makeTempDir("plexus-cleanup-dir-");
    const stateDir = join(root, "harness-state");
    const home = join(root, "home");

    const ownedId = "11111111-1111-1111-1111-111111111111";
    const userId = "22222222-2222-2222-2222-222222222222";
    const ownedDir = join(stateDir, "dsh", "sessions", "--ws--", ownedId);
    const userDir = join(stateDir, "dsh", "sessions", "--ws--", userId);
    mkdirSync(ownedDir, { recursive: true });
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(ownedDir, "session.v4.jsonl.zstd"), "a", "utf8");
    writeFileSync(join(userDir, "session.v4.jsonl.zstd"), "b", "utf8");

    mkdirSync(join(stateDir, "dsh", "storages", "session_projcache", "sessions"), {
      recursive: true,
    });
    const ownedPerSessCache = join(
      stateDir,
      "dsh",
      "storages",
      "session_projcache",
      "sessions",
      `${ownedId}.json`,
    );
    const userPerSessCache = join(
      stateDir,
      "dsh",
      "storages",
      "session_projcache",
      "sessions",
      `${userId}.json`,
    );
    writeFileSync(ownedPerSessCache, '{"title":"owned"}', "utf8");
    writeFileSync(userPerSessCache, '{"title":"user"}', "utf8");

    const cachePath = join(stateDir, "dsh", "storages", "session_projcache.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        unit: { name: "session_projcache", version: 3 },
        global: null,
        tables: {
          sessions: {
            [`session-${ownedId}`]: { rows: {} },
            [`session-${userId}`]: { rows: {} },
          },
        },
      }),
      "utf8",
    );

    // Non-owned session must never be removed.
    expect(
      cleanupPlexusOwnedNativeSessionArtifacts({
        harnessId: "dsh",
        nativeSessionId: userId,
        plexusOwnedNativeSession: false,
        harnessStateDir: stateDir,
        userHomeDir: home,
      }),
    ).toEqual([]);
    expect(existsSync(userDir)).toBe(true);
    expect(existsSync(userPerSessCache)).toBe(true);

    // Owned directory and projcache artifacts are cleanly removed.
    const removed = cleanupPlexusOwnedNativeSessionArtifacts({
      harnessId: "dsh",
      nativeSessionId: ownedId,
      plexusOwnedNativeSession: true,
      harnessStateDir: stateDir,
      userHomeDir: home,
    });
    expect(removed).toContain(ownedDir);
    expect(existsSync(ownedDir)).toBe(false);
    expect(existsSync(userDir)).toBe(true);
    expect(existsSync(ownedPerSessCache)).toBe(false);
    expect(existsSync(userPerSessCache)).toBe(true);
    const updatedCache = JSON.parse(readFileSync(cachePath, "utf8")) as {
      tables: { sessions: Record<string, unknown> };
    };
    expect(updatedCache.tables.sessions[`session-${ownedId}`]).toBeUndefined();
    expect(updatedCache.tables.sessions[`session-${userId}`]).toBeDefined();
  });

  it("migrates ONLY whitelisted Plexus DSH sessions while strictly preserving workspace.json and non-Plexus dirs", () => {
    const root = makeTempDir("plexus-migrate-dsh-");
    const home = join(root, "home");
    const stateDir = join(root, "harness-state");

    const plexusId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const protectedId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const unrelatedId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const bucket = "--C-Demo-Project--";

    mkdirSync(join(home, ".dsh", "storages", "session_projcache", "sessions"), {
      recursive: true,
    });
    for (const id of [plexusId, protectedId, unrelatedId]) {
      const dir = join(home, ".dsh", "sessions", bucket, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "session.v4.jsonl.zstd"), `data:${id}`, "utf8");
      writeFileSync(
        join(home, ".dsh", "storages", "session_projcache", "sessions", `${id}.json`),
        JSON.stringify({ id }),
        "utf8",
      );
    }

    const workspaceJson = JSON.stringify(
      { workspaces: [{ id: "w1", sessions: [protectedId] }] },
      null,
      2,
    );
    const workspacePath = join(home, ".dsh", "storages", "workspace.json");
    writeFileSync(workspacePath, workspaceJson, "utf8");

    const legacyCachePath = join(home, ".dsh", "storages", "session_projcache.json");
    writeFileSync(
      legacyCachePath,
      JSON.stringify({
        unit: { name: "session_projcache", version: 3 },
        global: null,
        tables: {
          sessions: {
            [`session-${plexusId}`]: { bucket },
            [`session-${protectedId}`]: { bucket },
            [`session-${unrelatedId}`]: { bucket },
          },
        },
      }),
      "utf8",
    );

    // Dry-run must not modify disk.
    const dry = migrateLegacyDshSessions({
      plexusOwnedSessionIds: [plexusId, protectedId],
      harnessStateDir: stateDir,
      userHomeDir: home,
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.migrated.map((m) => m.sessionId)).toEqual([plexusId]);
    expect(dry.skippedProtected).toEqual([protectedId]);
    expect(dry.unattachedNonPlexusCount).toBe(1);
    expect(dry.projCacheMigratedCount).toBe(2);
    expect(existsSync(join(home, ".dsh", "sessions", bucket, plexusId))).toBe(true);
    expect(existsSync(join(stateDir, "dsh", "sessions", bucket, plexusId))).toBe(false);

    // Real migration moves ONLY plexusId, preserves protectedId & unrelatedId & workspace.json.
    const real = migrateLegacyDshSessions({
      plexusOwnedSessionIds: [plexusId, protectedId],
      harnessStateDir: stateDir,
      userHomeDir: home,
    });
    expect(real.migrated.map((m) => m.sessionId)).toEqual([plexusId]);
    expect(real.skippedProtected).toEqual([protectedId]);
    expect(real.unattachedNonPlexusCount).toBe(1);
    expect(real.projCacheMigratedCount).toBe(2);

    expect(existsSync(join(home, ".dsh", "sessions", bucket, plexusId))).toBe(false);
    expect(
      readFileSync(
        join(stateDir, "dsh", "sessions", bucket, plexusId, "session.v4.jsonl.zstd"),
        "utf8",
      ),
    ).toBe(`data:${plexusId}`);
    expect(
      existsSync(join(home, ".dsh", "storages", "session_projcache", "sessions", `${plexusId}.json`)),
    ).toBe(false);
    expect(
      existsSync(
        join(stateDir, "dsh", "storages", "session_projcache", "sessions", `${plexusId}.json`),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(home, ".dsh", "storages", "session_projcache", "sessions", `${protectedId}.json`),
      ),
    ).toBe(true);
    expect(existsSync(join(home, ".dsh", "sessions", bucket, protectedId))).toBe(true);
    expect(existsSync(join(home, ".dsh", "sessions", bucket, unrelatedId))).toBe(true);
    expect(readFileSync(workspacePath, "utf8")).toBe(workspaceJson);

    const legacyCacheAfter = JSON.parse(readFileSync(legacyCachePath, "utf8")) as {
      tables: { sessions: Record<string, unknown> };
    };
    expect(legacyCacheAfter.tables.sessions[`session-${plexusId}`]).toBeUndefined();
    expect(legacyCacheAfter.tables.sessions[`session-${protectedId}`]).toBeDefined();
    expect(legacyCacheAfter.tables.sessions[`session-${unrelatedId}`]).toBeDefined();

    const isolatedCacheAfter = JSON.parse(
      readFileSync(join(stateDir, "dsh", "storages", "session_projcache.json"), "utf8"),
    ) as { tables: { sessions: Record<string, unknown> } };
    expect(isolatedCacheAfter.tables.sessions[`session-${plexusId}`]).toBeDefined();
    expect(isolatedCacheAfter.tables.sessions[`session-${protectedId}`]).toBeUndefined();
  });
});
