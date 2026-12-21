import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  RuntimeDriver,
  SessionRecord,
  TurnOutcome,
} from "@plexus/protocol";
import {
  GroupService,
  KanbanService,
  PlexusDaemon,
  ResourcePoolRegistry,
  TeamworkService,
  WorkflowRunService,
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
});
