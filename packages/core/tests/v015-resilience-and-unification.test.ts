import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatModelRef,
  type AdapterCapabilities,
  type HarnessAdapter,
  type RuntimeDriver,
  type SessionRecord,
  type TurnOutcome,
} from "@plexus/protocol";
import {
  GroupService,
  KanbanService,
  PlexusDaemon,
  ResourcePoolRegistry,
  TeamworkService,
  WorkflowRunService,
  buildImportedCacheFromJournal,
  registerWorkflowRoutes,
  resolvePlexusPaths,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "plexus-v015-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createIsolatedDaemon(home: string) {
  const daemon = new PlexusDaemon({
    paths: resolvePlexusPaths({ plexusHome: home, cwd: home }),
    port: 0,
    enableLock: false,
  });
  const workflows = new WorkflowRunService(daemon);
  const kanban = new KanbanService(daemon);
  const groups = new GroupService(daemon, kanban);
  const teamwork = new TeamworkService(daemon);
  registerWorkflowRoutes(daemon, workflows);
  kanban.registerRoutes(daemon);
  groups.registerRoutes(daemon);
  teamwork.registerRoutes(daemon, { kanban });
  cleanups.push(async () => {
    await groups.dispose();
    await daemon.stop();
  });
  return { daemon, workflows, kanban, groups, teamwork };
}

function makeAdapter(opts: {
  harnessId: string;
  onTurn: (input: {
    sessionId: string;
    prompt: string;
    attempt: number;
  }) => Promise<TurnOutcome>;
  onTerminate?: (sessionId: string) => void;
  onResume?: (sessionId: string, nativeSessionId: string) => void;
}): HarnessAdapter {
  const sessions = new Map<string, SessionRecord>();
  const attempts = new Map<string, number>();

  const runtime: RuntimeDriver = {
    harnessId: opts.harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: (target) => target.harnessId === opts.harnessId,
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
      opts.onResume?.(input.sessionId, input.nativeSessionId);
      const now = Date.now();
      const rec: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget ?? {
          harnessId: opts.harnessId,
          providerId: opts.harnessId,
          modelId: "default",
        },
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
    sendTurn: async (input) => {
      const next = (attempts.get(input.sessionId) ?? 0) + 1;
      attempts.set(input.sessionId, next);
      return opts.onTurn({ sessionId: input.sessionId, prompt: input.prompt, attempt: next });
    },
    cancelSession: async (sessionId) => {
      const rec = sessions.get(sessionId);
      if (rec) sessions.set(sessionId, { ...rec, status: "cancelled" });
    },
    terminateSession: async (sessionId) => {
      opts.onTerminate?.(sessionId);
      sessions.delete(sessionId);
    },
    getSessionStatus: async (sessionId) => sessions.get(sessionId),
  };

  const caps: AdapterCapabilities = {
    harnessId: opts.harnessId,
    displayName: opts.harnessId,
    tier: "L1",
    supportsSpawn: true,
    supportsResume: true,
    supportsCancel: true,
    supportsSteer: false,
    supportsStreaming: true,
    supportsModelOverride: true,
    supportsMcp: true,
    supportsNativeDeepLink: false,
    supportsNativeSessionOpen: false,
  };

  return {
    capabilities: async () => caps,
    runtime,
  };
}

describe("v0.1.5 resilience, live-tail streams, concurrency unlatching, Codex lock release & unified CRUD", () => {
  it("pauses safely on Antigravity plan-model EOF banner and supports in-place resume", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);

    let callCount = 0;
    daemon.registerAdapter(
      makeAdapter({
        harnessId: "antigravity",
        onTurn: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              status: "completed",
              text: "⚠ failed to construct executor: plan model not specified; you must specify a valid model",
            };
          }
          return {
            status: "completed",
            text: JSON.stringify({ ok: true }),
          };
        },
      }),
      "antigravity",
    );

    await daemon.start();
    const script = `
phase("Check");
const w = agent("Checker");
const res = await w.ask<{ ok: boolean }>("Run check");
return res;
`;
    const handle = await workflows.launch({
      scriptText: script,
      cwd: home,
      name: "AGY EOF Resilience",
      confirmed: true,
      defaultModel: "antigravity:antigravity/gemini-4-hydrogen-medium",
    });

    const settled = await handle.settled;
    expect(settled.status).toBe("stopped");
    if (settled.status === "stopped") {
      expect(settled.reason).toBe("provider");
    }

    const resumed = await workflows.resume(handle.runId, {
      defaultModel: "antigravity:antigravity/gemini-4-hydrogen-medium",
    });
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      const done = await resumed.handle.settled;
      expect(done.status).toBe("completed");
    }
  });

  it("allows lowering then raising workflow concurrency on cold runs without overwriting projection skeletons and unblocks ResourcePoolRegistry waiters", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);

    daemon.registerAdapter(
      makeAdapter({
        harnessId: "dsh",
        onTurn: async () => ({
          status: "completed",
          text: JSON.stringify({ done: true }),
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        }),
      }),
      "dsh",
    );
    await daemon.start();

    const script = `
phase("Run");
const w = agent("Worker");
const out = await w.ask<{ done: boolean }>("Do work");
return out;
`;
    const handle = await workflows.launch({
      scriptText: script,
      cwd: home,
      maxConcurrency: 4,
      confirmed: true,
      defaultModel: "dsh:dsh/mock-model",
    });
    await handle.settled;

    // Simulate a cold/stopped run (force status stopped for offline settings test).
    daemon.journal.updateRunStatus(handle.runId, "stopped", { stopReason: "user" });

    // Lower 4 -> 2, then raise 2 -> 6 via HTTP PATCH /api/workflows/:id/settings
    const headers = {
      Authorization: `Bearer ${daemon.bearerToken}`,
      "Content-Type": "application/json",
    };
    const r1 = await fetch(`${daemon.url}/api/workflows/${handle.runId}/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxConcurrency: 2 }),
    });
    const j1 = (await r1.json()) as {
      ok: boolean;
      maxConcurrency: number;
      projection?: {
        concurrency?: { limit?: number };
        actors?: Array<{ sessionId?: string }>;
        nodes?: Array<{ turn?: number }>;
      };
    };
    expect(r1.status).toBe(200);
    expect(j1.maxConcurrency).toBe(2);
    expect(j1.projection?.concurrency?.limit).toBe(2);
    expect(j1.projection?.actors?.[0]?.sessionId).toBeTruthy();

    const r2 = await fetch(`${daemon.url}/api/workflows/${handle.runId}/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxConcurrency: 6 }),
    });
    const j2 = (await r2.json()) as {
      ok: boolean;
      maxConcurrency: number;
      projection?: { concurrency?: { limit?: number } };
    };
    expect(r2.status).toBe(200);
    expect(j2.maxConcurrency).toBe(6);
    expect(j2.projection?.concurrency?.limit).toBe(6);
    expect(daemon.journal.getRun(handle.runId)?.caps.maxConcurrency).toBe(6);

    // Non-head-of-line-blocking pool test: waiter A wants limit 1 (cannot run while 1 active),
    // waiter B wants limit 3 (CAN run immediately while 1 active).
    const pools = new ResourcePoolRegistry();
    const rel1 = await pools.acquire("p", 3);
    let bAcquired = false;
    const pA = pools.acquire("p", 1);
    const pB = pools.acquire("p", 3).then((rel) => {
      bAcquired = true;
      return rel;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(bAcquired).toBe(true);
    const relB = await pB;
    rel1.release();
    relB.release();
    const relA = await pA;
    relA.release();
    await pools.dispose();
  });

  it("defaults /ws and /events live streams to live tail without replaying old history while honoring explicit numeric afterSeq", async () => {
    const home = makeTempHome();
    const { daemon } = createIsolatedDaemon(home);
    await daemon.start();

    for (let i = 1; i <= 5; i += 1) {
      daemon.bus.publish({
        scope: "global",
        type: "test.historical",
        payload: { idx: i },
      });
    }

    const healthRes = await fetch(`${daemon.url}/api/health`, {
      headers: { Authorization: `Bearer ${daemon.bearerToken}` },
    });
    const health = (await healthRes.json()) as { latestSequence: number };
    expect(health.latestSequence).toBeGreaterThanOrEqual(5);

    const receivedLive: Array<{ sequence: number; type: string }> = [];
    const ws = new WebSocket(
      `${daemon.wsUrl}?token=${encodeURIComponent(daemon.bearerToken)}&afterSeq=latest`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        kind?: string;
        event?: { sequence: number; type: string };
      };
      if (msg.kind === "bus_event" && msg.event) receivedLive.push(msg.event);
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(receivedLive).toHaveLength(0);

    daemon.bus.publish({
      scope: "global",
      type: "test.live_after_connect",
      payload: { fresh: true },
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedLive.map((e) => e.type)).toEqual(["test.live_after_connect"]);
    ws.close();
  });

  it("cascades 1:1 Kanban board deletion when deleting a Group, and supports Kanban & Teamwork rename/delete", async () => {
    const home = makeTempHome();
    const { daemon, kanban, groups, teamwork } = createIsolatedDaemon(home);
    await daemon.start();
    const headers = {
      Authorization: `Bearer ${daemon.bearerToken}`,
      "Content-Type": "application/json",
    };

    // 1. Group delete cascades its owned 1:1 Kanban board.
    const grp = groups.createGroup({ name: "Alpha Room", cwd: home });
    expect(kanban.getBoard(grp.boardId)).toBeDefined();

    const delGrpRes = await fetch(`${daemon.url}/api/groups/${grp.id}`, {
      method: "DELETE",
      headers,
    });
    const delGrpJson = (await delGrpRes.json()) as {
      ok: boolean;
      deleted: boolean;
      deletedBoardId?: string;
    };
    expect(delGrpRes.status).toBe(200);
    expect(delGrpJson.deleted).toBe(true);
    expect(delGrpJson.deletedBoardId).toBe(grp.boardId);
    expect(kanban.getBoard(grp.boardId)).toBeUndefined();

    // 2. Standalone Kanban rename & delete
    const board = kanban.createBoard({ name: "Sprint 1", cwd: home });
    const renBoardRes = await fetch(`${daemon.url}/api/kanban/boards/${board.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "Sprint 1 Renamed" }),
    });
    expect(renBoardRes.status).toBe(200);
    expect(kanban.getBoard(board.id)?.name).toBe("Sprint 1 Renamed");

    const delBoardRes = await fetch(`${daemon.url}/api/kanban/boards/${board.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delBoardRes.status).toBe(200);
    expect(kanban.getBoard(board.id)).toBeUndefined();

    // 3. Teamwork rename & delete
    const team = await teamwork.createRun({ title: "Release Pipeline", cwd: home });
    const renTeamRes = await fetch(`${daemon.url}/api/teamwork/runs/${team.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "Release Pipeline v2" }),
    });
    expect(renTeamRes.status).toBe(200);
    expect(teamwork.getRun(team.id)?.title).toBe("Release Pipeline v2");

    const delTeamRes = await fetch(`${daemon.url}/api/teamwork/runs/${team.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delTeamRes.status).toBe(200);
    expect(teamwork.getRun(team.id)).toBeUndefined();
  });

  it("releases idle Codex app-server handle after each Group turn and branches session cleanly at arbitrary transcript seq", async () => {
    const home = makeTempHome();
    const { daemon, groups } = createIsolatedDaemon(home);

    const terminated: string[] = [];
    const resumed: string[] = [];
    daemon.registerAdapter(
      makeAdapter({
        harnessId: "codex",
        onResume: (sid) => resumed.push(sid),
        onTerminate: (sid) => terminated.push(sid),
        onTurn: async () => ({ status: "completed", text: "Roger from Codex." }),
      }),
      "codex",
    );
    await daemon.start();

    const grp = groups.createGroup({
      name: "Codex Lock Test",
      cwd: home,
      members: [
        {
          alias: "codex-1",
          harnessId: "codex",
          nativeSessionId: "019d9224-a210-79a0-b749-cc68523e7588",
          cwd: home,
        },
      ],
    });
    groups.postMessage(grp.id, {
      fromKind: "user",
      body: "@codex-1 confirm wakeup",
    });

    // Wait for async group wakeup + finally cleanup.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && terminated.length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(resumed.length).toBeGreaterThanOrEqual(1);
    expect(terminated.length).toBeGreaterThanOrEqual(1);

    // Branch session at exact mid-turn transcript seq (after reasoning entry).
    const now = Date.now();
    daemon.sessions.upsert(
      {
        sessionId: "sess_src_1",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-5" },
        cwd: home,
        workspaceMode: "inherit",
        status: "idle",
        role: "Architect",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "session:sess_src_1" },
    );
    const e1 = daemon.transcripts.append(
      { sessionId: "sess_src_1", turnIndex: 0, timestamp: now, kind: "user_message", text: "Inspect bug" },
      { scopeId: "session:sess_src_1" },
    );
    const e2 = daemon.transcripts.append(
      { sessionId: "sess_src_1", turnIndex: 0, timestamp: now + 1, kind: "reasoning", text: "Checking writer lock" },
      { scopeId: "session:sess_src_1" },
    );
    daemon.transcripts.append(
      { sessionId: "sess_src_1", turnIndex: 0, timestamp: now + 2, kind: "text", text: "Final answer later" },
      { scopeId: "session:sess_src_1" },
    );
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);

    const branchRes = await fetch(`${daemon.url}/api/sessions/sess_src_1/branch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ upToSeq: e2.seq }),
    });
    expect(branchRes.status).toBe(201);
    const branchJson = (await branchRes.json()) as {
      ok: boolean;
      session: SessionRecord;
      entries: Array<{ kind: string; text?: string }>;
    };
    expect(branchJson.ok).toBe(true);
    // Copied user_message + reasoning + system_notice (did NOT copy seq 3 text!)
    expect(branchJson.entries.some((e) => e.kind === "reasoning")).toBe(true);
    expect(branchJson.entries.some((e) => e.kind === "text" && e.text === "Final answer later")).toBe(false);
  });

  it("keeps successor runs resumable and amendable with 100% cache preservation after deleting superseded predecessors (clean deleteRun + legacy orphaned DB) and returns structured HTTP errors", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);

    const callsByPrompt = new Map<string, number>();
    let failStepD = false;

    daemon.registerAdapter(
      makeAdapter({
        harnessId: "codex",
        onTurn: async ({ prompt }) => {
          const match = /STEP:([A-Z0-9_-]+)/.exec(prompt);
          const key = match?.[1] ?? "OTHER";
          callsByPrompt.set(key, (callsByPrompt.get(key) ?? 0) + 1);
          if (key === "D" && failStepD) {
            return {
              status: "failed",
              error: "429 Too Many Requests: quota exhausted",
            };
          }
          return {
            status: "completed",
            text: `RESULT_${key}`,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      }),
      "codex",
    );
    await daemon.start();

    const waitForRunStatus = async (runId: string, targets: string[], timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const rec = daemon.journal.getRun(runId);
        if (rec && targets.includes(rec.status)) return rec;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for ${runId} to reach ${targets.join("/")}; got ${daemon.journal.getRun(runId)?.status}`);
    };

    const scriptR0 = `
      const a = agent("actorA", { model: model("codex/gpt-5") });
      const rA = await a.ask("STEP:A");
      const b = agent("actorB", { model: model("codex/gpt-5") });
      const rB = await b.ask("STEP:B");
      return { rA, rB };
    `;
    const scriptR1 = `
      const a = agent("actorA", { model: model("codex/gpt-5") });
      const rA = await a.ask("STEP:A");
      const c = agent("actorC", { model: model("codex/gpt-5") });
      const rC = await c.ask("STEP:C");
      return { rA, rC };
    `;
    const scriptR2 = `
      const a = agent("actorA", { model: model("codex/gpt-5") });
      const rA = await a.ask("STEP:A");
      const c = agent("actorC", { model: model("codex/gpt-5") });
      const rC = await c.ask("STEP:C");
      const d = agent("actorD", { model: model("codex/gpt-5") });
      const rD = await d.ask("STEP:D");
      return { rA, rC, rD };
    `;
    const scriptR3 = `
      const a = agent("actorA", { model: model("codex/gpt-5") });
      const rA = await a.ask("STEP:A");
      const c = agent("actorC", { model: model("codex/gpt-5") });
      const rC = await c.ask("STEP:C");
      const d = agent("actorD", { model: model("codex/gpt-5") });
      const rD = await d.ask("STEP:D");
      const e = agent("actorE", { model: model("codex/gpt-5") });
      const rE = await e.ask("STEP:E");
      return { rA, rC, rD, rE };
    `;

    // ------------------------------------------------------------------
    // Scenario 1: R0 -> amend -> R1 -> amend -> R2 (provider stop) -> deleteRun(R1) -> resume(R2) -> amend(R2)->R3
    // ------------------------------------------------------------------
    const r0Handle = await workflows.launch({
      scriptText: scriptR0,
      cwd: home,
      name: "Chain R0",
      confirmed: true,
    });
    expect((await r0Handle.settled).status).toBe("completed");
    expect(callsByPrompt.get("A")).toBe(1);
    expect(callsByPrompt.get("B")).toBe(1);

    const r1Handle = await workflows.amend(r0Handle.runId, scriptR1, { name: "Chain R1" });
    expect((await r1Handle.settled).status).toBe("completed");
    expect(callsByPrompt.get("A")).toBe(1); // Cache hit from R0
    expect(callsByPrompt.get("C")).toBe(1); // Executed live in R1

    failStepD = true;
    const r2Handle = await workflows.amend(r1Handle.runId, scriptR2, { name: "Chain R2" });
    const r2Stopped = await r2Handle.settled;
    expect(r2Stopped.status).toBe("stopped");
    expect(daemon.journal.getRun(r2Handle.runId)?.stopReason).toBe("provider");
    expect(callsByPrompt.get("A")).toBe(1); // Cached in R2
    expect(callsByPrompt.get("C")).toBe(1); // Cached in R2
    expect(callsByPrompt.get("D")).toBe(1); // Hit provider stop

    // Delete superseded middle run R1 via HTTP DELETE
    const delRes = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(r1Handle.runId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${daemon.bearerToken}` },
      },
    );
    expect(delRes.status).toBe(200);

    // Verify clean lineage detachment, resolvedModel backfill, and inherited R1 session ownership transfer onto R2
    expect(daemon.journal.getRun(r1Handle.runId)).toBeUndefined();
    expect(daemon.journal.getRun(r2Handle.runId)?.resumedFrom).toBeUndefined();
    expect(daemon.journal.getRun(r0Handle.runId)?.supersededBy).toBeUndefined();
    const r2ActorsAfterDel = daemon.journal.listActors(r2Handle.runId, { withPersona: false });
    const r2ActorA = r2ActorsAfterDel.find((a) => a.name === "actorA");
    const r2ActorC = r2ActorsAfterDel.find((a) => a.name === "actorC");
    // actorA's live session still belongs to surviving R0, whereas actorC's R1 session transferred to R2!
    expect(r2ActorA?.sessionId).toBeUndefined();
    expect(r2ActorA?.resolvedModel).toBe("codex:codex/gpt-5");
    expect(r2ActorC?.sessionId).toBeTruthy();
    expect(daemon.sessions.get(r2ActorC!.sessionId!)?.scopeId).toBe(`run:${r2Handle.runId}`);
    expect(r2ActorC?.resolvedModel).toBe("codex:codex/gpt-5");

    // Resume R2 after R1 deletion: must return 202 (never 400 PredecessorNotFound) and replay A & C from cache!
    failStepD = false;
    const resumeR2Res = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(r2Handle.runId)}/resume`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(resumeR2Res.status).toBe(202);
    await waitForRunStatus(r2Handle.runId, ["completed"]);
    expect(callsByPrompt.get("A")).toBe(1); // Still 1!
    expect(callsByPrompt.get("C")).toBe(1); // Still 1!
    expect(callsByPrompt.get("D")).toBe(2); // Retried once and succeeded

    // Amend R2 -> R3 after R1 was deleted: must preserve 100% of A, C, and D cache entries!
    const amendR2Res = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(r2Handle.runId)}/amend`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scriptText: scriptR3, name: "Chain R3" }),
      },
    );
    expect(amendR2Res.status).toBe(202);
    const amendR2Json = (await amendR2Res.json()) as { ok: boolean; runId: string };
    expect(amendR2Json.ok).toBe(true);
    await waitForRunStatus(amendR2Json.runId, ["completed"]);
    expect(callsByPrompt.get("A")).toBe(1); // Still 1!
    expect(callsByPrompt.get("C")).toBe(1); // Still 1!
    expect(callsByPrompt.get("D")).toBe(2); // Still 2!
    expect(callsByPrompt.get("E")).toBe(1); // Only new actor E ran live!

    // ------------------------------------------------------------------
    // Scenario 2: Legacy already-orphaned DB (raw SQL deleted L1 leaving L2.resumed_from dangling & dwf_actor.resolved_model NULL)
    // ------------------------------------------------------------------
    callsByPrompt.clear();
    const l0 = await workflows.launch({
      scriptText: scriptR0,
      cwd: home,
      name: "Legacy L0",
      confirmed: true,
    });
    expect((await l0.settled).status).toBe("completed");
    const l1 = await workflows.amend(l0.runId, scriptR1, { name: "Legacy L1" });
    expect((await l1.settled).status).toBe("completed");

    failStepD = true;
    const l2 = await workflows.amend(l1.runId, scriptR2, { name: "Legacy L2" });
    expect((await l2.settled).status).toBe("stopped");
    expect(callsByPrompt.get("A")).toBe(1);
    expect(callsByPrompt.get("C")).toBe(1);
    expect(callsByPrompt.get("D")).toBe(1);

    // Simulate legacy deleteRun(L1) by deleting L1 directly in SQL without detaching L2.resumed_from or backfilling L2 actors.
    daemon.db.run(`DELETE FROM dwf_run WHERE run_id = ?`, l1.runId);
    daemon.db.run(`DELETE FROM plexus_sessions WHERE scope_id = ?`, `run:${l1.runId}`);
    expect(daemon.journal.getRun(l2.runId)?.resumedFrom).toBe(l1.runId);

    // Verify buildImportedCacheFromJournal on legacy orphaned L2 preserves BOTH actorA (recovering L0's live session & model) AND actorC (deleted L1 session, entries intact)!
    const builtL2 = buildImportedCacheFromJournal(daemon.journal, l2.runId, {
      lookupSession: (sid) => {
        const s = daemon.sessions.get(sid);
        if (!s) return { exists: false };
        const mt = s.modelTarget;
        const resolvedModel = mt?.modelId
          ? formatModelRef({
              ...(mt.harnessId ? { harnessId: mt.harnessId } : { harnessId: s.harnessId }),
              ...(mt.providerId ? { providerId: mt.providerId } : {}),
              modelId: mt.modelId,
            })
          : undefined;
        return { exists: true, ...(resolvedModel ? { resolvedModel } : {}) };
      },
    });
    const candA = builtL2.importedCache.actors.get("actorA");
    const candC = builtL2.importedCache.actors.get("actorC");
    expect(candA?.entries).toHaveLength(1);
    expect(candA?.transcriptSourceSessionId).toContain(l0.runId);
    expect(candA?.resolvedModel).toBe("codex:codex/gpt-5");
    expect(candC?.entries).toHaveLength(1);
    expect(candC?.transcriptSourceSessionId).toBeUndefined(); // Deleted L1 session is not emitted as a broken link

    // Resume legacy orphaned L2 via HTTP POST /resume -> 202 (never 400!)
    failStepD = false;
    const resumeL2Res = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(l2.runId)}/resume`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(resumeL2Res.status).toBe(202);
    await waitForRunStatus(l2.runId, ["completed"]);
    expect(callsByPrompt.get("A")).toBe(1); // Zero redundant runs!
    expect(callsByPrompt.get("C")).toBe(1); // Zero redundant runs!
    expect(callsByPrompt.get("D")).toBe(2);

    // Amend legacy orphaned L2 -> L3 -> 202 with 100% cache preservation!
    const amendL2Res = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(l2.runId)}/amend`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scriptText: scriptR3, name: "Legacy L3" }),
      },
    );
    expect(amendL2Res.status).toBe(202);
    const amendL2Json = (await amendL2Res.json()) as { ok: boolean; runId: string };
    await waitForRunStatus(amendL2Json.runId, ["completed"]);
    expect(callsByPrompt.get("A")).toBe(1);
    expect(callsByPrompt.get("C")).toBe(1);
    expect(callsByPrompt.get("D")).toBe(2);
    expect(callsByPrompt.get("E")).toBe(1);

    // ------------------------------------------------------------------
    // Scenario 3: Structured HTTP error payloads on /resume and /amend
    // ------------------------------------------------------------------
    const missingResume = await fetch(
      `${daemon.url}/api/workflows/dwfrun_nonexistent/resume`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(missingResume.status).toBe(404);
    expect(await missingResume.json()).toMatchObject({
      ok: false,
      code: "not_found",
      error: expect.stringContaining("not found"),
      message: expect.stringContaining("not found"),
    });

    const missingAmend = await fetch(
      `${daemon.url}/api/workflows/dwfrun_nonexistent/amend`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scriptText: scriptR0 }),
      },
    );
    expect(missingAmend.status).toBe(404);
    expect(await missingAmend.json()).toMatchObject({
      ok: false,
      code: "PredecessorNotFound",
      error: expect.stringContaining("not found"),
      message: expect.stringContaining("not found"),
    });
  }, 30_000);

  it("honors changed persona.model and subagentModel on workflow amend across harnesses without stale seed.resolvedModel or cross-model inFlight carry", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);

    const observed: Array<{ harnessId: string; step: string; model: string; prompt: string }> = [];
    let stallInFlight = true;

    const makeHarnessHandler = (harnessId: string) =>
      makeAdapter({
        harnessId,
        onTurn: async ({ sessionId, prompt }) => {
          const matches = [...prompt.matchAll(/STEP:([A-Z0-9_-]+)/g)];
          const step = matches.length > 0 ? matches[matches.length - 1]![1]! : "OTHER";
          const sess = daemon.sessions.get(sessionId);
          const model = sess?.modelTarget.modelId ?? "unknown";
          observed.push({ harnessId, step, model, prompt });
          if (harnessId === "dsh" && (step === "INFLIGHT" || step === "P2") && stallInFlight) {
            return {
              status: "failed",
              error: "429 Too Many Requests: quota exhausted",
            };
          }
          return {
            status: "completed",
            text: `${harnessId}:${model}:${step}`,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      });

    daemon.registerAdapter(makeHarnessHandler("dsh"), "dsh");
    daemon.registerAdapter(makeHarnessHandler("antigravity"), "antigravity");
    await daemon.start();

    const scriptPred = `
      const done = agent("actorDone", { model: model("dsh/deepseek-flash") });
      const rDone = await done.ask("STEP:DONE");
      const prefix = agent("actorPrefix", { model: model("dsh/deepseek-flash") });
      const rP1 = await prefix.ask("STEP:P1");
      const live = agent("actorLive", { model: model("dsh/deepseek-flash") });
      const [rP2, rLive] = await Promise.all([
        prefix.ask("STEP:P2"),
        live.ask("STEP:INFLIGHT"),
      ]);
      return { rDone, rP1, rP2, rLive };
    `;

    // 1. Predecessor settles with actorDone & actorPrefix(P1) completed, while actorPrefix(P2) and actorLive(INFLIGHT) are still running/in-flight on dsh.
    const r1 = await workflows.launch({
      scriptText: scriptPred,
      cwd: home,
      name: "Amend Model Pred",
      confirmed: true,
    });
    const r1Settled = await r1.settled;
    expect(r1Settled.status).toBe("stopped");
    expect(daemon.journal.getRun(r1.runId)?.stopReason).toBe("provider");

    // 2. Amend switches actorPrefix and actorLive to antigravity/gemini-helium-xhigh (cross-harness!)
    const scriptAmended = `
      const done = agent("actorDone", { model: model("dsh/deepseek-flash") });
      const rDone = await done.ask("STEP:DONE");
      const prefix = agent("actorPrefix", { model: model("antigravity/gemini-helium-xhigh") });
      const rP1 = await prefix.ask("STEP:P1");
      const live = agent("actorLive", { model: model("antigravity/gemini-helium-xhigh") });
      const [rP2, rLive] = await Promise.all([
        prefix.ask("STEP:P2"),
        live.ask("STEP:INFLIGHT"),
      ]);
      return { rDone, rP1, rP2, rLive };
    `;

    observed.length = 0;
    stallInFlight = false;
    const r2 = await workflows.amend(r1.runId, scriptAmended, { name: "Amend Model Next" });
    const r2Settled = await r2.settled;
    expect(r2Settled.status).toBe("completed");
    if (r2Settled.status === "completed") {
      expect(r2Settled.artifact).toEqual({
        rDone: "dsh:deepseek-flash:DONE",
        rP1: "dsh:deepseek-flash:P1", // Completed prefix hit cache!
        rP2: "antigravity:gemini-helium-xhigh:P2", // Switched to antigravity!
        rLive: "antigravity:gemini-helium-xhigh:INFLIGHT", // Switched to antigravity!
      });
    }

    // Zero re-runs for DONE and P1; P2 and INFLIGHT executed strictly on antigravity!
    expect(observed.map(({ harnessId, step, model }) => ({ harnessId, step, model }))).toEqual(
      expect.arrayContaining([
        { harnessId: "antigravity", step: "P2", model: "gemini-helium-xhigh" },
        { harnessId: "antigravity", step: "INFLIGHT", model: "gemini-helium-xhigh" },
      ]),
    );
    expect(observed).toHaveLength(2);

    // G2-08: Cross-harness A1 amend MUST genuinely deliver P1's settled prefix context into
    // the new harness's first prompt for P2, without leaking unconsumed suffix turns!
    const p2Observed = observed.find((o) => o.step === "P2");
    expect(p2Observed?.prompt).toContain("STEP:P1");
    expect(p2Observed?.prompt).toContain("dsh:deepseek-flash:P1");
    expect(p2Observed?.prompt).not.toContain("STEP:INFLIGHT");

    // Verify persisted session for actorLive uses antigravity and has NO stale dsh seedSourceSessionId
    const r2Actors = daemon.journal.listActors(r2.runId, { withPersona: false });
    const liveActor = r2Actors.find((a) => a.name === "actorLive");
    const prefixActor = r2Actors.find((a) => a.name === "actorPrefix");
    expect(liveActor?.resolvedModel).toBe("antigravity:antigravity/gemini-helium-xhigh");
    expect(prefixActor?.resolvedModel).toBe("antigravity:antigravity/gemini-helium-xhigh");
    const liveSessMeta = liveActor?.sessionId
      ? daemon.sessions.getWithMetadata(liveActor.sessionId)
      : undefined;
    expect(liveSessMeta?.session.harnessId).toBe("antigravity");
    expect(liveSessMeta?.metadata.seedSourceSessionId).toBeUndefined();

    // 3. Also verify amend with explicit run-level `subagentModel` overrides inherited seed pin for unpinned actors
    const unpinnedScript = `
      const flex = agent("actorFlex");
      const r1 = await flex.ask("STEP:FLEX1");
      const r2 = await flex.ask("STEP:FLEX2");
      return { r1, r2 };
    `;
    const u1 = await workflows.launch({
      scriptText: unpinnedScript,
      cwd: home,
      name: "Unpinned Pred",
      subagentModel: "dsh/deepseek-flash",
      confirmed: true,
    });
    expect((await u1.settled).status).toBe("completed");

    observed.length = 0;
    const unpinnedScript2 = `
      const flex = agent("actorFlex");
      const r1 = await flex.ask("STEP:FLEX1");
      const r2 = await flex.ask("STEP:FLEX2_NEW");
      return { r1, r2 };
    `;
    const u2 = await workflows.amend(u1.runId, unpinnedScript2, {
      name: "Unpinned Amended",
      subagentModel: "antigravity/gemini-helium-xhigh",
    });
    const u2Settled = await u2.settled;
    expect(u2Settled.status).toBe("completed");
    if (u2Settled.status === "completed") {
      expect(u2Settled.artifact).toEqual({
        r1: "dsh:deepseek-flash:FLEX1", // Cached!
        r2: "antigravity:gemini-helium-xhigh:FLEX2_NEW", // Ran on new subagentModel!
      });
    }
    expect(observed.map(({ harnessId, step, model }) => ({ harnessId, step, model }))).toEqual([
      { harnessId: "antigravity", step: "FLEX2_NEW", model: "gemini-helium-xhigh" },
    ]);
    expect(observed[0]?.prompt).toContain("STEP:FLEX1");
    expect(observed[0]?.prompt).toContain("dsh:deepseek-flash:FLEX1");
  }, 30_000);

  it("returns structured 409 already_resolved with authoritative interaction on stale respond and cancels orphan run escalations on boot", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);
    await daemon.start();

    // 1. Raise a broker_escalation and cancel it on backend, then submit a stale UI response
    const esc = daemon.broker.raiseEscalation({
      scope: "run:dwfrun_stale_test",
      actorId: "actor#1@1",
      actorName: "Reviewer-5",
      question: "Paused on provider error",
      options: [{ value: "retry", label: "Retry" }],
    });
    expect(daemon.broker.cancelEscalation(esc.qid, "All sibling tasks finished")).toBe(true);

    const res409 = await fetch(
      `${daemon.url}/api/interactions/${encodeURIComponent(esc.qid)}/respond`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ outcome: "cancelled" }),
      },
    );
    expect(res409.status).toBe(409);
    const body409 = (await res409.json()) as {
      ok: boolean;
      code: string;
      interaction: { interactionId: string; status: string };
    };
    expect(body409.ok).toBe(false);
    expect(body409.code).toBe("already_resolved");
    expect(body409.interaction.interactionId).toBe(esc.qid);
    expect(body409.interaction.status).toBe("cancelled");

    // 2. GET /api/interactions includes latestSequence watermark alongside authoritative records
    const listRes = await fetch(`${daemon.url}/api/interactions`, {
      headers: { Authorization: `Bearer ${daemon.bearerToken}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      interactions: Array<{ interactionId: string; status: string }>;
      latestSequence: number;
    };
    expect(typeof listJson.latestSequence).toBe("number");
    expect(listJson.latestSequence).toBeGreaterThan(0);
    expect(listJson.interactions.find((i) => i.interactionId === esc.qid)?.status).toBe("cancelled");

    // 3. Orphan recovery on boot cancels leftover broker_escalation interactions for interrupted runs while preserving workflow_hole
    daemon.journal.createRun({
      runId: "dwfrun_orphan_esc",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
      scriptText: "return 1;",
      scriptHash: "hash-orphan",
    });
    const orphanEsc = daemon.broker.raiseEscalation({
      scope: "run:dwfrun_orphan_esc",
      actorId: "actor#1@1",
      actorName: "OrphanWorker",
      question: "Stuck before daemon crash",
    });
    const survivingHole = daemon.interactions.upsert({
      scope: "run:dwfrun_orphan_esc",
      sourceKind: "workflow_hole",
      sessionId: "dwfrun_orphan_esc",
      title: "Waiting Hole",
      prompt: "Still waiting across restart",
      runId: "dwfrun_orphan_esc",
      holeSiteId: "hole#1",
      briefState: "ready",
    });

    expect(workflows.recoverOrphansOnBoot()).toContain("dwfrun_orphan_esc");
    expect(daemon.interactions.get(orphanEsc.qid)?.status).toBe("cancelled");
    expect(daemon.broker.getEscalation(orphanEsc.qid)?.status).toBe("resolved");
    expect(daemon.interactions.get(survivingHole.record.interactionId)?.status).toBe("pending");
  });

  it("resumes legacy errored runs stranded by unknown-model-key banners, blocks detached workflow session turns (409), and recovers stale running sessions on daemon boot", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);
    let ask2Attempts = 0;
    daemon.registerAdapter(
      makeAdapter({
        harnessId: "antigravity",
        onTurn: async ({ prompt }) => {
          if (prompt.includes("STEP_ONE")) {
            return { status: "completed", text: '{"value":"step1-done"}' };
          }
          ask2Attempts += 1;
          return { status: "completed", text: '{"value":"step2-recovered"}' };
        },
      }),
    );

    // Seed a zombie `running` session before daemon.start() to verify boot convergence
    const now = Date.now();
    daemon.sessions.upsert(
      {
        sessionId: "wf_zombie_actor_1",
        harnessId: "antigravity",
        runtimeTier: "L1",
        modelTarget: {
          harnessId: "antigravity",
          providerId: "antigravity",
          modelId: "gemini-4-neon-xhigh",
        },
        cwd: home,
        workspaceMode: "inherit",
        status: "running",
        parentSessionId: "dwfrun_zombie_owner",
        role: "Zombie Worker",
        createdAt: now - 60_000,
        updatedAt: now - 60_000,
      },
      { mode: "workflow", scopeId: "run:dwfrun_zombie_owner" },
    );
    daemon.transcripts.append(
      {
        sessionId: "wf_zombie_actor_1",
        turnIndex: 4,
        timestamp: now - 50_000,
        kind: "user_message",
        text: "继续",
      },
      { scopeId: "run:dwfrun_zombie_owner" },
    );

    await daemon.start();

    // 1. Boot recovery converged stale running session to cancelled and closed dangling transcript turn
    const recoveredZombie = daemon.sessions.get("wf_zombie_actor_1");
    expect(recoveredZombie?.status).toBe("cancelled");
    expect(recoveredZombie?.mode).toBe("workflow");
    expect(recoveredZombie?.scopeId).toBe("run:dwfrun_zombie_owner");
    const zombieEntries = daemon.transcripts.list("wf_zombie_actor_1");
    expect(zombieEntries[zombieEntries.length - 1]).toMatchObject({
      kind: "turn_status",
      status: "cancelled",
      turnIndex: 4,
    });

    // 2. Direct POST /api/sessions/:id/turn on a workflow-owned session returns structured 409 workflow_session_detached
    const detachedRes = await fetch(
      `${daemon.url}/api/sessions/${encodeURIComponent("wf_zombie_actor_1")}/turn`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "继续" }),
      },
    );
    expect(detachedRes.status).toBe(409);
    const detachedBody = (await detachedRes.json()) as {
      ok: boolean;
      code: string;
      runId?: string;
    };
    expect(detachedBody.ok).toBe(false);
    expect(detachedBody.code).toBe("workflow_session_detached");
    expect(detachedBody.runId).toBe("dwfrun_zombie_owner");

    // 3. Legacy errored(DriverError) run whose ask failed with ResultNotSubmitted + unknown model key banner resumes cleanly in-place
    const scriptText = `
      const worker = agent("Worker", { model: model("antigravity/gemini-4-neon-xhigh") });
      const a = await worker.ask<{ value: string }>("STEP_ONE");
      const b = await worker.ask<{ value: string }>("STEP_TWO");
      return { a: a.value, b: b.value };
    `;
    const run1 = await workflows.launch({
      cwd: home,
      name: "Legacy Unknown Model Key Resume",
      confirmed: true,
      scriptText,
    });
    const settled1 = await run1.settled;
    expect(settled1.status).toBe("completed");

    // Mutate ask#2 in journal to mimic the exact pre-fix stranded DB state:
    // run status = errored(DriverError), ask#1 = completed, ask#2 = failed(ResultNotSubmitted + MODEL_PLACEHOLDER_M535 banner)
    const nodes = daemon.journal.listNodes(run1.runId, { kinds: "all", withResult: true });
    const askNodes = nodes.filter((n) => n.kind === "ask");
    expect(askNodes.length).toBe(2);
    const secondAsk = askNodes[1]!;
    daemon.db.run(
      `UPDATE dwf_node SET status = 'failed', result_json = NULL, error_json = ? WHERE run_id = ? AND site_id = ? AND ordinal = ?`,
      JSON.stringify({
        code: "ResultNotSubmitted",
        message: "The typed ask ended without a submit_result call, so there is no result.",
        finalText:
          "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n",
      }),
      run1.runId,
      secondAsk.siteId,
      secondAsk.ordinal,
    );
    daemon.journal.updateRunStatus(run1.runId, "errored", {
      failure: {
        code: "DriverError",
        message: "The typed ask ended without a submit_result call, so there is no result.",
      },
    });

    ask2Attempts = 0;
    const resumeHttp = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(run1.runId)}/resume`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(resumeHttp.status).toBe(202);

    // Wait for resumed run to settle completed and confirm ask#1 stayed cached while ask#2 re-ran
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cur = daemon.journal.getRun(run1.runId);
      if (cur?.status === "completed" || cur?.status === "errored") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(daemon.journal.getRun(run1.runId)?.status).toBe("completed");
    expect(ask2Attempts).toBe(1);
  }, 20_000);

  it("audits stop provenance across /api/workflows/:id/stop, dwf_run, dwf_event run-settled, workflow.notification, and cold projection", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);
    let releaseTurn: (() => void) | undefined;
    let turnStarted!: () => void;
    let turnStartedPromise = new Promise<void>((r) => {
      turnStarted = r;
    });
    let allowComplete = false;
    daemon.registerAdapter(
      makeAdapter({
        harnessId: "dsh",
        onTurn: async () => {
          if (allowComplete) {
            return { status: "completed", text: "finished" };
          }
          turnStarted();
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          return { status: "cancelled", text: "" };
        },
      }),
    );
    await daemon.start();

    const settledNotifications: Array<Record<string, unknown>> = [];
    const unsub = daemon.bus.subscribe((env) => {
      if (env.type === "workflow.notification") {
        settledNotifications.push(env.payload as Record<string, unknown>);
      }
    });
    cleanups.push(() => unsub());

    const scriptText = `
      const w = agent("Worker", { model: model("dsh/deepseek-flash") });
      return await w.ask("LONG_TASK");
    `;

    // 1. MCP-style stop with explicit { reason: "model", source: "mcp" } + User-Agent
    const runMcp = await workflows.launch({
      cwd: home,
      name: "MCP Stop Audit",
      confirmed: true,
      scriptText,
    });
    await turnStartedPromise;

    const stopMcpRes = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(runMcp.runId)}/stop`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "Content-Type": "application/json",
          "User-Agent": "plexus-mcp-audit-test/1.0",
        },
        body: JSON.stringify({ reason: "model", source: "mcp" }),
      },
    );
    releaseTurn?.();
    expect(stopMcpRes.status).toBe(200);
    expect(await stopMcpRes.json()).toEqual({
      stopped: true,
      reason: "model",
      stopSource: "mcp",
    });

    const settledMcp = await runMcp.settled;
    expect(settledMcp).toMatchObject({
      status: "stopped",
      reason: "model",
      stopSource: "mcp",
    });

    // Persisted on dwf_run
    const mcpRunRow = daemon.journal.getRun(runMcp.runId);
    expect(mcpRunRow?.status).toBe("stopped");
    expect(mcpRunRow?.stopReason).toBe("model");
    expect(mcpRunRow?.stopSource).toBe("mcp");

    // Persisted on dwf_event run-settled with stopMeta (remoteAddress + userAgent)
    const mcpSettledEvent = daemon.journal
      .listEvents(runMcp.runId, { types: ["run-settled"], reportItems: "all" })
      .at(-1)?.event;
    expect(mcpSettledEvent).toMatchObject({
      type: "run-settled",
      status: "stopped",
      stopReason: "model",
      stopSource: "mcp",
      stopMeta: {
        userAgent: "plexus-mcp-audit-test/1.0",
      },
    });
    expect(
      (mcpSettledEvent as { stopMeta?: { remoteAddress?: string } })?.stopMeta?.remoteAddress,
    ).toBeTruthy();

    // Surfaced on workflow.notification (settled)
    const mcpNotif = settledNotifications.find(
      (n) => n.kind === "settled" && n.runId === runMcp.runId,
    );
    expect(mcpNotif).toMatchObject({
      status: "stopped",
      reason: "model",
      stopSource: "mcp",
      stopMeta: {
        userAgent: "plexus-mcp-audit-test/1.0",
      },
    });

    // Preserved in cold projection and cleared cleanly upon resume completion
    const coldProjected = workflows.projectColdRunState(runMcp.runId);
    expect(coldProjected?.stopReason).toBe("model");
    expect(coldProjected?.stopSource).toBe("mcp");

    allowComplete = true;
    const resumedMcp = await workflows.resume(runMcp.runId);
    expect(resumedMcp.ok).toBe(true);
    if (resumedMcp.ok) {
      expect((await resumedMcp.handle.settled).status).toBe("completed");
    }
    expect(daemon.journal.getRun(runMcp.runId)?.stopSource).toBeUndefined();

    // 2. Empty-body stop falls back cleanly to reason="user", stopSource="http:unknown" with transport stopMeta
    allowComplete = false;
    turnStartedPromise = new Promise<void>((r) => {
      turnStarted = r;
    });
    const runUnknown = await workflows.launch({
      cwd: home,
      name: "Unknown HTTP Stop Audit",
      confirmed: true,
      scriptText,
    });
    await turnStartedPromise;

    const stopUnknownRes = await fetch(
      `${daemon.url}/api/workflows/${encodeURIComponent(runUnknown.runId)}/stop`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.bearerToken}`,
          "User-Agent": "MysteryClient/9.9",
        },
      },
    );
    releaseTurn?.();
    expect(stopUnknownRes.status).toBe(200);
    expect(await stopUnknownRes.json()).toEqual({
      stopped: true,
      reason: "user",
      stopSource: "http:unknown",
    });
    await runUnknown.settled;
    const unknownSettledEvent = daemon.journal
      .listEvents(runUnknown.runId, { types: ["run-settled"], reportItems: "all" })
      .at(-1)?.event;
    expect(unknownSettledEvent).toMatchObject({
      type: "run-settled",
      status: "stopped",
      stopReason: "user",
      stopSource: "http:unknown",
      stopMeta: { userAgent: "MysteryClient/9.9" },
    });
  }, 20_000);

  it("rebuilds crippled runtime sessions on escalation retry, transfers inherited cached sessions on predecessor deletion, and cleans up ephemeral interactions & superseded approvals", async () => {
    const home = makeTempHome();
    const { daemon, workflows } = createIsolatedDaemon(home);

    let spawnCountA = 0;
    let terminateCountA = 0;
    let alphaCalls = 0;
    let betaCalls = 0;
    let releaseSibling: (() => void) | undefined;
    let siblingStarted!: () => void;
    const siblingStartedPromise = new Promise<void>((r) => {
      siblingStarted = r;
    });

    const adapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "antigravity",
        displayName: "Mock Antigravity",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["antigravity"],
      }),
      runtime: {
        harnessId: "antigravity",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "antigravity" || t.providerId === "antigravity",
        spawnSession: async (input) => {
          if (input.role === "WorkerA") spawnCountA += 1;
          return {
            sessionId: input.sessionId,
            harnessId: "antigravity",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            nativeSessionId: `nat-${input.sessionId}-${spawnCountA}`,
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        terminateSession: async (sid) => {
          if (sid.includes("actor_1_1")) terminateCountA += 1;
        },
        sendTurn: async (input) => {
          if (input.prompt.includes("TASK_A")) {
            if (spawnCountA === 1) {
              return {
                status: "completed",
                text: "\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n",
              };
            }
            return { status: "completed", text: '{"done":"A-rebuilt"}' };
          }
          if (input.prompt.includes("TASK_B")) {
            siblingStarted();
            await new Promise<void>((r) => {
              releaseSibling = r;
            });
            return { status: "completed", text: '{"done":"B-ok"}' };
          }
          if (input.prompt.includes("ALPHA_WORK")) {
            alphaCalls += 1;
            return { status: "completed", text: `{"val":"alpha-${alphaCalls}"}` };
          }
          if (input.prompt.includes("BETA_WORK")) {
            betaCalls += 1;
            return { status: "completed", text: `{"val":"beta-${betaCalls}"}` };
          }
          return { status: "completed", text: '{"ok":true}' };
        },
      },
    };
    daemon.registerAdapter(adapter);
    await daemon.start();

    // 1. Escalation "retry" after transient executor error tears down crippled session and spawns a fresh session
    const escalationRaised = new Promise<{ qid: string; runId?: string; summaryLabel?: string }>((resolveEsc) => {
      const unsub = daemon.bus.subscribe((env) => {
        if (env.type === "interaction.raised") {
          const item = (env.payload as { interaction?: { interactionId?: string; sourceKind?: string; runId?: string; summaryLabel?: string } })?.interaction;
          if (item?.sourceKind === "broker_escalation" && item.interactionId) {
            unsub();
            resolveEsc({ qid: item.interactionId, runId: item.runId, summaryLabel: item.summaryLabel });
          }
        }
      });
    });

    const parallelScript = `
      const a = agent("WorkerA", { model: model("antigravity/gemini-4-neon-xhigh") });
      const b = agent("WorkerB", { model: model("antigravity/gemini-4-neon-xhigh") });
      const [ra, rb] = await Promise.all([
        a.ask<{ done: string }>("TASK_A"),
        b.ask<{ done: string }>("TASK_B"),
      ]);
      return { ra: ra.done, rb: rb.done };
    `;
    const escRun = await workflows.launch({
      cwd: home,
      name: "Escalation Rebuild Workflow",
      confirmed: true,
      scriptText: parallelScript,
    });
    await siblingStartedPromise;
    const escInfo = await escalationRaised;
    expect(escInfo.runId).toBe(escRun.runId);
    expect(escInfo.summaryLabel).toBe("Escalation Rebuild Workflow");

    // Responding "retry" MUST terminate old WorkerA session and spawn a brand-new session before completing
    daemon.interactions.respond(escInfo.qid, { outcome: "selected", value: "retry" }, "human");
    const deadlineSpawn = Date.now() + 5_000;
    while (spawnCountA < 2 && Date.now() < deadlineSpawn) {
      await new Promise((r) => setTimeout(r, 25));
    }
    releaseSibling?.();
    const escSettled = await escRun.settled;
    expect(escSettled.status).toBe("completed");
    expect(terminateCountA).toBeGreaterThanOrEqual(1);
    expect(spawnCountA).toBe(2);

    // 2. Deleting superseded predecessor R0 transfers inherited Alpha session & transcript cleanly to surviving child R1
    const r0Script = `
      phase("Review");
      const alpha = agent("Alpha", { model: model("antigravity/gemini-4-neon-xhigh") });
      const beta = agent("Beta", { model: model("antigravity/gemini-4-neon-xhigh") });
      const ra = await alpha.ask<{ val: string }>("ALPHA_WORK");
      const rb = await beta.ask<{ val: string }>("BETA_WORK");
      return { a: ra.val, b: rb.val };
    `;
    const r0 = await workflows.launch({
      cwd: home,
      name: "Lineage R0",
      confirmed: true,
      scriptText: r0Script,
    });
    expect((await r0.settled).status).toBe("completed");

    const r0Actors = daemon.journal.listActors(r0.runId, { withPersona: false });
    const r0AlphaSid = r0Actors.find((a) => a.name === "Alpha")?.sessionId;
    const r0BetaSid = r0Actors.find((a) => a.name === "Beta")?.sessionId;
    expect(r0AlphaSid).toBeTruthy();
    expect(r0BetaSid).toBeTruthy();
    const alphaEventsBefore = daemon.transcripts.list(r0AlphaSid!).length;
    expect(alphaEventsBefore).toBeGreaterThan(0);

    // Amend R0 -> R1 changing only Beta's prompt so Alpha hits imported cache (NULL dwf_actor.session_id) while Beta re-runs live
    const r1Script = r0Script.replace("BETA_WORK", "BETA_WORK_V2");
    const r1 = await workflows.amend(r0.runId, r1Script, {
      name: "Lineage R1",
    });
    expect((await r1.settled).status).toBe("completed");
    expect(alphaCalls).toBe(1); // Alpha hit imported cache!
    expect(betaCalls).toBe(2); // Beta ran live!

    // Delete superseded R0 -> Alpha's session MUST transfer to R1 (preserving transcript), while R0's unreferenced Beta session is purged
    expect(await workflows.deleteRun(r0.runId)).toBe(true);

    const transferredAlphaSession = daemon.sessions.get(r0AlphaSid!);
    expect(transferredAlphaSession).toBeDefined();
    expect(transferredAlphaSession?.scopeId).toBe(`run:${r1.runId}`);
    expect(daemon.transcripts.list(r0AlphaSid!).length).toBe(alphaEventsBefore);
    expect(daemon.sessions.get(r0BetaSid!)).toBeUndefined();

    const r1ActorsAfterDelete = daemon.journal.listActors(r1.runId, { withPersona: false });
    expect(r1ActorsAfterDelete.find((a) => a.name === "Alpha")?.sessionId).toBe(r0AlphaSid);

    const r1Cold = workflows.projectColdRunState(r1.runId);
    expect(r1Cold?.actors.find((a) => a.name === "Alpha")?.sessionId).toBe(r0AlphaSid);
    expect(r1Cold?.actors.find((a) => a.name === "Beta")?.sessionId).toBeTruthy();

    // 3. Duplicate POST /api/workflows/prepare broadcasts workflow.approval_resolved for superseded approval
    const approvalEvents: Array<{ type: string; approvalId?: string; outcome?: string }> = [];
    const unsubAppr = daemon.bus.subscribe((env) => {
      if (env.type === "workflow.approval_pending" || env.type === "workflow.approval_resolved") {
        const p = env.payload as { approval?: { approvalId?: string }; approvalId?: string; outcome?: string };
        approvalEvents.push({
          type: env.type,
          approvalId: p.approvalId ?? p.approval?.approvalId,
          outcome: p.outcome,
        });
      }
    });
    const prep1Res = await fetch(`${daemon.url}/api/workflows/prepare`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cwd: home, name: "Dup Prep", scriptText: r0Script }),
    });
    const prep1 = (await prep1Res.json()) as { prepared: { ok: boolean }; approvalId?: string };
    expect(prep1.prepared.ok).toBe(true);
    expect(prep1.approvalId).toBeTruthy();

    const prep2Res = await fetch(`${daemon.url}/api/workflows/prepare`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cwd: home, name: "Dup Prep", scriptText: r0Script }),
    });
    const prep2 = (await prep2Res.json()) as { prepared: { ok: boolean }; approvalId?: string };
    expect(prep2.prepared.ok).toBe(true);
    expect(prep2.approvalId).not.toBe(prep1.approvalId);
    unsubAppr();

    expect(
      approvalEvents.some(
        (e) =>
          e.type === "workflow.approval_resolved" &&
          e.approvalId === prep1.approvalId &&
          e.outcome === "superseded",
      ),
    ).toBe(true);
  }, 20_000);
});
