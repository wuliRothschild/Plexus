import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  HarnessId,
  ModelTarget,
  ProviderProfile,
  RuntimeModelCatalogResponse,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
  TurnOutcome,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import {
  buildNativeSessionOpenPlan,
  executeNativeSessionOpenPlan,
  PlexusDaemon,
  resolveExecutableOnPath,
  type NativeSpawnFn,
} from "../src/daemon/index.js";
import {
  projectColdRunState,
  SavedWorkflowHub,
  seedLiveProjectionFromJournal,
  WorkflowRunService,
} from "../src/modes/workflow/index.js";
import { ModelSwitchValidationError } from "../src/runtime/model-switch-service.js";
import {
  extractAcpSessionModels,
  parseCliTabModelsOutput,
  readDshConfigModels,
  readKimiConfigModels,
  readZCodeConfigModels,
} from "../src/runtime/model-catalog.js";
import { TurnRollbackManager } from "../src/workspace/turn-rollback.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createTempDir(prefix = "plexus-v011-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function createScriptedAdapter(opts: {
  harnessId: HarnessId;
  tier: "L1" | "L2";
  ownedPrefixes: string[];
  onTurn?: (
    input: SendTurnInput,
    session: SessionRecord,
    emit: Parameters<HarnessAdapter["runtime"]["sendTurn"]>[1],
  ) => Promise<TurnOutcome>;
}): HarnessAdapter {
  const sessions = new Map<string, SessionRecord>();
  const caps: AdapterCapabilities = {
    harnessId: opts.harnessId,
    displayName: `Mock ${opts.harnessId}`,
    tiers: [opts.tier],
    nativeRuntimeAvailable: true,
    nativeUiPushAvailable: false,
    supportsNativeDeepLink: false,
    ownedModelPrefixes: opts.ownedPrefixes,
  };
  return {
    capabilities: async () => caps,
    runtime: {
      harnessId: opts.harnessId,
      tier: opts.tier,
      isAvailable: async () => true,
      ownsModel: (target: ModelTarget) =>
        target.harnessId === opts.harnessId &&
        opts.ownedPrefixes.some(
          (p) => target.providerId === p || target.modelId.startsWith(p),
        ),
      spawnSession: async (input: SpawnSessionInput): Promise<SessionRecord> => {
        const now = Date.now();
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: opts.tier,
          modelTarget: input.modelTarget,
          nativeSessionId: `natv_${opts.harnessId}_${Math.random().toString(36).slice(2, 12)}`,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(rec.sessionId, rec);
        return rec;
      },
      resumeSession: async (input) => {
        const now = Date.now();
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: opts.tier,
          modelTarget: input.modelTarget,
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(rec.sessionId, rec);
        return rec;
      },
      sendTurn: async (input, onEvent) => {
        const sess = sessions.get(input.sessionId);
        if (!sess) {
          return { status: "failed", error: `Missing session ${input.sessionId}` };
        }
        if (opts.onTurn) {
          return await opts.onTurn(input, sess, onEvent);
        }
        onEvent?.({
          kind: "reasoning",
          data: { delta: "checking project layout" },
        });
        onEvent?.({
          kind: "tool_start",
          data: {
            toolCallId: "tc-1",
            toolName: "ReadFile",
            arguments: { path: "README.md" },
            target: "README.md",
          },
        });
        onEvent?.({
          kind: "tool_end",
          data: {
            toolCallId: "tc-1",
            toolName: "ReadFile",
            output: "ok-read",
            durationMs: 12,
          },
        });
        onEvent?.({
          kind: "token",
          data: { delta: `Reply for: ${input.prompt.slice(0, 64)}` },
        });
        onEvent?.({
          kind: "usage",
          data: { usage: { inputTokens: 15, outputTokens: 25, totalTokens: 40 } },
        });
        return {
          status: "completed",
          text: `Reply for: ${input.prompt.slice(0, 64)}`,
          usage: { inputTokens: 15, outputTokens: 25, totalTokens: 40 },
        };
      },
      cancelSession: async (sessionId) => {
        const s = sessions.get(sessionId);
        if (s) sessions.set(sessionId, { ...s, status: "cancelled" });
      },
      terminateSession: async (sessionId) => {
        sessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId) => sessions.get(sessionId),
    },
  };
}

describe("v0.1.1 architecture, artifacts, transcripts, rollback & model switch", () => {
  it("cold-seeds declared artifacts, unattached reports, and first-class world-run nodes across daemon restart", async () => {
    const home = createTempDir("plexus-v011-cold-home-");
    const repo = createTempDir("plexus-v011-cold-repo-");
    writeFileSync(join(repo, "hello.txt"), "world\n", "utf8");

    const paths = resolvePlexusPaths({ plexusHome: home, cwd: repo });
    const daemon1 = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon1.stop());
    daemon1.registerAdapter(createScriptedAdapter({ harnessId: "dsh", tier: "L1", ownedPrefixes: ["deepseek"] }), "dsh");
    const wf1 = new WorkflowRunService(daemon1);
    wf1.registerRoutes(daemon1);
    await daemon1.start();

    const runId = "dwfrun_v011_cold_parity";
    daemon1.journal.createRun({
      runId,
      name: "Cold Parity Workflow",
      scriptText: 'return { ok: true };',
      scriptHash: "hash-cold",
      cwd: repo,
      caps: { maxConcurrency: 4 },
      spentTokens: 0,
      status: "stopped",
      stopReason: "user",
    });

    daemon1.journal.appendEvent(runId, { type: "run-started", runId, caps: { maxConcurrency: 4 } });
    daemon1.journal.appendEvent(runId, { type: "run-launched", inputId: "inp-cold", subagentModel: "dsh:deepseek/deepseek-chat" });
    daemon1.journal.appendEvent(runId, {
      type: "node-queued",
      instance: { siteId: "run_cmd", ordinal: 1 },
      kind: "world-run",
      phaseName: "Build",
      instructionsHead: "echo hi",
    });
    daemon1.journal.appendEvent(runId, {
      type: "node-settled",
      instance: { siteId: "run_cmd", ordinal: 1 },
      outcome: "ok",
    });
    daemon1.journal.appendEvent(runId, {
      type: "artifact-published",
      instance: { siteId: "art_metrics", ordinal: 1 },
      artifact: {
        id: "bench_metrics",
        kind: "metrics",
        op: "metrics",
        version: 1,
        title: "Benchmark Metrics",
        publishedAt: Date.now(),
        spec: { metrics: [{ key: "accuracy", label: "Accuracy" }] },
      } as never,
    });
    daemon1.journal.appendEvent(runId, {
      type: "report",
      instance: { siteId: "rep_metric", ordinal: 1 },
      item: { accuracy: "99.4%" },
      artifactId: "bench_metrics",
    });
    daemon1.journal.appendEvent(runId, {
      type: "report",
      instance: { siteId: "actor_rep", ordinal: 1 },
      item: "Unattached actor verification report markdown",
    });

    const cold1 = projectColdRunState(runId, daemon1.journal);
    expect(cold1).toBeDefined();
    expect(cold1?.artifacts?.map((a) => a.id)).toEqual(["bench_metrics"]);
    expect(cold1?.reports?.some((r) => r.preview.includes("Unattached actor verification report"))).toBe(true);
    expect(cold1?.nodes[0]?.kind).toBe("world-run");

    await daemon1.stop();

    // Restart daemon cleanly on same DB
    const daemon2 = new PlexusDaemon({ paths, port: 0, enableLock: false });
    const wf2 = new WorkflowRunService(daemon2);
    wf2.registerRoutes(daemon2);
    const conn2 = await daemon2.start();
    cleanups.push(() => daemon2.stop());

    const seeded = seedLiveProjectionFromJournal({ revision: 0, runs: [] }, runId, daemon2.journal);
    expect(seeded.runs).toHaveLength(1);
    expect(seeded.runs[0]?.artifacts?.[0]?.id).toBe("bench_metrics");
    expect(seeded.runs[0]?.reports?.some((r) => r.preview.includes("Unattached actor verification report"))).toBe(true);

    const batchRes = await fetch(`${conn2.url}/api/workflows?includeDetails=1&limit=10`, {
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as {
      runs: Array<{ runId: string }>;
      summaries: Array<{ runId: string; title?: string }>;
      detailsByRunId: Record<string, { projection?: { artifacts?: unknown[]; reports?: unknown[]; nodes: Array<{ kind?: string }> } }>;
    };
    expect(batchJson.runs.some((r) => r.runId === runId)).toBe(true);
    expect(batchJson.detailsByRunId[runId]?.projection?.artifacts).toHaveLength(1);
    expect((batchJson.detailsByRunId[runId]?.projection?.reports?.length ?? 0)).toBeGreaterThanOrEqual(1);
    expect(batchJson.detailsByRunId[runId]?.projection?.nodes[0]?.kind).toBe("world-run");

    const artRes = await fetch(`${conn2.url}/api/workflows/${runId}/artifacts/bench_metrics`, {
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(artRes.status).toBe(200);
    const artDetail = (await artRes.json()) as { artifact: { id: string; kind: string }; items?: Array<{ item?: { accuracy?: string } }> };
    expect(artDetail.artifact.id).toBe("bench_metrics");
    expect(artDetail.artifact.kind).toBe("metrics");
    expect(artDetail.items?.[0]?.item?.accuracy).toBe("99.4%");

    const repRes = await fetch(`${conn2.url}/api/workflows/${runId}/artifacts/__reports__`, {
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(repRes.status).toBe(200);
    const repDetail = (await repRes.json()) as { artifact: { id: string; kind: string }; reports?: Array<{ text: string }> };
    expect(repDetail.artifact.id).toBe("__reports__");
    expect(repDetail.reports?.[0]?.text).toContain("Unattached actor verification report");
  });

  it("supports workflow metadata update, reordering, writable hub templates, and save-template HTTP routes", async () => {
    const home = createTempDir("plexus-v011-hub-home-");
    const repo = createTempDir("plexus-v011-hub-repo-");
    const paths = resolvePlexusPaths({ plexusHome: home, cwd: repo });

    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon.stop());
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();

    const hub = new SavedWorkflowHub(paths);
    const validScript = `const x = 1 + 1;\nreturn { count: x };`;

    expect(() =>
      hub.save({ name: "broken", scriptText: "export default async function (", scope: "project", cwd: repo }),
    ).toThrow();

    const saved = hub.save({
      name: "audit-repo",
      scriptText: validScript,
      scope: "project",
      cwd: repo,
      description: "Audit files",
      defaultConcurrency: 6,
    });
    expect(existsSync(saved.filePath)).toBe(true);
    expect(() =>
      hub.save({ name: "audit-repo", scriptText: validScript, scope: "project", cwd: repo }),
    ).toThrow(/already exists/i);

    const postHub = await fetch(`${conn.url}/api/workflows/hub`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "global-tpl",
        scriptText: validScript,
        scope: "global",
        description: "Global template",
      }),
    });
    expect(postHub.status).toBe(201);

    // Create two runs and test metadata + reorder + save-template
    for (const id of ["dwfrun_a", "dwfrun_b"]) {
      daemon.journal.createRun({
        runId: id,
        name: `Run ${id}`,
        scriptText: validScript,
        scriptHash: `h_${id}`,
        cwd: repo,
        caps: { maxConcurrency: 4 },
        spentTokens: 0,
        status: "completed",
      });
    }

    const patchMeta = await fetch(`${conn.url}/api/workflows/dwfrun_a/metadata`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ groupName: "Clinical Studies", sortOrder: 1, title: "Renamed Alpha" }),
    });
    expect(patchMeta.status).toBe(200);
    expect(daemon.journal.getRunMetadata("dwfrun_a")?.groupName).toBe("Clinical Studies");

    const reorder = await fetch(`${conn.url}/api/workflows/reorder`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["dwfrun_b", "dwfrun_a"] }),
    });
    expect(reorder.status).toBe(200);
    expect(daemon.journal.getRunMetadata("dwfrun_b")?.sortOrder).toBe(1);
    expect(daemon.journal.getRunMetadata("dwfrun_a")?.sortOrder).toBe(2);

    const saveFromRun = await fetch(`${conn.url}/api/workflows/dwfrun_a/save-template`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "from-alpha", scope: "project", cwd: repo }),
    });
    expect(saveFromRun.status).toBe(201);

    const delTpl = await fetch(
      `${conn.url}/api/workflows/hub/project/${encodeURIComponent("from-alpha")}?cwd=${encodeURIComponent(repo)}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${conn.token}` } },
    );
    expect(delTpl.status).toBe(200);
    expect(hub.get("from-alpha", repo)).toBeUndefined();
  });

  it("rolls back modified & new files cleanly in both Git repos and non-Git shared dirs without touching sibling edits", async () => {
    const home = createTempDir("plexus-v011-rb-home-");
    const nonGit = createTempDir("plexus-v011-rb-plain-");
    const gitRepo = createTempDir("plexus-v011-rb-git-");

    // Non-Git concurrent workspace isolation check
    const mgr = new TurnRollbackManager(home);
    writeFileSync(join(nonGit, "shared.txt"), "original-content\n", "utf8");
    writeFileSync(join(nonGit, "sibling.txt"), "sibling-initial\n", "utf8");

    await mgr.beginTurn({ sessionId: "sess-a", cwd: nonGit, workspaceMode: "inherit", turnIndex: 1 });
    await mgr.beginTurn({ sessionId: "sess-b", cwd: nonGit, workspaceMode: "inherit", turnIndex: 1 });

    mgr.recordBeforeWrite("sess-a", join(nonGit, "shared.txt"));
    mgr.recordBeforeWrite("sess-a", join(nonGit, "created-by-a.txt"));
    writeFileSync(join(nonGit, "shared.txt"), "corrupted-halfway\n", "utf8");
    writeFileSync(join(nonGit, "created-by-a.txt"), "temp-garbage\n", "utf8");

    mgr.recordBeforeWrite("sess-b", join(nonGit, "sibling.txt"));
    writeFileSync(join(nonGit, "sibling.txt"), "sibling-completed-work\n", "utf8");

    const resA = await mgr.rollbackTurn("sess-a");
    expect(resA.restoredFiles).toContain(join(nonGit, "shared.txt"));
    expect(resA.deletedFiles).toContain(join(nonGit, "created-by-a.txt"));
    expect(readFileSync(join(nonGit, "shared.txt"), "utf8")).toBe("original-content\n");
    expect(existsSync(join(nonGit, "created-by-a.txt"))).toBe(false);
    expect(readFileSync(join(nonGit, "sibling.txt"), "utf8")).toBe("sibling-completed-work\n");

    // Git repository rollback check
    execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@plexus.local"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Plexus Test"], { cwd: gitRepo, stdio: "ignore" });
    writeFileSync(join(gitRepo, "tracked.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "tracked.ts"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });

    await mgr.beginTurn({ sessionId: "sess-git", cwd: gitRepo, workspaceMode: "inherit", turnIndex: 1 });
    mgr.recordBeforeWrite("sess-git", join(gitRepo, "tracked.ts"));
    mgr.recordBeforeWrite("sess-git", join(gitRepo, "untracked-garbage.ts"));
    writeFileSync(join(gitRepo, "tracked.ts"), "export const v = 999;\n", "utf8");
    writeFileSync(join(gitRepo, "untracked-garbage.ts"), "broken\n", "utf8");

    await mgr.rollbackTurn("sess-git");
    expect(readFileSync(join(gitRepo, "tracked.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(existsSync(join(gitRepo, "untracked-garbage.ts"))).toBe(false);
  });

  it("handles interactive session turns, legacy transcript synthesis, skills catalog, and 4-layer zero-garbage model switching", async () => {
    const fakeHome = createTempDir("plexus-v011-switch-home-");
    const repo = createTempDir("plexus-v011-switch-repo-");
    mkdirSync(join(repo, ".agents", "skills", "clean-review"), { recursive: true });
    writeFileSync(
      join(repo, ".agents", "skills", "clean-review", "SKILL.md"),
      "---\ndescription: Perform strict code review\n---\nAlways check edge cases.\n",
      "utf8",
    );

    const ownedSessionsDir = join(fakeHome, ".dsh", "sessions");
    mkdirSync(ownedSessionsDir, { recursive: true });
    const ownedNativeFile = join(ownedSessionsDir, "natv_owned_abc123.jsonl");
    const externalNativeFile = join(ownedSessionsDir, "natv_user_keep_xyz789.jsonl");
    writeFileSync(ownedNativeFile, '{"temp":true}\n', "utf8");
    writeFileSync(externalNativeFile, '{"user":true}\n', "utf8");

    const paths = resolvePlexusPaths({ plexusHome: join(fakeHome, ".plexus"), cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });

    const deepseekProvider: ProviderProfile = {
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    };
    const openaiProvider: ProviderProfile = {
      id: "openai",
      displayName: "OpenAI",
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-4.1",
      models: [{ id: "gpt-4.1", enabled: true, vision: true }],
      vision: true,
    };
    daemon.providers.upsert(deepseekProvider);
    daemon.providers.upsert(openaiProvider);

    daemon.registerAdapter(createScriptedAdapter({ harnessId: "dsh", tier: "L1", ownedPrefixes: ["deepseek"] }), "dsh");
    daemon.registerAdapter(createScriptedAdapter({ harnessId: "zcode", tier: "L1", ownedPrefixes: ["openai", "gpt-4.1"] }), "zcode");

    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();

    // Verify /api/skills discovery
    const skRes = await fetch(`${conn.url}/api/skills?cwd=${encodeURIComponent(repo)}`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(skRes.status).toBe(200);
    const skJson = (await skRes.json()) as { skills: Array<{ name: string }> };
    expect(skJson.skills.some((s) => s.name === "clean-review")).toBe(true);

    // Seed an interactive session owned by Plexus
    daemon.sessions.upsert(
      {
        sessionId: "sess-owned",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        nativeSessionId: "natv_owned_abc123",
        cwd: repo,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "interactive", scopeId: "session:sess-owned", metadata: { plexusOwnedNativeSession: true } },
    );

    const turnRes = await fetch(`${conn.url}/api/sessions/sess-owned/turn`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Inspect /clean-review README.md", skills: ["clean-review"] }),
    });
    expect(turnRes.status).toBe(200);
    const turnBody = (await turnRes.json()) as { ok: boolean; entries: Array<{ kind: string }> };
    expect(turnBody.ok).toBe(true);
    expect(turnBody.entries.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["user_message", "reasoning", "tool_call", "tool_result", "text", "usage", "turn_status"]),
    );

    // Validation-first before mutation: bogus target returns 400 and does NOT alter session
    await expect(
      daemon.modelSwitch.switchSessionModel({
        sessionId: "sess-owned",
        targetModel: "nonexistent/bogus-model",
        userHomeDir: fakeHome,
      }),
    ).rejects.toBeInstanceOf(ModelSwitchValidationError);
    expect(daemon.sessions.get("sess-owned")?.harnessId).toBe("dsh");
    expect(existsSync(ownedNativeFile)).toBe(true);

    // Switch owned session to zcode:openai/gpt-4.1 (deletes Plexus-owned native artifact cleanly)
    const switchResult = await daemon.modelSwitch.switchSessionModel({
      sessionId: "sess-owned",
      targetModel: "zcode:openai/gpt-4.1",
      userHomeDir: fakeHome,
    });
    expect(switchResult.canonicalModel).toBe("zcode:openai/gpt-4.1");
    expect(switchResult.removedNativeFiles).toContain(ownedNativeFile);
    expect(existsSync(ownedNativeFile)).toBe(false);
    expect(existsSync(externalNativeFile)).toBe(true);
    expect(daemon.sessions.get("sess-owned")?.nativeSessionId).toBeUndefined();
    expect(daemon.sessions.get("sess-owned")?.harnessId).toBe("zcode");

    // Non-Plexus-owned session must NEVER delete external native session file
    daemon.sessions.upsert(
      {
        sessionId: "sess-external",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        nativeSessionId: "natv_user_keep_xyz789",
        cwd: repo,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "interactive", scopeId: "session:sess-external", metadata: { plexusOwnedNativeSession: false } },
    );
    const extRes = await daemon.modelSwitch.switchSessionModel({
      sessionId: "sess-external",
      targetModel: "zcode:openai/gpt-4.1",
      userHomeDir: fakeHome,
    });
    expect(extRes.removedNativeFiles).toHaveLength(0);
    expect(existsSync(externalNativeFile)).toBe(true);

    // Verify legacy plexus_bus_events synthesis when plexus_session_events is empty
    daemon.bus.publish({
      scope: "session:sess-legacy",
      type: "session.token",
      senderId: "sess-legacy",
      payload: { text: "Hello from legacy bus" },
    });
    const legacyEntries = daemon.transcripts.list("sess-legacy");
    expect(legacyEntries).toHaveLength(1);
    expect(legacyEntries[0]?.kind).toBe("text");
    if (legacyEntries[0]?.kind === "text") {
      expect(legacyEntries[0].text).toBe("Hello from legacy bus");
    }
  });

  it("plans & safely executes protocol-first native session openers without PowerShell popups and serves POST /api/sessions/:id/open-native", async () => {
    const fakeBin = createTempDir("plexus-native-bin-");
    const repo = createTempDir("plexus-native-repo-");
    const dshShim = join(fakeBin, "dsh.ps1");
    writeFileSync(dshShim, "Write-Host 'dsh'", "utf8");

    // 1. Even if Windows PATHEXT omits .PS1, resolveExecutableOnPath finds dsh.ps1
    const winEnv: NodeJS.ProcessEnv = {
      PATH: fakeBin,
      PATHEXT: ".EXE;.COM;.CMD;.BAT",
    };
    expect(resolveExecutableOnPath("dsh", winEnv, "win32")?.toLowerCase()).toBe(dshShim.toLowerCase());

    // 2. dsh uses official OS-registered dsh://open deep link via GUI-subsystem rundll32 (zero PowerShell/wt!)
    const spawnedCalls: Array<{ cmd: string; args: string[]; windowsHide?: boolean }> = [];
    const mockSpawn: NativeSpawnFn = (cmd, args, opts) => {
      spawnedCalls.push({ cmd, args, windowsHide: opts.windowsHide });
      return { on: () => {}, unref: () => {} };
    };
    const dshSession: SessionRecord = {
      sessionId: "sess-dsh-1",
      harnessId: "dsh",
      runtimeTier: "L1",
      modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
      nativeSessionId: "dsh_conv_42",
      cwd: repo,
      workspaceMode: "inherit",
      status: "idle",
      createdAt: 1000,
      updatedAt: 1000,
    };
    const dshPlan = buildNativeSessionOpenPlan(dshSession);
    expect(dshPlan?.method).toBe("deep_link");
    expect(dshPlan?.uri).toBe("dsh://open");
    expect(dshPlan?.supportsExactSession).toBe(false);
    expect(dshPlan?.clipboardSessionId).toBe("dsh_conv_42");
    const dshRes = executeNativeSessionOpenPlan(dshSession, dshPlan, {
      env: winEnv,
      platform: "win32",
      spawnFn: mockSpawn,
      checkSchemeRegistered: () => true,
    });
    expect(dshRes.ok).toBe(true);
    expect(dshRes.uri).toBe("dsh://open");
    expect(spawnedCalls).toHaveLength(1);
    expect(spawnedCalls[0]!.cmd).toBe("rundll32.exe");
    expect(spawnedCalls[0]!.args).toEqual(["url.dll,FileProtocolHandler", "dsh://open"]);
    expect(spawnedCalls[0]!.windowsHide).toBe(true);

    // 2b. Unregistered protocol scheme reports honest error without spawning anything
    const missingSchemeRes = executeNativeSessionOpenPlan(dshSession, dshPlan, {
      platform: "win32",
      spawnFn: mockSpawn,
      checkSchemeRegistered: () => false,
    });
    expect(missingSchemeRes.ok).toBe(false);
    expect(missingSchemeRes.error).toMatch(/not registered/i);
    expect(spawnedCalls).toHaveLength(1);

    // 2c. Foreground Tauri client delegation (`skipLaunch: true`) returns URI without daemon double-launch
    const skipRes = executeNativeSessionOpenPlan(dshSession, dshPlan, {
      platform: "win32",
      spawnFn: mockSpawn,
      checkSchemeRegistered: () => true,
      skipLaunch: true,
    });
    expect(skipRes.ok).toBe(true);
    expect(skipRes.uri).toBe("dsh://open");
    expect(spawnedCalls).toHaveLength(1);

    // 3. Antigravity conversation:// extracts exact Sidecar conversation ID & pairs with antigravity:// deep link
    const agyPlan = buildNativeSessionOpenPlan({
      sessionId: "sess-agy-1",
      harnessId: "antigravity",
      nativeDeepLink: "conversation://conv-agy-77",
      cwd: repo,
    });
    expect(agyPlan?.method).toBe("deep_link");
    expect(agyPlan?.uri).toBe("antigravity://");
    expect(agyPlan?.sidecarConversationId).toBe("conv-agy-77");

    // 4. ZCode & Kimi Code use verified OS-registered workspace deep links
    const zcodePlan = buildNativeSessionOpenPlan({
      sessionId: "sess-zcode-1",
      harnessId: "zcode",
      nativeSessionId: "zc_9",
      cwd: repo,
    });
    expect(zcodePlan?.method).toBe("deep_link");
    expect(zcodePlan?.uri).toBe(`zcode://workspace/open?path=${encodeURIComponent(repo)}`);
    expect(zcodePlan?.clipboardSessionId).toBe("zc_9");

    const kimiPlan = buildNativeSessionOpenPlan({
      sessionId: "sess-kimi-1",
      harnessId: "kimi-code",
      nativeSessionId: "km_3",
      cwd: repo,
    });
    expect(kimiPlan?.method).toBe("deep_link");
    expect(kimiPlan?.uri).toBe(`kimi-code://open?root=${encodeURIComponent(repo)}`);
    expect(kimiPlan?.clipboardSessionId).toBe("km_3");

    // 5. Custom GUI harness uses direct CLI launch; headless acp-stdio returns null (zero fake terminal popup)
    const customPlan = buildNativeSessionOpenPlan(
      {
        sessionId: "sess-custom-1",
        harnessId: "custom-gui",
        nativeSessionId: "cust_9",
        cwd: repo,
      },
      { id: "custom-gui", command: "my-custom-agent", transport: "zcode-app-server" },
    );
    expect(customPlan?.method).toBe("cli");
    expect(customPlan?.command).toBe("my-custom-agent");
    expect(customPlan?.args).toEqual(["--resume", "cust_9"]);

    const headlessPlan = buildNativeSessionOpenPlan(
      {
        sessionId: "sess-headless-1",
        harnessId: "custom-acp",
        nativeSessionId: "acp_1",
        cwd: repo,
      },
      { id: "custom-acp", command: "my-acp-server", transport: "acp-stdio" },
    );
    expect(headlessPlan).toBeNull();

    // 6. Control-character injection rejected cleanly
    expect(() =>
      buildNativeSessionOpenPlan({
        sessionId: "sess-bad",
        harnessId: "dsh",
        nativeSessionId: "bad\r\nwhoami",
        cwd: repo,
      }),
    ).toThrow(/Invalid control character/);

    // 7. Live HTTP endpoint: 404 unknown session, 422 unopenable harness, 200 sidecar_bus when Antigravity SSE active
    const plexusHome = createTempDir("plexus-native-http-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome, cwd: repo }),
      port: 0,
      enableLock: false,
    });
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const notFound = await fetch(`${conn.url}/api/sessions/missing-id/open-native`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(notFound.status).toBe(404);

    daemon.sessions.upsert(
      {
        sessionId: "sess-missing-bin",
        harnessId: "missing-harness",
        runtimeTier: "L1",
        modelTarget: { harnessId: "missing-harness", providerId: "p", modelId: "m" },
        cwd: repo,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "interactive", scopeId: "session:sess-missing-bin" },
    );
    const unopenable = await fetch(`${conn.url}/api/sessions/sess-missing-bin/open-native`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(unopenable.status).toBe(422);

    // Connect SSE subscriber and verify Antigravity emits exact session.open_native on bus without spawning a terminal
    daemon.sessions.upsert(
      {
        sessionId: "sess-agy-live",
        harnessId: "antigravity",
        runtimeTier: "L2",
        modelTarget: { harnessId: "antigravity", providerId: "google", modelId: "gemini" },
        nativeSessionId: "conv-live-99",
        cwd: repo,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "interactive", scopeId: "session:sess-agy-live" },
    );
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(`${conn.url}/events?token=${encodeURIComponent(conn.token)}`, {
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const agyHttpRes = await fetch(`${conn.url}/api/sessions/sess-agy-live/open-native`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ clientCanOpenUri: true }),
    });
    const agyJson = (await agyHttpRes.json()) as {
      ok: boolean;
      method: string;
      target?: string;
      supportsExactSession?: boolean;
    };
    expect(agyHttpRes.status).toBe(200);
    expect(agyJson.ok).toBe(true);
    expect(agyJson.method).toBe("sidecar_bus");
    expect(agyJson.supportsExactSession).toBe(true);
    const openNativeEvents = daemon.bus.list({ afterSeq: 0 }).filter((e) => e.type === "session.open_native");
    expect(openNativeEvents).toHaveLength(1);
    expect(openNativeEvents[0]?.payload).toMatchObject({ nativeSessionId: "conv-live-99" });
  });

  it("broadcasts live session.updated bus events for running, idle, and cancelled transitions in PlexusWorkflowDriver", async () => {
    const plexusHome = createTempDir("plexus-driver-status-home-");
    const repo = createTempDir("plexus-driver-status-repo-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    });

    let holdResolve: (() => void) | undefined;
    let enteredBlockedTurn = false;
    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "dsh",
        tier: "L1",
        ownedPrefixes: ["deepseek"],
        onTurn: async (input) => {
          if (input.prompt.includes("BLOCK_UNTIL_ABORT")) {
            enteredBlockedTurn = true;
            await new Promise<void>((resolveWait) => {
              holdResolve = resolveWait;
              input.signal?.addEventListener("abort", () => resolveWait(), { once: true });
            });
            return { status: "cancelled", text: "" };
          }
          return { status: "completed", text: JSON.stringify({ ok: true }) };
        },
      }),
    );

    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(async () => {
      holdResolve?.();
      await daemon.stop();
    });

    const recordedStatuses: string[] = [];
    daemon.bus.subscribe((evt) => {
      if (evt.type === "session.updated") {
        const s = (evt.payload as { session?: SessionRecord }).session;
        if (s?.status) recordedStatuses.push(`${s.sessionId}:${s.status}`);
      }
    });

    const run1 = await wf.launch({
      cwd: repo,
      name: "Live Status Complete",
      confirmed: true,
      subagentModel: "deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("status-worker");
        return await a.ask("quick finish");
      `,
    });
    const settled1 = await run1.settled;
    expect(settled1.status).toBe("completed");
    expect(recordedStatuses.some((s) => s.endsWith(":running"))).toBe(true);
    expect(recordedStatuses.some((s) => s.endsWith(":idle"))).toBe(true);

    // Run 2: abort/stop mid-turn -> driver emits cancelled (never stuck on running or stale idle)
    const run2 = await wf.launch({
      cwd: repo,
      name: "Live Status Cancel",
      confirmed: true,
      subagentModel: "deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: `
        const b = agent("cancel-worker");
        return await b.ask("BLOCK_UNTIL_ABORT");
      `,
    });
    const waitRunningDeadline = Date.now() + 3000;
    while (
      Date.now() < waitRunningDeadline &&
      (!enteredBlockedTurn ||
        !daemon.sessions.list().some((s) => s.role === "cancel-worker" && s.status === "running"))
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const cancelSess = daemon.sessions.list().find((s) => s.role === "cancel-worker");
    expect(cancelSess?.status).toBe("running");

    const stopRes = await fetch(`${conn.url}/api/workflows/${run2.runId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(stopRes.status).toBe(200);
    await run2.settled;
    const afterCancel = daemon.sessions.get(cancelSess!.sessionId);
    expect(afterCancel?.status).toBe("cancelled");
    expect(recordedStatuses).toContain(`${cancelSess!.sessionId}:cancelled`);
  });

  it("preserves and continues workflow turn and toolCalls counters across pause and in-place resume", async () => {
    const plexusHome = createTempDir("plexus-resume-turn-home-");
    const repo = createTempDir("plexus-resume-turn-repo-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    });

    let attempt = 0;
    let firstTurnReady: (() => void) | undefined;
    const waitFirstTurnReady = new Promise<void>((r) => {
      firstTurnReady = r;
    });
    let releaseBlocked: (() => void) | undefined;

    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "dsh",
        tier: "L1",
        ownedPrefixes: ["deepseek"],
        onTurn: async (input, _sess, onEvent) => {
          attempt += 1;
          if (attempt === 1) {
            onEvent?.({ kind: "tool_start", data: { callId: "c1", toolName: "read", target: "a.ts" } });
            onEvent?.({ kind: "tool_start", data: { callId: "c2", toolName: "edit", target: "a.ts" } });
            onEvent?.({
              kind: "usage",
              data: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, modelRequestCount: 3 },
            });
            firstTurnReady?.();
            await new Promise<void>((r) => {
              releaseBlocked = r;
              input.signal?.addEventListener("abort", () => r(), { once: true });
            });
            return { status: "cancelled", text: "" };
          }
          onEvent?.({ kind: "tool_start", data: { callId: "c3", toolName: "pwsh", target: "test" } });
          onEvent?.({
            kind: "usage",
            data: { inputTokens: 500, outputTokens: 100, totalTokens: 600, modelRequestCount: 2 },
          });
          return {
            status: "completed",
            text: JSON.stringify({ done: true }),
            usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 },
            modelRequestCount: 2,
          };
        },
      }),
    );

    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(async () => {
      releaseBlocked?.();
      await daemon.stop();
    });

    const launched = await wf.launch({
      cwd: repo,
      name: "Resume Turn Continuity",
      confirmed: true,
      subagentModel: "deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: `
        const worker = agent("turn-worker");
        return await worker.ask("multi-turn task");
      `,
    });

    await waitFirstTurnReady;
    const stopRes = await fetch(`${conn.url}/api/workflows/${launched.runId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(stopRes.status).toBe(200);
    await launched.settled;

    const resumed = await wf.resume(launched.runId);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error(resumed.message);
    const finalSettled = await resumed.handle.settled;
    expect(finalSettled.status).toBe("completed");

    const progressTurns = daemon.journal
      .listEvents(launched.runId, { types: ["node-progress"], reportItems: { limit: 0 } })
      .map(({ event }) =>
        event.type === "node-progress"
          ? { turn: event.turn, toolCalls: event.toolCalls }
          : null,
      )
      .filter((x): x is { turn: number; toolCalls: number } => x !== null);

    // Must never reset back below prior peak (3): [3 -> 3 (restored) -> 5]
    expect(progressTurns[0]).toEqual({ turn: 3, toolCalls: 2 });
    expect(progressTurns.some((p) => p.turn < 3)).toBe(false);
    expect(progressTurns[progressTurns.length - 1]).toEqual({ turn: 5, toolCalls: 3 });
  });

  it("pauses cleanly as stopped(provider) on HTTP 451 censorship_blocked without poisoning dwf_node, and reopens legacy poisoned stopped(interrupted) nodes while keeping caught failures cached", async () => {
    const plexusHome = createTempDir("plexus-451-resume-home-");
    const repo = createTempDir("plexus-451-resume-repo-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "https://api.stepfun.com/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false }],
      vision: false,
    });

    const seenInstructions: string[] = [];
    let blockFirst = true;
    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "dsh",
        tier: "L1",
        ownedPrefixes: ["stepfun"],
        onTurn: async (input) => {
          seenInstructions.push(input.prompt);
          if (input.prompt.includes("trigger-451") && blockFirst) {
            blockFirst = false;
            return {
              status: "failed",
              text: "",
              error:
                'Internal error: turn failed: 451 {"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}',
            };
          }
          if (input.prompt.includes("caught-failure")) {
            return {
              status: "failed",
              text: "",
              error: "Deterministic domain validation mismatch",
            };
          }
          return { status: "completed", text: `ok:${input.prompt}` };
        },
      }),
    );

    const wf = new WorkflowRunService(daemon);
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Live HTTP 451 pauses cleanly as stopped(provider) and leaves dwf_node non-failed.
    const live451 = await wf.launch({
      cwd: repo,
      name: "Live 451 Pause",
      confirmed: true,
      subagentModel: "stepfun/step-5",
      enableCheckpoints: false,
      scriptText: `
        const checker = agent("checker");
        return await checker.ask("trigger-451");
      `,
    });
    const firstSettlement = await live451.settled;
    expect(firstSettlement.status).toBe("stopped");
    if (firstSettlement.status === "stopped") {
      expect(firstSettlement.reason).toBe("provider");
    }
    const nodesAfter451 = daemon.journal.listNodes(live451.runId, { kinds: "all", withResult: false });
    expect(nodesAfter451.some((n) => n.status === "failed")).toBe(false);

    const resumedLive = await wf.resume(live451.runId);
    expect(resumedLive.ok).toBe(true);
    if (!resumedLive.ok) throw new Error(resumedLive.message);
    const secondSettlement = await resumedLive.handle.settled;
    expect(secondSettlement.status).toBe("completed");

    // 2. Legacy stopped(interrupted) run with a poisoned failed 451 node + an intentionally caught non-provider failed node.
    seenInstructions.length = 0;
    const legacyRun = await wf.launch({
      cwd: repo,
      name: "Legacy Poisoned Stopped Run",
      confirmed: true,
      subagentModel: "stepfun/step-5",
      enableCheckpoints: false,
      scriptText: `
        const w = agent("worker");
        let caught = "none";
        try {
          await w.ask("caught-failure");
        } catch (e) {
          caught = "caught";
        }
        const ok = await w.ask("step-after");
        return { caught, ok };
      `,
    });
    const legacyInitial = await legacyRun.settled;
    expect(legacyInitial.status).toBe("completed");
    const caughtCallsBefore = seenInstructions.filter((p) => p.includes("caught-failure")).length;
    expect(caughtCallsBefore).toBe(1);

    // Simulate legacy pre-fix state in SQLite: ask#2 failed with 451 DriverError & run stopped(interrupted).
    const poisonMsg =
      'Internal error: turn failed: 451 {"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}';
    daemon.db.run(
      `UPDATE dwf_node SET status = 'failed', result_json = NULL, error_json = ? WHERE run_id = ? AND site_id = 'ask#2' AND ordinal = 1`,
      JSON.stringify({ code: "DriverError", message: poisonMsg }),
      legacyRun.runId,
    );
    daemon.journal.updateRunStatus(legacyRun.runId, "stopped", {
      stopReason: "interrupted",
      failure: {
        code: "Interrupted",
        message: `workflow-bootstrap.js:187\nError [WorkflowError]: ${poisonMsg}`,
      },
    });

    seenInstructions.length = 0;
    const resumedLegacy = await wf.resume(legacyRun.runId);
    expect(resumedLegacy.ok).toBe(true);
    if (!resumedLegacy.ok) throw new Error(resumedLegacy.message);
    const legacyAfter = await resumedLegacy.handle.settled;
    expect(legacyAfter.status).toBe("completed");
    if (legacyAfter.status === "completed") {
      expect(legacyAfter.artifact).toMatchObject({ caught: "caught" });
      expect((legacyAfter.artifact as { ok: string }).ok).toContain("step-after");
    }
    // Intentionally caught ask#1 MUST remain cached (not re-executed); poisoned ask#2 MUST re-execute.
    expect(seenInstructions.filter((p) => p.includes("caught-failure"))).toHaveLength(0);
    expect(seenInstructions.filter((p) => p.includes("step-after"))).toHaveLength(1);
  });

  it("publishes workflow.notification on recoverOrphansOnBoot and terminates in-flight spawnSession after driver.dispose()", async () => {
    const plexusHome = createTempDir("plexus-orphan-dispose-home-");
    const repo = createTempDir("plexus-orphan-dispose-repo-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    });

    let spawnEntered: (() => void) | undefined;
    const waitSpawnEntered = new Promise<void>((r) => {
      spawnEntered = r;
    });
    let releaseSpawn: (() => void) | undefined;
    const terminatedIds: string[] = [];

    const baseAdapter = createScriptedAdapter({
      harnessId: "dsh",
      tier: "L1",
      ownedPrefixes: ["deepseek"],
      onTurn: async () => ({ status: "completed", text: "ok" }),
    });
    const slowSpawnAdapter: HarnessAdapter = {
      ...baseAdapter,
      runtime: {
        ...baseAdapter.runtime,
        spawnSession: async (input: SpawnSessionInput) => {
          spawnEntered?.();
          await new Promise<void>((r) => {
            releaseSpawn = r;
          });
          return baseAdapter.runtime.spawnSession(input);
        },
        terminateSession: async (sessionId: string) => {
          terminatedIds.push(sessionId);
          await baseAdapter.runtime.terminateSession?.(sessionId);
        },
      },
    };
    daemon.registerAdapter(slowSpawnAdapter);

    const wf = new WorkflowRunService(daemon);
    const conn = await daemon.start();
    cleanups.push(async () => {
      releaseSpawn?.();
      await daemon.stop();
    });

    // 1. Orphan recovery publishes settled workflow.notification with parentSessionId & runName.
    const orphanId = "dwfrun_orphan_boot_test";
    daemon.journal.createRun({
      runId: orphanId,
      name: "OrphanBootRun",
      cwd: repo,
      parentSessionId: "conv-main-orphan",
      scriptText: 'return "ok";',
      scriptHash: "deadbeef",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });

    const notifications: Array<Record<string, unknown>> = [];
    const unsub = daemon.bus.subscribe((env) => {
      if (env.type === "workflow.notification") {
        notifications.push(env.payload);
      }
    });
    cleanups.push(unsub);

    const recovered = wf.recoverOrphansOnBoot();
    expect(recovered).toContain(orphanId);
    expect(notifications).toContainEqual(
      expect.objectContaining({
        kind: "settled",
        runId: orphanId,
        runName: "OrphanBootRun",
        parentSessionId: "conv-main-orphan",
        status: "stopped",
        reason: "interrupted",
      }),
    );

    // 2. Stopping a run while spawnSession is still mid-handshake must immediately terminate the spawned session on resolution.
    wf.registerRoutes(daemon);
    const slowRun = await wf.launch({
      cwd: repo,
      name: "Slow Spawn Abort",
      confirmed: true,
      subagentModel: "deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: `
        const w = agent("slow-worker");
        return await w.ask("never-starts");
      `,
    });
    await waitSpawnEntered;

    const stopRes = await fetch(`${conn.url}/api/workflows/${slowRun.runId}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(stopRes.status).toBe(200);
    await slowRun.settled;

    // Now let the orphaned handshake finish AFTER driver.dispose() already ran.
    releaseSpawn?.();
    const expectedSessionId = `wf_${slowRun.runId}_actor_1_1`;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !terminatedIds.includes(expectedSessionId)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(terminatedIds).toContain(expectedSessionId);
    expect(daemon.sessions.get(expectedSessionId)).toBeUndefined();
  });

  it("isolates per-actor 451 pauses from healthy siblings, drains to stopped(provider), and recovers parked actor via mid-run switchActorModel", async () => {
    const plexusHome = createTempDir("plexus-per-actor-pause-home-");
    const repo = createTempDir("plexus-per-actor-pause-repo-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "https://api.stepfun.com/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false }],
      vision: false,
    });
    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    });

    const cancelledSessions: string[] = [];
    let bMode: "timed" | "gated" = "timed";
    let bStarted = false;
    let bCompleted = false;
    let bCancelled = false;
    let releaseBGate: (() => void) | undefined;
    const postSwitchPromptsA: string[] = [];

    const baseAdapter = createScriptedAdapter({
      harnessId: "dsh",
      tier: "L1",
      ownedPrefixes: ["stepfun", "deepseek"],
      onTurn: async (input, sess) => {
        if (input.prompt.includes("trigger-451-a")) {
          if (sess.modelTarget.providerId === "stepfun") {
            return {
              status: "failed",
              text: "",
              error:
                'Internal error: turn failed: 451 {"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}',
            };
          }
          postSwitchPromptsA.push(input.prompt);
          return { status: "completed", text: "a-recovered-with-deepseek" };
        }
        if (input.prompt.includes("healthy-b")) {
          bStarted = true;
          let aborted = false;
          await new Promise<void>((resolveWait) => {
            const onAbort = () => {
              aborted = true;
              bCancelled = true;
              resolveWait();
            };
            input.signal?.addEventListener("abort", onAbort, { once: true });
            if (bMode === "timed") {
              setTimeout(() => {
                input.signal?.removeEventListener("abort", onAbort);
                resolveWait();
              }, 160);
            } else {
              releaseBGate = () => {
                input.signal?.removeEventListener("abort", onAbort);
                resolveWait();
              };
            }
          });
          if (aborted) return { status: "cancelled", text: "" };
          bCompleted = true;
          return { status: "completed", text: "b-finished-cleanly" };
        }
        return { status: "completed", text: "ok" };
      },
    });
    const trackedAdapter: HarnessAdapter = {
      ...baseAdapter,
      runtime: {
        ...baseAdapter.runtime,
        cancelSession: async (sessionId: string) => {
          cancelledSessions.push(sessionId);
          await baseAdapter.runtime.cancelSession(sessionId);
        },
      },
    };
    daemon.registerAdapter(trackedAdapter, "dsh");

    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    await daemon.start();
    cleanups.push(async () => {
      releaseBGate?.();
      await daemon.stop();
    });

    // Sub-case 1: Actor A hits 451 -> parked cleanly with pending escalation while sibling B keeps running -> drains to stopped(provider) once B completes.
    const drainRun = await wf.launch({
      cwd: repo,
      name: "Per-Actor Drain Run",
      confirmed: true,
      subagentModel: "deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: `
        const blocked = agent("blocked-worker", { model: "stepfun/step-5" });
        const healthy = agent("healthy-worker", { model: "deepseek/deepseek-chat" });
        const [a, b] = await Promise.all([
          blocked.ask("trigger-451-a"),
          healthy.ask("healthy-b"),
        ]);
        return { a, b };
      `,
    });

    const parkDeadline = Date.now() + 4000;
    while (
      Date.now() < parkDeadline &&
      (!bStarted ||
        daemon.broker.listEscalations({ scope: `run:${drainRun.runId}`, status: "pending" })
          .length === 0)
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const midPendingEsc = daemon.broker.listEscalations({
      scope: `run:${drainRun.runId}`,
      status: "pending",
    });
    expect(midPendingEsc).toHaveLength(1);
    expect(bCancelled).toBe(false);
    const healthySessWhileParked = daemon.sessions
      .list()
      .find((s) => s.parentSessionId === drainRun.runId && s.role === "healthy-worker");
    expect(healthySessWhileParked?.status).toBe("running");

    const drainSettled = await drainRun.settled;
    expect(drainSettled.status).toBe("stopped");
    if (drainSettled.status === "stopped") {
      expect(drainSettled.reason).toBe("provider");
    }
    expect(bCompleted).toBe(true);
    expect(bCancelled).toBe(false);
    expect(cancelledSessions).not.toContain(healthySessWhileParked!.sessionId);
    expect(
      daemon.broker.listEscalations({ scope: `run:${drainRun.runId}`, status: "pending" }),
    ).toHaveLength(0);
    const drainNodes = daemon.journal.listNodes(drainRun.runId, { kinds: "all", withResult: false });
    expect(drainNodes.some((n) => n.status === "failed")).toBe(false);
    const blockedSess = daemon.sessions
      .list()
      .find((s) => s.parentSessionId === drainRun.runId && s.role === "blocked-worker");
    expect(
      daemon.transcripts
        .list(blockedSess!.sessionId)
        .some((e) => e.kind === "system_notice" && e.code === "actor_paused_provider"),
    ).toBe(true);

    // Sub-case 2: Switch parked actor A's model mid-run while sibling B stays active -> clean base prompt recovery & whole run completes.
    bMode = "gated";
    bStarted = false;
    bCompleted = false;
    bCancelled = false;
    postSwitchPromptsA.length = 0;

    const switchRun = await wf.launch({
      cwd: repo,
      name: "Mid-Run Parked Model Switch",
      confirmed: true,
      subagentModel: "deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: `
        const blocked = agent("blocked-worker", { model: "stepfun/step-5" });
        const healthy = agent("healthy-worker", { model: "deepseek/deepseek-chat" });
        const [a, b] = await Promise.all([
          blocked.ask("trigger-451-a"),
          healthy.ask("healthy-b"),
        ]);
        return { a, b };
      `,
    });

    const gateDeadline = Date.now() + 4000;
    while (
      Date.now() < gateDeadline &&
      (!bStarted ||
        !releaseBGate ||
        daemon.broker.listEscalations({ scope: `run:${switchRun.runId}`, status: "pending" })
          .length === 0)
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const aActor = daemon.journal
      .listActors(switchRun.runId, { withPersona: false })
      .find((a) => a.name === "blocked-worker" || a.resolvedModel?.includes("step-5"));
    expect(aActor).toBeDefined();

    await wf.switchActorModel(
      switchRun.runId,
      aActor!.siteId,
      aActor!.ordinal,
      "dsh:deepseek/deepseek-chat",
    );

    const recoveredDeadline = Date.now() + 4000;
    while (Date.now() < recoveredDeadline && postSwitchPromptsA.length === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(postSwitchPromptsA).toHaveLength(1);
    expect(postSwitchPromptsA[0]).toBe("trigger-451-a");
    expect(postSwitchPromptsA[0]).not.toContain("[Retry]");
    expect(postSwitchPromptsA[0]).not.toContain("[Workflow Resumed");
    expect(bCancelled).toBe(false);

    releaseBGate?.();
    const switchSettled = await switchRun.settled;
    expect(switchSettled.status).toBe("completed");
    if (switchSettled.status === "completed") {
      expect(switchSettled.artifact).toEqual({
        a: "a-recovered-with-deepseek",
        b: "b-finished-cleanly",
      });
    }
    expect(bCompleted).toBe(true);
    expect(bCancelled).toBe(false);
  });

  it("retries zero-output turns idempotently without stacking prompts and prefers RuntimeDriver.retryLastTurn when available", async () => {
    const plexusHome = createTempDir("plexus-idempotent-retry-home-");
    const repo = createTempDir("plexus-idempotent-retry-repo-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "https://api.stepfun.com/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false }],
      vision: false,
    });
    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    });

    const wfPrompts: string[] = [];
    let wfAttempts = 0;
    const interactivePrompts: string[] = [];
    let interactiveAttempts = 0;

    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "dsh",
        tier: "L1",
        ownedPrefixes: ["stepfun", "deepseek"],
        onTurn: async (input) => {
          if (input.sessionId.startsWith("wf_")) {
            wfAttempts += 1;
            wfPrompts.push(input.prompt);
            if (wfAttempts <= 3) {
              return {
                status: "failed",
                text: "",
                error:
                  'Internal error: turn failed: 451 {"error":{"message":"blocked","type":"censorship_blocked"}}',
              };
            }
            return { status: "completed", text: "wf-ok-attempt-4" };
          }
          interactiveAttempts += 1;
          interactivePrompts.push(input.prompt);
          if (interactiveAttempts <= 2) {
            return { status: "failed", text: "", error: "451 upstream failure" };
          }
          return { status: "completed", text: "interactive-ok" };
        },
      }),
      "dsh",
    );

    const retryDriverSendPrompts: string[] = [];
    const retryDriverRetryCalls: string[] = [];
    const baseRetryAdapter = createScriptedAdapter({
      harnessId: "zcode",
      tier: "L1",
      ownedPrefixes: ["openai"],
    });
    daemon.providers.upsert({
      id: "openai",
      displayName: "OpenAI",
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-4.1",
      models: [{ id: "gpt-4.1", enabled: true, vision: false }],
      vision: false,
    });
    let failFirstForRetryDriver = true;
    const retryCapableAdapter: HarnessAdapter = {
      ...baseRetryAdapter,
      runtime: {
        ...baseRetryAdapter.runtime,
        sendTurn: async (input) => {
          retryDriverSendPrompts.push(input.prompt);
          if (failFirstForRetryDriver) {
            failFirstForRetryDriver = false;
            return { status: "failed", text: "", error: "ECONNRESET: upstream socket hang up" };
          }
          return { status: "completed", text: "send-turn-ok" };
        },
        retryLastTurn: async (input) => {
          retryDriverRetryCalls.push(input.prompt);
          return { status: "completed", text: "retry-last-turn-ok" };
        },
      },
    };
    daemon.registerAdapter(retryCapableAdapter, "zcode");

    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const prunedEvents: Array<{ sessionId?: string; removedSeqs?: number[] }> = [];
    const unsub = daemon.bus.subscribe((env) => {
      if (env.type === "session.transcript_pruned") {
        prunedEvents.push(env.payload as { sessionId?: string; removedSeqs?: number[] });
      }
    });
    cleanups.push(unsub);

    // 1. Workflow: 3 zero-output 451 stops + 4th completion -> single user_message (retryCount=3), compact [Retry] on 2nd+ retries
    const run = await wf.launch({
      cwd: repo,
      name: "Idempotent Retry Run",
      confirmed: true,
      subagentModel: "stepfun/step-5",
      enableCheckpoints: false,
      scriptText: `
        const w = agent("retryer");
        return await w.ask("retryable-step");
      `,
    });
    const s1 = await run.settled;
    expect(s1.status).toBe("stopped");

    for (let r = 0; r < 3; r++) {
      const res = await wf.resume(run.runId);
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.message);
      const settled = await res.handle.settled;
      expect(wfAttempts).toBe(r + 2);
      if (r < 2) {
        expect(settled.status).toBe("stopped");
      } else {
        expect(settled.status).toBe("completed");
      }
    }

    const wfSession = daemon.sessions.list().find((s) => s.parentSessionId === run.runId);
    expect(wfSession).toBeDefined();
    const wfUserMsgs = daemon.transcripts
      .list(wfSession!.sessionId)
      .filter((e) => e.kind === "user_message");
    expect(wfUserMsgs).toHaveLength(1);
    expect(wfUserMsgs[0]?.retryCount).toBe(3);
    expect(wfPrompts).toHaveLength(4);
    expect(wfPrompts[0]).toBe("retryable-step");
    expect(wfPrompts[1]?.startsWith("[Workflow Resumed — Original Native Session Restored]")).toBe(
      true,
    );
    expect(wfPrompts[2]?.startsWith("[Retry]")).toBe(true);
    expect(wfPrompts[3]?.startsWith("[Retry]")).toBe(true);
    expect(prunedEvents.filter((e) => e.sessionId === wfSession!.sessionId)).toHaveLength(3);

    // 2. Workflow adapter with retryLastTurn implemented invokes retryLastTurn on resume retry
    failFirstForRetryDriver = true;
    const retryRun = await wf.launch({
      cwd: repo,
      name: "Workflow retryLastTurn Hook",
      confirmed: true,
      subagentModel: "zcode:openai/gpt-4.1",
      enableCheckpoints: false,
      scriptText: `
        const w = agent("z-retryer");
        return await w.ask("retry-hook-task");
      `,
    });
    const rr1 = await retryRun.settled;
    expect(rr1.status).toBe("stopped");
    const rr2 = await wf.resume(retryRun.runId);
    expect(rr2.ok).toBe(true);
    if (!rr2.ok) throw new Error(rr2.message);
    const rr2Settled = await rr2.handle.settled;
    expect(rr2Settled.status).toBe("completed");
    expect(retryDriverSendPrompts).toHaveLength(1);
    expect(retryDriverRetryCalls).toHaveLength(1);

    // 3. Interactive session: 2 failed zero-output prompts + 3rd retry -> single user_message (retryCount=2) + compact [Retry]
    daemon.sessions.upsert(
      {
        sessionId: "sess-retry-int",
        harnessId: "dsh",
        runtimeTier: "L1",
        modelTarget: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        nativeSessionId: "natv_retry_int_1",
        cwd: repo,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "interactive", scopeId: "session:sess-retry-int" },
    );
    const interactiveBody = JSON.stringify({ prompt: "Check study cohort" });
    for (let i = 0; i < 3; i++) {
      const resp = await fetch(`${conn.url}/api/sessions/sess-retry-int/turn`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: interactiveBody,
      });
      expect(resp.status).toBe(200);
    }
    const intUserMsgs = daemon.transcripts
      .list("sess-retry-int")
      .filter((e) => e.kind === "user_message");
    expect(intUserMsgs).toHaveLength(1);
    expect(intUserMsgs[0]?.retryCount).toBe(2);
    expect(interactivePrompts).toHaveLength(3);
    expect(interactivePrompts[0]).toBe("Check study cohort");
    expect(interactivePrompts[1]).toBe("Check study cohort");
    expect(interactivePrompts[2]?.startsWith("[Retry]")).toBe(true);
    expect(prunedEvents.filter((e) => e.sessionId === "sess-retry-int")).toHaveLength(2);

    // 4. Interactive session prefers retryLastTurn when implemented
    failFirstForRetryDriver = true;
    retryDriverSendPrompts.length = 0;
    retryDriverRetryCalls.length = 0;
    daemon.sessions.upsert(
      {
        sessionId: "sess-retry-hook",
        harnessId: "zcode",
        runtimeTier: "L1",
        modelTarget: { harnessId: "zcode", providerId: "openai", modelId: "gpt-4.1" },
        nativeSessionId: "natv_retry_hook_1",
        cwd: repo,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "interactive", scopeId: "session:sess-retry-hook" },
    );
    for (let i = 0; i < 2; i++) {
      const resp = await fetch(`${conn.url}/api/sessions/sess-retry-hook/turn`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "Verify protocol" }),
      });
      expect(resp.status).toBe(200);
    }
    expect(retryDriverSendPrompts).toHaveLength(1);
    expect(retryDriverRetryCalls).toHaveLength(1);
  });

  it("discovers native runtime models without spawning sessions and enforces runtime sovereignty via GET /api/models/catalog", async () => {
    // 1. CLI tab output parser (`agy models`)
    const cliParsed = parseCliTabModelsOutput(
      [
        "Fetching models from server...",
        "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
        "claude-sonnet-4-6\tClaude Sonnet 4.6",
      ].join("\n"),
      "antigravity",
    );
    expect(cliParsed.map((m) => m.value)).toEqual([
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
      "antigravity:antigravity/claude-sonnet-4-6",
    ]);
    expect(cliParsed[0]?.label).toBe("Gemini 4 Hydrogen (XHigh) · gemini-4-hydrogen-xhigh");
    expect(cliParsed[0]?.source).toBe("native");

    // 2. Passive ACP session metadata parser (plain options, JSON tuples, thought_level, models.availableModels)
    const acpParsed = extractAcpSessionModels("kimi-code", {
      configOptions: [
        {
          type: "select",
          category: "thought_level",
          id: "thought_level",
          options: [{ value: "low" }, { value: "high" }, { value: "off" }],
        },
        {
          type: "select",
          category: "model",
          id: "model",
          options: [
            { value: '["moonshot","kimi-k2-thinking"]', name: "Kimi K2 Thinking" },
            { value: "moonshot/kimi-k2", name: "Kimi K2" },
          ],
        },
      ],
      models: {
        availableModels: [{ modelId: "kimi-k2.5-max", name: "Kimi K2.5 Max" }],
      },
    });
    expect(acpParsed.map((m) => m.value)).toEqual([
      "kimi-code:moonshot/kimi-k2-thinking",
      "kimi-code:moonshot/kimi-k2",
      "kimi-code:kimi-code/kimi-k2.5-max",
    ]);
    expect(acpParsed[0]?.reasoningLevels).toEqual(["low", "high"]);
    expect(acpParsed[2]?.reasoningLevels).toBeUndefined();

    // 3. Read-only native Kimi / DSH / ZCode config parsers
    const fakeHome = createTempDir("plexus-catalog-home-");
    mkdirSync(join(fakeHome, ".kimi-code"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".kimi-code", "config.toml"),
      [
        '[models."kimi-k2"]',
        'provider = "moonshot"',
        'model = "kimi-k2"',
        'support_efforts = ["low", "medium", "high"]',
      ].join("\n"),
      "utf8",
    );
    const kimiParsed = readKimiConfigModels("kimi-code", { userHome: fakeHome });
    expect(kimiParsed).toHaveLength(1);
    expect(kimiParsed[0]?.value).toBe("kimi-code:moonshot/kimi-k2");
    expect(kimiParsed[0]?.reasoningLevels).toEqual(["low", "medium", "high"]);

    mkdirSync(join(fakeHome, ".dsh", "profiles", "acp"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".dsh", "profiles", "acp", "cordis.patch.yml"),
      [
        "providers:",
        "  custom-gateway:",
        '    displayName: "Custom Gateway"',
        "    models:",
        '      - id: "deepseek/deepseek-v4.1-flash"',
        "        reasoningEfforts:",
        "          high: 8192",
        "          max: 16384",
      ].join("\n"),
      "utf8",
    );
    const dshParsed = readDshConfigModels("dsh", {
      args: ["acp", "--profile", "acp"],
      userHome: fakeHome,
    });
    expect(dshParsed).toHaveLength(1);
    expect(dshParsed[0]?.value).toBe("dsh:custom-gateway/deepseek/deepseek-v4.1-flash");
    expect(dshParsed[0]?.providerId).toBe("custom-gateway");
    expect(dshParsed[0]?.modelId).toBe("deepseek/deepseek-v4.1-flash");
    expect(dshParsed[0]?.reasoningLevels).toEqual(["high", "max"]);

    const zcodePersonal = join(fakeHome, "provider_config.json");
    const zcodeBuiltin = join(fakeHome, "zcode-builtin.json");
    writeFileSync(
      zcodeBuiltin,
      JSON.stringify({
        config: {
          modelConfigRules: {
            modelRules: [
              {
                modelMatch: "kimi-.*",
                config: { optionSpecs: { reasoningLevel: { values: ["low", "high", "max"] } } },
              },
            ],
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      zcodePersonal,
      JSON.stringify({
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "prov-1",
                providerName: "Kimi",
                config: { personalModelIds: ["kimi-k3.1-pro"] },
              },
            ],
          },
          modelConfigRules: {
            providerModelRules: [],
          },
        },
      }),
      "utf8",
    );
    const zcodeParsed = readZCodeConfigModels("zcode", {
      personalConfigPath: zcodePersonal,
      builtinConfigPath: zcodeBuiltin,
    });
    expect(zcodeParsed).toHaveLength(1);
    expect(zcodeParsed[0]?.value).toBe("zcode:kimi/kimi-k3.1-pro");
    expect(zcodeParsed[0]?.reasoningLevels).toEqual(["low", "high", "max"]);

    // 4. Daemon GET /api/models/catalog sovereignty isolation & cache invalidation
    const plexusHome = createTempDir("plexus-catalog-home-");
    const repo = createTempDir("plexus-catalog-repo-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome, cwd: repo }),
      port: 0,
      enableLock: false,
    });

    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Google Antigravity",
      command: "agy",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: false,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "none" },
    });
    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      command: "dsh",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: true,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "openai-env" },
    });
    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "https://api.stepfun.com/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false, reasoningLevels: ["medium", "max"] }],
      vision: false,
    });

    const baseAgy = createScriptedAdapter({
      harnessId: "antigravity",
      tier: "L1",
      ownedPrefixes: ["antigravity"],
    });
    const agyWithCatalog: HarnessAdapter = {
      ...baseAgy,
      runtime: {
        ...baseAgy.runtime,
        listModels: async () => [
          {
            value: "antigravity:antigravity/gemini-4-hydrogen-xhigh",
            providerId: "antigravity",
            modelId: "gemini-4-hydrogen-xhigh",
            label: "Gemini 4 Hydrogen (XHigh) · gemini-4-hydrogen-xhigh",
            source: "native",
          },
        ],
      },
    };
    daemon.registerAdapter(agyWithCatalog, "antigravity");
    daemon.registerAdapter(
      createScriptedAdapter({ harnessId: "dsh", tier: "L1", ownedPrefixes: ["stepfun"] }),
      "dsh",
    );

    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const catRes = await fetch(`${conn.url}/api/models/catalog`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(catRes.status).toBe(200);
    const cat = (await catRes.json()) as RuntimeModelCatalogResponse;

    const agyEntry = cat.runtimes.find((r) => r.harnessId === "antigravity");
    const dshEntry = cat.runtimes.find((r) => r.harnessId === "dsh");
    expect(agyEntry).toBeDefined();
    expect(dshEntry).toBeDefined();
    expect(agyEntry!.models.map((m) => m.value)).toEqual([
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    ]);
    expect(agyEntry!.models.some((m) => m.providerId === "stepfun")).toBe(false);
    expect(dshEntry!.isDefaultExternal).toBe(true);
    expect(dshEntry!.models.map((m) => m.value)).toEqual(["dsh:stepfun/step-5"]);
    expect(dshEntry!.models[0]?.reasoningLevels).toEqual(["medium", "max"]);
    expect(dshEntry!.models.some((m) => m.modelId === "gemini-4-hydrogen-xhigh")).toBe(false);

    // Provider update invalidates catalog cache immediately
    const putProv = await fetch(`${conn.url}/api/providers/deepseek`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: "deepseek",
        displayName: "DeepSeek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        defaultModel: "deepseek-chat",
        models: [{ id: "deepseek-chat", enabled: true, vision: false }],
        vision: false,
      }),
    });
    expect(putProv.status).toBe(200);

    const catRes2 = await fetch(`${conn.url}/api/models/catalog`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    const cat2 = (await catRes2.json()) as RuntimeModelCatalogResponse;
    const dshEntry2 = cat2.runtimes.find((r) => r.harnessId === "dsh");
    expect(dshEntry2?.models.map((m) => m.value)).toContain("dsh:deepseek/deepseek-chat");
  });

  it("switches a workflow actor across runtimes (dsh -> antigravity) via /api/sessions/:id/switch-model, overlays actor.model, and respects explicit harness routing", async () => {
    const repo = createTempDir("plexus-cross-runtime-repo-");
    const plexusHome = createTempDir("plexus-cross-runtime-home-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome, cwd: repo }),
      port: 0,
      enableLock: false,
    });

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      command: "dsh",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: true,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "openai-env" },
    });
    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Google Antigravity",
      command: "agy",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: false,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "none" },
    });
    daemon.harnesses.upsert({
      id: "zcode",
      displayName: "ZCode",
      command: "zcode",
      args: [],
      enabled: true,
      defaultForExternalModels: false,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "openai-env" },
    });
    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "https://api.stepfun.com/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false, reasoningLevels: ["medium", "max"] }],
      vision: false,
    });

    const dshTurns: string[] = [];
    const agyTurns: Array<{ prompt: string; modelId: string }> = [];
    const zcodeTurns: string[] = [];
    let releaseLiveSibling: (() => void) | undefined;
    let liveSiblingStarted = false;
    let liveSiblingCompleted = false;
    let liveSiblingCalls = 0;

    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "dsh",
        tier: "L1",
        ownedPrefixes: ["stepfun", "kimi"],
        onTurn: async (input) => {
          dshTurns.push(input.prompt);
          if (input.prompt.includes("task-2c")) {
            return {
              status: "failed",
              text: "",
              error:
                'Internal error: turn failed: 451 {"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}',
            };
          }
          if (input.prompt.includes("live-sibling")) {
            liveSiblingStarted = true;
            liveSiblingCalls += 1;
            await new Promise<void>((resolve) => {
              releaseLiveSibling = resolve;
            });
            liveSiblingCompleted = true;
            return { status: "completed", text: "dsh-live-sibling-ok" };
          }
          return { status: "completed", text: `dsh-done:${input.prompt}` };
        },
      }),
      "dsh",
    );
    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "antigravity",
        tier: "L1",
        ownedPrefixes: ["antigravity"],
        onTurn: async (input, sess) => {
          agyTurns.push({ prompt: input.prompt, modelId: sess.modelTarget.modelId });
          return { status: "completed", text: `agy-done:${sess.modelTarget.modelId}` };
        },
      }),
      "antigravity",
    );
    daemon.registerAdapter(
      createScriptedAdapter({
        harnessId: "zcode",
        tier: "L1",
        ownedPrefixes: ["kimi"],
        onTurn: async (input) => {
          zcodeTurns.push(input.prompt);
          return { status: "completed", text: "zcode-explicit-ok" };
        },
      }),
      "zcode",
    );

    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => {
      releaseLiveSibling?.();
      return daemon.stop();
    });

    // 1. Explicit harness prefix (`zcode:kimi/k3.1-pro`) must override `dsh` even though `dsh` owns prefix `kimi` and was registered earlier.
    const explicitRun = await wf.launch({
      cwd: repo,
      name: "Explicit Harness Priority",
      confirmed: true,
      subagentModel: "zcode:kimi/k3.1-pro",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("explicit-zcode");
        return await a.ask("route-to-zcode");
      `,
    });
    const expSettled = await explicitRun.settled;
    expect(expSettled.status).toBe("completed");
    expect(zcodeTurns).toEqual(["route-to-zcode"]);

    // 2. Sibling 1c succeeds on dsh while sibling 2c hits 451 censorship block -> stopped
    const dshCountBefore = dshTurns.length;
    const run = await wf.launch({
      cwd: repo,
      name: "Cross-Runtime Actor Recovery",
      confirmed: true,
      subagentModel: "dsh:stepfun/step-5$max",
      enableCheckpoints: false,
      scriptText: `
        const a1 = agent("dup-1c");
        const a2 = agent("dup-2c");
        return await Promise.all([a1.ask("task-1c"), a2.ask("task-2c")]);
      `,
    });
    const firstSettled = await run.settled;
    expect(firstSettled.status).toBe("stopped");
    expect(dshTurns.slice(dshCountBefore)).toHaveLength(2);

    const runSessions = daemon.sessions.list().filter((s) => s.parentSessionId === run.runId);
    const actor2cSession = runSessions.find((s) => s.role?.includes("dup-2c"));
    const actor1cSession = runSessions.find((s) => s.role?.includes("dup-1c"));
    expect(actor2cSession).toBeDefined();
    expect(actor1cSession).toBeDefined();

    // 3. Switch 2c via unified session switch endpoint (`POST /api/sessions/:id/switch-model`)
    const swRes = await fetch(`${conn.url}/api/sessions/${actor2cSession!.sessionId}/switch-model`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ target: "antigravity:antigravity/gemini-4-hydrogen-xhigh" }),
    });
    expect(swRes.status).toBe(200);
    const swJson = (await swRes.json()) as {
      ok?: boolean;
      canonicalModel?: string;
      workflowActorSynced?: boolean;
    };
    expect(swJson.ok).toBe(true);
    expect(swJson.canonicalModel).toBe("antigravity:antigravity/gemini-4-hydrogen-xhigh");
    expect(swJson.workflowActorSynced).toBe(true);

    // 4. Cold & live projections overlay dwf_actor.resolved_model onto actors[].model symmetrically
    const cold = wf.projectColdRunState(run.runId);
    const live = wf.getLiveRunState(run.runId);
    const projected2c = cold?.actors.find((a) => a.name.includes("dup-2c"));
    const projected1c = cold?.actors.find((a) => a.name.includes("dup-1c"));
    expect(projected2c?.model).toBe("antigravity:antigravity/gemini-4-hydrogen-xhigh");
    expect(projected1c?.model).toBe("dsh:stepfun/step-5$max");
    expect(live?.actors.find((a) => a.name.includes("dup-2c"))?.model).toBe(
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    );

    // 5. Resuming workflow executes only parked actor 2c on Antigravity and leaves 1c isolated on DSH
    const dshCallsBeforeResume = dshTurns.length;
    const resumed = await wf.resume(run.runId);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error(resumed.message);
    const finalSettled = await resumed.handle.settled;
    expect(finalSettled.status).toBe("completed");
    expect(agyTurns).toHaveLength(1);
    expect(agyTurns[0]?.modelId).toBe("gemini-4-hydrogen-xhigh");
    expect(dshTurns.length).toBe(dshCallsBeforeResume);
    expect(JSON.stringify(wf.getLiveRunState(run.runId))).toEqual(
      JSON.stringify(wf.projectColdRunState(run.runId)),
    );

    // 6. Live mid-run cross-runtime switch (`dsh -> antigravity`) recovers parked actor while sibling stays running
    const agyCountBeforeLive = agyTurns.length;
    const liveRun = await wf.launch({
      cwd: repo,
      name: "Live Mid-Run Cross-Runtime Switch",
      confirmed: true,
      subagentModel: "dsh:stepfun/step-5$max",
      enableCheckpoints: false,
      scriptText: `
        const s1 = agent("live-1c");
        const s2 = agent("live-2c");
        return await Promise.all([s1.ask("live-sibling"), s2.ask("live-task-2c")]);
      `,
    });

    const parkDeadline = Date.now() + 5000;
    let live2cSession: SessionRecord | undefined;
    while (Date.now() < parkDeadline) {
      live2cSession = daemon.sessions
        .list()
        .find((s) => s.parentSessionId === liveRun.runId && s.role?.includes("live-2c"));
      const hasNotice =
        live2cSession &&
        daemon.transcripts
          .list(live2cSession.sessionId)
          .some((e) => e.kind === "system_notice" && e.code === "actor_paused_provider");
      if (liveSiblingStarted && hasNotice) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(liveSiblingStarted).toBe(true);
    expect(live2cSession).toBeDefined();

    const liveSwRes = await fetch(
      `${conn.url}/api/sessions/${live2cSession!.sessionId}/switch-model`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ target: "antigravity:antigravity/gemini-4-hydrogen-xhigh" }),
      },
    );
    expect(liveSwRes.status).toBe(200);
    const liveSwJson = (await liveSwRes.json()) as {
      ok?: boolean;
      canonicalModel?: string;
      restartedTurn?: boolean;
    };
    expect(liveSwJson.ok).toBe(true);
    expect(liveSwJson.canonicalModel).toBe("antigravity:antigravity/gemini-4-hydrogen-xhigh");
    expect(liveSwJson.restartedTurn).toBe(true);

    const agyLiveDeadline = Date.now() + 5000;
    while (Date.now() < agyLiveDeadline && agyTurns.length <= agyCountBeforeLive) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(agyTurns.slice(agyCountBeforeLive)).toHaveLength(1);
    expect(agyTurns[agyCountBeforeLive]?.prompt).toBe("live-task-2c");
    expect(agyTurns[agyCountBeforeLive]?.modelId).toBe("gemini-4-hydrogen-xhigh");
    expect(liveSiblingCalls).toBe(1);

    releaseLiveSibling?.();
    const liveSettled = await liveRun.settled;
    expect(liveSettled.status).toBe("completed");
    expect(liveSiblingCompleted).toBe(true);
    expect(liveSiblingCalls).toBe(1);
  }, 20_000);

  it("preserves out-of-order fan-out completion schedules after cancellation interrupts and recovers provable legacy InputHashMismatch runs in-place", async () => {
    const repo = createTempDir("plexus-replay-order-repo-");
    const plexusHome = createTempDir("plexus-replay-order-home-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome, cwd: repo }),
      port: 0,
      enableLock: false,
    });

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      command: "dsh",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: true,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "openai-env" },
    });
    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", enabled: true, vision: false }],
      vision: false,
    });

    let phaseMode: "hang_all" | "out_of_order" | "finish" = "hang_all";
    const resolvers = new Map<string, (outcome: "completed" | "cancelled") => void>();
    const sessionCancels = new Map<string, () => void>();
    const sessionKeys = new Map<string, string>();
    const dispatchedPrompts: string[] = [];

    const baseAdapter = createScriptedAdapter({
      harnessId: "dsh",
      tier: "L1",
      ownedPrefixes: ["deepseek"],
      onTurn: async (input) => {
        dispatchedPrompts.push(input.prompt);
        const tagMatch = /(chan-fan-(?:1|2|3)|fan-(?:1|2|3))/.exec(input.prompt);
        const key = tagMatch?.[1] ?? sessionKeys.get(input.sessionId) ?? input.prompt;
        if (tagMatch?.[1]) sessionKeys.set(input.sessionId, tagMatch[1]);
        if (
          phaseMode === "hang_all" ||
          (phaseMode === "out_of_order" && (key === "fan-1" || key === "fan-3"))
        ) {
          const outcome = await new Promise<"completed" | "cancelled">((resolve) => {
            let settled = false;
            const done = (kind: "completed" | "cancelled") => {
              if (settled) return;
              settled = true;
              sessionCancels.delete(input.sessionId);
              resolve(kind);
            };
            resolvers.set(key, done);
            sessionCancels.set(input.sessionId, () => done("cancelled"));
          });
          if (outcome === "cancelled") {
            return { status: "cancelled", text: "" };
          }
        }
        return { status: "completed", text: `done:${key}` };
      },
    });
    daemon.registerAdapter(
      {
        ...baseAdapter,
        runtime: {
          ...baseAdapter.runtime,
          cancelSession: async (sessionId) => {
            sessionCancels.get(sessionId)?.();
            await baseAdapter.runtime.cancelSession(sessionId);
          },
        },
      },
      "dsh",
    );

    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Concurrent fan-out + channel consumer emitting downstream reports after each ask:
    //    interrupt all 3 while running -> resume & complete #2 first, #1 second -> stop -> resume cleanly!
    const scriptText = `
      const ch = channel("hits");
      const workers = future(async () => {
        try {
          return await Promise.all(["fan-1", "fan-2", "fan-3"].map(async (id, i) => {
            const a = agent("worker-" + i);
            const r = await a.ask(id);
            report({ stage: "worker", id });
            ch.send(id);
            return r;
          }));
        } finally {
          ch.close();
        }
      });
      const consumers = future(async () => {
        const list = [];
        for await (const id of ch) {
          const c = agent("checker-" + id);
          list.push(future(async () => {
            const ans = await c.ask("chan-" + id);
            report({ stage: "checker", id });
            return ans;
          }));
        }
        return await Promise.all(list);
      });
      const [w, c] = await Promise.all([workers, consumers]);
      return { w, c };
    `;

    const run1 = await wf.launch({
      cwd: repo,
      name: "Fanout Channel Order Test",
      confirmed: true,
      subagentModel: "dsh:deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText,
    });
    const waitAllThree = Date.now() + 5000;
    while (Date.now() < waitAllThree && resolvers.size < 3) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(resolvers.size).toBe(3);

    // Stop while all 3 running -> emits cancelled node-settled in creation order [1, 2, 3].
    await wf.stop(run1.runId, "interrupted");
    expect((await run1.settled).status).toBe("stopped");

    // Life 2: #2 completes immediately and downstream chan-fan-2 starts; #1 waits briefly then completes before #3.
    resolvers.clear();
    phaseMode = "out_of_order";
    const r2 = await wf.resume(run1.runId);
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error(r2.message);

    const waitFan2Report = Date.now() + 5000;
    while (Date.now() < waitFan2Report) {
      const doneReports = daemon.journal.listNodes(run1.runId, { kinds: ["report"], withResult: false });
      if (doneReports.length >= 1 && resolvers.has("fan-1") && resolvers.has("fan-3")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    resolvers.get("fan-1")?.("completed");
    const waitFan1Done = Date.now() + 5000;
    while (Date.now() < waitFan1Done) {
      const doneAsks = daemon.journal
        .listNodes(run1.runId, { kinds: ["ask"], withResult: false })
        .filter((n) => n.status === "completed");
      if (doneAsks.length >= 2) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await wf.stop(run1.runId, "interrupted");
    expect((await r2.handle.settled).status).toBe("stopped");

    // Life 3: resume again -> #2 & #1 must replay in true order [2, 1], report hashes must match, zero InputHashMismatch.
    resolvers.clear();
    phaseMode = "finish";
    const r3 = await wf.resume(run1.runId);
    expect(r3.ok).toBe(true);
    if (!r3.ok) throw new Error(r3.message);
    const s3 = await r3.handle.settled;
    expect(s3.status).toBe("completed");
    if (s3.status === "completed") {
      expect(s3.artifact).toEqual({
        w: ["done:fan-1", "done:fan-2", "done:fan-3"],
        c: ["done:chan-fan-2", "done:chan-fan-1", "done:chan-fan-3"],
      });
    }

    // 2. Provable recovery of a run already stranded in `errored` due to legacy settle-order corruption:
    //    run2 mirrors the corrupted state right before fix (cancelled -> out-of-order [2,1] -> buggy cached [1,2] -> InputHashMismatch).
    resolvers.clear();
    phaseMode = "hang_all";
    const twoBranchScript = `
      return await Promise.all(["fan-1", "fan-2"].map(async (id, i) => {
        const a = agent("br-" + i);
        const res = await a.ask(id);
        report({ branch: id });
        return res;
      }));
    `;
    const run2 = await wf.launch({
      cwd: repo,
      name: "Stranded Legacy InputHashMismatch Recovery",
      confirmed: true,
      subagentModel: "dsh:deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: twoBranchScript,
    });
    const w2Start = Date.now() + 5000;
    while (Date.now() < w2Start && resolvers.size < 2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await wf.stop(run2.runId, "interrupted");
    await run2.settled;

    resolvers.clear();
    phaseMode = "out_of_order"; // fan-2 completes, fan-1 waits -> stop -> then finish fan-1 live? Easier: complete both out of order
    const r2b = await wf.resume(run2.runId);
    if (!r2b.ok) throw new Error(r2b.message);
    const w2Fan2 = Date.now() + 5000;
    while (Date.now() < w2Fan2) {
      const done = daemon.journal
        .listNodes(run2.runId, { kinds: ["ask"], withResult: false })
        .filter((n) => n.status === "completed");
      if (done.length >= 1 && resolvers.has("fan-1")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    resolvers.get("fan-1")?.("completed");
    const s2b = await r2b.handle.settled;
    expect(s2b.status).toBe("completed");

    // Simulate legacy corrupted replay tail + errored InputHashMismatch on run2 in SQLite journal
    daemon.journal.appendEvent(run2.runId, {
      type: "run-started",
      runId: run2.runId,
      caps: { maxConcurrency: 4 },
    });
    daemon.journal.appendEvent(run2.runId, {
      type: "node-settled",
      instance: { siteId: "ask#1", ordinal: 1 },
      outcome: "ok",
      cached: true,
    });
    daemon.journal.appendEvent(run2.runId, {
      type: "node-settled",
      instance: { siteId: "ask#1", ordinal: 2 },
      outcome: "ok",
      cached: true,
    });
    const mismatchFailure = {
      code: "InputHashMismatch" as const,
      message: "Replay hit at report#2@1 but inputHash differs (expected aaaa, got bbbb)",
      mismatch: { expected: "aaaa", got: "bbbb" },
    };
    daemon.journal.appendEvent(run2.runId, {
      type: "run-settled",
      status: "errored",
      error: mismatchFailure,
    });
    daemon.journal.updateRunStatus(run2.runId, "errored", { failure: mismatchFailure });

    const callsBeforeRecovery = dispatchedPrompts.length;
    const recoveredRes = await wf.resume(run2.runId);
    expect(recoveredRes.ok).toBe(true);
    if (!recoveredRes.ok) throw new Error(recoveredRes.message);
    const recoveredSettled = await recoveredRes.handle.settled;
    expect(recoveredSettled.status).toBe("completed");
    // Pure cached replay — zero redundant subagent turns dispatched
    expect(dispatchedPrompts.length).toBe(callsBeforeRecovery);

    // 3. Genuine non-deterministic InputHashMismatch (no corrupted settle-order inversion) must still fail loudly with 409 script_changed.
    phaseMode = "finish";
    const realRun = await wf.launch({
      cwd: repo,
      name: "Genuine InputHashMismatch Stays Rejected",
      confirmed: true,
      subagentModel: "dsh:deepseek/deepseek-chat",
      enableCheckpoints: false,
      scriptText: twoBranchScript,
    });
    await realRun.settled;
    const realFailure = {
      code: "InputHashMismatch" as const,
      message: "Replay hit at report#2@1 but inputHash differs (expected cccc, got dddd)",
      mismatch: { expected: "cccc", got: "dddd" },
    };
    daemon.journal.appendEvent(realRun.runId, {
      type: "run-settled",
      status: "errored",
      error: realFailure,
    });
    daemon.journal.updateRunStatus(realRun.runId, "errored", { failure: realFailure });

    const rejRes = await wf.resume(realRun.runId);
    expect(rejRes.ok).toBe(false);
    if (!rejRes.ok) {
      expect(rejRes.code).toBe("script_changed");
      expect(rejRes.message).toContain("InputHashMismatch");
    }

    // Verify HTTP route returns 409 for genuine mismatch cleanly
    const httpRej = await fetch(`${conn.url}/api/workflows/${encodeURIComponent(realRun.runId)}/resume`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(httpRej.status).toBe(409);
  });

  it("clears pendingQuestions & restores working status immediately on model switch, supports POST /api/escalations/:qid/dismiss, and catches/reopens zero-tool quota banners", async () => {
    const repo = createTempDir("plexus-esc-quota-repo-");
    const plexusHome = createTempDir("plexus-esc-quota-home-");
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome, cwd: repo }),
      port: 0,
      enableLock: false,
    });

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      command: "dsh",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: true,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "openai-env" },
    });
    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Antigravity",
      command: "agy",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: false,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "none" },
    });

    let releaseSibling: (() => void) | undefined;
    let markSiblingReady: (() => void) | undefined;
    const siblingReady = new Promise<void>((resolve) => {
      markSiblingReady = resolve;
    });
    let releaseSwitchedTurn: (() => void) | undefined;
    let agyMode: "quota_banner" | "succeed" = "quota_banner";
    let dshBlockedFirst = true;

    const dshAdapter = createScriptedAdapter({
      harnessId: "dsh",
      tier: "L1",
      ownedPrefixes: ["stepfun"],
      onTurn: async (input) => {
        if (input.prompt.includes("sibling-task")) {
          markSiblingReady?.();
          await new Promise<void>((resolve) => {
            releaseSibling = resolve;
          });
          return { status: "completed", text: '{"ok":true,"worker":"sibling"}' };
        }
        if (dshBlockedFirst) {
          dshBlockedFirst = false;
          await siblingReady;
          return {
            status: "failed",
            text: "",
            error:
              'Internal error: turn failed: 451 {"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}',
          };
        }
        return { status: "completed", text: '{"ok":true,"worker":"dsh-ok"}' };
      },
    });

    const agyAdapter = createScriptedAdapter({
      harnessId: "antigravity",
      tier: "L1",
      ownedPrefixes: ["antigravity"],
      onTurn: async () => {
        if (agyMode === "quota_banner") {
          return {
            status: "completed",
            text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h55m12s.\n",
          };
        }
        if (releaseSwitchedTurn === undefined) {
          await new Promise<void>((resolve) => {
            releaseSwitchedTurn = resolve;
          });
        }
        return { status: "completed", text: '{"ok":true,"worker":"agy-ok"}' };
      },
    });

    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false }],
      vision: false,
    });
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());
    daemon.registerAdapter(dshAdapter, "dsh");
    daemon.registerAdapter(agyAdapter, "antigravity");

    const script = `
      const blocker = agent("blocker");
      const sibling = agent("sibling");
      type WorkerOut = { ok: boolean; worker: string };
      const [a, b] = await Promise.all([
        blocker.ask<WorkerOut>("blocked-task"),
        sibling.ask<WorkerOut>("sibling-task"),
      ]);
      return { a, b };
    `;

    const run = await wf.launch({
      cwd: repo,
      name: "Escalation & Quota Banner Recovery",
      confirmed: true,
      subagentModel: "dsh:stepfun/step-5",
      enableCheckpoints: false,
      scriptText: script,
    });

    // 1. Wait for blocker actor to pause on 451 with pending escalation in liveProjectionState.
    const waitDeadline = Date.now() + 5_000;
    let firstQid = "";
    while (Date.now() < waitDeadline) {
      const live = wf.getLiveRunState(run.runId);
      if (live?.pendingQuestions && live.pendingQuestions.length > 0 && releaseSibling) {
        firstQid = live.pendingQuestions[0]!.qid;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(firstQid).toBeTruthy();

    const blockerActor = daemon.journal
      .listActors(run.runId, { withPersona: false })
      .find((a) => a.name === "blocker");
    expect(blockerActor).toBeDefined();

    // 2. Switch paused blocker to Antigravity (currently returning a zero-tool quota banner).
    // Immediately upon switching: old 451 escalation must be resolved/removed and actor must flip to executing/running!
    const switchToAgy = await wf.switchActorModel(
      run.runId,
      blockerActor!.siteId,
      blockerActor!.ordinal,
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    );
    expect(switchToAgy.restartedActiveAsk).toBe(true);
    expect(switchToAgy.projection?.pendingQuestions ?? []).toHaveLength(0);
    const switchedActorProj = switchToAgy.projection?.actors.find(
      (a) => a.siteId === blockerActor!.siteId && a.ordinal === blockerActor!.ordinal,
    );
    expect(switchedActorProj?.status).toBe("running");

    // 3. Antigravity returns zero-tool "⚠ Individual quota reached..." as status:"completed".
    // Driver must promote it into pausable usage_limit pause (new escalation), NEVER ResultNotSubmitted!
    const quotaDeadline = Date.now() + 5_000;
    let quotaQid = "";
    while (Date.now() < quotaDeadline) {
      const live = wf.getLiveRunState(run.runId);
      const q = live?.pendingQuestions?.find((item) => item.qid !== firstQid);
      if (q) {
        quotaQid = q.qid;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(quotaQid).toBeTruthy();
    expect(
      daemon.journal
        .listNodes(run.runId, { kinds: ["ask"], withResult: false })
        .filter((n) => n.status === "failed"),
    ).toHaveLength(0);

    // 4. Dismiss the quota escalation via HTTP POST /api/escalations/:qid/dismiss.
    // Banner must disappear from BOTH broker AND liveProjectionState, without crashing the actor!
    const dismissRes = await fetch(`${conn.url}/api/escalations/${encodeURIComponent(quotaQid)}/dismiss`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runId: run.runId }),
    });
    expect(dismissRes.status).toBe(200);
    expect(wf.getLiveRunState(run.runId)?.pendingQuestions ?? []).toHaveLength(0);
    expect(daemon.broker.getEscalation(quotaQid)?.status).toBe("resolved");

    // 5. Switch the quietly paused actor again (now Antigravity succeeds) and release both tasks.
    agyMode = "succeed";
    const switchAgain = await wf.switchActorModel(
      run.runId,
      blockerActor!.siteId,
      blockerActor!.ordinal,
      "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    );
    expect(switchAgain.restartedActiveAsk).toBe(true);

    const execDeadline = Date.now() + 5_000;
    while (Date.now() < execDeadline && !releaseSwitchedTurn) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(releaseSwitchedTurn).toBeDefined();
    expect(
      wf
        .getLiveRunState(run.runId)
        ?.actors.find(
          (a) => a.siteId === blockerActor!.siteId && a.ordinal === blockerActor!.ordinal,
        )?.status,
    ).toBe("running");

    releaseSwitchedTurn?.();
    releaseSibling?.();
    const settled = await run.settled;
    expect(settled.status).toBe("completed");

    // 6. Legacy stranded stopped run with a ResultNotSubmitted node whose finalText was a quota banner
    // must be automatically reopened on wf.resume() and complete cleanly.
    const legacyRunId = "dwfrun_legacy_quota_banner";
    const legacyScript = `
      const w = agent("legacy");
      return await w.ask<{ ok: boolean; worker: string }>("legacy-quota-task");
    `;
    const legacyLaunch = await wf.launch({
      runId: legacyRunId,
      cwd: repo,
      name: "Legacy Quota Banner Reopen",
      confirmed: true,
      subagentModel: "dsh:stepfun/step-5",
      enableCheckpoints: false,
      scriptText: legacyScript,
    });
    await legacyLaunch.settled;
    const askNode = daemon.journal
      .listNodes(legacyRunId, { kinds: ["ask"], withResult: false })
      .find((n) => n.kind === "ask");
    expect(askNode).toBeDefined();
    daemon.journal.putNode({
      ...askNode!,
      status: "failed",
      result: undefined,
      error: {
        code: "ResultNotSubmitted",
        message: "The typed ask ended without a submit_result call, so there is no result.",
        finalText:
          "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h55m12s.\n",
      },
    });
    daemon.journal.updateRunStatus(legacyRunId, "stopped", { stopReason: "user" });

    const resumedLegacy = await wf.resume(legacyRunId);
    expect(resumedLegacy.ok).toBe(true);
    if (!resumedLegacy.ok) throw new Error(resumedLegacy.message);
    const resumedLegacySettled = await resumedLegacy.handle.settled;
    expect(resumedLegacySettled.status).toBe("completed");
  });

  it("unifies workflow_hole lifecycle across Needs You, request_decision briefs, fill auto-resolve, nudge, reconciliation, and legacy DB migration", async () => {
    const repo = createTempDir("plexus-hole-lifecycle-repo-");
    const plexusHome = createTempDir("plexus-hole-lifecycle-home-");
    const paths = resolvePlexusPaths({ plexusHome, cwd: repo });
    mkdirSync(paths.homeDir, { recursive: true });

    // 1. Seed a legacy SQLite DB missing plexus_interactions.meta_json to verify idempotent migration.
    const legacyDb = new DatabaseSync(paths.dbPath);
    legacyDb.exec(`
      CREATE TABLE plexus_interactions (
        interaction_id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        session_id TEXT NOT NULL,
        parent_session_id TEXT,
        actor_name TEXT,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        context_json TEXT,
        options_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_json TEXT,
        responder_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      INSERT INTO plexus_interactions (
        interaction_id, scope_id, source_kind, session_id, title, prompt, status, created_at, updated_at
      ) VALUES ('int_legacy_1', 'global', 'workflow_ask', 'sess-legacy', 'Legacy Q', 'Still open?', 'pending', 100, 100);
    `);
    legacyDb.close();

    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      command: "dsh",
      args: ["acp"],
      enabled: true,
      defaultForExternalModels: true,
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      modelInjection: { mode: "openai-env" },
    });
    const dshAdapter = createScriptedAdapter({
      harnessId: "dsh",
      tier: "L1",
      ownedPrefixes: ["stepfun"],
      onTurn: async () => ({ status: "completed", text: '{"summary":"stage0 done"}' }),
    });
    daemon.providers.upsert({
      id: "stepfun",
      displayName: "StepFun",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "step-5",
      models: [{ id: "step-5", enabled: true, vision: false }],
      vision: false,
    });
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();
    daemon.registerAdapter(dshAdapter, "dsh");

    // Verify migrated DB kept the legacy interaction AND now accepts meta_json columns.
    expect(daemon.interactions.get("int_legacy_1")?.title).toBe("Legacy Q");

    const busEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsub = daemon.bus.subscribe((env) => {
      busEvents.push({ type: env.type, payload: env.payload });
    });
    cleanups.push(unsub);

    const holeScript = `
      phase("探索分析");
      const w = agent("analyst");
      const prep = await w.ask<{ summary: string }>("分析阶段零成果");
      const picked = await hole<{ choice: string }>("确认立项选题", "INTERNAL_PATH_DO_NOT_SHOW: " + prep.summary);
      return picked;
    `;
    const prep = await wf.prepare({
      scriptText: holeScript,
      cwd: repo,
      name: "项目立项工作流",
      subagentModel: "dsh:stepfun/step-5",
    });
    expect(prep.ok).toBe(true);
    const holeSiteId = prep.compiled.boundedGraph?.holes?.[0]?.siteId;
    expect(holeSiteId).toBeTruthy();

    const run = await wf.launch({
      runId: "dwfrun_hole_lifecycle_1",
      cwd: repo,
      name: "项目立项工作流",
      parentSessionId: "conv_parent_main_1",
      confirmed: true,
      subagentModel: "dsh:stepfun/step-5",
      enableCheckpoints: false,
      scriptText: holeScript,
    });

    // Wait until workflow reaches the hole.
    const holeDeadline = Date.now() + 6_000;
    while (Date.now() < holeDeadline) {
      const openHoleInts = daemon.interactions.list({
        sourceKind: "workflow_hole",
        statuses: ["pending", "escalated"],
      });
      if (openHoleInts.length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // Check started notification carried rich name/meta AND hole-reached carried top-level siteId + awaiting_agent row.
    const startedNotif = busEvents.find(
      (e) => e.type === "workflow.notification" && e.payload.kind === "started",
    );
    expect(startedNotif?.payload.name).toBe("项目立项工作流");
    const holeBus = busEvents.find((e) => e.type === "workflow.hole-reached");
    expect(holeBus?.payload.siteId).toBe(holeSiteId);
    expect((holeBus?.payload.event as { instance?: { siteId?: string } })?.instance?.siteId).toBe(
      holeSiteId,
    );

    const initialInt = daemon.interactions.list({ sourceKind: "workflow_hole", statuses: ["pending"] })[0];
    expect(initialInt).toBeDefined();
    expect(initialInt?.briefState).toBe("awaiting_agent");
    expect(initialInt?.summaryLabel).toBe("项目立项工作流");
    expect(initialInt?.parentSessionId).toBe("conv_parent_main_1");
    expect(initialInt?.prompt).not.toContain("INTERNAL_PATH_DO_NOT_SHOW");

    // 2. Main agent pushes human-first decision brief via POST /api/interactions/decision.
    const decisionRes = await fetch(`${conn.url}/api/interactions/decision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: run.runId,
        holeSiteId,
        title: "请选择核心研究方向",
        prompt: "## 探索完成\n\n- 样本完整性良好\n- 推荐 **方案 A**",
        options: [
          { value: "plan_a", label: "推荐：采用方案 A", optionId: "opt_a" },
          { value: "plan_b", label: "改用方案 B", optionId: "opt_b" },
        ],
      }),
    });
    expect(decisionRes.status).toBe(201);
    const decisionJson = (await decisionRes.json()) as { interaction: { interactionId: string; briefState: string; summaryLabel?: string } };
    expect(decisionJson.interaction.interactionId).toBe(initialInt!.interactionId);
    expect(decisionJson.interaction.briefState).toBe("ready");
    expect(decisionJson.interaction.summaryLabel).toBe("项目立项工作流");

    // 3. Human clicks Nudge before deciding -> re-emits workflow.hole-reached cleanly.
    const beforeNudgeCount = busEvents.filter((e) => e.type === "workflow.hole-reached").length;
    const nudgeRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(run.runId)}/holes/${encodeURIComponent(holeSiteId!)}/nudge`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(nudgeRes.status).toBe(200);
    expect(busEvents.filter((e) => e.type === "workflow.hole-reached").length).toBe(
      beforeNudgeCount + 1,
    );

    // Boot reconciliation preserves ready brief while keeping open workflow_hole active.
    const wfReconciled = new WorkflowRunService(daemon);
    (wfReconciled as unknown as { reconcileOpenHoleInteractions(): void }).reconcileOpenHoleInteractions();
    expect(daemon.interactions.get(initialInt!.interactionId)?.briefState).toBe("ready");

    // 3b. Renaming run updates projection metadata, emits workflow.metadata_updated, and updates open workflow_hole summaryLabel.
    const renameRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(run.runId)}/metadata`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "重命名同步测试" }),
      },
    );
    expect(renameRes.status).toBe(200);
    expect(daemon.interactions.get(initialInt!.interactionId)?.summaryLabel).toBe(
      "重命名同步测试",
    );
    const metaUpdatedEvt = busEvents.filter((e) => e.type === "workflow.metadata_updated").at(-1);
    const metaPayload = metaUpdatedEvt?.payload.meta as { title?: string; name?: string } | undefined;
    expect(metaPayload?.title).toBe("重命名同步测试");
    expect(metaPayload?.name).toBe("重命名同步测试");

    // 4. Human responds via POST /api/interactions/:id/respond -> publishes workflow.hole_decision ONCE (no human_responded duplicate).
    const beforeHoleDecisions = busEvents.filter((e) => e.type === "workflow.hole_decision").length;
    const beforeHumanResp = busEvents.filter((e) => e.type === "interaction.human_responded").length;
    const respondRes = await fetch(
      `${conn.url}/api/interactions/${encodeURIComponent(initialInt!.interactionId)}/respond`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: {
            outcome: "selected",
            value: "plan_a",
            optionId: "opt_a",
            reason: "直接进入主队列分析",
            text: "直接进入主队列分析",
          },
        }),
      },
    );
    expect(respondRes.status).toBe(200);
    const afterHoleDecisions = busEvents.filter((e) => e.type === "workflow.hole_decision");
    expect(afterHoleDecisions).toHaveLength(beforeHoleDecisions + 1);
    expect(String(afterHoleDecisions.at(-1)?.payload.decision)).toContain("推荐：采用方案 A (plan_a)");
    expect(String(afterHoleDecisions.at(-1)?.payload.decision)).toContain("补充说明：直接进入主队列分析");
    expect(busEvents.filter((e) => e.type === "interaction.human_responded")).toHaveLength(
      beforeHumanResp,
    );

    // 5. Re-push updated brief and test Developer Options /decision route + fillHole auto-resolve.
    const secondBriefRes = await fetch(`${conn.url}/api/interactions/decision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: run.runId,
        holeSiteId,
        title: "二次确认方案",
        prompt: "请再次确认。",
      }),
    });
    expect(secondBriefRes.status).toBe(201);
    expect(daemon.interactions.get(initialInt!.interactionId)?.status).toBe("pending");

    const directDecisionRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(run.runId)}/holes/${encodeURIComponent(holeSiteId!)}/decision`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "Developer Options approve" }),
      },
    );
    expect(directDecisionRes.status).toBe(200);
    expect(daemon.interactions.get(initialInt!.interactionId)?.status).toBe("answered");

    // Reopen briefly then verify fillHole auto-resolves without emitting workflow.hole_decision.
    await fetch(`${conn.url}/api/interactions/decision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: run.runId,
        holeSiteId,
        title: "填补前检查",
        prompt: "即将填入代码块",
      }),
    });
    const holeDecisionsBeforeFill = busEvents.filter((e) => e.type === "workflow.hole_decision").length;
    const fillRes = wf.fillHole(run.runId, holeSiteId!, 'return { choice: "plan_a" };', "main-agent");
    expect(fillRes.ok).toBe(true);
    const filledInt = daemon.interactions.get(initialInt!.interactionId);
    expect(filledInt?.status).toBe("answered");
    expect(filledInt?.responderId).toBe("agent");
    expect(busEvents.filter((e) => e.type === "workflow.hole_decision")).toHaveLength(
      holeDecisionsBeforeFill,
    );

    const finalSettled = await run.settled;
    expect(finalSettled.status).toBe("completed");

    // 6. Standalone request_decision (no holeSiteId) emits interaction.human_responded upon human answer.
    const standaloneRes = await fetch(`${conn.url}/api/interactions/decision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        parentSessionId: "conv_parent_main_1",
        title: "投稿期刊确认",
        prompt: "是否优先投递 Ageing Research Reviews？",
        options: [{ value: "yes", label: "确认投递", optionId: "opt_yes" }],
      }),
    });
    expect(standaloneRes.status).toBe(201);
    const standaloneJson = (await standaloneRes.json()) as { interaction: { interactionId: string } };
    const humanRespCountBefore = busEvents.filter((e) => e.type === "interaction.human_responded").length;
    const standaloneReply = await fetch(
      `${conn.url}/api/interactions/${encodeURIComponent(standaloneJson.interaction.interactionId)}/respond`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: { outcome: "selected", value: "yes", optionId: "opt_yes" },
        }),
      },
    );
    expect(standaloneReply.status).toBe(200);
    expect(busEvents.filter((e) => e.type === "interaction.human_responded")).toHaveLength(
      humanRespCountBefore + 1,
    );
  });
});
