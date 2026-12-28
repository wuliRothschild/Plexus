import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessAdapter,
  RuntimeDriver,
  SessionRecord,
  TurnOutcome,
} from "@plexus/protocol";
import {
  ANTIGRAVITY_ISOLATED_APP_DATA_NAME,
  PlexusDaemon,
  cleanupPlexusOwnedNativeSessionArtifacts,
  detectIncompleteOrDegenerateTurnOutput,
  fetchWithPreFirstByteRetry,
  isTransientRecoverableTurnError,
  requestUpstreamHttp,
  resolveHarnessSessionIsolation,
  resolvePlexusPaths,
} from "../src/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "plexus-v014-repo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@plexus.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Plexus Test"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "initial content\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeMockAdapter(opts: {
  harnessId: string;
  onTurn: (input: {
    sessionId: string;
    cwd: string;
    prompt: string;
    attempt: number;
    emit: (evt: Parameters<NonNullable<Parameters<RuntimeDriver["sendTurn"]>[1]>>[0]) => void;
  }) => Promise<TurnOutcome>;
  onResume?: (nativeSessionId: string) => void;
}): HarnessAdapter {
  const sessions = new Map<string, SessionRecord>();
  const attempts = new Map<string, number>();

  const runtime: RuntimeDriver = {
    harnessId: opts.harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: () => true,
    spawnSession: async (input) => {
      const now = Date.now();
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: `nat_${input.sessionId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: input.parentSessionId,
        role: input.role,
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(input.sessionId, rec);
      return rec;
    },
    resumeSession: async (input) => {
      opts.onResume?.(input.nativeSessionId);
      const now = Date.now();
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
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
      sessions.set(input.sessionId, rec);
      return rec;
    },
    sendTurn: async (input, onEvent) => {
      const rec = sessions.get(input.sessionId);
      const nextAttempt = (attempts.get(input.sessionId) ?? 0) + 1;
      attempts.set(input.sessionId, nextAttempt);
      return opts.onTurn({
        sessionId: input.sessionId,
        cwd: rec?.cwd ?? ".",
        prompt: input.prompt,
        attempt: nextAttempt,
        emit: (evt) => onEvent?.(evt),
      });
    },
    cancelSession: async (sessionId) => {
      const rec = sessions.get(sessionId);
      if (rec) sessions.set(sessionId, { ...rec, status: "cancelled" });
    },
    getSessionStatus: async (sessionId) => sessions.get(sessionId),
  };

  return {
    capabilities: async () => ({
      harnessId: opts.harnessId,
      tier: "L1",
      available: true,
      supportsLiveStreaming: true,
      supportsMidTurnSteer: false,
      supportsNativeSessionResume: true,
      supportsNativeDeepLink: false,
      supportsNativePermissionHook: false,
      supportsSidecarUi: false,
    }),
    runtime,
  };
}

describe("v0.1.4 zero-timeout gateway, turn recovery, Antigravity isolation, Bridge worktree/run/waitAll & Session lifecycle", () => {
  it("retries pre-first-byte 503/ECONNRESET without retrying 451/400 and streams cleanly via stdlib upstream-http", async () => {
    let calls = 0;
    const srv = createServer((req, res) => {
      calls += 1;
      if (req.url === "/flaky") {
        if (calls === 1) {
          res.socket?.destroy();
          return;
        }
        if (calls === 2) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "temporarily overloaded" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: hello\n\n");
        setTimeout(() => {
          res.end("data: [DONE]\n\n");
        }, 20);
        return;
      }
      res.writeHead(451, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "censorship_blocked" }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const { port } = srv.address() as AddressInfo;

    const okRes = await fetchWithPreFirstByteRetry(
      () => requestUpstreamHttp(`http://127.0.0.1:${port}/flaky`, { method: "POST", body: "{}" }, { env: {} }),
      { maxAttempts: 3, baseDelayMs: 10 },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("data: [DONE]");
    expect(calls).toBe(3);

    calls = 0;
    const blockedRes = await fetchWithPreFirstByteRetry(
      () => requestUpstreamHttp(`http://127.0.0.1:${port}/blocked`, { method: "POST", body: "{}" }, { env: {} }),
      { maxAttempts: 3, baseDelayMs: 10 },
    );
    expect(blockedRes.status).toBe(451);
    expect(calls).toBe(1);
  });

  it("detects empty/DSML/malformed-patch/truncated turns accurately without false positives on normal concise replies", () => {
    expect(
      detectIncompleteOrDegenerateTurnOutput({ text: "", toolCallCount: 4 }),
    ).toMatchObject({ incomplete: true, reason: "empty_after_work" });
    expect(
      detectIncompleteOrDegenerateTurnOutput({ text: "</｜DSML｜ parameter>", toolCallCount: 1 }),
    ).toMatchObject({ incomplete: true, reason: "malformed_tool_markup" });
    expect(
      detectIncompleteOrDegenerateTurnOutput({ text: "<write_file_here>", toolCallCount: 0 }),
    ).toMatchObject({ incomplete: true, reason: "malformed_tool_markup" });
    expect(
      detectIncompleteOrDegenerateTurnOutput({ text: "*** End Patch", toolCallCount: 2 }),
    ).toMatchObject({ incomplete: true, reason: "malformed_tool_markup" });
    expect(
      detectIncompleteOrDegenerateTurnOutput({ text: "< CURRENT? no\n</tag>", toolCallCount: 1 }),
    ).toMatchObject({ incomplete: true, reason: "malformed_tool_markup" });

    // Conservative guard: never false-positive on valid brief replies.
    for (const valid of ["OK", "Done.", "ZETA-9182", "All 12 unit tests pass."]) {
      expect(
        detectIncompleteOrDegenerateTurnOutput({ text: valid, toolCallCount: 5 }),
      ).toEqual({ incomplete: false });
    }

    expect(isTransientRecoverableTurnError("read ECONNRESET")).toBe(true);
    expect(isTransientRecoverableTurnError("HTTP 503 Service Unavailable")).toBe(true);
    expect(isTransientRecoverableTurnError("ACP process exited unexpectedly")).toBe(true);
    expect(isTransientRecoverableTurnError("451 censorship_blocked", "content_blocked")).toBe(false);
    expect(isTransientRecoverableTurnError("401 unauthorized", "auth")).toBe(false);
  });

  it("isolates Antigravity Plexus-owned ACP state via --gemini-dir/--app-data-dir overlay without touching desktop brain and cleans up artifacts", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "plexus-agy-home-"));
    const stateDir = mkdtempSync(join(tmpdir(), "plexus-agy-state-"));
    tempDirs.push(fakeHome, stateDir);

    const realGeminiDir = join(fakeHome, ".gemini");
    const realDesktopAppData = join(realGeminiDir, "antigravity");
    const realAcpDir = join(realGeminiDir, "antigravity-acp");
    mkdirSync(join(realDesktopAppData, "brain", "desktop-conv-1"), { recursive: true });
    mkdirSync(realAcpDir, { recursive: true });
    writeFileSync(join(realGeminiDir, "google_accounts.json"), '{"active":"user@example.com"}');
    writeFileSync(join(realAcpDir, "acp_token.json"), '{"token":"ok"}');
    writeFileSync(join(realDesktopAppData, "brain", "desktop-conv-1", "keep.txt"), "private");

    const iso = resolveHarnessSessionIsolation({
      profile: {
        id: "antigravity",
        command: "agy",
        args: ["acp"],
        transport: "acp-stdio",
      },
      harnessStateDir: stateDir,
      baseEnv: { USERPROFILE: fakeHome, HOME: fakeHome },
      userHomeDir: fakeHome,
    });

    expect(iso.kind).toBe("overlay-home");
    expect(iso.args).toContain("--gemini-dir");
    expect(iso.args).toContain("--app-data-dir");
    expect(iso.args).toContain(ANTIGRAVITY_ISOLATED_APP_DATA_NAME);

    const isoGeminiDir = join(stateDir, "antigravity", "gemini");
    expect(existsSync(join(isoGeminiDir, "google_accounts.json"))).toBe(true);
    expect(existsSync(join(isoGeminiDir, ANTIGRAVITY_ISOLATED_APP_DATA_NAME, "acp_token.json"))).toBe(
      true,
    );
    // Desktop brain MUST NEVER be copied into isolated overlay.
    expect(
      existsSync(join(isoGeminiDir, ANTIGRAVITY_ISOLATED_APP_DATA_NAME, "brain", "desktop-conv-1")),
    ).toBe(false);

    // Cleanup removes isolated Plexus-owned brain dir only.
    const isoConvDir = join(isoGeminiDir, ANTIGRAVITY_ISOLATED_APP_DATA_NAME, "brain", "iso-conv-9");
    mkdirSync(isoConvDir, { recursive: true });
    writeFileSync(join(isoConvDir, "log.txt"), "temp");
    const removed = cleanupPlexusOwnedNativeSessionArtifacts({
      harnessId: "antigravity",
      nativeSessionId: "iso-conv-9",
      plexusOwnedNativeSession: true,
      harnessStateDir: stateDir,
    });
    expect(removed).toContain(isoConvDir);
    expect(existsSync(isoConvDir)).toBe(false);
    expect(existsSync(join(realDesktopAppData, "brain", "desktop-conv-1", "keep.txt"))).toBe(true);
  });

  it("auto-recovers transient ECONNRESET and DSML-garbled outputs in BridgeService with unlimited default timeout", async () => {
    const plexusHome = mkdtempSync(join(tmpdir(), "plexus-v014-home-"));
    const repo = makeTempGitRepo();
    tempDirs.push(plexusHome);

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome }),
      bridge: { transientRetryBaseMs: 10 },
    });
    daemons.push(daemon);

    const conn = await daemon.start();
    const resumedIds: string[] = [];
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "mock-resilient",
        onResume: (nid) => resumedIds.push(nid),
        onTurn: async ({ attempt, emit }) => {
          if (attempt === 1) {
            emit({ kind: "tool_start", data: { toolCallId: "c1", toolName: "read_file" } });
            emit({ kind: "tool_end", data: { toolCallId: "c1", status: "ok" } });
            return {
              status: "failed",
              text: "",
              error: "read ECONNRESET",
              errorClass: "transient",
              toolCallCount: 1,
            };
          }
          if (attempt === 2) {
            return {
              status: "completed",
              text: "</｜DSML｜ parameter>",
              toolCallCount: 1,
            };
          }
          emit({ kind: "token", data: { delta: "Recovered final answer cleanly." } });
          return {
            status: "completed",
            text: "Recovered final answer cleanly.",
            toolCallCount: 1,
          };
        },
      }),
      "mock-resilient",
    );

    expect(daemon.bridge.defaultTimeoutMs).toBe(0);

    const runRes = await daemon.bridge.run({
      harnessId: "mock-resilient",
      prompt: "Analyze parser stability",
      cwd: repo,
      name: "resilient-worker",
      waitTimeoutMs: 15_000,
    });

    expect(runRes.timedOut).toBe(false);
    expect(runRes.status).toBe("idle");
    expect(runRes.result).toBe("Recovered final answer cleanly.");
    expect(runRes.task.timeoutMs).toBe(0);

    // Health endpoint & catalog expose gateway health snapshot cleanly.
    const healthResp = await fetch(`${conn.url}/api/gateway/health`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { ok: boolean; health: unknown[] };
    expect(healthJson.ok).toBe(true);
    expect(Array.isArray(healthJson.health)).toBe(true);
  });

  it("isolates parallel Bridge workers in detached Git worktrees, waits for all with waitAll+includeResults+consumeInbox, and merges/discards cleanly", async () => {
    const plexusHome = mkdtempSync(join(tmpdir(), "plexus-v014-wt-home-"));
    const repo = makeTempGitRepo();
    tempDirs.push(plexusHome);

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome }),
      bridge: { transientRetryBaseMs: 10 },
    });
    daemons.push(daemon);

    await daemon.start();
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "mock-coder",
        onTurn: async ({ cwd, prompt }) => {
          if (prompt.includes("FILE_A")) {
            await new Promise((r) => setTimeout(r, 40));
            writeFileSync(join(cwd, "feature-a.ts"), "export const featureA = 1;\n", "utf8");
            return { status: "completed", text: "Implemented feature A" };
          }
          await new Promise((r) => setTimeout(r, 90));
          writeFileSync(join(cwd, "feature-b.ts"), "export const featureB = 2;\n", "utf8");
          return { status: "completed", text: "Implemented feature B" };
        },
      }),
      "mock-coder",
    );

    const taskA = await daemon.bridge.spawn({
      harnessId: "mock-coder",
      name: "worker-a",
      prompt: "Write FILE_A",
      cwd: repo,
      workspaceMode: "worktree",
      caller: "codex:lead-1",
    });
    const taskB = await daemon.bridge.spawn({
      harnessId: "mock-coder",
      name: "worker-b",
      prompt: "Write FILE_B",
      cwd: repo,
      workspaceMode: "worktree",
      caller: "codex:lead-1",
    });

    expect(taskA.worktreePath).toBeTruthy();
    expect(taskB.worktreePath).toBeTruthy();
    expect(taskA.worktreePath).not.toBe(taskB.worktreePath);
    // Main repo MUST have zero new named branches and remain completely untouched until merge!
    const branches = execFileSync("git", ["branch", "--list"], { cwd: repo, encoding: "utf8" })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(branches).toHaveLength(1);
    expect(existsSync(join(repo, "feature-a.ts"))).toBe(false);
    expect(existsSync(join(repo, "feature-b.ts"))).toBe(false);

    // waitAll waits for BOTH tasks, attaches full results + diff stats, and consumes inbox atomically.
    const waited = await daemon.bridge.wait({
      caller: "codex:lead-1",
      taskIds: [taskA.taskId, taskB.taskId],
      waitAll: true,
      includeResults: true,
      consumeInbox: true,
      timeoutMs: 15_000,
    });
    expect(waited.status).toBe("ready");
    expect(waited.tasks).toHaveLength(2);
    const sumA = waited.tasks!.find((t) => t.taskId === taskA.taskId)!;
    const sumB = waited.tasks!.find((t) => t.taskId === taskB.taskId)!;
    expect(sumA.result).toBe("Implemented feature A");
    expect(sumA.filesChanged?.some((f) => f.includes("feature-a.ts"))).toBe(true);
    expect(sumB.result).toBe("Implemented feature B");
    expect(sumB.filesChanged?.some((f) => f.includes("feature-b.ts"))).toBe(true);

    // Inbox was consumed atomically.
    const postInbox = await daemon.bridge.inbox({ caller: "codex:lead-1" });
    expect(postInbox.items).toHaveLength(0);

    // Dry-run merge of worker-a checks patch without mutating main repo.
    const dryRes = await daemon.bridge.merge(taskA.taskId, {
      caller: "codex:lead-1",
      dryRun: true,
    });
    expect(dryRes.merge.ok).toBe(true);
    expect(dryRes.merge.canApply).toBe(true);
    expect(existsSync(join(repo, "feature-a.ts"))).toBe(false);

    // Real merge applies worker-a into main repo and cleans up its detached worktree.
    const appliedRes = await daemon.bridge.merge(taskA.taskId, {
      caller: "codex:lead-1",
      cleanup: true,
    });
    expect(appliedRes.merge.ok).toBe(true);
    expect(appliedRes.merge.applied).toBe(true);
    expect(appliedRes.merge.cleaned).toBe(true);
    expect(appliedRes.task.workspaceStatus).toBe("merged");
    expect(readFileSync(join(repo, "feature-a.ts"), "utf8")).toContain("featureA = 1");
    expect(existsSync(taskA.worktreePath!)).toBe(false);

    // Discard worker-b removes its worktree without touching main repo.
    const discardRes = await daemon.bridge.merge(taskB.taskId, {
      caller: "codex:lead-1",
      discard: true,
    });
    expect(discardRes.merge.discarded).toBe(true);
    expect(discardRes.task.workspaceStatus).toBe("discarded");
    expect(existsSync(join(repo, "feature-b.ts"))).toBe(false);
    expect(existsSync(taskB.worktreePath!)).toBe(false);
  });

  it("supports standalone session create, rename, branch (per-turn + handoff), and duplicate over HTTP", async () => {
    const plexusHome = mkdtempSync(join(tmpdir(), "plexus-v014-sess-home-"));
    const repo = makeTempGitRepo();
    tempDirs.push(plexusHome);

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome }),
    });
    daemons.push(daemon);

    const conn = await daemon.start();
    const receivedPrompts: Array<{ sessionId: string; prompt: string }> = [];
    daemon.registerAdapter(
      makeMockAdapter({
        harnessId: "mock-chat",
        onTurn: async ({ sessionId, prompt }) => {
          receivedPrompts.push({ sessionId, prompt });
          return { status: "completed", text: `Echo: ${prompt.slice(0, 60)}` };
        },
      }),
      "mock-chat",
    );

    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // 1. Create standalone session
    const createResp = await fetch(`${conn.url}/api/sessions/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-chat",
        title: "Architecture Chat",
        cwd: repo,
      }),
    });
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as { ok: boolean; session: SessionRecord };
    expect(created.ok).toBe(true);
    expect(created.session.role).toBe("Architecture Chat");

    // 2. Rename session
    const renameResp = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(created.session.sessionId)}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ title: "Core Design Session" }),
      },
    );
    expect(renameResp.status).toBe(200);
    const renamed = (await renameResp.json()) as { ok: boolean; session: SessionRecord };
    expect(renamed.session.role).toBe("Core Design Session");

    // Seed two turns on the source session
    await fetch(`${conn.url}/api/sessions/${encodeURIComponent(created.session.sessionId)}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Secret codeword is ALPHA-42" }),
    });
    await fetch(`${conn.url}/api/sessions/${encodeURIComponent(created.session.sessionId)}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Second turn topic BETA-99" }),
    });

    // 3. Branch from turn 0 (should include ALPHA-42 and exclude BETA-99!)
    const branchResp = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(created.session.sessionId)}/branch`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ upToTurnIndex: 0 }),
      },
    );
    expect(branchResp.status).toBe(201);
    const branched = (await branchResp.json()) as {
      ok: boolean;
      session: SessionRecord;
      entries: Array<{ kind: string; text?: string }>;
    };
    expect(branched.session.parentSessionId).toBe(created.session.sessionId);
    const branchedUserTexts = branched.entries
      .filter((e) => e.kind === "user_message")
      .map((e) => e.text ?? "");
    expect(branchedUserTexts).toEqual(["Secret codeword is ALPHA-42"]);

    // Next turn on branched session automatically injects handoff continuity carrying ALPHA-42.
    await fetch(`${conn.url}/api/sessions/${encodeURIComponent(branched.session.sessionId)}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "What was my codeword?" }),
    });
    const branchPrompt = receivedPrompts.find((p) => p.sessionId === branched.session.sessionId);
    expect(branchPrompt?.prompt).toContain("ALPHA-42");
    expect(branchPrompt?.prompt).not.toContain("BETA-99");

    // 4. Duplicate full session cleanly without altering original.
    const dupResp = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(created.session.sessionId)}/duplicate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      },
    );
    expect(dupResp.status).toBe(201);
    const duplicated = (await dupResp.json()) as {
      ok: boolean;
      session: SessionRecord;
      entries: Array<{ kind: string; text?: string }>;
    };
    expect(duplicated.session.sessionId).not.toBe(created.session.sessionId);
    expect(duplicated.session.role).toContain("Copy");
    expect(duplicated.entries.filter((e) => e.kind === "user_message")).toHaveLength(2);
  });
});
