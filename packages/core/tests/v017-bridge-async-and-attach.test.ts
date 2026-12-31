import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  QueuedBridgeTurnSchema,
  computeJsonEnvelopeOverheadBytes,
  measureUtf8Bytes,
} from "@plexus/protocol";
import {
  resolvePlexusPaths,
  PlexusDaemon,
  GroupService,
  KanbanService,
  BridgeError,
  BRIDGE_DISPATCH_MARKER_CHARS,
  WAKEUP_CURSOR_META_KEY,
  readKettuThreadTurns,
  readHostSessionPreview,
  resolveKettuSessionByNativeId,
  type HarnessAdapter,
  type HarnessRuntimeDriver,
  type RuntimeSessionHandle,
  type SpawnSessionInput,
  type ResumeSessionInput,
  type SendTurnInput,
  type TurnOutcome,
  type HostBridgeResolveSessionResult,
  type ReadExternalTranscriptResult,
  type ExternalDispatchControllerOptions,
} from "../src/index.js";

function makeMockAdapter(opts: {
  harnessId: string;
  steerResult?: boolean;
  delayMs?: number;
  failResumeNotFound?: boolean;
  onIsAvailable?: () => Promise<boolean> | boolean;
  onSpawn?: (input: SpawnSessionInput) => Promise<void> | void;
  onResume?: (input: ResumeSessionInput) => Promise<void> | void;
  onCancel?: (sessionId: string) => Promise<void> | void;
  onTerminate?: (sessionId: string) => Promise<void> | void;
  onTurn?: (input: SendTurnInput, turnNum: number) => Promise<TurnOutcome> | TurnOutcome;
}) {
  const handles = new Map<string, { nativeSessionId: string; turns: number; busy: boolean; steered: string[] }>();
  const spawnInputs: SpawnSessionInput[] = [];
  const resumeInputs: ResumeSessionInput[] = [];
  const steerCalls: Array<{ sessionId: string; prompt: string }> = [];
  const cancelCalls: string[] = [];
  const terminateCalls: string[] = [];

  const runtime: HarnessRuntimeDriver = {
    harnessId: opts.harnessId,
    tier: "L1",
    isAvailable: async () => (opts.onIsAvailable ? await opts.onIsAvailable() : true),
    ownsModel: () => true,
    spawnSession: async (input: SpawnSessionInput): Promise<RuntimeSessionHandle> => {
      spawnInputs.push(input);
      if (opts.onSpawn) await opts.onSpawn(input);
      const nativeSessionId = `nat_${opts.harnessId}_${Math.random().toString(16).slice(2, 10)}`;
      handles.set(input.sessionId, { nativeSessionId, turns: 0, busy: false, steered: [] });
      const now = Date.now();
      return {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.role ? { role: input.role } : {}),
        createdAt: now,
        updatedAt: now,
      };
    },
    resumeSession: async (input: ResumeSessionInput): Promise<RuntimeSessionHandle> => {
      resumeInputs.push(input);
      if (opts.onResume) await opts.onResume(input);
      if (opts.failResumeNotFound) {
        throw new Error(`Session not found: ${input.nativeSessionId}`);
      }
      handles.set(input.sessionId, {
        nativeSessionId: input.nativeSessionId,
        turns: 0,
        busy: false,
        steered: [],
      });
      const now = Date.now();
      return {
        sessionId: input.sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: input.nativeSessionId,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        ...(input.role ? { role: input.role } : {}),
        createdAt: now,
        updatedAt: now,
      };
    },
    sendTurn: async (input: SendTurnInput): Promise<TurnOutcome> => {
      const h = handles.get(input.sessionId);
      if (!h) throw new Error(`Session ${input.sessionId} not spawned`);
      h.busy = true;
      h.turns += 1;
      const myTurn = h.turns;
      try {
        if (opts.onTurn) {
          return await opts.onTurn(input, myTurn);
        }
        const waitMs = opts.delayMs ?? 30;
        if (waitMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, waitMs);
            if (input.signal) {
              if (input.signal.aborted) {
                clearTimeout(t);
                reject(new Error("aborted"));
                return;
              }
              input.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }
          });
        }
        const steeredNote = h.steered.length > 0 ? ` | steered:${h.steered.join(",")}` : "";
        h.steered = [];
        return {
          status: "completed",
          text: `${opts.harnessId}:turn${myTurn}:${input.prompt}${steeredNote}`,
        };
      } catch {
        return { status: "cancelled", text: "" };
      } finally {
        h.busy = false;
      }
    },
    steerTurn:
      opts.steerResult !== undefined
        ? async (sessionId: string, prompt: string): Promise<boolean> => {
            steerCalls.push({ sessionId, prompt });
            const h = handles.get(sessionId);
            if (!h || !h.busy) return false;
            if (!opts.steerResult) return false;
            h.steered.push(prompt);
            return true;
          }
        : undefined,
    cancelSession: async (sessionId: string) => {
      cancelCalls.push(sessionId);
      if (opts.onCancel) await opts.onCancel(sessionId);
    },
    terminateSession: async (sessionId: string) => {
      terminateCalls.push(sessionId);
      if (opts.onTerminate) await opts.onTerminate(sessionId);
      handles.delete(sessionId);
    },
    getSessionStatus: async (sessionId: string) => {
      const h = handles.get(sessionId);
      if (!h) return undefined;
      return {
        sessionId,
        harnessId: opts.harnessId,
        runtimeTier: "L1",
        modelTarget: { harnessId: opts.harnessId, providerId: opts.harnessId, modelId: "default" },
        nativeSessionId: h.nativeSessionId,
        cwd: ".",
        workspaceMode: "inherit",
        status: h.busy ? "running" : "idle",
        createdAt: 0,
        updatedAt: Date.now(),
      };
    },
  };

  const adapter: HarnessAdapter = {
    capabilities: async () => ({
      harnessId: opts.harnessId,
      displayName: opts.harnessId,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [`${opts.harnessId}/`],
    }),
    runtime,
  };

  return { adapter, spawnInputs, resumeInputs, steerCalls, cancelCalls, terminateCalls, handles };
}

async function httpJson(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

describe("v0.1.7 Task 3.4: Async Bridge Refactor, Kettu/Antigravity Correlation, Attach/Detach & 5-Step Verifier", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function createTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows lock on cleanup.
      }
    });
    return dir;
  }

  function createMockKettuStorage(root: string): {
    kettuDir: string;
    threadsDbPath: string;
    env: NodeJS.ProcessEnv;
    insertEntry: (opts: {
      sessionId: string;
      pos: number;
      kind: "user" | "agent";
      text: string;
      complete?: number;
      createdAt?: number;
    }) => void;
  } {
    const kettuDir = join(root, "kettu-app-data");
    mkdirSync(kettuDir, { recursive: true });
    const threadsDbPath = join(kettuDir, "threads.db");
    const db = new DatabaseSync(threadsDbPath);
    db.exec(`
      CREATE TABLE entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        pos INTEGER NOT NULL,
        kind TEXT NOT NULL,
        json TEXT NOT NULL
      );
    `);
    db.close();

    writeFileSync(
      join(kettuDir, "sessions.json"),
      JSON.stringify(
        {
          sessions: [
            {
              id: "kettu-sess-main",
              acpSessionId: "acp-native-uuid-999",
              title: "Main Kettu Host",
              projectPath: join(root, "workspace"),
              agent: "codex",
              permissionPolicy: "auto-edit",
              updatedAt: Date.now(),
            },
            {
              id: "kettu-sess-archived",
              acpSessionId: "acp-native-uuid-999",
              title: "Archived Copy",
              projectPath: join(root, "workspace"),
              agent: "codex",
              archivedAt: Date.now() - 10_000,
              updatedAt: Date.now() - 10_000,
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KETTU_STATE_DIR: kettuDir,
    };

    return {
      kettuDir,
      threadsDbPath,
      env,
      insertEntry: ({ sessionId, pos, kind, text, complete = 1, createdAt = Date.now() }) => {
        const wdb = new DatabaseSync(threadsDbPath);
        wdb
          .prepare(
            `INSERT INTO entries (session_id, pos, kind, json)
             VALUES (?, ?, ?, ?)`,
          )
          .run(sessionId, pos, kind, JSON.stringify({ text, complete: complete === 1, createdAt }));
        wdb.close();
      },
    };
  }

  it("extracts un-truncated readKettuThreadTurns, resolves Kettu nativeRuntimeHint three-axis identity, bounds bus envelopes <= maxBusPayloadBytes, and protects active Outbox & cursor replay window during GC", async () => {
    const root = createTempRoot("plexus-v017-t34-core-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const kettu = createMockKettuStorage(root);

    // 1) Shared read-only Kettu threads.db reader returns full un-truncated >14KB reply,
    // while readHostSessionPreview reuses it with bounded preview text.
    const hugeKettuReply = `KETTU_HEAD_${"K".repeat(14_000)}_KETTU_TAIL`;
    kettu.insertEntry({ sessionId: "kettu-sess-main", pos: 1, kind: "user", text: "Hello Kettu" });
    kettu.insertEntry({ sessionId: "kettu-sess-main", pos: 2, kind: "agent", text: hugeKettuReply });

    const fullTurns = readKettuThreadTurns({ sessionId: "kettu-sess-main", env: kettu.env });
    expect(fullTurns.available).toBe(true);
    expect(fullTurns.entries).toHaveLength(2);
    expect(fullTurns.entries[1]?.text.length).toBe(hugeKettuReply.length);
    expect(fullTurns.entries[1]?.text.endsWith("_KETTU_TAIL")).toBe(true);

    const preview = readHostSessionPreview({
      hostKind: "kettu",
      sessionId: "kettu-sess-main",
      env: kettu.env,
    });
    expect(preview.firstPrompt).toBe("Hello Kettu");
    expect(preview.lastReplyPreview?.startsWith("KETTU_HEAD_")).toBe(true);
    expect((preview.lastReplyPreview?.length ?? 0)).toBeLessThan(hugeKettuReply.length);

    // 2) Unique non-archived Kettu resolution by acpSessionId (ignoring archived copy)
    const resolvedKettu = resolveKettuSessionByNativeId("acp-native-uuid-999", { env: kettu.env });
    expect(resolvedKettu?.kettuSessionId).toBe("kettu-sess-main");
    expect(resolvedKettu?.permissionPolicy).toBe("auto-edit");

    // 3) Boot real daemon with tight maxBusPayloadBytes = 4096 and huge 60KB reply
    const hugeReply = `REPLY_START_${"X".repeat(60_000)}_REPLY_END`;
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: { env: kettu.env },
    });
    daemon.settings.updateRetention({
      ...daemon.settings.get().retention,
      maxBusPayloadBytes: 4096,
    });
    const codex = makeMockAdapter({
      harnessId: "codex",
      delayMs: 10,
      onTurn: async () => ({ status: "completed", text: hugeReply }),
    });
    daemon.registerAdapter(codex.adapter, "codex");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const baseUrl = conn.url;
    const token = conn.token;

    // Spawn via HTTP with X-Plexus-Native-Session-Id header -> resolves kettu:kettu-sess-main & cwd!
    const spawnRes = await httpJson(baseUrl, token, "/api/bridge/spawn", {
      method: "POST",
      headers: { "X-Plexus-Native-Session-Id": "acp-native-uuid-999" },
      body: JSON.stringify({
        harnessId: "codex",
        name: "huge-worker",
        prompt: "generate huge report",
      }),
    });
    expect(spawnRes.status).toBe(201);
    const task = spawnRes.body.task as Record<string, unknown>;
    expect(task.caller).toBe("kettu:kettu-sess-main");
    expect(task.ownerHost).toBe("kettu");
    expect(task.ownerSessionId).toBe("kettu-sess-main");
    const taskId = String(task.taskId);

    const w = await daemon.bridge.wait({ caller: "kettu:kettu-sess-main", timeoutMs: 3_000 });
    expect(w.exitCode).toBe(0);

    // Check bus_event_seq persisted on plexus_bridge_events AND compact bus envelope <= 4096 without _payloadTruncated
    const evRow = daemon.db
      .prepare(
        `SELECT seq, bus_event_seq, body FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_ended' ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId) as { seq: number; bus_event_seq: number; body: string } | undefined;
    expect(evRow).toBeDefined();
    expect(evRow!.bus_event_seq).toBeGreaterThan(0);
    expect(evRow!.body).toBe(hugeReply);

    const busRow = daemon.db
      .prepare(`SELECT payload_json FROM plexus_bus_events WHERE sequence = ?`)
      .get(evRow!.bus_event_seq) as { payload_json: string } | undefined;
    expect(busRow).toBeDefined();
    expect(Buffer.byteLength(busRow!.payload_json, "utf8")).toBeLessThanOrEqual(4096);
    const parsedPayload = JSON.parse(busRow!.payload_json) as Record<string, unknown>;
    expect(parsedPayload._payloadTruncated).toBeUndefined();
    expect(parsedPayload.bridgeEventSeq).toBe(evRow!.seq);
    expect(parsedPayload.taskId).toBe(taskId);

    // Drain inbox so only GC protection stands in the way, age task timestamp, test BOTH protections:
    await daemon.bridge.inbox({ caller: "kettu:kettu-sess-main" });
    const oldTs = Date.now() - 86_400_000;
    daemon.db.run(`UPDATE plexus_bridge_tasks SET status = 'cancelled', updated_at = ? WHERE task_id = ?`, oldTs, taskId);
    daemon.db.run(`UPDATE plexus_bridge_events SET created_at = ? WHERE task_id = ?`, oldTs, taskId);

    // (a) Pre-enqueue cursor protection: cursor < bus_event_seq blocks GC deletion!
    daemon.db.setMeta(WAKEUP_CURSOR_META_KEY, String(evRow!.bus_event_seq - 1));
    const gcBlockedByCursor = daemon.bridge.gc({ olderThanMs: 1_000 });
    expect(gcBlockedByCursor.removed).not.toContain(taskId);
    expect(
      daemon.db.prepare(`SELECT seq FROM plexus_bridge_events WHERE seq = ?`).get(evRow!.seq),
    ).toBeDefined();

    // (b) Advance cursor past bus_event_seq, but enqueue an active Outbox item referencing (taskId, evRow.seq) -> STILL protected!
    daemon.db.setMeta(WAKEUP_CURSOR_META_KEY, String(evRow!.bus_event_seq + 10));
    const outboxItem = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "kettu:kettu-sess-main",
      dedupeKey: `test-gc-protect-${taskId}`,
      ownerHost: "kettu",
      ownerSessionId: "kettu-sess-main",
      payload: { metadata: { bridgeTaskId: taskId, bridgeEventSeq: evRow!.seq } },
      sourceBusSeq: evRow!.bus_event_seq,
      bridgeTaskId: taskId,
      bridgeEventSeq: evRow!.seq,
    });
    const gcBlockedByOutbox = daemon.bridge.gc({ olderThanMs: 1_000 });
    expect(gcBlockedByOutbox.removed).not.toContain(taskId);

    // (c) Complete ALL active outbox items for taskId (including any parked_offline HostWakeupDispatcher row) -> now GC deletes cleanly!
    daemon.outbox.complete(outboxItem.id);
    daemon.db.run(`UPDATE plexus_outbox SET status = 'completed' WHERE bridge_task_id = ?`, taskId);
    // Keep task row alive for testing eventExpired on get(eventSeq) by deleting only expired event first:
    const evOnlyTask = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "gc-event-check",
      cwd: workDir,
      prompt: "hello",
      caller: "user",
    });
    await daemon.bridge.wait({ caller: "user", timeoutMs: 3_000 });
    await daemon.bridge.inbox({ caller: "user" });
    const ev2 = daemon.db
      .prepare(`SELECT seq, bus_event_seq FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_ended' LIMIT 1`)
      .get(evOnlyTask.taskId) as { seq: number; bus_event_seq: number };
    daemon.db.setMeta(WAKEUP_CURSOR_META_KEY, String(ev2.bus_event_seq + 10));
    daemon.db.run(`DELETE FROM plexus_bridge_events WHERE seq = ?`, ev2.seq);

    const expiredRes = await httpJson(
      baseUrl,
      token,
      `/api/bridge/tasks/${encodeURIComponent(evOnlyTask.taskId)}?view=get&eventSeq=${ev2.seq}`,
    );
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.body.eventExpired).toBe(true);
    expect((expiredRes.body.task as Record<string, unknown>).lastResult).toBeUndefined();

    const gcAfterDone = daemon.bridge.gc({ olderThanMs: 1_000 });
    expect(gcAfterDone.removed).toContain(taskId);
  });

  it("supports get (view=get immutable eventSeq pagination vs legacy status), history pagination, send(now=false queue vs now=true honest steer/preempt), switch_agent, and stop(cascade)/cancel compat", async () => {
    const root = createTempRoot("plexus-v017-t34-ops-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0 });

    let releaseTurn1!: () => void;
    let turn1Started!: () => void;
    const turn1StartedP = new Promise<void>((r) => {
      turn1Started = r;
    });
    const turn1GateP = new Promise<void>((r) => {
      releaseTurn1 = r;
    });

    const codex = makeMockAdapter({
      harnessId: "codex",
      steerResult: true,
      onTurn: async (input, turnNum) => {
        if (turnNum === 1) {
          turn1Started();
          await turn1GateP;
          return { status: "completed", text: `TURN1_${"A".repeat(120)}_END1` };
        }
        return { status: "completed", text: `TURN${turnNum}_${input.prompt}` };
      },
    });
    const claude = makeMockAdapter({
      harnessId: "claude",
      steerResult: false, // Honest false -> now=true triggers preemption instead of fake steer
      delayMs: 250,
    });
    daemon.registerAdapter(codex.adapter, "codex");
    daemon.registerAdapter(claude.adapter, "claude");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const baseUrl = conn.url;
    const token = conn.token;

    // 1) Spawn task & test default send(now=false) queues while running!
    const t1 = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "paginated-worker",
      cwd: workDir,
      prompt: "first prompt",
      caller: "user",
    });
    await turn1StartedP;

    const qRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${t1.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ caller: "user", prompt: "second queued prompt" }),
    });
    expect(qRes.status).toBe(200);
    expect(qRes.body.delivery).toBe("queued");

    releaseTurn1();
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const cur = daemon.bridge.resolveTask(t1.taskId);
      if (cur && cur.turnsCompleted >= 2 && cur.status === "idle") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const afterTwo = daemon.bridge.resolveTask(t1.taskId)!;
    expect(afterTwo.turnsCompleted).toBe(2);

    // 2) Legacy GET /api/bridge/tasks/:ref preserves `{ ok: true, task }` with `lastResult`
    const legacyRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${t1.taskId}`);
    expect(legacyRes.status).toBe(200);
    expect((legacyRes.body.task as Record<string, unknown>).lastResult).toContain("TURN2_");

    // 3) Immutable eventSeq pagination on turn 1 even though turn 2 overwrote lastResult!
    const turn1Ev = daemon.db
      .prepare(`SELECT seq FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_ended' ORDER BY seq ASC LIMIT 1`)
      .get(t1.taskId) as { seq: number };
    const page1 = await httpJson(
      baseUrl,
      token,
      `/api/bridge/tasks/${t1.taskId}?view=get&eventSeq=${turn1Ev.seq}&replyOffset=0&replyLimit=50`,
    );
    expect(page1.status).toBe(200);
    expect((page1.body.task as Record<string, unknown>).lastResult).toBeUndefined();
    expect(page1.body.replyHasMore).toBe(true);
    expect(page1.body.nextOffset).toBe(50);
    expect(String(page1.body.reply)).toMatch(/^TURN1_A+/);

    const page2 = await httpJson(
      baseUrl,
      token,
      `/api/bridge/tasks/${t1.taskId}?view=get&eventSeq=${turn1Ev.seq}&replyOffset=${page1.body.nextOffset}&replyLimit=200`,
    );
    expect(page2.status).toBe(200);
    expect(page2.body.replyHasMore).toBe(false);
    expect(`${page1.body.reply}${page2.body.reply}`).toBe(`TURN1_${"A".repeat(120)}_END1`);

    // 4) History pagination (`limit=1` -> `beforeTurn`)
    const hist1 = await httpJson(baseUrl, token, `/api/bridge/tasks/${t1.taskId}/history?limit=1`);
    expect(hist1.status).toBe(200);
    const turns1 = hist1.body.turns as Array<{ turn: number; user: string; assistant: string }>;
    expect(turns1).toHaveLength(1);
    expect(turns1[0]!.turn).toBe(2);
    expect(hist1.body.hasMore).toBe(true);
    expect(hist1.body.nextBeforeTurn).toBe(2);

    const hist2 = await httpJson(
      baseUrl,
      token,
      `/api/bridge/tasks/${t1.taskId}/history?limit=5&beforeTurn=${hist1.body.nextBeforeTurn}`,
    );
    expect(hist2.status).toBe(200);
    const turns2 = hist2.body.turns as Array<{ turn: number; user: string; assistant: string }>;
    expect(turns2).toHaveLength(1);
    expect(turns2[0]!.turn).toBe(1);
    expect(hist2.body.hasMore).toBe(false);

    // 5) switch_agent from codex -> claude with immediate follow-up prompt + persistent handoff consumed post-turn!
    const switchRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${t1.taskId}/switch-agent`, {
      method: "POST",
      body: JSON.stringify({
        caller: "user",
        harnessId: "claude",
        summarize: true,
        prompt: "continue on claude",
      }),
    });
    expect(switchRes.status, JSON.stringify(switchRes.body)).toBe(200);
    expect(switchRes.body.handoffPrepared).toBe(true);
    expect((switchRes.body.task as Record<string, unknown>).harnessId).toBe("claude");

    // While claude (steerResult=false) is running, send(now=true) must NOT fake steer; it preempts cleanly!
    const preemptRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${t1.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ caller: "user", prompt: "urgent override", now: true }),
    });
    expect(preemptRes.status).toBe(200);
    expect(preemptRes.body.delivery).toBe("resumed");
    expect(claude.steerCalls.length).toBeGreaterThanOrEqual(1);

    const d2 = Date.now() + 3_000;
    while (Date.now() < d2) {
      const cur = daemon.bridge.resolveTask(t1.taskId);
      if (cur && cur.status === "idle" && (cur.lastResult ?? "").includes("urgent override")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.bridge.resolveTask(t1.taskId)?.lastResult).toContain("urgent override");
    // Handoff consumed strictly after completion
    expect(daemon.sessions.getWithMetadata(t1.sessionId)?.metadata.pendingHandoffContext).toBeUndefined();

    // 6) Recursive stop(cascade=true) & cancel compat alias
    const parent = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "parent-stop",
      cwd: workDir,
      prompt: "parent task",
      caller: "user",
    });
    const child = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "child-stop",
      cwd: workDir,
      prompt: "child task",
      caller: `task:${parent.taskId}`,
    });
    const stopRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${parent.taskId}/stop`, {
      method: "POST",
      body: JSON.stringify({ caller: "user", cascade: true }),
    });
    expect(stopRes.status).toBe(200);
    expect(stopRes.body.stopped).toContain(parent.taskId);
    expect(stopRes.body.stopped).toContain(child.taskId);

    const compatTarget = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "compat-cancel",
      cwd: workDir,
      prompt: "cancel me",
      caller: "user",
    });
    const cancelRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${compatTarget.taskId}/cancel`, {
      method: "POST",
      body: JSON.stringify({ caller: "user" }),
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.cancelled).toEqual([compatTarget.taskId]);
    expect(cancelRes.body.stopped).toEqual([compatTarget.taskId]);
    expect(cancelRes.body.failed).toEqual([]);
  });

  it("enforces top-level-only attach/detach, symmetric Group/Bridge native writer lock, attached_plexus prior_owner restoration, and CLI attached_native non-destructive session_not_found semantics", async () => {
    const root = createTempRoot("plexus-v017-t34-attach-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0 });

    const codexOk = makeMockAdapter({ harnessId: "codex", delayMs: 15 });
    const claudeMissing = makeMockAdapter({ harnessId: "claude", failResumeNotFound: true });
    daemon.registerAdapter(codexOk.adapter, "codex");
    daemon.registerAdapter(claudeMissing.adapter, "claude");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const baseUrl = conn.url;
    const token = conn.token;

    // 1) Scoped child caller cannot call attach or detach -> 403
    const childHolder = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "scoped-holder",
      cwd: workDir,
      prompt: "hold",
      caller: "user",
    });
    const childToken = daemon.issueSessionToken({
      sessionId: childHolder.sessionId,
      scope: `bridge:${childHolder.taskId}`,
    });
    const scopedAttach = await httpJson(baseUrl, childToken, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({ harnessId: "codex", nativeSessionId: "nat-forbidden", cwd: workDir }),
    });
    expect(scopedAttach.status).toBe(403);

    // 2) Attach existing standalone Plexus session (`attached_plexus`) & detach restores prior_owner_json
    const now = Date.now();
    const standaloneId = "sess_standalone_to_attach";
    daemon.sessions.upsert(
      {
        sessionId: standaloneId,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        nativeSessionId: "nat_standalone_1",
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: "sess_custom_parent",
        role: "Original Standalone",
        createdAt: now,
        updatedAt: now,
      },
      {
        mode: "session",
        scopeId: `session:${standaloneId}`,
        metadata: { customTag: "keep-me", plexusOwnedNativeSession: true },
      },
    );

    const attachPlexusRes = await httpJson(baseUrl, token, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({ sessionId: standaloneId, name: "attached-standalone" }),
    });
    expect(attachPlexusRes.status).toBe(201);
    expect(attachPlexusRes.body.origin).toBe("attached_plexus");
    const attachedPlexusTaskId = String((attachPlexusRes.body.task as Record<string, unknown>).taskId);
    expect(daemon.sessions.getWithMetadata(standaloneId)?.mode).toBe("bridge");

    const detachPlexusRes = await httpJson(
      baseUrl,
      token,
      `/api/bridge/tasks/${attachedPlexusTaskId}/detach`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(detachPlexusRes.status).toBe(200);
    expect(detachPlexusRes.body.restored).toBe(true);
    const restoredSess = daemon.sessions.getWithMetadata(standaloneId);
    expect(restoredSess?.mode).toBe("session");
    expect(restoredSess?.scopeId).toBe(`session:${standaloneId}`);
    expect(restoredSess?.session.parentSessionId).toBe("sess_custom_parent");
    expect(restoredSess?.session.nativeSessionId).toBe("nat_standalone_1");
    expect(restoredSess?.metadata.customTag).toBe("keep-me");
    expect(restoredSess?.metadata.bridgeTaskId).toBeUndefined();

    // 3) Attach CLI native session (`attached_native`) + writer-lock symmetry with Group + forbid switch_agent & merge + no spawn on session_not_found
    const attachNativeRes = await httpJson(baseUrl, token, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({
        harnessId: "claude",
        nativeSessionId: "claude-native-99",
        name: "cli-native",
        cwd: workDir,
      }),
    });
    expect(attachNativeRes.status).toBe(201);
    expect(attachNativeRes.body.origin).toBe("attached_native");
    const nativeTask = attachNativeRes.body.task as Record<string, unknown>;
    const nativeTaskId = String(nativeTask.taskId);
    const nativeMirrorMeta = daemon.sessions.getWithMetadata(String(nativeTask.sessionId));
    expect(nativeMirrorMeta?.metadata.plexusOwnedNativeSession).toBe(false);
    expect(nativeMirrorMeta?.metadata.nativeUnrestricted).toBe(true);

    // Duplicate attach -> 409 native_session_already_bound
    const dupAttach = await httpJson(baseUrl, token, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({
        harnessId: "claude",
        nativeSessionId: "claude-native-99",
        cwd: workDir,
      }),
    });
    expect(dupAttach.status).toBe(409);
    expect(dupAttach.body.code).toBe("native_session_already_bound");

    // Symmetric Group writer lock rejects adding same native session to a Group -> 409
    const kanbanService = new KanbanService(daemon);
    const groupService = new GroupService(daemon, kanbanService);
    const grp = groupService.createGroup({ name: "LockTest", cwd: workDir });
    expect(() =>
      groupService.addMember(grp.id, {
        harnessId: "claude",
        nativeSessionId: "claude-native-99",
        alias: "locked",
        cwd: workDir,
      }),
    ).toThrow(/already attached to Bridge task/i);

    // Reverse lock: member already in Group cannot be attached to Bridge -> 409
    groupService.addMember(grp.id, {
      harnessId: "codex",
      nativeSessionId: "codex-group-owned-1",
      alias: "grp-codex",
      cwd: workDir,
    });
    const reverseLock = await httpJson(baseUrl, token, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({
        harnessId: "codex",
        nativeSessionId: "codex-group-owned-1",
        cwd: workDir,
      }),
    });
    expect(reverseLock.status).toBe(409);
    expect(reverseLock.body.code).toBe("native_session_already_bound");

    // switch_agent and merge are forbidden on attached_native -> 400
    const badSwitch = await httpJson(baseUrl, token, `/api/bridge/tasks/${nativeTaskId}/switch-agent`, {
      method: "POST",
      body: JSON.stringify({ harnessId: "codex" }),
    });
    expect(badSwitch.status).toBe(400);
    expect(badSwitch.body.code).toBe("attached_native_switch_unsupported");

    const badMerge = await httpJson(baseUrl, token, `/api/bridge/tasks/${nativeTaskId}/merge`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(badMerge.status).toBe(400);

    // Sending to CLI attached_native whose resumeSession throws "Session not found" MUST NOT spawn a throwaway session!
    const sendMissing = await httpJson(baseUrl, token, `/api/bridge/tasks/${nativeTaskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: "try resume missing native" }),
    });
    expect(sendMissing.status).toBe(404);
    expect(claudeMissing.resumeInputs.length).toBe(1);
    expect(claudeMissing.spawnInputs.length).toBe(0);

    // Detach releases writer lock cleanly without deleting any user files
    const detachNative = await httpJson(baseUrl, token, `/api/bridge/tasks/${nativeTaskId}/detach`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(detachNative.status).toBe(200);
    expect(daemon.sessions.get(String(nativeTask.sessionId))).toBeUndefined();

    // Now Group CAN bind it because detach released the writer lock!
    const afterDetachMember = groupService.addMember(grp.id, {
      harnessId: "claude",
      nativeSessionId: "claude-native-99",
      alias: "now-free",
      cwd: workDir,
    });
    expect(afterDetachMember.member.nativeSessionId).toBe("claude-native-99");
  });

  it("enforces exact outbound capacity pre-check including 43-char dispatch marker for Kettu (99,957 pass vs 99,958 HTTP 400) and Antigravity win32/posix argv bounds", async () => {
    const root = createTempRoot("plexus-v017-t34-cap-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    expect(BRIDGE_DISPATCH_MARKER_CHARS).toBe(43);

    const fetchCalls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls.push(String(input));
      if (String(input).includes("/resolve-sessions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessions: [
              {
                hostKind: "kettu",
                sessionId: "ks-cap-1",
                cwd: workDir,
                updatedAt: Date.now(),
                runtimeState: "idle",
                queueState: "empty",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: {
        externalDispatchOptions: {
          fetchImpl: mockFetch,
          readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
        },
      },
    });
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-kettu-cap",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49991/wakeup",
      callbackToken: "callback-token-secret-0123456789",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
    });
    await daemon.bridges.register({
      bridgeId: "br-agy-win",
      hostKind: "antigravity",
      callbackUrl: "http://127.0.0.1:49992/wakeup",
      callbackToken: "callback-token-secret-0123456789",
      capabilities: { argvEncoding: "win32_createprocess", maxArgvChars: 1_000, maxBodyBytes: 262_144 },
    });

    const baseUrl = conn.url;
    const token = conn.token;

    const kAttach = await httpJson(baseUrl, token, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({ harnessId: "kettu", nativeSessionId: "ks-cap-1", cwd: workDir }),
    });
    expect(kAttach.status).toBe(201);
    const kTaskId = String((kAttach.body.task as Record<string, unknown>).taskId);

    // 99,958 chars (+43 = 100,001 > 100,000) MUST fail with HTTP 400 BEFORE any DB insert or fetch!
    const overRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${kTaskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: "a".repeat(99_958) }),
    });
    expect(overRes.status).toBe(400);
    expect(overRes.body.code).toBe("prompt_exceeds_host_transport_limit");
    expect(overRes.body.maxPromptChars).toBe(99_957);
    expect(overRes.body.markerChars).toBe(43);
    expect(fetchCalls).toHaveLength(0);
    expect(
      daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_external_dispatches WHERE task_id = ?`).get(kTaskId),
    ).toEqual({ c: 0 });

    // 99,957 chars (+43 = 100,000 === 100,000) MUST PASS!
    const exactRes = await httpJson(baseUrl, token, `/api/bridge/tasks/${kTaskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: "a".repeat(99_957) }),
    });
    expect(exactRes.status).toBe(200);
    expect(fetchCalls.some((u) => u.includes("/wakeup"))).toBe(true);

    // Antigravity Win32 escaped quotes overflow (600 raw '"' -> >1200 escaped chars > 1000 maxArgvChars) -> 400
    const aAttach = await httpJson(baseUrl, token, "/api/bridge/attach", {
      method: "POST",
      body: JSON.stringify({ harnessId: "antigravity", nativeSessionId: "agy-cap-1", cwd: workDir }),
    });
    const aTaskId = String((aAttach.body.task as Record<string, unknown>).taskId);
    const win32Over = await httpJson(baseUrl, token, `/api/bridge/tasks/${aTaskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: '"'.repeat(600) }),
    });
    expect(win32Over.status).toBe(400);
    expect(win32Over.body.code).toBe("prompt_exceeds_host_transport_limit");
    expect(win32Over.body.markerChars).toBe(43);

    // Antigravity POSIX multi-byte UTF-8 overflow (maxArgvBytes = 1000, 400 CJK chars = 1200 bytes > 1000) -> 400
    daemon.bridges.unregister("br-agy-win");
    await daemon.bridges.register({
      bridgeId: "br-agy-posix",
      hostKind: "antigravity",
      callbackUrl: "http://127.0.0.1:49993/wakeup",
      callbackToken: "callback-token-secret-0123456789",
      capabilities: { argvEncoding: "posix_utf8_arg", maxArgvBytes: 1_000, maxBodyBytes: 262_144 },
    });
    const posixOver = await httpJson(baseUrl, token, `/api/bridge/tasks/${aTaskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: "中".repeat(400) }),
    });
    expect(posixOver.status).toBe(400);
    expect(posixOver.body.code).toBe("prompt_exceeds_host_transport_limit");
    expect(posixOver.body.maxPromptBytes).toBe(1_000 - 43);
  });

  it("verifies the complete 2-state 5-step external dispatch recovery matrix (19s pending_send, structural supersession under busy F, non-reporting background idle, late A turnEnded vs running B, streak reset on readError/offline/queueUnknown, sent+60s restart recovery, queued turnEnded+25s flush, paused queue >60s, missing/archived Step 4, queue eviction online & across restart, offline cancelled/failed/limit exits, superseded cross-gen protection, and Antigravity transcript_full.jsonl)", async () => {
    const root = createTempRoot("plexus-v017-t34-matrix-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });

    let fakeNow = 1_700_000_000_000;
    let transcriptState: ReadExternalTranscriptResult = {
      available: true,
      entries: [],
      totalUserCount: 0,
      maxPos: 0,
    };
    let liveResolveResponse: () => { status: number; body: unknown } = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "ks-m",
            cwd: workDir,
            updatedAt: fakeNow,
            runtimeState: "idle",
            queueState: "empty",
          } satisfies HostBridgeResolveSessionResult,
        ],
      },
    });
    let wakeupHandler: (body: Record<string, unknown>) => Promise<{ status: number; body: unknown }> = async () => ({
      status: 200,
      body: { ok: true, delivered: "sent" },
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/resolve-sessions")) {
        const res = liveResolveResponse();
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      const reqBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const res = await wakeupHandler(reqBody);
      return new Response(JSON.stringify(res.body), {
        status: res.status,
        headers: { "Content-Type": "application/json" },
      });
    };

    const extOpts: ExternalDispatchControllerOptions = {
      now: () => fakeNow,
      fetchImpl: mockFetch,
      readTranscriptOverride: () => transcriptState,
      fastPathRetryDelaysMs: [0],
      basePollDelayMs: 60_000, // Drive verification deterministically via runVerificationPassOnce()!
      confirmProbeDelayMs: 60_000,
    };

    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: { externalDispatchOptions: extOpts },
    });
    const conn1 = await daemon.start();
    cleanups.push(() => daemon.stop());

    const registerKettu = async (d: PlexusDaemon) =>
      await d.bridges.register({
        bridgeId: "br-kettu-m",
        hostKind: "kettu",
        callbackUrl: "http://127.0.0.1:49995/wakeup",
        callbackToken: "callback-token-secret-0123456789",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
      });
    await registerKettu(daemon);

    const makeFreshKettuTask = async (d: PlexusDaemon, sessionId: string, name: string) => {
      const attached = await d.bridge.attach({
        harnessId: "kettu",
        nativeSessionId: sessionId,
        name,
        cwd: workDir,
        timeoutMs: 0, // Unlimited timeoutMs = 0 throughout!
      });
      return attached.task;
    };

    const getDispatch = (d: PlexusDaemon, taskId: string) =>
      d.db
        .prepare(`SELECT * FROM plexus_bridge_external_dispatches WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(taskId) as Record<string, unknown>;

    // ---- (a) 19s delayed pending_send while HTTP request is still in flight ----
    let finishSlowSend!: () => void;
    let lastSentMessage = "";
    const tA = await makeFreshKettuTask(daemon, "ks-a", "case-a");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-a", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" },
        ],
      },
    });
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      await new Promise<void>((r) => {
        finishSlowSend = r;
      });
      return { status: 200, body: { ok: true, delivered: "sent" } };
    };

    const sendPromiseA = daemon.bridge.send(tA.taskId, { prompt: "slow-send-19s" });
    // Wait until wakeupHandler has been invoked (inFlightExternalSends holds dispatchId)
    while (!finishSlowSend) await new Promise((r) => setTimeout(r, 5));
    // Advance 19s across 3 idle probes while send is STILL in flight -> MUST NOT fail with ack_lost!
    fakeNow += 5_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    fakeNow += 7_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    fakeNow += 7_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(getDispatch(daemon, tA.taskId).state).toBe("pending_send");
    expect(daemon.bridge.resolveTask(tA.taskId)?.status).toBe("running");

    finishSlowSend();
    await sendPromiseA;
    expect(getDispatch(daemon, tA.taskId).state).toBe("dispatched");
    transcriptState = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: lastSentMessage, complete: true },
        { pos: 2, kind: "agent", text: "reply-after-19s", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(getDispatch(daemon, tA.taskId).state).toBe("settled");
    expect(daemon.bridge.resolveTask(tA.taskId)?.lastResult).toBe("reply-after-19s");

    // ---- (b) Cancelled B + unrelated 10s turns C/D/E/F under timeoutMs=0 converges cleanly even while F is busy! ----
    const tB = await makeFreshKettuTask(daemon, "ks-b", "case-b");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "sent" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-b", cwd: workDir, updatedAt: fakeNow, runtimeState: "busy", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tB.taskId, { prompt: "cancelled-turn-B" });
    // Shutdown?ifIdle=1 MUST return 409 while external dispatch is live!
    const busyShutdown = await httpJson(conn1.url, conn1.token, "/api/shutdown?ifIdle=1", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(busyShutdown.status).toBe(409);

    // B's marker present without reply; unrelated turn C arrives & completes; D/E/F keep host BUSY every 10s!
    transcriptState = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: lastSentMessage, complete: true },
        { pos: 2, kind: "user", text: "unrelated C", complete: true },
        { pos: 3, kind: "agent", text: "reply C", complete: true },
      ],
      totalUserCount: 2,
      maxPos: 3,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    const frozenB = Number(getDispatch(daemon, tB.taskId).terminal_flush_started_at);
    expect(frozenB).toBe(fakeNow);
    expect(getDispatch(daemon, tB.taskId).transcript_superseded).toBe(1);

    // Advance 61s in 10s steps with unrelated D/E/F while host stays BUSY throughout!
    for (let step = 1; step <= 6; step += 1) {
      fakeNow += 10_200;
      transcriptState.entries.push({ pos: 3 + step, kind: "user", text: `unrelated-${step}`, complete: true });
      await daemon.bridge.runExternalDispatchVerificationOnce();
      if (step < 6) {
        expect(Number(getDispatch(daemon, tB.taskId).terminal_flush_started_at)).toBe(frozenB);
      }
    }
    expect(getDispatch(daemon, tB.taskId).state).toBe("interrupted");
    expect(daemon.bridge.resolveTask(tB.taskId)?.status).toBe("interrupted");
    expect(daemon.getActiveWorkCount()).toBe(0);

    // ---- (c) Failed B + independent non-reporting Kettu background (runtimeState: "idle") >60s converges ----
    const tC = await makeFreshKettuTask(daemon, "ks-c", "case-c");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-c", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tC.taskId, { prompt: "failed-B-bg-idle" });
    transcriptState = {
      available: true,
      entries: [{ pos: 1, kind: "user", text: lastSentMessage, complete: true }],
      totalUserCount: 1,
      maxPos: 1,
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "ks-c",
            cwd: workDir,
            updatedAt: fakeNow,
            runtimeState: "idle", // Kettu plugin maps background.reportsBack===false && other===false -> idle!
            lastTurnOutcome: "failed",
            lastTurnEndedAt: fakeNow,
            queueState: "empty",
          },
        ],
      },
    });
    await daemon.bridge.runExternalDispatchVerificationOnce(); // idle_probe_count = 1
    fakeNow += 2_000;
    await daemon.bridge.runExternalDispatchVerificationOnce(); // idle_probe_count = 2 -> freezes flush timer
    expect(daemon.bridge.resolveTask(tC.taskId)?.status).toBe("running");
    fakeNow += 60_500;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tC.taskId)?.status).toBe("failed");
    expect(daemon.bridge.resolveTask(tC.taskId)?.lastError).toContain("external_turn_failed_offline");

    // ---- (d) Turn A ends AFTER pre-watermark -> B `sent` -> A's late turnEnded while B runs 90s (busy) ----
    const tD = await makeFreshKettuTask(daemon, "ks-d", "case-d");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-d", cwd: workDir, updatedAt: fakeNow, runtimeState: "busy", lastTurnEndedAt: fakeNow - 5_000, queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tD.taskId, { prompt: "long-turn-B-90s" });
    // Turn A's late session.turnEnded arrives after pre-watermark while B is busy!
    fakeNow += 1_000;
    await daemon.bridge.handleHostBridgeEvent({
      type: "session.turnEnded",
      eventId: "evt-late-A-1",
      hostKind: "kettu",
      hostSessionId: "ks-d",
      outcome: "end_turn",
      session: { lastTurn: { endedAt: fakeNow } },
    });
    // Advance 90s while B is BUSY -> MUST NEVER kill B!
    fakeNow += 90_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tD.taskId)?.status).toBe("running");
    // B finishes & flushes at 90s -> settles cleanly!
    transcriptState = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: lastSentMessage, complete: true },
        { pos: 2, kind: "agent", text: "B-finished-at-90s", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tD.taskId)?.lastResult).toBe("B-finished-at-90s");

    // ---- (e) & (f) Idle -> readError / offline / queueState="unknown" -> >15s -> 1st idle probe MUST NOT terminate, 35s delayed flush succeeds! ----
    const tEF = await makeFreshKettuTask(daemon, "ks-ef", "case-ef");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "queued" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-ef", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tEF.taskId, { prompt: "resilient-streak" });
    await daemon.bridge.runExternalDispatchVerificationOnce(); // 1st idle probe
    expect(getDispatch(daemon, tEF.taskId).idle_probe_count).toBe(1);

    // Transient transcript readError resets streak!
    transcriptState = { available: false, entries: [], totalUserCount: 0, maxPos: 0, readError: "SQLITE_BUSY" };
    fakeNow += 20_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(getDispatch(daemon, tEF.taskId).idle_probe_count).toBe(0);

    // Next clean probe with queueState="unknown" (sessions.queue() error) ALSO keeps streak 0!
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-ef", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "unknown" },
        ],
      },
    });
    fakeNow += 15_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(getDispatch(daemon, tEF.taskId).idle_probe_count).toBe(0);
    expect(daemon.bridge.resolveTask(tEF.taskId)?.status).toBe("running");

    // Reply flushes at 35s -> settles cleanly!
    transcriptState = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: lastSentMessage, complete: true },
        { pos: 2, kind: "agent", text: "flushed-at-35s", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tEF.taskId)?.lastResult).toBe("flushed-at-35s");

    // ---- (h) Queued B's own session.turnEnded + 25s delayed flush ----
    const tH = await makeFreshKettuTask(daemon, "ks-h", "case-h");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "queued" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-h", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tH.taskId, { prompt: "queued-25s-flush" });
    fakeNow += 1_000;
    await daemon.bridge.handleHostBridgeEvent({
      type: "session.turnEnded",
      eventId: "evt-h-1",
      hostKind: "kettu",
      hostSessionId: "ks-h",
      outcome: "end_turn",
      session: { lastTurn: { endedAt: fakeNow } },
    });
    // 25s < 60s flush window -> still running even across 2 idle probes!
    await daemon.bridge.runExternalDispatchVerificationOnce();
    fakeNow += 25_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tH.taskId)?.status).toBe("running");
    transcriptState = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: lastSentMessage, complete: true },
        { pos: 2, kind: "agent", text: "queued-reply-at-25s", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tH.taskId)?.lastResult).toBe("queued-reply-at-25s");

    // ---- (i) Paused Kettu queue (queueState="has_items", queuePaused=true, ownQueuedCount=1) >60s protected! ----
    const tI = await makeFreshKettuTask(daemon, "ks-i", "case-i");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "ks-i",
            cwd: workDir,
            updatedAt: fakeNow,
            runtimeState: "idle",
            queueState: "has_items",
            queuePaused: true,
            ownQueuedCount: 1,
            totalQueuedCount: 1,
          },
        ],
      },
    });
    await daemon.bridge.send(tI.taskId, { prompt: "paused-queue-item" });
    fakeNow += 90_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    fakeNow += 90_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tI.taskId)?.status).toBe("running");
    await daemon.bridge.stop(tI.taskId, { cascade: true });

    // ---- (j) Marker-present + missing/archived session under timeoutMs=0 exits via Step 4 ----
    const tJ = await makeFreshKettuTask(daemon, "ks-j", "case-j");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-j", cwd: workDir, updatedAt: fakeNow, runtimeState: "busy", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tJ.taskId, { prompt: "archived-mid-turn" });
    transcriptState = {
      available: true,
      entries: [{ pos: 1, kind: "user", text: lastSentMessage, complete: true }],
      totalUserCount: 1,
      maxPos: 1,
    };
    liveResolveResponse = () => ({ status: 200, body: { ok: true, sessions: [] } }); // Missing!
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tJ.taskId)?.status).toBe("failed");
    expect(daemon.bridge.resolveTask(tJ.taskId)?.lastError).toContain("external_session_archived_or_missing");

    // ---- (k) sessions.stop queue eviction online -> converges after 2 idle probes + 15s ----
    const tK = await makeFreshKettuTask(daemon, "ks-k", "case-k");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "queued" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-k", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tK.taskId, { prompt: "evicted-queued-prompt" });
    await daemon.bridge.runExternalDispatchVerificationOnce(); // probe 1
    fakeNow += 16_000;
    await daemon.bridge.runExternalDispatchVerificationOnce(); // probe 2 + >=15s -> evicted!
    expect(daemon.bridge.resolveTask(tK.taskId)?.status).toBe("interrupted");
    expect(daemon.bridge.resolveTask(tK.taskId)?.lastError).toContain("external_queued_dispatch_not_executed");

    // ---- (l) Offline host cancelled exit maps cleanly to external_turn_aborted_offline ----
    const tL = await makeFreshKettuTask(daemon, "ks-l", "case-l");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "sent" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-l", cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tL.taskId, { prompt: "cancelled-offline" });
    transcriptState = {
      available: true,
      entries: [{ pos: 1, kind: "user", text: lastSentMessage, complete: true }],
      totalUserCount: 1,
      maxPos: 1,
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "ks-l",
            cwd: workDir,
            updatedAt: fakeNow,
            runtimeState: "idle",
            lastTurnOutcome: "cancelled",
            lastTurnEndedAt: fakeNow + 100,
            queueState: "empty",
          },
        ],
      },
    });
    await daemon.bridge.runExternalDispatchVerificationOnce();
    fakeNow += 61_000;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tL.taskId)?.status).toBe("interrupted");
    expect(daemon.bridge.resolveTask(tL.taskId)?.lastError).toContain("external_turn_aborted_offline");

    // ---- (m) Retained superseded history on detach & re-attach prevents identical-prompt cross-gen misattribution ----
    const tM1 = await makeFreshKettuTask(daemon, "ks-m-gen", "case-m1");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    let msgG1 = "";
    wakeupHandler = async (body) => {
      msgG1 = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "sent" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          { hostKind: "kettu", sessionId: "ks-m-gen", cwd: workDir, updatedAt: fakeNow, runtimeState: "busy", queueState: "empty" },
        ],
      },
    });
    await daemon.bridge.send(tM1.taskId, { prompt: "IDENTICAL_PROMPT" });
    await daemon.bridge.detach(tM1.taskId, {});
    expect(getDispatch(daemon, tM1.taskId).state).toBe("superseded");

    const tM2 = await makeFreshKettuTask(daemon, "ks-m-gen", "case-m2");
    let msgG2 = "";
    wakeupHandler = async (body) => {
      msgG2 = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "sent" } };
    };
    await daemon.bridge.send(tM2.taskId, { prompt: "IDENTICAL_PROMPT" });
    expect(msgG1).not.toBe(msgG2);

    // Late reply for G1 arrives in transcript -> marks G1 `superseded_settled`, MUST NOT settle G2!
    transcriptState = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgG1, complete: true },
        { pos: 2, kind: "agent", text: "STALE_G1_REPLY", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(getDispatch(daemon, tM1.taskId).state).toBe("superseded_settled");
    expect(getDispatch(daemon, tM2.taskId).state).toBe("dispatched");
    expect(daemon.bridge.resolveTask(tM2.taskId)?.status).toBe("running");

    // G2's real reply arrives -> settles G2 with G2's reply!
    transcriptState.entries.push(
      { pos: 3, kind: "user", text: msgG2, complete: true },
      { pos: 4, kind: "agent", text: "FRESH_G2_REPLY", complete: true },
    );
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tM2.taskId)?.lastResult).toBe("FRESH_G2_REPLY");

    // ---- (g) `delivery_mode="sent"` + `idle + empty` + 60s no-marker ACROSS DAEMON RESTART ----
    const tG = await makeFreshKettuTask(daemon, "ks-restart", "case-g-restart");
    transcriptState = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };
    wakeupHandler = async (body) => {
      lastSentMessage = String(body.message ?? "");
      return { status: 200, body: { ok: true, delivered: "sent" } };
    };
    liveResolveResponse = () => ({
      status: 200,
      body: {
        ok: true,
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "ks-restart",
            cwd: workDir,
            updatedAt: fakeNow,
            runtimeState: "idle",
            lastTurnOutcome: "end_turn",
            lastTurnEndedAt: fakeNow + 50,
            queueState: "empty",
          },
        ],
      },
    });
    await daemon.bridge.send(tG.taskId, { prompt: "sent-lost-flush-across-restart" });
    await daemon.bridge.runExternalDispatchVerificationOnce(); // idle_probe_count = 1
    fakeNow += 2_000;
    await daemon.bridge.runExternalDispatchVerificationOnce(); // idle_probe_count = 2 -> freezes terminal_flush_started_at!
    const preRestartFrozen = Number(getDispatch(daemon, tG.taskId).terminal_flush_started_at);
    expect(preRestartFrozen).toBeGreaterThan(0);

    // Stop daemon 1 and boot daemon 2 on the EXACT same SQLite DB!
    await daemon.stop();
    const daemon2 = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: { externalDispatchOptions: extOpts },
    });
    const conn2 = await daemon2.start();
    cleanups.push(() => daemon2.stop());
    await registerKettu(daemon2);

    // Boot recovery MUST keep session 'running' with ZERO spurious 'cancelled' transcript entry,
    // reset ONLY idle streak (preserving frozen terminal_flush_started_at), and block shutdown?ifIdle=1!
    expect(daemon2.sessions.get(tG.sessionId)?.status).toBe("running");
    expect(
      daemon2.transcripts.list(tG.sessionId).some((e) => e.kind === "turn_status" && e.status === "cancelled"),
    ).toBe(false);
    expect(getDispatch(daemon2, tG.taskId).idle_probe_count).toBe(0);
    expect(Number(getDispatch(daemon2, tG.taskId).terminal_flush_started_at)).toBe(preRestartFrozen);
    const bootBusy = await httpJson(conn2.url, conn2.token, "/api/shutdown?ifIdle=1", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(bootBusy.status).toBe(409);

    // Advance past 60s from frozen timestamp, run 2 clean idle probes -> converges & unblocks shutdown?ifIdle=1!
    fakeNow = preRestartFrozen + 62_000;
    await daemon2.bridge.runExternalDispatchVerificationOnce(); // post-restart probe 1
    expect(daemon2.bridge.resolveTask(tG.taskId)?.status).toBe("running");
    fakeNow += 2_000;
    await daemon2.bridge.runExternalDispatchVerificationOnce(); // post-restart probe 2 -> converges!
    expect(daemon2.bridge.resolveTask(tG.taskId)?.status).toBe("failed");
    expect(daemon2.bridge.resolveTask(tG.taskId)?.lastError).toContain("external_transcript_flush_timeout");
    expect(daemon2.getActiveWorkCount()).toBe(0);

    // ---- (n) Real Antigravity transcript_full.jsonl (USER_INPUT -> PLANNER_RESPONSE) correlation ----
    const agyFakeHome = join(root, "agy-fake-home");
    const agySid = "agy-real-jsonl-01";
    const agyLogDir = join(agyFakeHome, ".gemini", "antigravity", "brain", agySid, ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    const agyTranscriptFile = join(agyLogDir, "transcript_full.jsonl");
    writeFileSync(agyTranscriptFile, "", "utf8");

    const pathsAgy = resolvePlexusPaths({ plexusHome: join(root, ".plexus-agy") });
    let agySentMsg = "";
    const daemonAgy = new PlexusDaemon({
      paths: pathsAgy,
      port: 0,
      bridgeServiceOptions: {
        externalDispatchOptions: {
          now: () => fakeNow,
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
          userHomeDir: agyFakeHome,
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.includes("/resolve-sessions")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  sessions: [
                    { hostKind: "antigravity", sessionId: agySid, cwd: workDir, updatedAt: fakeNow, runtimeState: "unknown" },
                  ],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            const reqBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            agySentMsg = String(reqBody.message ?? "");
            return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        },
      },
    });
    await daemonAgy.start();
    cleanups.push(() => daemonAgy.stop());
    await daemonAgy.bridges.register({
      bridgeId: "br-agy-jsonl",
      hostKind: "antigravity",
      callbackUrl: "http://127.0.0.1:49996/wakeup",
      callbackToken: "callback-token-secret-0123456789",
    });

    const agyAttached = await daemonAgy.bridge.attach({
      harnessId: "antigravity",
      nativeSessionId: agySid,
      name: "agy-worker",
      cwd: workDir,
    });
    await daemonAgy.bridge.send(agyAttached.task.taskId, { prompt: "analyze jsonl" });
    writeFileSync(
      agyTranscriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: agySentMsg, created_at: new Date().toISOString() }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "AGY_JSONL_FINAL_ANSWER", created_at: new Date().toISOString() }),
      ].join("\n") + "\n",
      "utf8",
    );
    await daemonAgy.bridge.runExternalDispatchVerificationOnce();
    expect(daemonAgy.bridge.resolveTask(agyAttached.task.taskId)?.status).toBe("idle");
    expect(daemonAgy.bridge.resolveTask(agyAttached.task.taskId)?.lastResult).toBe("AGY_JSONL_FINAL_ANSWER");
  });

  it("delegates mode === 'bridge' session actions (/turn, /wake, /cancel, /switch-model, /branch) through BridgeService and projects bridgeTaskId", async () => {
    const root = createTempRoot("plexus-v017-t42-session-delegate-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0 });
    const codex = makeMockAdapter({ harnessId: "codex", delayMs: 30 });
    const claude = makeMockAdapter({ harnessId: "claude", delayMs: 30 });
    daemon.registerAdapter(codex.adapter, "codex");
    daemon.registerAdapter(claude.adapter, "claude");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const leadSessionId = "sess_local_lead_tree";
    daemon.sessions.upsert(
      {
        sessionId: leadSessionId,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        role: "Local Lead Session",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${leadSessionId}`, metadata: {} },
    );

    const spawned = await daemon.bridge.spawn({
      harnessId: "codex",
      name: "delegate-worker",
      cwd: workDir,
      prompt: "initial task",
      caller: `plexus:${leadSessionId}`,
    });

    // SessionRecord projects bridgeTaskId and links local Plexus parentSessionId directly
    const sessionRow = daemon.sessions.get(spawned.sessionId);
    expect(sessionRow?.bridgeTaskId).toBe(spawned.taskId);
    expect(sessionRow?.parentSessionId).toBe(leadSessionId);

    // Wait for initial turn to settle
    const waitIdle = async (tid: string) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const cur = daemon.bridge.resolveTask(tid);
        if (cur && (cur.status === "idle" || cur.status === "failed" || cur.status === "cancelled")) return cur;
        await new Promise((r) => setTimeout(r, 20));
      }
      return daemon.bridge.resolveTask(tid);
    };
    await waitIdle(spawned.taskId);

    // 1) POST /api/sessions/:id/turn delegates through BridgeService & returns entries
    const turnRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(spawned.sessionId)}/turn`,
      { method: "POST", body: JSON.stringify({ prompt: "via session turn" }) },
    );
    expect(turnRes.status).toBe(200);
    expect(turnRes.body.bridgeDelegated).toBe(true);
    expect(Array.isArray(turnRes.body.entries)).toBe(true);
    await waitIdle(spawned.taskId);
    expect(daemon.bridge.resolveTask(spawned.taskId)?.lastResult).toContain("via session turn");

    // 2) POST /api/sessions/:id/wake delegates through BridgeService
    const wakeRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(spawned.sessionId)}/wake`,
      { method: "POST", body: JSON.stringify({ prompt: "via session wake" }) },
    );
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.body.bridgeDelegated).toBe(true);
    await waitIdle(spawned.taskId);
    expect(daemon.bridge.resolveTask(spawned.taskId)?.lastResult).toContain("via session wake");

    // 3) POST /api/sessions/:id/switch-model delegates through BridgeService.switchAgent
    const swRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(spawned.sessionId)}/switch-model`,
      { method: "POST", body: JSON.stringify({ target: "claude/default" }) },
    );
    expect(swRes.status, JSON.stringify(swRes.body)).toBe(200);
    expect(swRes.body.bridgeDelegated).toBe(true);
    expect(daemon.bridge.resolveTask(spawned.taskId)?.harnessId).toBe("claude");

    // 4) POST /api/sessions/:id/branch delegates through BridgeService.fork
    const brRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(spawned.sessionId)}/branch`,
      { method: "POST", body: JSON.stringify({ title: "Forked Worker" }) },
    );
    expect(brRes.status, JSON.stringify(brRes.body)).toBe(201);
    expect(brRes.body.bridgeDelegated).toBe(true);
    expect(Array.isArray(brRes.body.entries)).toBe(true);
    const forkedTask = brRes.body.task as Record<string, unknown>;
    const forkedSess = brRes.body.session as Record<string, unknown>;
    expect(forkedTask.taskId).not.toBe(spawned.taskId);
    expect(forkedSess.bridgeTaskId).toBe(forkedTask.taskId);
    expect(forkedSess.parentSessionId).toBe(leadSessionId);

    // 5) POST /api/sessions/:id/cancel delegates through BridgeService.stop
    const cancelRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(spawned.sessionId)}/cancel`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.bridgeDelegated).toBe(true);
    expect(cancelRes.body.stopped).toContain(spawned.taskId);
  });

  it("closes G2-11, G2-12, and G2-13: enforces atomic queue append across A/B/C barrier, synchronous subtree stop fencing + cancel error reporting, and generation-fenced initial spawn", async () => {
    const root = createTempRoot("plexus-v017-g2-queue-stop-spawn-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0 });

    // --- 1. G2-11: Barrier-controlled A/B/C race must execute strictly A, B, C (zero duplicate B) ---
    let aEntered!: () => void;
    const aEnteredP = new Promise<void>((r) => {
      aEntered = r;
    });
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => {
      releaseA = r;
    });
    let bEntered!: () => void;
    const bEnteredP = new Promise<void>((r) => {
      bEntered = r;
    });
    let cAvailEntered!: () => void;
    const cAvailEnteredP = new Promise<void>((r) => {
      cAvailEntered = r;
    });
    let releaseCAvail!: () => void;
    const cAvailGate = new Promise<void>((r) => {
      releaseCAvail = r;
    });
    let pauseNextIsAvailable = false;
    const executedPrompts: string[] = [];

    const mockQueue = makeMockAdapter({
      harnessId: "mock-q",
      onIsAvailable: async () => {
        if (pauseNextIsAvailable) {
          pauseNextIsAvailable = false;
          cAvailEntered();
          await cAvailGate;
        }
        return true;
      },
      onTurn: async (input) => {
        executedPrompts.push(input.prompt);
        if (input.prompt === "TURN_A") {
          aEntered();
          await aGate;
        } else if (input.prompt === "TURN_B") {
          bEntered();
        }
        return { status: "completed", text: `done:${input.prompt}` };
      },
    });
    daemon.registerAdapter(mockQueue.adapter, "mock-q");

    // --- 2. G2-12: stop(P, cascade: true) fences subtree synchronously BEFORE slow/rejecting cancelSession ---
    let cCancelEntered!: () => void;
    const cCancelEnteredP = new Promise<void>((r) => {
      cCancelEntered = r;
    });
    let releaseCCancel!: () => void;
    const cCancelGate = new Promise<void>((r) => {
      releaseCCancel = r;
    });
    let pSendAvailEntered!: () => void;
    const pSendAvailEnteredP = new Promise<void>((r) => {
      pSendAvailEntered = r;
    });
    let releasePSendAvail!: () => void;
    const pSendAvailGate = new Promise<void>((r) => {
      releasePSendAvail = r;
    });
    let pausePSendAvail = false;
    let cSessionIdForCancel = "";

    const mockStop = makeMockAdapter({
      harnessId: "mock-stop",
      onIsAvailable: async () => {
        if (pausePSendAvail) {
          pausePSendAvail = false;
          pSendAvailEntered();
          await pSendAvailGate;
        }
        return true;
      },
      onCancel: async (sid) => {
        if (sid === cSessionIdForCancel) {
          cCancelEntered();
          await cCancelGate;
          throw new Error("cancel_io_failure_on_child_C");
        }
      },
      onTurn: async (input) => {
        if (input.prompt === "HOLD_C") {
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) return resolve();
            input.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { status: "cancelled", text: "" };
        }
        return { status: "completed", text: `stop-ok:${input.prompt}` };
      },
    });
    daemon.registerAdapter(mockStop.adapter, "mock-stop");

    // --- 3. G2-13: Delayed initial spawnSession (resolve after stop, reject after stop, ordinary fail emits bridge.failed) ---
    let spawnBehavior: "resolve_gate" | "reject_gate" | "fail_now" = "resolve_gate";
    let spawnEntered!: () => void;
    let spawnEnteredP = new Promise<void>((r) => {
      spawnEntered = r;
    });
    let releaseSpawn!: () => void;
    let spawnGate = new Promise<void>((r) => {
      releaseSpawn = r;
    });
    const resetSpawnBarrier = () => {
      spawnEnteredP = new Promise<void>((r) => {
        spawnEntered = r;
      });
      spawnGate = new Promise<void>((r) => {
        releaseSpawn = r;
      });
    };
    const mockSpawn = makeMockAdapter({
      harnessId: "mock-sp",
      onSpawn: async () => {
        if (spawnBehavior === "fail_now") {
          throw new Error("boom_initial_spawn_failure");
        }
        spawnEntered();
        await spawnGate;
        if (spawnBehavior === "reject_gate") {
          throw new Error("late_spawn_rejection_after_stop");
        }
      },
    });
    daemon.registerAdapter(mockSpawn.adapter, "mock-sp");

    await daemon.start();
    cleanups.push(() => daemon.stop());

    const waitStatus = async (tid: string, statuses: string[]) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = daemon.bridge.resolveTask(tid);
        if (cur && statuses.includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(tid);
    };

    // Execute G2-11
    const qTask = await daemon.bridge.spawn({
      harnessId: "mock-q",
      caller: "user",
      name: "queue-racer",
      cwd: workDir,
      prompt: "TURN_A",
    });
    await aEnteredP;
    await daemon.bridge.send(qTask.taskId, { caller: "user", prompt: "TURN_B" });

    // Send C pauses inside isAvailable() while A completes and dequeues B!
    pauseNextIsAvailable = true;
    const sendCPromise = daemon.bridge.send(qTask.taskId, { caller: "user", prompt: "TURN_C" });
    await cAvailEnteredP;

    releaseA();
    await bEnteredP;
    releaseCAvail();
    await sendCPromise;
    await waitStatus(qTask.taskId, ["idle"]);
    expect(executedPrompts).toEqual(["TURN_A", "TURN_B", "TURN_C"]);

    // Execute G2-12
    const pTask = await daemon.bridge.spawn({
      harnessId: "mock-stop",
      caller: "user",
      name: "parent-stop",
      cwd: workDir,
      prompt: "init P",
    });
    await waitStatus(pTask.taskId, ["idle"]);
    const cTask = await daemon.bridge.spawn({
      harnessId: "mock-stop",
      caller: `task:${pTask.taskId}`,
      name: "child-stop",
      cwd: workDir,
      prompt: "HOLD_C",
    });
    cSessionIdForCancel = cTask.sessionId;
    await new Promise((r) => setTimeout(r, 30));

    // Pause an earlier send(P) inside isAvailable() before calling stop(P, cascade: true)!
    pausePSendAvail = true;
    const pausedPSend = daemon.bridge.send(pTask.taskId, { caller: "user", prompt: "LATE_RESURRECT_P" });
    await pSendAvailEnteredP;

    const stopPromise = daemon.bridge.stop(pTask.taskId, { cascade: true });
    await cCancelEnteredP;

    // While C's cancelSession() is still awaiting, P is ALREADY fenced synchronously:
    // (a) Spawning new child D under task:P MUST fail immediately!
    await expect(
      daemon.bridge.spawn({
        harnessId: "mock-stop",
        caller: `task:${pTask.taskId}`,
        name: "escaped-child-D",
        cwd: workDir,
        prompt: "escape!",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // (b) Releasing earlier send(P) MUST fail 409 (generation changed) and NEVER resurrect P!
    releasePSendAvail();
    await expect(pausedPSend).rejects.toMatchObject({ status: 409 });
    expect(daemon.bridge.resolveTask(pTask.taskId)?.status).toBe("cancelled");

    // (c) Releasing C's rejecting cancelSession() MUST report C's failure explicitly in `failed[]`!
    releaseCCancel();
    const stopRes = await stopPromise;
    expect(stopRes.stopped).toContain(pTask.taskId);
    expect(stopRes.failed.some((f) => f.taskId === cTask.taskId && f.error.includes("cancel_io_failure_on_child_C"))).toBe(true);

    // Execute G2-13a: delayed spawnSession resolving after stop -> cancelled preserved & late handle retired!
    spawnBehavior = "resolve_gate";
    resetSpawnBarrier();
    const spResolveP = daemon.bridge.spawn({
      harnessId: "mock-sp",
      caller: "user",
      name: "sp-resolve-after-stop",
      cwd: workDir,
      prompt: "never run",
    });
    await spawnEnteredP;
    const spTask1 = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "sp-resolve-after-stop")!;
    await daemon.bridge.stop(spTask1.taskId, { cascade: true });
    const termCountBefore = mockSpawn.terminateCalls.length;
    releaseSpawn();
    await spResolveP.catch(() => {});
    expect(daemon.bridge.resolveTask(spTask1.taskId)?.status).toBe("cancelled");
    expect(daemon.sessions.get(spTask1.sessionId)?.status).toBe("cancelled");
    expect(mockSpawn.terminateCalls.length).toBeGreaterThan(termCountBefore);

    // Execute G2-13b: delayed spawnSession rejecting after stop -> stays cancelled (NOT overwritten to failed!)
    spawnBehavior = "reject_gate";
    resetSpawnBarrier();
    const spRejectP = daemon.bridge.spawn({
      harnessId: "mock-sp",
      caller: "user",
      name: "sp-reject-after-stop",
      cwd: workDir,
      prompt: "never run 2",
    });
    await spawnEnteredP;
    const spTask2 = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "sp-reject-after-stop")!;
    await daemon.bridge.stop(spTask2.taskId, { cascade: true });
    releaseSpawn();
    await spRejectP.catch(() => {});
    expect(daemon.bridge.resolveTask(spTask2.taskId)?.status).toBe("cancelled");
    expect(daemon.sessions.get(spTask2.sessionId)?.status).toBe("cancelled");

    // Execute G2-13c: ordinary initial spawn failure emits durable `bridge.failed` event!
    spawnBehavior = "fail_now";
    await expect(
      daemon.bridge.spawn({
        harnessId: "mock-sp",
        caller: "kettu:lead-sp-fail",
        name: "sp-ordinary-fail",
        cwd: workDir,
        prompt: "fail immediately",
      }),
    ).rejects.toThrow(/boom_initial_spawn_failure/i);
    const failedEvents = daemon.bridge.listUnreadEvents("kettu:lead-sp-fail");
    expect(failedEvents.some((e) => e.kind === "failed" && e.summary.includes("boom_initial_spawn_failure"))).toBe(true);
  });

  it("closes G2-14, G2-17, G2-18, and G2-19: aborts external POST on stop/detach during watermark, persists delivery policy across restart, rolls back dispatch+task atomically on SQLite error, and proactively wakes idle nested Bridge parents", async () => {
    const root = createTempRoot("plexus-v017-g2-ext-parent-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });

    let fakeNow = 1_710_000_000_000;
    let transcriptBySession: Record<string, ReadExternalTranscriptResult> = {};
    let holdResolveOnce = false;
    let resolveEntered!: () => void;
    let resolveEnteredP = new Promise<void>((r) => {
      resolveEntered = r;
    });
    let releaseResolve!: () => void;
    let resolveGate = new Promise<void>((r) => {
      releaseResolve = r;
    });
    const resetResolveBarrier = () => {
      resolveEnteredP = new Promise<void>((r) => {
        resolveEntered = r;
      });
      resolveGate = new Promise<void>((r) => {
        releaseResolve = r;
      });
    };
    const wakeupPosts: Array<{ sessionId: string; message: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        if (holdResolveOnce) {
          holdResolveOnce = false;
          resolveEntered();
          await resolveGate;
        }
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : ["ks-wm"];
        return new Response(
          JSON.stringify({
            ok: true,
            sessions: ids.map((sid) => ({
              hostKind: "kettu",
              sessionId: sid,
              cwd: workDir,
              updatedAt: fakeNow,
              runtimeState: "idle",
              queueState: "empty",
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      wakeupPosts.push({
        sessionId: String(body.sessionId ?? body.hostSessionId ?? ""),
        message: String(body.message ?? ""),
      });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const makeExtOpts = (): ExternalDispatchControllerOptions => ({
      now: () => fakeNow,
      fetchImpl: mockFetch,
      readTranscriptOverride: ({ hostSessionId }) =>
        transcriptBySession[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
      fastPathRetryDelaysMs: [0],
      basePollDelayMs: 60_000,
      confirmProbeDelayMs: 60_000,
    });

    const parentReceivedPrompts: string[] = [];
    const mockLocal = makeMockAdapter({
      harnessId: "mock-nested",
      delayMs: 10,
      onTurn: async (input) => {
        if (input.sessionId === parentSessionId) {
          parentReceivedPrompts.push(input.prompt);
        }
        return { status: "completed", text: `reply:${input.prompt}` };
      },
    });
    let parentSessionId = "";

    const daemon1 = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: { externalDispatchOptions: makeExtOpts() },
    });
    daemon1.registerAdapter(mockLocal.adapter, "mock-nested");
    await daemon1.start();
    cleanups.push(() => daemon1.stop());
    const regKettu = async (d: PlexusDaemon) =>
      d.bridges.register({
        bridgeId: "br-kettu-g2ext",
        hostKind: "kettu",
        callbackUrl: "http://127.0.0.1:49881/wakeup",
        callbackToken: "tok-g2ext-secret-0123456789",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
        sessions: [
          { hostKind: "kettu", sessionId: "ks-wm-stop", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-wm-detach", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-pol-quiet", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-pol-notify", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-tx-atomic", cwd: workDir, updatedAt: fakeNow },
        ],
      });
    await regKettu(daemon1);

    // ---- 1. G2-14: stop() & detach() during held watermark capture -> ZERO DB inserts & ZERO POSTs! ----
    const tWmStop = (await daemon1.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-wm-stop", cwd: workDir })).task;
    resetResolveBarrier();
    holdResolveOnce = true;
    const sendWmStopP = daemon1.bridge.send(tWmStop.taskId, { prompt: "must-not-post-after-stop" });
    await resolveEnteredP;
    await daemon1.bridge.stop(tWmStop.taskId, { cascade: true });
    releaseResolve();
    await expect(sendWmStopP).rejects.toMatchObject({
      status: 409,
      code: "bridge_task_generation_changed",
    });
    expect(wakeupPosts.filter((p) => p.sessionId === "ks-wm-stop")).toHaveLength(0);
    expect(
      daemon1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_external_dispatches WHERE task_id = ?`).get(tWmStop.taskId),
    ).toEqual({ c: 0 });

    const tWmDetach = (await daemon1.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-wm-detach", cwd: workDir })).task;
    resetResolveBarrier();
    holdResolveOnce = true;
    const sendWmDetachP = daemon1.bridge.send(tWmDetach.taskId, { prompt: "must-not-post-after-detach" });
    await resolveEnteredP;
    await daemon1.bridge.detach(tWmDetach.taskId, {});
    releaseResolve();
    await expect(sendWmDetachP).rejects.toMatchObject({
      status: 409,
      code: "bridge_task_detached",
    });
    expect(wakeupPosts.filter((p) => p.sessionId === "ks-wm-detach")).toHaveLength(0);
    expect(
      daemon1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_external_dispatches WHERE task_id = ?`).get(tWmDetach.taskId),
    ).toEqual({ c: 0 });

    // ---- 2. G2-18: Injected SQLite failure inside task settlement rolls back BOTH dispatch & task! ----
    const tAtomic = (await daemon1.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-tx-atomic", cwd: workDir })).task;
    await daemon1.bridge.send(tAtomic.taskId, { prompt: "atomic-tx-prompt" });
    const atomicSentMsg = wakeupPosts.find((p) => p.sessionId === "ks-tx-atomic")!.message;
    transcriptBySession["ks-tx-atomic"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: atomicSentMsg, complete: true },
        { pos: 2, kind: "agent", text: "ATOMIC_FINAL_REPLY", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    const evCountBeforeFail = (
      daemon1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ?`).get(tAtomic.taskId) as { c: number }
    ).c;
    daemon1.db.exec(`
      CREATE TRIGGER fail_task_settlement_g218
      BEFORE UPDATE ON plexus_bridge_tasks
      WHEN NEW.task_id = '${tAtomic.taskId}' AND NEW.status = 'idle'
      BEGIN
        SELECT RAISE(ABORT, 'injected_task_settlement_failure');
      END;
    `);
    await expect(daemon1.bridge.runExternalDispatchVerificationOnce()).rejects.toThrow(
      "injected_task_settlement_failure",
    );
    // BOTH dispatch row AND task row MUST have rolled back cleanly (ZERO split commit, ZERO bridge events)!
    const dispAfterRollback = daemon1.db
      .prepare(`SELECT state FROM plexus_bridge_external_dispatches WHERE task_id = ?`)
      .get(tAtomic.taskId) as { state: string };
    expect(dispAfterRollback.state).toBe("dispatched");
    expect(daemon1.bridge.resolveTask(tAtomic.taskId)?.status).toBe("running");
    expect(
      (daemon1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ?`).get(tAtomic.taskId) as { c: number }).c,
    ).toBe(evCountBeforeFail);

    // Drop failure trigger -> next verification settles BOTH dispatch AND task atomically!
    daemon1.db.exec(`DROP TRIGGER fail_task_settlement_g218;`);
    await daemon1.bridge.runExternalDispatchVerificationOnce();
    expect(
      (daemon1.db.prepare(`SELECT state FROM plexus_bridge_external_dispatches WHERE task_id = ?`).get(tAtomic.taskId) as { state: string }).state,
    ).toBe("settled");
    expect(daemon1.bridge.resolveTask(tAtomic.taskId)?.status).toBe("idle");
    expect(daemon1.bridge.resolveTask(tAtomic.taskId)?.lastResult).toBe("ATOMIC_FINAL_REPLY");

    // ---- 3. G2-19: Idle nested Bridge parent proactively receives child reply & question (and respects report: false) ----
    const parentP = await daemon1.bridge.spawn({
      harnessId: "mock-nested",
      caller: "user",
      name: "nested-parent-P",
      cwd: workDir,
      prompt: "init parent P",
    });
    parentSessionId = parentP.sessionId;
    const waitIdle = async (d: PlexusDaemon, tid: string) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = d.bridge.resolveTask(tid);
        if (cur && cur.status === "idle") return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(tid);
    };
    await waitIdle(daemon1, parentP.taskId);
    const parentPromptsBeforeChild = parentReceivedPrompts.length;

    // Spawn child C under task:P while P is idle (never calling wait()) -> P proactively wakes with C's reply!
    const childC = await daemon1.bridge.spawn({
      harnessId: "mock-nested",
      caller: `task:${parentP.taskId}`,
      name: "nested-child-C",
      cwd: workDir,
      prompt: "CHILD_COMPLETION_PAYLOAD",
    });
    await waitIdle(daemon1, childC.taskId);
    // Wait for proactive internal parent delivery turn on P to run & settle!
    const deadlineWake = Date.now() + 3_000;
    while (Date.now() < deadlineWake && parentReceivedPrompts.length === parentPromptsBeforeChild) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitIdle(daemon1, parentP.taskId);
    expect(parentReceivedPrompts.length).toBeGreaterThan(parentPromptsBeforeChild);
    expect(parentReceivedPrompts.at(-1)).toContain("CHILD_COMPLETION_PAYLOAD");

    // Child C raises question -> P proactively wakes with `<bridge-question>`!
    const promptsBeforeAsk = parentReceivedPrompts.length;
    const asked = daemon1.bridge.ask({
      caller: `task:${childC.taskId}`,
      question: "NEED_PARENT_DECISION_Q",
    });
    const deadlineAsk = Date.now() + 3_000;
    while (Date.now() < deadlineAsk && parentReceivedPrompts.length === promptsBeforeAsk) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitIdle(daemon1, parentP.taskId);
    expect(parentReceivedPrompts.at(-1)).toContain("<bridge-question");
    expect(parentReceivedPrompts.at(-1)).toContain("NEED_PARENT_DECISION_Q");
    expect(parentReceivedPrompts.at(-1)).toContain(asked.qid);

    // Child C completes turn with `report: false` -> P MUST NOT be woken!
    const promptsBeforeQuiet = parentReceivedPrompts.length;
    await daemon1.bridge.send(childC.taskId, {
      caller: `task:${parentP.taskId}`,
      prompt: "QUIET_NO_REPORT",
      report: false,
    });
    await waitIdle(daemon1, childC.taskId);
    await new Promise((r) => setTimeout(r, 80));
    expect(parentReceivedPrompts.length).toBe(promptsBeforeQuiet);

    // ---- 4. G2-17: Restart preserves per-turn `report: false` and `replyDelivery: "notify_only"` + `maxInlineChars: 256` ----
    const tQuiet = (await daemon1.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-pol-quiet", cwd: workDir })).task;
    const tNotify = (await daemon1.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-pol-notify", cwd: workDir })).task;
    await daemon1.bridge.send(tQuiet.taskId, { prompt: "quiet-across-restart", report: false });
    await daemon1.bridge.send(tNotify.taskId, {
      prompt: "notify-only-across-restart",
      replyDelivery: "notify_only",
      maxInlineChars: 256,
    });
    const quietSent = wakeupPosts.find((p) => p.sessionId === "ks-pol-quiet")!.message;
    const notifySent = wakeupPosts.find((p) => p.sessionId === "ks-pol-notify")!.message;

    // Restart daemon on the EXACT SAME SQLite DB!
    await daemon1.stop();
    const daemon2 = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: { externalDispatchOptions: makeExtOpts() },
    });
    await daemon2.start();
    cleanups.push(() => daemon2.stop());
    await regKettu(daemon2);

    transcriptBySession["ks-pol-quiet"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: quietSent, complete: true },
        { pos: 2, kind: "agent", text: "QUIET_REPLY_AFTER_RESTART", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    transcriptBySession["ks-pol-notify"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: notifySent, complete: true },
        { pos: 2, kind: "agent", text: "NOTIFY_ONLY_REPLY_AFTER_RESTART", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon2.bridge.runExternalDispatchVerificationOnce();

    const quietEv = daemon2.db
      .prepare(`SELECT wakes_wait, bus_event_seq FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_ended' ORDER BY seq DESC LIMIT 1`)
      .get(tQuiet.taskId) as { wakes_wait: number; bus_event_seq: number };
    expect(quietEv.wakes_wait).toBe(0);
    const quietBusPayload = JSON.parse(
      (daemon2.db.prepare(`SELECT payload_json FROM plexus_bus_events WHERE sequence = ?`).get(quietEv.bus_event_seq) as { payload_json: string }).payload_json,
    ) as Record<string, unknown>;
    expect(quietBusPayload.reportOnTurnEnd).toBe(false);

    const notifyEv = daemon2.db
      .prepare(`SELECT wakes_wait, bus_event_seq FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_ended' ORDER BY seq DESC LIMIT 1`)
      .get(tNotify.taskId) as { wakes_wait: number; bus_event_seq: number };
    expect(notifyEv.wakes_wait).toBe(1);
    const notifyBusPayload = JSON.parse(
      (daemon2.db.prepare(`SELECT payload_json FROM plexus_bus_events WHERE sequence = ?`).get(notifyEv.bus_event_seq) as { payload_json: string }).payload_json,
    ) as Record<string, unknown>;
    expect(notifyBusPayload.replyDelivery).toBe("notify_only");
    expect(notifyBusPayload.maxInlineChars).toBe(256);
  }, 15_000);

  it("closes G2-15, G2-16, and G2-25: blocks detached task IDs (409), keeps live attachments out of GC, delivers Bridge session attachments intact to local runtimes, and rejects external host attachments with 422", async () => {
    const root = createTempRoot("plexus-v017-g2-attach-gc-media-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });

    const receivedTurnInputs: SendTurnInput[] = [];
    const mockLocal = makeMockAdapter({
      harnessId: "codex",
      delayMs: 10,
      onTurn: async (input) => {
        receivedTurnInputs.push(input);
        return { status: "completed", text: `got:${input.prompt}:files=${input.files?.length ?? 0}:imgs=${input.images?.length ?? 0}` };
      },
    });
    const mockClaude = makeMockAdapter({ harnessId: "claude", delayMs: 10 });
    const externalPosts: string[] = [];

    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: {
        externalDispatchOptions: {
          fetchImpl: async (input) => {
            externalPosts.push(String(input));
            return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
          readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
        },
      },
    });
    daemon.registerAdapter(mockLocal.adapter, "codex");
    daemon.registerAdapter(mockClaude.adapter, "claude");
    const kanban = new KanbanService(daemon);
    const groups = new GroupService(daemon, kanban);
    const conn = await daemon.start();
    cleanups.push(async () => {
      await groups.dispose();
      await daemon.stop();
    });

    await daemon.bridges.register({
      bridgeId: "br-kettu-g225",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49882/wakeup",
      callbackToken: "tok-g225-secret-0123456789",
      sessions: [{ hostKind: "kettu", sessionId: "ks-media-1", cwd: workDir, updatedAt: Date.now() }],
    });

    // ---- 1. G2-15: Detached task IDs rejected 409 even after Group binds the native session ----
    const attNative = await daemon.bridge.attach({
      harnessId: "claude",
      nativeSessionId: "claude-det-1",
      name: "det-native",
      cwd: workDir,
    });
    await daemon.bridge.detach(attNative.task.taskId, {});
    const grp = groups.createGroup({
      name: "After Detach Room",
      cwd: workDir,
      members: [{ harnessId: "claude", nativeSessionId: "claude-det-1", alias: "bound-now" }],
    });
    expect(grp.members).toHaveLength(1);

    await expect(
      daemon.bridge.send(attNative.task.taskId, { prompt: "bypass writer lock" }),
    ).rejects.toMatchObject({ status: 409, code: "bridge_task_detached" });
    await expect(
      daemon.bridge.stop(attNative.task.taskId, {}),
    ).rejects.toMatchObject({ status: 409, code: "bridge_task_detached" });
    await expect(
      daemon.bridge.detach(attNative.task.taskId, {}),
    ).rejects.toMatchObject({ status: 409, code: "bridge_task_detached" });
    expect(mockClaude.resumeInputs).toHaveLength(0);

    // Repeat detach on old attached_plexus task MUST NOT clobber newer binding!
    const ordSid = "sess_ord_reattach";
    daemon.sessions.upsert(
      {
        sessionId: ordSid,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${ordSid}` },
    );
    const attP1 = await daemon.bridge.attach({ sessionId: ordSid, name: "p1", cwd: workDir });
    await daemon.bridge.detach(attP1.task.taskId, {});
    const attP2 = await daemon.bridge.attach({ sessionId: ordSid, name: "p2", cwd: workDir });
    await expect(daemon.bridge.detach(attP1.task.taskId, {})).rejects.toMatchObject({
      status: 409,
      code: "bridge_task_detached",
    });
    expect(daemon.sessions.getWithMetadata(ordSid)?.metadata.bridgeTaskId).toBe(attP2.task.taskId);

    // ---- 2. G2-16: GC deletes old spawned tasks while preserving live non-detached attachments ----
    const liveNativeAtt = await daemon.bridge.attach({
      harnessId: "kettu",
      nativeSessionId: "ks-media-1",
      name: "live-kettu-att",
      cwd: workDir,
    });
    const oldSpawned = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "gc-spawned",
      cwd: workDir,
      prompt: "old spawned work",
    });
    const waitIdle = async (tid: string) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && daemon.bridge.resolveTask(tid)?.status === "running") {
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    await waitIdle(oldSpawned.taskId);
    // Backdate updated_at so maxAgeMs=1 matches all idle tasks
    daemon.db.run(`UPDATE plexus_bridge_tasks SET updated_at = 1000`);
    const gcRes = daemon.bridge.gc({ maxAgeMs: 1 });
    expect(gcRes.removed).toContain(oldSpawned.taskId);
    expect(gcRes.removed).not.toContain(attP2.task.taskId);
    expect(gcRes.removed).not.toContain(liveNativeAtt.task.taskId);
    expect(daemon.bridge.resolveTask(attP2.task.taskId)).toBeDefined();
    expect(daemon.bridge.resolveTask(liveNativeAtt.task.taskId)).toBeDefined();

    // ---- 3. G2-25: Bridge-delegated /api/sessions/:id/turn preserves images/files (and attachment-only turns) & rejects external host attachments 422 ----
    const mediaWorker = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "media-worker",
      cwd: workDir,
      prompt: "init media worker",
    });
    await waitIdle(mediaWorker.taskId);

    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const textBase64 = Buffer.from("hello attachment content", "utf8").toString("base64");

    const withMediaRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(mediaWorker.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "inspect attachments",
          images: [{ mimeType: "image/png", base64Data: pngBase64, name: "dot.png" }],
          files: [{ name: "notes.txt", mimeType: "text/plain", base64Data: textBase64 }],
        }),
      },
    );
    expect(withMediaRes.status).toBe(200);
    await waitIdle(mediaWorker.taskId);
    const mediaTurn = receivedTurnInputs.find((t) => t.prompt === "inspect attachments");
    expect(mediaTurn).toBeDefined();
    expect(mediaTurn?.images?.length).toBe(1);
    expect(mediaTurn?.files?.length).toBe(1);

    // Attachment-only turn (empty prompt) MUST still execute a real turn (NOT tier_updated!)
    const attachOnlyRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(mediaWorker.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "",
          files: [{ name: "only.txt", mimeType: "text/plain", base64Data: textBase64 }],
        }),
      },
    );
    expect(attachOnlyRes.status).toBe(200);
    await waitIdle(mediaWorker.taskId);
    expect(daemon.bridge.resolveTask(mediaWorker.taskId)?.lastResult).toContain("files=1");

    // External attached_native Kettu session rejects attachments explicitly with HTTP 422 BEFORE any HTTP dispatch!
    const extAttachRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(liveNativeAtt.task.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "send file to external kettu",
          files: [{ name: "blocked.txt", mimeType: "text/plain", base64Data: textBase64 }],
        }),
      },
    );
    expect(extAttachRes.status).toBe(422);
    expect(extAttachRes.body.code).toBe("bridge_attachments_unsupported_on_external_host");
    expect(externalPosts).toHaveLength(0);
  });

  it("closes G2-06, G2-08, and G2-09: routes to session-owning bridge + fails over on 410, treats {available:false} transcript as non-evidence, and accepts exact 262,142 / 262,144-byte UTF-8 CJK JSON bodies", async () => {
    const root = createTempRoot("plexus-v017-g2-host-transport-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });

    let fakeNow = 1_720_000_000_000;
    let unavailTranscript: ReadExternalTranscriptResult = {
      available: false,
      entries: [],
      totalUserCount: 0,
      maxPos: 0,
    };
    const postedUrls: string[] = [];
    const postedRawBodies: string[] = [];
    let staleBridgeA1Returns410 = false;

    // Run a tiny loopback HTTP server so HostBridgeRegistry's real `/health` & `/resolve-sessions` probes keep multi-bridges alive!
    const exactSid = "12345678-1234-4123-8123-1234567890ab";
    const bridgeStubServer = http.createServer((req, res) => {
      const urlPath = req.url ?? "";
      if (urlPath.endsWith("/health")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (urlPath.endsWith("/resolve-sessions")) {
          const parsed = raw ? (JSON.parse(raw) as { sessionIds?: string[] }) : {};
          const reqIds = parsed.sessionIds ?? [];
          const ownsMulti = urlPath.startsWith("/a1/") || urlPath.startsWith("/a2/");
          const ownsExact = urlPath.startsWith("/exact/");
          const matched = reqIds.filter(
            (id) =>
              (ownsMulti && (id === "ks-multi" || id === "ks-unavail")) ||
              (ownsExact && id === exactSid),
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              sessions: matched.map((id) => ({
                hostKind: "kettu",
                sessionId: id,
                cwd: workDir,
                updatedAt: fakeNow,
                runtimeState: "idle",
                queueState: "empty",
              })),
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => bridgeStubServer.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (bridgeStubServer.address() as { port: number }).port;
    cleanups.push(
      () => new Promise<void>((resolve) => bridgeStubServer.close(() => resolve())),
    );

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const rawBody = typeof init?.body === "string" ? init.body : "";
      if (url.includes("/resolve-sessions")) {
        const parsed = rawBody ? (JSON.parse(rawBody) as { sessionIds?: string[] }) : {};
        const reqIds = parsed.sessionIds ?? [];
        const ownsMulti = url.includes("/a1/") || url.includes("/a2/");
        const ownsExact = url.includes("/exact/");
        const matched = reqIds.filter(
          (id) =>
            (ownsMulti && (id === "ks-multi" || id === "ks-unavail")) ||
            (ownsExact && id === exactSid),
        );
        return new Response(
          JSON.stringify({
            ok: true,
            sessions: matched.map((id) => ({
              hostKind: "kettu",
              sessionId: id,
              cwd: workDir,
              updatedAt: fakeNow,
              runtimeState: "idle",
              queueState: "empty",
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      postedUrls.push(url);
      postedRawBodies.push(rawBody);
      if (staleBridgeA1Returns410 && url.includes("/a1/")) {
        return new Response(JSON.stringify({ ok: false, error: "Session gone" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: {
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            hostSessionId === "ks-unavail"
              ? unavailTranscript
              : { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // ---- 1. G2-06: Two Kettu bridges — A owns ks-multi (cap 500), B has newest heartbeat (cap 100k, lacks ks-multi) ----
    await daemon.bridges.register({
      bridgeId: "br-kettu-A",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/a1/wakeup`,
      callbackToken: "tok-bridge-a-secret-0123456789",
      capabilities: { maxMessageChars: 500, maxBodyBytes: 262_144 },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-multi", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-unavail", cwd: workDir, updatedAt: fakeNow },
      ],
    });
    await daemon.bridges.register({
      bridgeId: "br-kettu-B-newer",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/b/wakeup`,
      callbackToken: "tok-bridge-b-secret-0123456789",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
      sessions: [{ hostKind: "kettu", sessionId: "ks-unrelated-b", cwd: workDir, updatedAt: fakeNow }],
    });

    const tMulti = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-multi", cwd: workDir })).task;
    // 460 chars + 43 marker = 503 > A's 500 cap -> MUST reject 400 against A (NOT B's 100k cap)!
    const capRes = await httpJson(conn.url, conn.token, `/api/bridge/tasks/${tMulti.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: "x".repeat(460) }),
    });
    expect(capRes.status).toBe(400);
    expect(capRes.body.code).toBe("prompt_exceeds_host_transport_limit");

    // 100 chars -> MUST route to A (/a1/wakeup), NEVER to newer heartbeat B (/b/wakeup)!
    await daemon.bridge.send(tMulti.taskId, { prompt: "x".repeat(100) });
    expect(postedUrls.at(-1)).toContain("/a1/wakeup");
    expect(postedUrls.some((u) => u.includes("/b/wakeup"))).toBe(false);
    await daemon.bridge.stop(tMulti.taskId, { cascade: true });

    // Multi-bridge 410 failover: register healthy second owner A2 (/a2/wakeup), make A1 (/a1/wakeup) return 410 -> fails over cleanly to A2!
    await daemon.bridges.register({
      bridgeId: "br-kettu-A2-healthy",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/a2/wakeup`,
      callbackToken: "tok-bridge-a2-secret-0123456789",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
      sessions: [{ hostKind: "kettu", sessionId: "ks-multi", cwd: workDir, updatedAt: fakeNow }],
    });
    // Force A1 to be tried first by refreshing its heartbeat and returning 410 from A1
    await daemon.bridges.heartbeat({
      bridgeId: "br-kettu-A",
      hostKind: "kettu",
      sessions: [{ hostKind: "kettu", sessionId: "ks-multi", cwd: workDir, updatedAt: fakeNow + 10 }],
    });
    staleBridgeA1Returns410 = true;
    await daemon.bridge.send(tMulti.taskId, { prompt: "failover-410-prompt" });
    expect(postedUrls.some((u) => u.includes("/a2/wakeup"))).toBe(true);
    expect(daemon.bridge.resolveTask(tMulti.taskId)?.status).toBe("running");
    staleBridgeA1Returns410 = false;

    // ---- 2. G2-09: Unavailable transcript ({ available: false, entries: [] }, NO readError) NEVER proves absence ----
    const tUnavail = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-unavail", cwd: workDir, timeoutMs: 0 })).task;
    await daemon.bridge.send(tUnavail.taskId, { prompt: "unavail-transcript-turn" });
    const unavailSentMsg = (JSON.parse(postedRawBodies.at(-1)!) as { message: string }).message;
    for (let i = 0; i < 5; i += 1) {
      fakeNow += 20_000;
      await daemon.bridge.runExternalDispatchVerificationOnce();
    }
    const dispUnavail = daemon.db
      .prepare(`SELECT state, idle_probe_count FROM plexus_bridge_external_dispatches WHERE task_id = ?`)
      .get(tUnavail.taskId) as { state: string; idle_probe_count: number };
    expect(dispUnavail.state).toBe("dispatched");
    expect(dispUnavail.idle_probe_count).toBe(0);
    expect(daemon.bridge.resolveTask(tUnavail.taskId)?.status).toBe("running");

    // Transcript becomes available -> settles cleanly!
    unavailTranscript = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: unavailSentMsg, complete: true },
        { pos: 2, kind: "agent", text: "RECOVERED_AFTER_UNAVAILABLE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    expect(daemon.bridge.resolveTask(tUnavail.taskId)?.lastResult).toBe("RECOVERED_AFTER_UNAVAILABLE");

    // ---- 3. G2-08: Exact UTF-8 CJK JSON body boundary (262,142 bytes & exact 262,144 bytes ACCEPTED; 262,145 REJECTED) ----
    await daemon.bridges.register({
      bridgeId: "br-kettu-exact",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/exact/wakeup`,
      callbackToken: "tok-bridge-exact-secret-012345",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
      sessions: [{ hostKind: "kettu", sessionId: exactSid, cwd: workDir, updatedAt: fakeNow }],
    });
    const tExact = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: exactSid, cwd: workDir })).task;

    // Compute exact outgoing JSON envelope overhead matching `buildExternalDispatchRequestBody` (16-hex dispatchId + 43-char marker)
    const sampleEmpty = JSON.stringify({
      wakeId: `bridge-dispatch:${"0".repeat(16)}`,
      eventSeq: 0,
      eventType: "bridge.dispatch",
      ownerHost: "kettu",
      sessionId: exactSid,
      message: `\n\n<!-- plexus-dispatch:${"0".repeat(16)} -->`,
      metadata: {
        dispatchId: "0".repeat(16),
        taskId: tExact.taskId,
        executionGen: tExact.executionGen ?? 1,
      },
    });
    const baseBytes = Buffer.byteLength(sampleEmpty, "utf8");
    const maxCjkChars = Math.floor((262_144 - baseBytes) / 3);
    const remBytes = 262_144 - baseBytes - maxCjkChars * 3;

    // Exact 262,144-byte UTF-8 body (CJK + exact remainder ASCII bytes) MUST PASS!
    const exact262144Prompt = "汉".repeat(maxCjkChars) + "a".repeat(remBytes);
    const exactPassRes = await httpJson(conn.url, conn.token, `/api/bridge/tasks/${tExact.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: exact262144Prompt }),
    });
    expect(exactPassRes.status, JSON.stringify(exactPassRes.body)).toBe(200);
    expect(Buffer.byteLength(postedRawBodies.at(-1)!, "utf8")).toBe(262_144);

    // Stop to advance generation & test escaped quotes + CJK at exact 262,144 vs 262,145 bytes!
    await daemon.bridge.stop(tExact.taskId, { cascade: true });
    const genAfterStop = daemon.bridge.resolveTask(tExact.taskId)!.executionGen ?? 2;
    const sampleEmpty2 = JSON.stringify({
      wakeId: `bridge-dispatch:${"0".repeat(16)}`,
      eventSeq: 0,
      eventType: "bridge.dispatch",
      ownerHost: "kettu",
      sessionId: exactSid,
      message: `\n\n<!-- plexus-dispatch:${"0".repeat(16)} -->`,
      metadata: {
        dispatchId: "0".repeat(16),
        taskId: tExact.taskId,
        executionGen: genAfterStop,
      },
    });
    const baseBytes2 = Buffer.byteLength(sampleEmpty2, "utf8");
    const mixedQuotes = 5_000; // 10,000 JSON bytes when escaped as `\"`
    const remForCjk = 262_144 - baseBytes2 - mixedQuotes * 2;
    const mixedCjk = Math.floor(remForCjk / 3);
    const mixedAscii = remForCjk - mixedCjk * 3;
    const exactMixedPrompt = '"'.repeat(mixedQuotes) + "汉".repeat(mixedCjk) + "a".repeat(mixedAscii);

    // 1 byte over (262,145 bytes) MUST REJECT 400!
    const over1ByteRes = await httpJson(conn.url, conn.token, `/api/bridge/tasks/${tExact.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: `${exactMixedPrompt}b` }),
    });
    expect(over1ByteRes.status).toBe(400);
    expect(over1ByteRes.body.code).toBe("prompt_exceeds_host_transport_limit");

    // Exact 262,144-byte mixed CJK + escaped quotes MUST PASS!
    const mixedPassRes = await httpJson(conn.url, conn.token, `/api/bridge/tasks/${tExact.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: exactMixedPrompt }),
    });
    expect(mixedPassRes.status, JSON.stringify(mixedPassRes.body)).toBe(200);
    expect(Buffer.byteLength(postedRawBodies.at(-1)!, "utf8")).toBe(262_144);
  });

  it("closes G2-R2-05, G2-R2-06, G2-R2-07 (external), and G2-R2-19: enforces live-only owner capacity with zero running-stuck state, retries replacement epoch on stale 410, fences external queue drain watermark against concurrent send, and accepts exact 262,144-byte idle now:true", async () => {
    const root = createTempRoot("plexus-v017-g2r2-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });

    let fakeNow = 1_730_000_000_000;
    const exactIdleSid = "11111111-2222-4333-8444-555555555555";
    let holdDrainResolveOnce = false;
    let drainResolveEntered!: () => void;
    const drainResolveEnteredP = new Promise<void>((r) => {
      drainResolveEntered = r;
    });
    let releaseDrainResolve!: () => void;
    const drainResolveGate = new Promise<void>((r) => {
      releaseDrainResolve = r;
    });

    let holdE1PostOnce = false;
    let e1PostEntered!: () => void;
    const e1PostEnteredP = new Promise<void>((r) => {
      e1PostEntered = r;
    });
    let releaseE1Post!: () => void;
    const e1PostGate = new Promise<void>((r) => {
      releaseE1Post = r;
    });

    const postedEvents: Array<{ url: string; body: string }> = [];
    let drainTranscript: ReadExternalTranscriptResult = { available: true, entries: [], totalUserCount: 0, maxPos: 0 };

    const stubServer = http.createServer((req, res) => {
      if (req.url?.endsWith("/health")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessions: [] }));
    });
    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (stubServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => stubServer.close(() => resolve())));

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const rawBody = typeof init?.body === "string" ? init.body : "";
      if (url.includes("/resolve-sessions")) {
        const parsed = rawBody ? (JSON.parse(rawBody) as { sessionIds?: string[] }) : {};
        const reqIds = parsed.sessionIds ?? [];
        if (holdDrainResolveOnce && reqIds.includes("ks-drain-race")) {
          holdDrainResolveOnce = false;
          drainResolveEntered();
          await drainResolveGate;
        }
        const matched = reqIds.filter((id) => {
          if (id === "ks-live-only") return url.includes("/small-a/");
          if (id === "ks-stale-410") return url.includes("/e1/") || url.includes("/e2/");
          if (id === "ks-drain-race") return url.includes("/drain/");
          if (id === exactIdleSid) return url.includes("/exact-idle/");
          return false;
        });
        return new Response(
          JSON.stringify({
            ok: true,
            sessions: matched.map((id) => ({
              hostKind: "kettu",
              sessionId: id,
              cwd: workDir,
              updatedAt: fakeNow,
              runtimeState: "idle",
              queueState: "empty",
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      postedEvents.push({ url, body: rawBody });
      if (url.includes("/e1/wakeup") && holdE1PostOnce) {
        holdE1PostOnce = false;
        e1PostEntered();
        await e1PostGate;
        return new Response(JSON.stringify({ ok: false, error: "Stale E1 410" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: {
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            hostSessionId === "ks-drain-race"
              ? drainTranscript
              : { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // ---- 1. G2-R2-05: Live-only owner A (cap 500, NOT in catalog) vs newer B (cap 100k, NOT in catalog) ----
    await daemon.bridges.register({
      bridgeId: "br-small-a",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/small-a/wakeup`,
      callbackToken: "tok-small-a-012345678901",
      capabilities: { maxMessageChars: 500, maxBodyBytes: 262_144 },
      sessions: [],
    });
    await daemon.bridges.register({
      bridgeId: "br-big-b",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/big-b/wakeup`,
      callbackToken: "tok-big-b-012345678901",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
      sessions: [],
    });

    const tLiveOnly = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-live-only", cwd: workDir })).task;
    const capFail = await httpJson(conn.url, conn.token, `/api/bridge/tasks/${tLiveOnly.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: "x".repeat(460) }),
    });
    expect(capFail.status).toBe(400);
    expect(capFail.body.code).toBe("prompt_exceeds_host_transport_limit");
    // Task & session MUST remain strictly `idle` with ZERO turn_started / ZERO user_message / ZERO dispatch row!
    expect(daemon.bridge.resolveTask(tLiveOnly.taskId)?.status).toBe("idle");
    expect(daemon.sessions.get(tLiveOnly.sessionId)?.status).toBe("idle");
    expect(daemon.transcripts.list(tLiveOnly.sessionId)).toHaveLength(0);
    expect(
      daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_external_dispatches WHERE task_id = ?`).get(tLiveOnly.taskId),
    ).toEqual({ c: 0 });

    // ---- 2. G2-R2-06: Stale 410 from Bridge A (epoch E1) after replacement A (epoch E2) registered -> retries E2! ----
    await daemon.bridges.register({
      bridgeId: "br-replaceable",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/e1/wakeup`,
      callbackToken: "tok-rep-e1-012345678901",
      sessions: [{ hostKind: "kettu", sessionId: "ks-stale-410", cwd: workDir, updatedAt: fakeNow }],
    });
    const tStale410 = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-stale-410", cwd: workDir })).task;
    holdE1PostOnce = true;
    const send410P = daemon.bridge.send(tStale410.taskId, { prompt: "survive-stale-410" });
    await e1PostEnteredP;

    // Register replacement generation (same bridgeId, epoch E2) while E1 POST is still in flight!
    await daemon.bridges.register({
      bridgeId: "br-replaceable",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/e2/wakeup`,
      callbackToken: "tok-rep-e2-012345678901",
      epoch: 2,
      sessions: [{ hostKind: "kettu", sessionId: "ks-stale-410", cwd: workDir, updatedAt: fakeNow + 100 }],
    });
    releaseE1Post();
    await send410P;
    expect(postedEvents.some((e) => e.url.includes("/e2/wakeup"))).toBe(true);
    expect(daemon.bridge.resolveTask(tStale410.taskId)?.status).toBe("running");

    // ---- 3. G2-R2-07 (external): Queue drain B holding watermark while send(C) arrives -> strictly B then C! ----
    await daemon.bridges.register({
      bridgeId: "br-drain",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/drain/wakeup`,
      callbackToken: "tok-drain-012345678901",
      sessions: [{ hostKind: "kettu", sessionId: "ks-drain-race", cwd: workDir, updatedAt: fakeNow }],
    });
    const tDrain = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-drain-race", cwd: workDir })).task;
    await daemon.bridge.send(tDrain.taskId, { prompt: "EXT_A" });
    const extAMsg = (JSON.parse(postedEvents.at(-1)!.body) as { message: string }).message;
    await daemon.bridge.send(tDrain.taskId, { prompt: "EXT_B" });

    // Settle EXT_A -> post-commit drain starts EXT_B and pauses inside EXT_B's watermark capture!
    holdDrainResolveOnce = true;
    drainTranscript = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: extAMsg, complete: true },
        { pos: 2, kind: "agent", text: "REPLY_A", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await drainResolveEnteredP;

    // Concurrent send(EXT_C) while EXT_B is preparing -> MUST enqueue behind B (delivery="queued", ZERO concurrent POST!)
    const sendCRes = await daemon.bridge.send(tDrain.taskId, { prompt: "EXT_C" });
    expect(sendCRes.delivery).toBe("queued");

    releaseDrainResolve();
    await new Promise((r) => setTimeout(r, 40));
    const drainPosts = postedEvents
      .filter((e) => e.url.includes("/drain/wakeup"))
      .map((e) => (JSON.parse(e.body) as { message: string }).message);
    // Only EXT_A and EXT_B have been dispatched; EXT_C stays cleanly queued!
    expect(drainPosts).toHaveLength(2);
    expect(drainPosts[0]).toContain("EXT_A");
    expect(drainPosts[1]).toContain("EXT_B");
    expect(
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_external_dispatches WHERE task_id = ? AND state IN ('pending_send','dispatched')`)
        .get(tDrain.taskId),
    ).toEqual({ c: 1 });

    // ---- 4. G2-R2-19: Exact 262,144-byte idle external send with `now: true` MUST SUCCEED! ----
    await daemon.bridges.register({
      bridgeId: "br-exact-idle",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${stubPort}/exact-idle/wakeup`,
      callbackToken: "tok-exact-idle-01234567",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
      sessions: [{ hostKind: "kettu", sessionId: exactIdleSid, cwd: workDir, updatedAt: fakeNow }],
    });
    const tExactIdle = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: exactIdleSid, cwd: workDir })).task;
    const sampleIdleBody = JSON.stringify({
      wakeId: `bridge-dispatch:${"0".repeat(16)}`,
      eventSeq: 0,
      eventType: "bridge.dispatch",
      ownerHost: "kettu",
      sessionId: exactIdleSid,
      message: `\n\n<!-- plexus-dispatch:${"0".repeat(16)} -->`,
      metadata: {
        dispatchId: "0".repeat(16),
        taskId: tExactIdle.taskId,
        executionGen: tExactIdle.executionGen ?? 1,
      },
    });
    const idleBaseBytes = Buffer.byteLength(sampleIdleBody, "utf8");
    const idleCjk = Math.floor((262_144 - idleBaseBytes) / 3);
    const idleAscii = 262_144 - idleBaseBytes - idleCjk * 3;
    const exactIdlePrompt = "汉".repeat(idleCjk) + "a".repeat(idleAscii);

    const idleNowRes = await httpJson(conn.url, conn.token, `/api/bridge/tasks/${tExactIdle.taskId}/send`, {
      method: "POST",
      body: JSON.stringify({ prompt: exactIdlePrompt, now: true }),
    });
    expect(idleNowRes.status, JSON.stringify(idleNowRes.body)).toBe(200);
    expect(Buffer.byteLength(postedEvents.at(-1)!.body, "utf8")).toBe(262_144);
  });

  it("closes G2-R2-07 (local), G2-R2-08, G2-R2-09, G2-R2-10, G2-R2-11, G2-R2-13, G2-R2-14, G2-R2-17, and G2-R2-18", async () => {
    const root = createTempRoot("plexus-v017-g2r2-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });

    // Local spawn race (G2-R2-07)
    let holdInitSpawn = false;
    let initSpawnEntered!: () => void;
    const initSpawnEnteredP = new Promise<void>((r) => {
      initSpawnEntered = r;
    });
    let releaseInitSpawn!: () => void;
    const initSpawnGate = new Promise<void>((r) => {
      releaseInitSpawn = r;
    });
    const spawnOrderPrompts: string[] = [];

    // Policy-change retirement stop race (G2-R2-08)
    let holdPolicyTerm = false;
    let policyTermEntered!: () => void;
    const policyTermEnteredP = new Promise<void>((r) => {
      policyTermEntered = r;
    });
    let releasePolicyTerm!: () => void;
    const policyTermGate = new Promise<void>((r) => {
      releasePolicyTerm = r;
    });

    // Phase-2 stop vs newer send(P) (G2-R2-09)
    let holdChildCancelSid = "";
    let childCancelEntered!: () => void;
    const childCancelEnteredP = new Promise<void>((r) => {
      childCancelEntered = r;
    });
    let releaseChildCancel!: () => void;
    const childCancelGate = new Promise<void>((r) => {
      releaseChildCancel = r;
    });
    const cancelCallsBySid: string[] = [];

    // Stale resume vs detach (G2-R2-10)
    let holdDetResume = false;
    let detResumeEntered!: () => void;
    const detResumeEnteredP = new Promise<void>((r) => {
      detResumeEntered = r;
    });
    let releaseDetResume!: () => void;
    const detResumeGate = new Promise<void>((r) => {
      releaseDetResume = r;
    });

    // Stale switch_agent vs detach (G2-R2-11)
    let holdSwTermSid = "";
    let swTermEntered!: () => void;
    const swTermEnteredP = new Promise<void>((r) => {
      swTermEntered = r;
    });
    let releaseSwTerm!: () => void;
    const swTermGate = new Promise<void>((r) => {
      releaseSwTerm = r;
    });

    // Parent availability toggle (G2-R2-13) + Sessions-tab shutdown admission (G2-R2-18)
    let mockAvail = true;
    let holdSessionsTabAvail = false;
    let sessionsTabAvailEntered!: () => void;
    const sessionsTabAvailEnteredP = new Promise<void>((r) => {
      sessionsTabAvailEntered = r;
    });
    let releaseSessionsTabAvail!: () => void;
    const sessionsTabAvailGate = new Promise<void>((r) => {
      releaseSessionsTabAvail = r;
    });

    // Multimodal wake + fresh-runtime retry (G2-R2-17)
    let failFirstTurnForWake = false;
    let transientCrashOnceForFreshRetry = false;
    const receivedTurns: SendTurnInput[] = [];

    const mock = makeMockAdapter({
      harnessId: "codex",
      delayMs: 10,
      onIsAvailable: async () => {
        if (holdSessionsTabAvail) {
          holdSessionsTabAvail = false;
          sessionsTabAvailEntered();
          await sessionsTabAvailGate;
        }
        return mockAvail;
      },
      onSpawn: async () => {
        if (holdInitSpawn) {
          holdInitSpawn = false;
          initSpawnEntered();
          await initSpawnGate;
        }
      },
      onResume: async () => {
        if (holdDetResume) {
          holdDetResume = false;
          detResumeEntered();
          await detResumeGate;
        }
      },
      onCancel: async (sid) => {
        cancelCallsBySid.push(sid);
        if (sid === holdChildCancelSid) {
          holdChildCancelSid = "";
          childCancelEntered();
          await childCancelGate;
        }
      },
      onTerminate: async (sid) => {
        if (holdPolicyTerm) {
          holdPolicyTerm = false;
          policyTermEntered();
          await policyTermGate;
        }
        if (sid === holdSwTermSid) {
          holdSwTermSid = "";
          swTermEntered();
          await swTermGate;
        }
      },
      onTurn: async (input) => {
        receivedTurns.push(input);
        if (input.prompt === "INIT_A" || input.prompt === "FOLLOWUP_B") {
          spawnOrderPrompts.push(input.prompt);
        }
        if (failFirstTurnForWake && input.prompt === "FAIL_A_BEFORE_WAKE") {
          failFirstTurnForWake = false;
          await new Promise((r) => setTimeout(r, 40));
          return { status: "failed", text: "", error: "permanent_boom_before_wake" };
        }
        if (transientCrashOnceForFreshRetry && input.prompt.includes("FRESH_MULTIMODAL")) {
          transientCrashOnceForFreshRetry = false;
          // Drop live handle so recovery spawns a fresh replacement runtime!
          mock.handles.delete(input.sessionId);
          return { status: "failed", text: "", error: "ECONNRESET transient socket drop", errorClass: "transient" };
        }
        return {
          status: "completed",
          text: `done:${input.prompt}:files=${input.files?.length ?? 0}:imgs=${input.images?.length ?? 0}`,
        };
      },
    });
    const mockClaude = makeMockAdapter({ harnessId: "claude", delayMs: 10 });

    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      bridgeServiceOptions: { transientRetryBaseMs: 5 },
    });
    daemon.registerAdapter(mock.adapter, "codex");
    daemon.registerAdapter(mockClaude.adapter, "claude");
    const kanban = new KanbanService(daemon);
    const groups = new GroupService(daemon, kanban);
    const conn = await daemon.start();
    cleanups.push(async () => {
      await groups.dispose();
      await daemon.stop();
    });

    const waitStatus = async (tid: string, statuses: string[]) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = daemon.bridge.resolveTask(tid);
        if (cur && statuses.includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(tid);
    };

    // ---- 1. G2-R2-07 (local): send(B) while initial spawnSession(A) is unresolved -> strictly A then B, 1 spawn! ----
    const spawnsBeforeLocal = mock.spawnInputs.length;
    holdInitSpawn = true;
    const spawnAP = daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "eager-spawn-race",
      cwd: workDir,
      prompt: "INIT_A",
    });
    await initSpawnEnteredP;
    const eagerTask = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "eager-spawn-race")!;
    const sendBRes = await daemon.bridge.send(eagerTask.taskId, { caller: "user", prompt: "FOLLOWUP_B" });
    expect(sendBRes.delivery).toBe("queued");
    releaseInitSpawn();
    await spawnAP;
    await waitStatus(eagerTask.taskId, ["idle"]);
    expect(spawnOrderPrompts).toEqual(["INIT_A", "FOLLOWUP_B"]);
    expect(mock.spawnInputs.length - spawnsBeforeLocal).toBe(1);

    // ---- 2. G2-R2-08: Policy-changing send() held in retirement while stop() bumps G2 -> G3 MUST fail 409! ----
    const tPol = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "pol-stop-race",
      cwd: workDir,
      permissionPolicy: "auto-edit",
      prompt: "init pol",
    });
    await waitStatus(tPol.taskId, ["idle"]);
    holdPolicyTerm = true;
    const polSendP = daemon.bridge.send(tPol.taskId, {
      caller: "user",
      permissionPolicy: "ask",
      prompt: "MUST_NOT_RUN_AFTER_STOP",
    });
    await policyTermEnteredP;
    await daemon.bridge.stop(tPol.taskId, { cascade: true });
    releasePolicyTerm();
    await expect(polSendP).rejects.toMatchObject({ status: 409 });
    expect(daemon.bridge.resolveTask(tPol.taskId)?.status).toBe("cancelled");

    // ---- 3. G2-R2-09: stop(P, cascade) held on child C cancel while new send(P) acquires replacement runtime -> P's replacement NOT cancelled! ----
    const pStop = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "p-phase2",
      cwd: workDir,
      prompt: "init P",
    });
    await waitStatus(pStop.taskId, ["idle"]);
    const cStop = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${pStop.taskId}`,
      name: "c-phase2",
      cwd: workDir,
      prompt: "init C",
    });
    await waitStatus(cStop.taskId, ["idle"]);

    holdChildCancelSid = cStop.sessionId;
    const stopCascadeP = daemon.bridge.stop(pStop.taskId, { cascade: true });
    await childCancelEnteredP;

    // While C's cancel is pending, user explicitly resumes P on a replacement runtime!
    // Force a fresh runtime pin for P (distinct runtimeInstanceId from Phase 1)
    daemon.unpinSessionAdapter(pStop.sessionId);
    const cancelsBeforePResume = cancelCallsBySid.filter((s) => s === pStop.sessionId).length;
    await daemon.bridge.send(pStop.taskId, { caller: "user", prompt: "NEW_GEN_AFTER_PHASE1" });
    await waitStatus(pStop.taskId, ["idle"]);

    // Release C's cancel -> Phase 2 reaches P, sees replacement instance != Phase-1 instance, SKIPS cancelSession(P)!
    releaseChildCancel();
    await stopCascadeP;
    expect(cancelCallsBySid.filter((s) => s === pStop.sessionId).length).toBe(cancelsBeforePResume);

    // ---- 4. G2-R2-10: CLI attached_native held in resumeSession while detach() deletes mirror + Group binds -> ZERO mirror recreation! ----
    const attDet = await daemon.bridge.attach({
      harnessId: "codex",
      nativeSessionId: "codex-det-race-1",
      name: "det-resume-race",
      cwd: workDir,
    });
    holdDetResume = true;
    const detSendP = daemon.bridge.send(attDet.task.taskId, { prompt: "stale resume" });
    await detResumeEnteredP;
    await daemon.bridge.detach(attDet.task.taskId, {});
    // While unfenced resumeSession is still paused in-flight, native writer lease stays quarantined (G2-R15-02).
    expect(() =>
      groups.createGroup({
        name: "Group Claims Blocked While Unfenced Resume Live",
        cwd: workDir,
        members: [{ harnessId: "codex", nativeSessionId: "codex-det-race-1", alias: "blocked" }],
      }),
    ).toThrow(/in-flight/i);
    releaseDetResume();
    await expect(detSendP).rejects.toMatchObject({ status: 409 });
    expect(daemon.sessions.get(attDet.task.sessionId)).toBeUndefined();
    const grpDet = groups.createGroup({
      name: "Group Claims After Detach",
      cwd: workDir,
      members: [{ harnessId: "codex", nativeSessionId: "codex-det-race-1", alias: "claimed" }],
    });
    expect(grpDet.members).toHaveLength(1);
    expect(daemon.sessions.get(attDet.task.sessionId)).toBeUndefined();

    // ---- 5. G2-R2-11: attached_plexus switch_agent held in retirement while detach() restores standalone session -> ZERO standalone mutation! ----
    const ordSwSid = "sess_ord_sw_detach";
    daemon.sessions.upsert(
      {
        sessionId: ordSwSid,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        nativeSessionId: "nat_standalone_preserved",
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${ordSwSid}` },
    );
    const attPlx = await daemon.bridge.attach({ sessionId: ordSwSid, name: "plx-sw", cwd: workDir });
    await daemon.bridge.send(attPlx.task.taskId, { prompt: "warm plx runtime" });
    await waitStatus(attPlx.task.taskId, ["idle"]);

    holdSwTermSid = ordSwSid;
    const swDetP = daemon.bridge.switchAgent(attPlx.task.taskId, {
      harnessId: "claude",
      caller: "user",
    });
    await swTermEnteredP;
    await daemon.bridge.detach(attPlx.task.taskId, {});
    releaseSwTerm();
    await expect(swDetP).rejects.toMatchObject({ status: 409 });
    const restoredOrd = daemon.sessions.getWithMetadata(ordSwSid)!;
    expect(restoredOrd.mode).toBe("session");
    expect(restoredOrd.session.harnessId).toBe("codex");
    expect(restoredOrd.session.nativeSessionId).toBe("nat_standalone_preserved");

    // ---- 6. G2-R2-13 (A & B): Filtered waiter on C1 does NOT suppress C2 question, AND failed admission preserves cursor until retry! ----
    const pNested = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "parent-r213",
      cwd: workDir,
      prompt: "init nested parent",
    });
    await waitStatus(pNested.taskId, ["idle"]);
    const c1 = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${pNested.taskId}`,
      name: "child-c1",
      cwd: workDir,
      prompt: "init c1",
    });
    const c2 = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${pNested.taskId}`,
      name: "child-c2",
      cwd: workDir,
      prompt: "init c2",
    });
    await waitStatus(c1.taskId, ["idle"]);
    await waitStatus(c2.taskId, ["idle"]);
    // Consume initial child completions on P
    await waitStatus(pNested.taskId, ["idle"]);
    await daemon.bridge.inbox({ caller: `task:${pNested.taskId}` });

    // (A) Start filtered waiter covering ONLY c1; c2 raises question -> P MUST still receive c2's question!
    const waitOnlyC1 = daemon.bridge.wait({
      caller: `task:${pNested.taskId}`,
      taskIds: [c1.taskId],
      timeoutMs: 250,
    });
    const pTurnsBeforeC2 = receivedTurns.filter((t) => t.sessionId === pNested.sessionId).length;
    daemon.bridge.ask({ caller: `task:${c2.taskId}`, question: "UNCOVERED_C2_QUESTION" });
    const waitC2Deadline = Date.now() + 2_000;
    while (
      Date.now() < waitC2Deadline &&
      receivedTurns.filter((t) => t.sessionId === pNested.sessionId).length === pTurnsBeforeC2
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await waitOnlyC1;
    await waitStatus(pNested.taskId, ["idle"]);
    expect(
      receivedTurns.filter((t) => t.sessionId === pNested.sessionId).at(-1)?.prompt,
    ).toContain("UNCOVERED_C2_QUESTION");

    // (B) Temporarily make adapter unavailable when c1 raises question -> internal cursor MUST NOT advance,
    // and once adapter recovers, drainPendingInternalParentDeliveries delivers it cleanly!
    mockAvail = false;
    const pTurnsBeforeUnavail = receivedTurns.filter((t) => t.sessionId === pNested.sessionId).length;
    daemon.bridge.ask({ caller: `task:${c1.taskId}`, question: "RETRY_AFTER_ADAPTER_UP" });
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedTurns.filter((t) => t.sessionId === pNested.sessionId).length).toBe(pTurnsBeforeUnavail);

    mockAvail = true;
    const drained = await daemon.bridge.drainPendingInternalParentDeliveries(pNested.taskId);
    expect(drained).toBeGreaterThanOrEqual(1);
    await waitStatus(pNested.taskId, ["idle"]);
    expect(
      receivedTurns.filter((t) => t.sessionId === pNested.sessionId).at(-1)?.prompt,
    ).toContain("RETRY_AFTER_ADAPTER_UP");

    // ---- 7. G2-R2-14: Nested external lead (Kettu -> ask P -> ask C) raises approval with ownerHost="kettu" & strictly 1 external wakeup! ----
    const kettuP = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "kettu:lead-kettu-r214",
      ownerHost: "kettu",
      ownerSessionId: "lead-kettu-r214",
      name: "kettu-ask-p",
      cwd: workDir,
      permissionPolicy: "ask",
      prompt: "init kettu ask P",
    });
    await waitStatus(kettuP.taskId, ["idle"]);
    const kettuC = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${kettuP.taskId}`,
      name: "kettu-ask-c",
      cwd: workDir,
      permissionPolicy: "ask",
      prompt: "init kettu ask C",
    });
    await waitStatus(kettuC.taskId, ["idle"]);
    // Wait until kettuP settles the proactive turn-2 wakeup triggered by kettuC's init completion
    // before snapshotting outbox rows for kettuC's approval request.
    const kettuPReadyDeadline = Date.now() + 2_000;
    while (Date.now() < kettuPReadyDeadline) {
      const curP = daemon.bridge.resolveTask(kettuP.taskId);
      if (curP && curP.status === "idle" && curP.turnsCompleted >= 2) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const outbox14Before = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'lead-kettu-r214'`)
        .get() as { c: number }
    ).c;
    const ac14 = new AbortController();
    const perm14P = daemon.bridge.routePermissionRequest(
      kettuC.taskId,
      {
        sessionId: kettuC.sessionId,
        title: "External Kettu nested approval",
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      ac14.signal,
    );
    await new Promise((r) => setTimeout(r, 40));
    const int14 = daemon.interactions.list({ scope: `bridge:${kettuC.taskId}`, statuses: ["pending"] })[0]!;
    expect(int14.ownerHost).toBe("kettu");
    expect(int14.parentSessionId).toBe("lead-kettu-r214");
    expect(int14.responderId).toBe("kettu:lead-kettu-r214");
    const outbox14Added = daemon.db
      .prepare(`SELECT dedupe_key FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'lead-kettu-r214' ORDER BY id DESC LIMIT 1`)
      .get() as { dedupe_key?: string } | undefined;
    const outbox14After = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'lead-kettu-r214'`)
        .get() as { c: number }
    ).c;
    expect(outbox14After - outbox14Before).toBe(1);
    expect(outbox14Added?.dedupe_key).toBe(`wake:interaction:${int14.interactionId}`);
    ac14.abort();
    await perm14P;

    // ---- 8. G2-R2-17: Attachment-only wake recovery AND fresh-runtime multimodal transient retry! ----
    const textB64 = Buffer.from("multimodal payload content", "utf8").toString("base64");
    failFirstTurnForWake = true;
    const wakeMediaTask = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "wake-media",
      cwd: workDir,
      prompt: "FAIL_A_BEFORE_WAKE",
    });
    // Queue attachment-only turn B while A is running & about to fail!
    const qAttachRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(wakeMediaTask.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "",
          files: [{ name: "queued-only.txt", mimeType: "text/plain", base64Data: textB64 }],
        }),
      },
    );
    expect(qAttachRes.status).toBe(200);
    await waitStatus(wakeMediaTask.taskId, ["failed"]);

    // Wake without explicit prompt -> MUST preserve attachment-only queued turn B (NOT generic resume text!)
    const wakeRes = await daemon.bridge.wake(wakeMediaTask.taskId, { caller: "user" });
    expect(wakeRes.woke).toBe(true);
    await waitStatus(wakeMediaTask.taskId, ["idle"]);
    const wokenTurn = receivedTurns.filter((t) => t.sessionId === wakeMediaTask.sessionId).at(-1)!;
    expect(wokenTurn.files?.length).toBe(1);
    expect(wokenTurn.prompt).not.toContain("Resume your assigned task");

    // Fresh-runtime multimodal retry: attempt 0 fails transiently & drops handle -> attempt 1 spawns fresh runtime & resends files!
    transientCrashOnceForFreshRetry = true;
    const freshRetryRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(wakeMediaTask.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "FRESH_MULTIMODAL_RETRY",
          files: [{ name: "retry-file.txt", mimeType: "text/plain", base64Data: textB64 }],
        }),
      },
    );
    expect(freshRetryRes.status).toBe(200);
    await waitStatus(wakeMediaTask.taskId, ["idle"]);
    const freshAttempts = receivedTurns.filter(
      (t) => t.sessionId === wakeMediaTask.sessionId && t.prompt.includes("FRESH_MULTIMODAL_RETRY"),
    );
    expect(freshAttempts).toHaveLength(2);
    expect(freshAttempts[1]!.files?.length).toBe(1);

    // ---- 9. G2-R2-18: Sessions-tab /api/sessions/:id/turn delegated to idle Bridge task blocks shutdown?ifIdle=1 during isAvailable()! ----
    // Stop all other tasks so only the incoming Sessions-tab turn is in flight
    holdSessionsTabAvail = true;
    const sessTurnP = httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(wakeMediaTask.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({ prompt: "BLOCK_SHUTDOWN_DURING_AVAIL" }),
      },
    );
    await sessionsTabAvailEnteredP;
    const shutCheck = await httpJson(conn.url, conn.token, "/api/shutdown?ifIdle=1", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(shutCheck.status).toBe(409);
    releaseSessionsTabAvail();
    const sessTurnDone = await sessTurnP;
    expect(sessTurnDone.status).toBe(200);
    await waitStatus(wakeMediaTask.taskId, ["idle"]);
  }, 15_000);

  it("closes G2-R3-05, G2-R3-06, G2-R3-07, G2-R3-08, G2-R3-09, G2-R3-12 (local), G2-R3-15, G2-R3-16, G2-R3-17, and G2-R3-N01", async () => {
    const root = createTempRoot("plexus-v017-g2r3-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });

    let availDown = false;
    let holdAvailOnce = false;
    let availEntered!: () => void;
    let availEnteredP = new Promise<void>((r) => {
      availEntered = r;
    });
    let releaseAvail!: () => void;
    let availGate = new Promise<void>((r) => {
      releaseAvail = r;
    });

    let holdCancelSid: string | undefined;
    let cancelEntered!: () => void;
    const cancelEnteredP = new Promise<void>((r) => {
      cancelEntered = r;
    });
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((r) => {
      releaseCancel = r;
    });

    let holdSpawnForPrompt: string | undefined;
    let spawnHoldEntered!: () => void;
    let spawnHoldEnteredP = new Promise<void>((r) => {
      spawnHoldEntered = r;
    });
    let releaseSpawnHold!: () => void;
    let spawnHoldGate = new Promise<void>((r) => {
      releaseSpawnHold = r;
    });
    const resetSpawnHold = () => {
      spawnHoldEnteredP = new Promise<void>((r) => {
        spawnHoldEntered = r;
      });
      spawnHoldGate = new Promise<void>((r) => {
        releaseSpawnHold = r;
      });
    };

    let holdHookBindSid: string | undefined;
    let hookBindEntered!: () => void;
    let hookBindEnteredP = new Promise<void>((r) => {
      hookBindEntered = r;
    });
    let releaseHookBind!: () => void;
    let hookBindGate = new Promise<void>((r) => {
      releaseHookBind = r;
    });
    const resetHookBind = () => {
      hookBindEnteredP = new Promise<void>((r) => {
        hookBindEntered = r;
      });
      hookBindGate = new Promise<void>((r) => {
        releaseHookBind = r;
      });
    };

    let failHandoffForkSpawnOnce = false;
    let failResumeNotFoundSid: string | undefined;
    let progressThenTransientOnceSid: string | undefined;
    let failWakeAThenKeepQueueSid: string | undefined;

    const receivedTurns: Array<{
      sessionId: string;
      prompt: string;
      files?: Array<{ name: string }>;
      instanceId?: string;
    }> = [];
    const cancelSids: string[] = [];
    const terminateSids: string[] = [];
    const liveSessions = new Map<string, SessionRecord>();
    let seq = 0;

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { transientRetryBaseMs: 5 },
    });
    const hooksCodex = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex"));

    const makeR3Adapter = (harnessId: string, useHooks = false): HarnessAdapter => ({
      capabilities: async () => ({
        harnessId,
        displayName: harnessId,
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: [harnessId],
      }),
      staticDescriptor: () => ({
        harnessId,
        displayName: harnessId,
        enabled: true,
        ownedModelPrefixes: [harnessId],
        ownsModel: (t) => t.harnessId === harnessId || t.providerId === harnessId,
      }),
      runtime: {
        harnessId,
        tier: "L1",
        isAvailable: async () => {
          if (holdAvailOnce && harnessId === "codex") {
            holdAvailOnce = false;
            availEntered();
            await availGate;
          }
          return !availDown;
        },
        ownsModel: (t) => t.harnessId === harnessId || t.providerId === harnessId,
        spawnSession: async (input) => {
          if (harnessId === "claude" && failHandoffForkSpawnOnce) {
            failHandoffForkSpawnOnce = false;
            throw new Error("handoff_fork_spawn_boom");
          }
          if (holdSpawnForPrompt === harnessId) {
            holdSpawnForPrompt = undefined;
            spawnHoldEntered();
            await spawnHoldGate;
          }
          const instId = `inst_${harnessId}_${++seq}`;
          const natId = `nat_${harnessId}_${seq}`;
          if (holdHookBindSid === input.sessionId) {
            holdHookBindSid = undefined;
            hookBindEntered();
            await hookBindGate;
            if (useHooks) {
              const accepted = hooksCodex.onRuntimeInstanceBound?.(input.sessionId, instId);
              if (accepted === false) {
                throw Object.assign(new Error("runtime_instance_rejected"), {
                  code: "runtime_instance_rejected",
                });
              }
              hooksCodex.onNativeSessionIdBound?.(input.sessionId, `nat_stale_${seq}`, instId);
            }
          } else if (useHooks) {
            const accepted = hooksCodex.onRuntimeInstanceBound?.(input.sessionId, instId);
            if (accepted === false) {
              throw Object.assign(new Error("runtime_instance_rejected"), {
                code: "runtime_instance_rejected",
              });
            }
            hooksCodex.onNativeSessionIdBound?.(input.sessionId, natId, instId);
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: natId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveSessions.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          if (failResumeNotFoundSid === input.sessionId) {
            throw new Error(`Session not found: ${input.nativeSessionId}`);
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId, providerId: harnessId, modelId: "default" },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveSessions.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input, onEvent) => {
          receivedTurns.push({
            sessionId: input.sessionId,
            prompt: input.prompt,
            files: input.files?.map((f) => ({ name: f.name })),
            instanceId: daemon.getSessionRuntimeInstanceId(input.sessionId),
          });
          if (failWakeAThenKeepQueueSid === input.sessionId && input.prompt.includes("FAIL_A_KEEP_Q")) {
            failWakeAThenKeepQueueSid = undefined;
            await new Promise((r) => setTimeout(r, 35));
            return { status: "failed", text: "", error: "boom A" };
          }
          if (progressThenTransientOnceSid === input.sessionId) {
            progressThenTransientOnceSid = undefined;
            onEvent?.({ kind: "tool_start", data: { toolCallId: "tc1", toolName: "read_file" } });
            onEvent?.({ kind: "token", data: { text: "partial progress before crash" } });
            liveSessions.delete(input.sessionId);
            daemon.unpinSessionAdapter(input.sessionId);
            return { status: "failed", text: "", error: "502 Bad Gateway transient", errorClass: "transient" };
          }
          await new Promise((r) => setTimeout(r, 10));
          return { status: "completed", text: `ok:${input.prompt.slice(0, 60)}` };
        },
        cancelSession: async (sid) => {
          cancelSids.push(sid);
          if (holdCancelSid === sid) {
            holdCancelSid = undefined;
            cancelEntered();
            await cancelGate;
          }
          const rec = liveSessions.get(sid);
          if (rec) liveSessions.set(sid, { ...rec, status: "cancelled" });
        },
        terminateSession: async (sid) => {
          terminateSids.push(sid);
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    });

    daemon.registerAdapter(makeR3Adapter("codex", true), "codex");
    daemon.registerAdapter(makeR3Adapter("claude", false), "claude");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const waitStatus = async (tid: string, statuses: string[]) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = daemon.bridge.resolveTask(tid);
        if (cur && statuses.includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(tid);
    };

    // ---- Group 4a (G2-R3-05): Stale answered/cancelled question MUST NOT restart cancelled task or run twice! ----
    const qTask = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-question-task",
      cwd: workDir,
      prompt: "init qTask",
    });
    await waitStatus(qTask.taskId, ["idle"]);
    const qCancelled = daemon.bridge.ask({
      caller: `task:${qTask.taskId}`,
      question: "Question before stop",
    });
    await daemon.bridge.stop(qTask.taskId, { cascade: true });
    const turnsBeforeCancelledReply = receivedTurns.filter((t) => t.sessionId === qTask.sessionId).length;
    await expect(
      daemon.bridge.reply(qCancelled.qid, "stale answer after stop", "user"),
    ).rejects.toMatchObject({ status: 409, code: "already_resolved" });
    expect(daemon.bridge.resolveTask(qTask.taskId)?.status).toBe("cancelled");
    expect(receivedTurns.filter((t) => t.sessionId === qTask.sessionId).length).toBe(turnsBeforeCancelledReply);

    // Live question answered once -> second replay MUST return 409 and NEVER dispatch a duplicate turn!
    await daemon.bridge.send(qTask.taskId, { caller: "user", prompt: "resume qTask" });
    await waitStatus(qTask.taskId, ["idle"]);
    const qLive = daemon.bridge.ask({ caller: `task:${qTask.taskId}`, question: "Live question" });
    const firstReply = await daemon.bridge.reply(qLive.qid, "answer once", "user");
    expect(firstReply.ok).toBe(true);
    await waitStatus(qTask.taskId, ["idle"]);
    const turnsAfterFirstReply = receivedTurns.filter((t) => t.sessionId === qTask.sessionId).length;
    await expect(
      daemon.bridge.reply(qLive.qid, "duplicate answer", "user"),
    ).rejects.toMatchObject({ status: 409, code: "already_resolved" });
    expect(receivedTurns.filter((t) => t.sessionId === qTask.sessionId).length).toBe(turnsAfterFirstReply);

    // ---- Group 4b (G2-R3-06): Pending lane send B waiting behind held send A MUST reject 409 after stop()! ----
    const laneTask = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-lane-task",
      cwd: workDir,
      prompt: "init lane",
    });
    await waitStatus(laneTask.taskId, ["idle"]);
    holdAvailOnce = true;
    const sendLaneA = daemon.bridge.send(laneTask.taskId, { caller: "user", prompt: "LANE_A_PRE_STOP" });
    await availEnteredP;
    const sendLaneB = daemon.bridge.send(laneTask.taskId, { caller: "user", prompt: "LANE_B_PRE_STOP" });
    await daemon.bridge.stop(laneTask.taskId, { cascade: true });
    releaseAvail();
    await expect(sendLaneA).rejects.toMatchObject({ status: 409, code: "bridge_task_generation_changed" });
    await expect(sendLaneB).rejects.toMatchObject({ status: 409, code: "bridge_task_generation_changed" });
    expect(daemon.bridge.resolveTask(laneTask.taskId)?.status).toBe("cancelled");
    expect(receivedTurns.some((t) => t.prompt.includes("LANE_B_PRE_STOP"))).toBe(false);
    // Explicit send AFTER stop STILL resumes cleanly!
    const sendLaneC = await daemon.bridge.send(laneTask.taskId, { caller: "user", prompt: "LANE_C_POST_STOP" });
    expect(sendLaneC.delivery).toBe("resumed");
    await waitStatus(laneTask.taskId, ["idle"]);
    expect(receivedTurns.some((t) => t.prompt.includes("LANE_C_POST_STOP"))).toBe(true);

    // ---- Group 4c (G2-R3-07 & G2-R3-N01): Delayed cascade stop MUST NOT kill new turn reusing SAME runtime instance! ----
    const sameP = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-same-inst-p",
      cwd: workDir,
      prompt: "init sameP",
    });
    await waitStatus(sameP.taskId, ["idle"]);
    const sameC = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${sameP.taskId}`,
      name: "r3-same-inst-c",
      cwd: workDir,
      prompt: "init sameC",
    });
    await waitStatus(sameC.taskId, ["idle"]);
    const origPInst = daemon.getSessionRuntimeInstanceId(sameP.sessionId)!;
    expect(origPInst).toBeTruthy();

    holdCancelSid = sameC.sessionId;
    const cascadeSameP = daemon.bridge.stop(sameP.taskId, { cascade: true });
    await cancelEnteredP;
    // DO NOT unpin P! Explicitly resume P reusing the EXACT SAME live runtime instance!
    const pCancelsBefore = cancelSids.filter((s) => s === sameP.sessionId).length;
    await daemon.bridge.send(sameP.taskId, { caller: "user", prompt: "SAME_INSTANCE_NEW_TURN" });
    await waitStatus(sameP.taskId, ["idle"]);
    const sameInstTurn = receivedTurns.filter((t) => t.prompt.includes("SAME_INSTANCE_NEW_TURN")).at(-1)!;
    expect(sameInstTurn.instanceId).toBe(origPInst);
    // Release C's cancel -> Phase 2 reaches P, sees gen > stoppedGen, SKIPS cancelling P!
    releaseCancel();
    await cascadeSameP;
    expect(cancelSids.filter((s) => s === sameP.sessionId).length).toBe(pCancelsBefore);

    // ---- Group 5a (G2-R3-08 detach): Stale Bridge acquisition hooks firing AFTER detach MUST NOT mutate restored Standalone! ----
    const standDetSid = "sess_r3_stand_det";
    daemon.sessions.upsert(
      {
        sessionId: standDetSid,
        nativeSessionId: "nat_standalone_orig",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${standDetSid}`, metadata: { effectivePermissionPolicy: "auto-edit" } },
    );
    const attDet = await daemon.bridge.attach({ sessionId: standDetSid, caller: "user" });
    failResumeNotFoundSid = standDetSid;
    resetHookBind();
    holdHookBindSid = standDetSid;
    const staleSendP = daemon.bridge.send(attDet.task.taskId, { caller: "user", prompt: "stale-after-detach" });
    await hookBindEnteredP;
    await daemon.bridge.detach(attDet.task.taskId, { caller: "user" });
    releaseHookBind();
    await expect(staleSendP).rejects.toMatchObject({ code: "runtime_instance_rejected" });
    failResumeNotFoundSid = undefined;
    expect(daemon.sessions.getWithMetadata(standDetSid)?.mode).toBe("session");
    expect(daemon.sessions.get(standDetSid)?.nativeSessionId).toBe("nat_standalone_orig");

    // ---- Group 5b (G2-R3-08 replacement): Delayed G1 spawn finishing AFTER G2 acquires same session MUST NOT terminate G2! ----
    resetSpawnHold();
    holdSpawnForPrompt = "codex";
    const g1SpawnP = daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-g1-g2-race",
      cwd: workDir,
      prompt: "G1_DELAYED_SPAWN",
    });
    await spawnHoldEnteredP;
    const g1TaskRow = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r3-g1-g2-race")!;
    await daemon.bridge.stop(g1TaskRow.taskId, { cascade: true });
    // G2 explicitly starts & acquires fresh instance on the EXACT SAME sessionId while G1 is STILL held!
    await daemon.bridge.send(g1TaskRow.taskId, { caller: "user", prompt: "G2_ACTIVE_REPLACEMENT" });
    await waitStatus(g1TaskRow.taskId, ["idle"]);
    const g2InstId = daemon.getSessionRuntimeInstanceId(g1TaskRow.sessionId)!;
    const g2NatId = daemon.sessions.get(g1TaskRow.sessionId)?.nativeSessionId;
    const termsBeforeG1Release = terminateSids.filter((s) => s === g1TaskRow.sessionId).length;
    releaseSpawnHold();
    await expect(g1SpawnP).rejects.toThrow(/runtime_instance_rejected/);
    expect(terminateSids.filter((s) => s === g1TaskRow.sessionId).length).toBe(termsBeforeG1Release);
    expect(daemon.getSessionRuntimeInstanceId(g1TaskRow.sessionId)).toBe(g2InstId);
    expect(daemon.sessions.get(g1TaskRow.sessionId)?.nativeSessionId).toBe(g2NatId);
    // R4-T04b: verify adapter's ACTUAL live handle matches G2 and runs another turn cleanly!
    expect((await daemon.getAdapter("codex")!.runtime.getSessionStatus(g1TaskRow.sessionId))?.nativeSessionId).toBe(g2NatId);
    await daemon.bridge.send(g1TaskRow.taskId, { caller: "user", prompt: "G2_STILL_USABLE_AFTER_G1" });
    await waitStatus(g1TaskRow.taskId, ["idle"]);
    expect(receivedTurns.some((t) => t.sessionId === g1TaskRow.sessionId && t.prompt.includes("G2_STILL_USABLE_AFTER_G1"))).toBe(true);

    // ---- Group 5c (G2-R3-09): Handoff-mode cross-harness fork holds preparingTasks & commits failed on spawn error! ----
    resetSpawnHold();
    holdSpawnForPrompt = "claude";
    const handoffForkP = daemon.bridge.fork(g1TaskRow.taskId, {
      caller: "user",
      name: "r3-handoff-fork",
      harnessId: "claude",
      prompt: "FORK_INIT_A",
    });
    await spawnHoldEnteredP;
    const forkTaskRow = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r3-handoff-fork")!;
    const concurrentForkSend = await daemon.bridge.send(forkTaskRow.taskId, {
      caller: "user",
      prompt: "FORK_FOLLOWUP_B",
    });
    expect(concurrentForkSend.delivery).toBe("queued");
    releaseSpawnHold();
    await handoffForkP;
    await waitStatus(forkTaskRow.taskId, ["idle"]);
    const forkPrompts = receivedTurns
      .filter((t) => t.sessionId === forkTaskRow.sessionId)
      .map((t) => t.prompt);
    expect(forkPrompts.length).toBe(2);
    expect(forkPrompts[0]).toContain("FORK_INIT_A");
    expect(forkPrompts[1]).toContain("FORK_FOLLOWUP_B");

    failHandoffForkSpawnOnce = true;
    await expect(
      daemon.bridge.fork(g1TaskRow.taskId, {
        caller: "user",
        name: "r3-handoff-fork-fail",
        harnessId: "claude",
        prompt: "FORK_FAIL_SPAWN",
      }),
    ).rejects.toThrow("handoff_fork_spawn_boom");
    const failedFork = daemon.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r3-handoff-fork-fail")!;
    expect(failedFork.status).toBe("failed");

    // ---- Group 7 local (G2-R3-12): Failed wake() while adapter unavailable retains attachment-only queued turn B intact! ----
    const textB64 = Buffer.from("durable-attachment-payload", "utf8").toString("base64");
    const durTask = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-durable-wake",
      cwd: workDir,
      prompt: "warm durable",
    });
    await waitStatus(durTask.taskId, ["idle"]);
    failWakeAThenKeepQueueSid = durTask.sessionId;
    await daemon.bridge.send(durTask.taskId, { caller: "user", prompt: "FAIL_A_KEEP_Q" });
    const qRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(durTask.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "",
          files: [{ name: "durable-keep.txt", mimeType: "text/plain", base64Data: textB64 }],
        }),
      },
    );
    expect(qRes.status).toBe(200);
    await waitStatus(durTask.taskId, ["failed"]);

    // Adapter unavailable during first wake() -> rejects 400 AND keeps queued_json intact!
    availDown = true;
    await expect(daemon.bridge.wake(durTask.taskId, { caller: "user" })).rejects.toMatchObject({ status: 400 });
    const rawQueueAfterFail = (
      daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(durTask.taskId) as {
        queued_json: string;
      }
    ).queued_json;
    expect(JSON.parse(rawQueueAfterFail)).toHaveLength(1);

    // Adapter recovers -> second wake() delivers exact attachment-only turn B!
    availDown = false;
    await daemon.bridge.wake(durTask.taskId, { caller: "user" });
    await waitStatus(durTask.taskId, ["idle"]);
    const deliveredWakeB = receivedTurns.filter((t) => t.sessionId === durTask.sessionId).at(-1)!;
    expect(deliveredWakeB.files?.map((f) => f.name)).toEqual(["durable-keep.txt"]);

    // ---- Group 9a (G2-R3-15): Out-of-order E2 admission MUST NOT skip earlier failed E1! ----
    const pContig = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-contig-parent",
      cwd: workDir,
      prompt: "init contig P",
    });
    await waitStatus(pContig.taskId, ["idle"]);
    const cContig = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${pContig.taskId}`,
      name: "r3-contig-child",
      cwd: workDir,
      prompt: "init contig C",
    });
    await waitStatus(cContig.taskId, ["idle"]);
    await waitStatus(pContig.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 40));

    // Adapter goes down -> child emits E1 -> delivery to P fails (E1 stays undelivered)
    availDown = true;
    const e1Ask = daemon.bridge.ask({ caller: `task:${cContig.taskId}`, question: "CONTIG_EVENT_E1" });
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedTurns.some((t) => t.sessionId === pContig.sessionId && t.prompt.includes("CONTIG_EVENT_E1"))).toBe(false);

    // Adapter recovers -> child emits E2 BEFORE retry fires -> E2 succeeds first, E1 MUST NOT be skipped!
    availDown = false;
    const e2Ask = daemon.bridge.ask({ caller: `task:${cContig.taskId}`, question: "CONTIG_EVENT_E2" });
    await new Promise((r) => setTimeout(r, 80));
    await daemon.bridge.drainPendingInternalParentDeliveries(pContig.taskId);
    await waitStatus(pContig.taskId, ["idle"]);
    const pContigPrompts = receivedTurns
      .filter((t) => t.sessionId === pContig.sessionId)
      .map((t) => t.prompt);
    expect(pContigPrompts.filter((p) => p.includes("CONTIG_EVENT_E1"))).toHaveLength(1);
    expect(pContigPrompts.filter((p) => p.includes("CONTIG_EVENT_E2"))).toHaveLength(1);
    expect(e1Ask.qid).not.toBe(e2Ask.qid);

    // ---- Group 9b (G2-R3-16): Attached plain Standalone Plexus session (NO `sess_bt_` prefix) as `full-auto` approver receives strictly ONE approval delivery! ----
    const plainParentSid = "sess_plain_approver_parent";
    daemon.sessions.upsert(
      {
        sessionId: plainParentSid,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${plainParentSid}`, metadata: { effectivePermissionPolicy: "full-auto" } },
    );
    const attPlainP = (await daemon.bridge.attach({ sessionId: plainParentSid, caller: "user" })).task;
    expect(attPlainP.permissionPolicy).toBe("full-auto");
    const childOfPlainP = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${attPlainP.taskId}`,
      name: "r3-child-of-plain",
      cwd: workDir,
      permissionPolicy: "ask",
      prompt: "init child of plain",
    });
    await waitStatus(childOfPlainP.taskId, ["idle"]);
    await waitStatus(attPlainP.taskId, ["idle"]);
    const wakeOutboxBeforePlain = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE topic = 'interaction.wake_parent' AND owner_session_id = ?`)
        .get(plainParentSid) as { c: number }
    ).c;
    const plainApprovalPromptsBefore = receivedTurns.filter(
      (t) => t.sessionId === plainParentSid && t.prompt.includes("<bridge-approval-request"),
    ).length;
    const acPlain = new AbortController();
    const permPlainP = daemon.bridge.routePermissionRequest(
      childOfPlainP.taskId,
      {
        sessionId: childOfPlainP.sessionId,
        title: "Plain attached parent approval check",
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      acPlain.signal,
    );
    await new Promise((r) => setTimeout(r, 120));
    await waitStatus(attPlainP.taskId, ["idle"]);
    const wakeOutboxAfterPlain = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE topic = 'interaction.wake_parent' AND owner_session_id = ?`)
        .get(plainParentSid) as { c: number }
    ).c;
    const plainApprovalPromptsAfter = receivedTurns.filter(
      (t) => t.sessionId === plainParentSid && t.prompt.includes("<bridge-approval-request"),
    ).length;
    expect(wakeOutboxAfterPlain - wakeOutboxBeforePlain).toBe(0);
    expect(plainApprovalPromptsAfter - plainApprovalPromptsBefore).toBe(1);
    acPlain.abort();
    await permPlainP;

    // ---- Group 10 (G2-R3-17 & G2-R3-N01): G1 emits progress + fails transiently -> native resume unavailable -> fresh G2 receives H + media, consumes handoff CAS, and next turn NEVER repeats H! ----
    const handoffTask = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r3-handoff-retry",
      cwd: workDir,
      prompt: "CRITICAL_HISTORY_BEFORE_SWITCH",
    });
    await waitStatus(handoffTask.taskId, ["idle"]);
    await daemon.bridge.switchAgent(handoffTask.taskId, {
      caller: "user",
      harnessId: "claude",
      summarize: true,
    });
    expect(daemon.sessions.getWithMetadata(handoffTask.sessionId)?.metadata.pendingHandoffContext).toContain(
      "CRITICAL_HISTORY_BEFORE_SWITCH",
    );

    failResumeNotFoundSid = handoffTask.sessionId;
    progressThenTransientOnceSid = handoffTask.sessionId;
    const handoffTurnRes = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(handoffTask.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "MULTIMODAL_HANDOFF_REBUILT_FRESH",
          files: [{ name: "handoff-doc.txt", mimeType: "text/plain", base64Data: textB64 }],
        }),
      },
    );
    expect(handoffTurnRes.status).toBe(200);
    await waitStatus(handoffTask.taskId, ["idle"]);
    failResumeNotFoundSid = undefined;

    const handoffAttempts = receivedTurns.filter(
      (t) =>
        t.sessionId === handoffTask.sessionId &&
        t.prompt.includes("MULTIMODAL_HANDOFF_REBUILT_FRESH"),
    );
    expect(handoffAttempts).toHaveLength(2);
    // Attempt 1 (G2 fresh replacement runtime) MUST have distinct instanceId, full files, AND handoff H!
    expect(handoffAttempts[1]!.instanceId).not.toBe(handoffAttempts[0]!.instanceId);
    expect(handoffAttempts[1]!.files?.map((f) => f.name)).toEqual(["handoff-doc.txt"]);
    expect(handoffAttempts[1]!.prompt).toContain("CRITICAL_HISTORY_BEFORE_SWITCH");
    // Handoff CAS MUST have consumed pendingHandoffContext cleanly on G2 completion!
    expect(daemon.sessions.getWithMetadata(handoffTask.sessionId)?.metadata.pendingHandoffContext).toBeUndefined();

    // Subsequent ordinary turn on G2 MUST NOT repeat handoff H!
    await daemon.bridge.send(handoffTask.taskId, { caller: "user", prompt: "ORDINARY_TURN_AFTER_CAS" });
    await waitStatus(handoffTask.taskId, ["idle"]);
    const afterCasTurn = receivedTurns.filter((t) => t.sessionId === handoffTask.sessionId).at(-1)!;
    expect(afterCasTurn.prompt).toContain("ORDINARY_TURN_AFTER_CAS");
    expect(afterCasTurn.prompt).not.toContain("CRITICAL_HISTORY_BEFORE_SWITCH");
  }, 15_000);

  it("closes G2-R3-10, G2-R3-11, G2-R3-12 (external), G2-R3-13, and G2-R3-18: atomic external preemption, durable queued drain failure, same-epoch stale 410 reprobe, and inverse stale-catalog vs larger live-owner capacity", async () => {
    const root = createTempRoot("plexus-v017-g2r3-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    const posts: Array<{ url: string; sessionId: string; message: string }> = [];

    let resolveMode: "normal" | "missing" | "small_owner" | "large_owner_B" = "normal";
    let stale410OnceOnA = false;
    let onFirstPostToA: (() => void) | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (resolveMode === "missing") {
          return new Response(JSON.stringify({ ok: true, sessions: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (resolveMode === "small_owner") {
          if (url.includes(":49952")) {
            return new Response(
              JSON.stringify({
                ok: true,
                sessions: ids.map((sid) => ({
                  hostKind: "kettu",
                  sessionId: sid,
                  cwd: workDir,
                  updatedAt: fakeNow,
                  runtimeState: "busy",
                })),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true, sessions: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (resolveMode === "large_owner_B") {
          if (url.includes(":49951")) {
            return new Response(
              JSON.stringify({
                ok: true,
                sessions: ids.map((sid) => ({
                  hostKind: "kettu",
                  sessionId: sid,
                  cwd: workDir,
                  updatedAt: fakeNow,
                  runtimeState: "idle",
                  queueState: "empty",
                })),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true, sessions: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        // Normal mode: Bridge A (:49951) owns all sessions; Bridge B (:49952) returns empty
        if (url.includes(":49951")) {
          return new Response(
            JSON.stringify({
              ok: true,
              sessions: ids.map((sid) => ({
                hostKind: "kettu",
                sessionId: sid,
                cwd: workDir,
                updatedAt: fakeNow,
                runtimeState: "idle",
                queueState: "empty",
              })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, sessions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes(":49951") && stale410OnceOnA) {
        stale410OnceOnA = false;
        onFirstPostToA?.();
        return new Response(JSON.stringify({ ok: false, code: "session_not_found" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      posts.push({
        url,
        sessionId: String(body.sessionId ?? body.hostSessionId ?? ""),
        message: String(body.message ?? ""),
      });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Register Bridge A (large 100k) and Bridge B (small 500)
    daemon.bridges.register({
      bridgeId: "br-kettu-large-A",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49951/wakeup",
      callbackToken: "tok-large-A-secret-0123456789",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-preempt", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-stale-same-epoch", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-drain-fail", cwd: workDir, updatedAt: fakeNow },
      ],
    });
    daemon.bridges.register({
      bridgeId: "br-kettu-small-B",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49952/wakeup",
      callbackToken: "tok-small-B-secret-0123456789",
      capabilities: { maxMessageChars: 500, maxBodyBytes: 4_096, resolveSessions: true },
      sessions: [
        // Stale catalog entry claiming small Bridge B owns `ks-inverse-cap` while live owner is large Bridge A!
        { hostKind: "kettu", sessionId: "ks-inverse-cap", cwd: workDir, updatedAt: fakeNow },
      ],
    });

    // ---- Group 8 (G2-R3-18): Stale smaller-capacity catalog owner MUST NOT reject payload fitting live larger owner! ----
    const tInv = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-inverse-cap", cwd: workDir })).task;
    resolveMode = "large_owner_B";
    const invPrompt = "L".repeat(600);
    const invRes = await daemon.bridge.send(tInv.taskId, { prompt: invPrompt });
    expect(invRes.delivery).toBe("resumed");
    expect(posts.some((p) => p.url.includes(":49951") && p.sessionId === "ks-inverse-cap")).toBe(true);
    resolveMode = "normal";

    // ---- Group 6a (G2-R3-10): Failed external preemption (`missing` OR lower live capacity) leaves old dispatch A intact! ----
    const tPre = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-preempt", cwd: workDir })).task;
    await daemon.bridge.send(tPre.taskId, { prompt: "active-dispatch-A" });
    const dispABefore = daemon.bridge.externalDispatches.getActiveDispatchForTask(tPre.taskId)!;
    const genBeforePreempt = daemon.bridge.resolveTask(tPre.taskId)!.executionGen;
    expect(dispABefore.state).toBe("dispatched");

    resolveMode = "missing";
    await expect(
      daemon.bridge.send(tPre.taskId, { prompt: "preempt-missing", now: true }),
    ).rejects.toMatchObject({ status: 404 });
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tPre.taskId)?.dispatch_id).toBe(dispABefore.dispatch_id);
    expect(daemon.bridge.resolveTask(tPre.taskId)!.executionGen).toBe(genBeforePreempt);

    resolveMode = "small_owner";
    await expect(
      daemon.bridge.send(tPre.taskId, { prompt: "P".repeat(600), now: true }),
    ).rejects.toMatchObject({ status: 400 });
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tPre.taskId)?.dispatch_id).toBe(dispABefore.dispatch_id);
    expect(daemon.bridge.resolveTask(tPre.taskId)!.executionGen).toBe(genBeforePreempt);
    resolveMode = "normal";

    // ---- Group 6c (G2-R3-13): Same-epoch stale 410 after newer mutationSeq confirmation reprobes A & succeeds! ----
    const tStale = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-stale-same-epoch", cwd: workDir })).task;
    stale410OnceOnA = true;
    onFirstPostToA = () => {
      // Advance Bridge A's mutationSeq within the SAME epoch while POST is in flight!
      const brA = daemon.bridges.getActiveBridgeById("br-kettu-large-A")!;
      daemon.bridges.upsertBridgeSession("br-kettu-large-A", daemon.bridges.snapshotBridge(brA), {
        hostKind: "kettu",
        sessionId: "ks-stale-same-epoch",
        cwd: workDir,
        updatedAt: fakeNow + 100,
      });
    };
    const staleRes = await daemon.bridge.send(tStale.taskId, { prompt: "survive-same-epoch-stale-410" });
    expect(staleRes.delivery).toBe("resumed");
    const staleDisp = daemon.bridge.externalDispatches.getActiveDispatchForTask(tStale.taskId)!;
    expect(staleDisp.state).toBe("dispatched");
    expect(posts.some((p) => p.url.includes(":49951") && p.sessionId === "ks-stale-same-epoch")).toBe(true);

    // ---- Group 7 external (G2-R3-12): Post-commit queued drain hitting permanent 404 commits durable `failed` event (ZERO silent loss!) ----
    const tDrain = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-drain-fail", cwd: workDir })).task;
    await daemon.bridge.send(tDrain.taskId, { prompt: "drain-turn-1" });
    const turn1Msg = posts.filter((p) => p.sessionId === "ks-drain-fail").at(-1)!.message;
    const qDrainRes = await daemon.bridge.send(tDrain.taskId, { prompt: "queued-turn-2-hits-missing" });
    expect(qDrainRes.delivery).toBe("queued");

    transcriptBySid["ks-drain-fail"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: turn1Msg, complete: true },
        { pos: 2, kind: "agent", text: "TURN1_SETTLED_REPLY", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    // Turn 1 settles cleanly -> post-commit drain attempts Turn 2 while session goes missing!
    resolveMode = "missing";
    await daemon.bridge.runExternalDispatchVerificationOnce();
    const deadlineFail = Date.now() + 2_000;
    while (Date.now() < deadlineFail && daemon.bridge.resolveTask(tDrain.taskId)?.status !== "failed") {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.bridge.resolveTask(tDrain.taskId)?.status).toBe("failed");
    const failEv = daemon.db
      .prepare(`SELECT kind, body FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed' ORDER BY seq DESC LIMIT 1`)
      .get(tDrain.taskId) as { kind: string; body?: string } | undefined;
    expect(failEv?.kind).toBe("failed");
    expect(failEv?.body).toMatch(/not found/i);
  }, 15_000);

  it("closes G2-R4-04, G2-R4-05, G2-R4-11, G2-R4-12, G2-R4-13, and G2-R4-14 (R4-T03, R4-T04a, R4-T08, R4-T09): durable reply restart recovery, stale G1 auth fencing on same instance, concurrent wake idempotency, follow-up queue durability, and generic interaction single delivery", async () => {
    // ---- R4-T03: Non-blocking reply fails admission -> daemon restarts on SAME SQLite DB -> delivered strictly ONCE & replay is 409 ----
    const rootRestart = createTempRoot("plexus-v017-r4t03-");
    const workRestart = join(rootRestart, "workspace");
    mkdirSync(workRestart, { recursive: true });
    const sharedPaths = resolvePlexusPaths({ plexusHome: join(rootRestart, ".plexus") });
    let r3Avail = true;
    const r3Turns: Array<{ sessionId: string; prompt: string }> = [];

    const makeR3DurAdapter = (): HarnessAdapter => ({
      capabilities: async () => ({
        harnessId: "codex",
        displayName: "codex",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["codex"],
      }),
      staticDescriptor: () => ({
        harnessId: "codex",
        displayName: "codex",
        enabled: true,
        ownedModelPrefixes: ["codex"],
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
      }),
      runtime: {
        harnessId: "codex",
        tier: "L1",
        isAvailable: async () => r3Avail,
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
        spawnSession: async (input) => ({
          sessionId: input.sessionId,
          nativeSessionId: `nat_r4t03_${input.sessionId}`,
          harnessId: "codex",
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
        resumeSession: async (input) => ({
          sessionId: input.sessionId,
          nativeSessionId: input.nativeSessionId,
          harnessId: "codex",
          runtimeTier: "L1",
          modelTarget: input.modelTarget ?? { harnessId: "codex", providerId: "codex", modelId: "default" },
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
        sendTurn: async (input) => {
          r3Turns.push({ sessionId: input.sessionId, prompt: input.prompt });
          return { status: "completed", text: `ack:${input.prompt.slice(0, 40)}` };
        },
        cancelSession: async () => {},
        terminateSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    });

    const d1 = new PlexusDaemon({ paths: sharedPaths, port: 0, enableLock: false });
    d1.registerAdapter(makeR3DurAdapter(), "codex");
    await d1.start();
    const waitOn = async (d: PlexusDaemon, tid: string, statuses: string[]) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = d.bridge.resolveTask(tid);
        if (cur && statuses.includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(tid);
    };

    const tDur = await d1.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t03-task",
      cwd: workRestart,
      prompt: "init durable reply",
    });
    await waitOn(d1, tDur.taskId, ["idle"]);
    const qDur = d1.bridge.ask({ caller: `task:${tDur.taskId}`, question: "Need durable answer" });
    r3Avail = false;
    await expect(d1.bridge.reply(qDur.qid, "DURABLE_ANS", "user")).rejects.toMatchObject({ status: 400 });
    expect(d1.interactions.get(qDur.qid)?.status).toBe("answered");
    await d1.stop();

    // Restart daemon on the EXACT SAME SQLite DB with adapter restored
    r3Avail = true;
    const d2 = new PlexusDaemon({ paths: sharedPaths, port: 0, enableLock: false });
    d2.registerAdapter(makeR3DurAdapter(), "codex");
    await d2.start();
    cleanups.push(() => d2.stop());
    const durDeadline = Date.now() + 3_000;
    while (
      Date.now() < durDeadline &&
      !r3Turns.some((t) => t.sessionId === tDur.sessionId && t.prompt.includes("DURABLE_ANS"))
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitOn(d2, tDur.taskId, ["idle"]);
    expect(
      r3Turns.filter((t) => t.sessionId === tDur.sessionId && t.prompt.includes("DURABLE_ANS")),
    ).toHaveLength(1);
    await expect(d2.bridge.reply(qDur.qid, "DUP_ANS", "user")).rejects.toMatchObject({
      status: 409,
      code: "already_resolved",
    });

    // ---- Shared local daemon for R4-T04a, R4-T08, and R4-T09 ----
    const root = createTempRoot("plexus-v017-g2r4-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const turns: Array<{ sessionId: string; prompt: string; files?: Array<{ name: string }>; instanceId?: string }> = [];
    const live = new Map<string, SessionRecord>();
    let instSeq = 0;

    let holdCancelSid: string | undefined;
    let cancelEntered!: () => void;
    let cancelGate = new Promise<void>(() => {});
    let releaseCancel!: () => void;
    const resetCancelHold = () => {
      cancelGate = new Promise<void>((r) => {
        releaseCancel = r;
      });
    };
    let holdTurnPrompt: string | undefined;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>(() => {});
    let turnGate = new Promise<void>(() => {});
    let releaseTurn!: () => void;
    const resetTurnHold = () => {
      turnEnteredP = new Promise<void>((r) => {
        turnEntered = r;
      });
      turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
    };
    let holdSecondAvailSid: string | undefined;
    let availCallCount = 0;
    let secondAvailEntered!: () => void;
    let secondAvailEnteredP = new Promise<void>(() => {});
    let secondAvailGate = new Promise<void>(() => {});
    let releaseSecondAvail!: () => void;
    const resetSecondAvail = () => {
      availCallCount = 0;
      secondAvailEnteredP = new Promise<void>((r) => {
        secondAvailEntered = r;
      });
      secondAvailGate = new Promise<void>((r) => {
        releaseSecondAvail = r;
      });
    };
    let holdAvailNextForSid: string | undefined;
    let nextAvailEntered!: () => void;
    let nextAvailEnteredP = new Promise<void>(() => {});
    let nextAvailGate = new Promise<void>(() => {});
    let releaseNextAvail!: () => void;
    const resetNextAvail = () => {
      nextAvailEnteredP = new Promise<void>((r) => {
        nextAvailEntered = r;
      });
      nextAvailGate = new Promise<void>((r) => {
        releaseNextAvail = r;
      });
    };
    let holdG2Prompt: string | undefined;
    let g2Entered!: () => void;
    let g2EnteredP = new Promise<void>(() => {});
    let g2Gate = new Promise<void>(() => {});
    let releaseG2!: () => void;
    const resetG2Hold = () => {
      g2EnteredP = new Promise<void>((r) => {
        g2Entered = r;
      });
      g2Gate = new Promise<void>((r) => {
        releaseG2 = r;
      });
    };
    let returnAuthOnHoldPrompt = false;
    let hideAdapterAfterFirstTurn = false;

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { transientRetryBaseMs: 5 },
    });
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex"));
    const adapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "codex",
        displayName: "codex",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["codex"],
      }),
      staticDescriptor: () => ({
        harnessId: "codex",
        displayName: "codex",
        enabled: true,
        ownedModelPrefixes: ["codex"],
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
      }),
      runtime: {
        harnessId: "codex",
        tier: "L1",
        isAvailable: async () => {
          if (holdAvailNextForSid) {
            holdAvailNextForSid = undefined;
            nextAvailEntered();
            await nextAvailGate;
          }
          if (holdSecondAvailSid) {
            availCallCount += 1;
            if (availCallCount === 2) {
              holdSecondAvailSid = undefined;
              secondAvailEntered();
              await secondAvailGate;
            }
          }
          return true;
        },
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
        spawnSession: async (input) => {
          const instId = `r4_inst_${++instSeq}`;
          const accepted = hooks.onRuntimeInstanceBound?.(input.sessionId, instId);
          if (accepted === false) {
            throw Object.assign(new Error("runtime_instance_rejected"), { code: "runtime_instance_rejected" });
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `r4_nat_${instSeq}`,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId: "codex", providerId: "codex", modelId: "default" },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          turns.push({
            sessionId: input.sessionId,
            prompt: input.prompt,
            files: input.files?.map((f) => ({ name: f.name })),
            instanceId: daemon.getSessionRuntimeInstanceId(input.sessionId),
          });
          if (holdG2Prompt && input.prompt.includes(holdG2Prompt)) {
            holdG2Prompt = undefined;
            g2Entered();
            await g2Gate;
          }
          if (holdTurnPrompt && input.prompt.includes(holdTurnPrompt)) {
            const wasAuth = returnAuthOnHoldPrompt;
            holdTurnPrompt = undefined;
            returnAuthOnHoldPrompt = false;
            turnEntered();
            await turnGate;
            if (wasAuth) {
              return { status: "failed", text: "", error: "401 Unauthorized G1", errorClass: "auth" };
            }
          }
          if (input.prompt.includes("FAIL_FOR_CONC_WAKE")) {
            return { status: "failed", text: "", error: "boom" };
          }
          if (hideAdapterAfterFirstTurn && input.prompt.includes("FIRST_BEFORE_MISSING_ADP")) {
            hideAdapterAfterFirstTurn = false;
            const origGet = daemon.getAdapterForSession.bind(daemon);
            daemon.getAdapterForSession = (sid: string, hid?: string) =>
              sid === input.sessionId ? undefined : origGet(sid, hid);
            setTimeout(() => {
              daemon.getAdapterForSession = origGet;
            }, 80);
          }
          await new Promise((r) => setTimeout(r, 8));
          return { status: "completed", text: `ok:${input.prompt.slice(0, 50)}` };
        },
        cancelSession: async (sid) => {
          if (holdCancelSid === sid) {
            holdCancelSid = undefined;
            cancelEntered();
            await cancelGate;
          }
        },
        terminateSession: async (sid) => {
          live.delete(sid);
        },
        getSessionStatus: async (sid) => live.get(sid),
      },
    };
    daemon.registerAdapter(adapter, "codex");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // ---- R4-T04a: Delayed aborted G1 auth error MUST NOT tear down/taint active G2 on SAME runtime instance ----
    const pSame = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t04a-p",
      cwd: workDir,
      prompt: "init pSame",
    });
    await waitOn(daemon, pSame.taskId, ["idle"]);
    const cSame = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${pSame.taskId}`,
      name: "r4t04a-c",
      cwd: workDir,
      prompt: "init cSame",
    });
    await waitOn(daemon, cSame.taskId, ["idle"]);
    await waitOn(daemon, pSame.taskId, ["idle"]);
    const instI = daemon.getSessionRuntimeInstanceId(pSame.sessionId)!;

    resetTurnHold();
    holdTurnPrompt = "G1_HELD_AUTH_PROMPT";
    returnAuthOnHoldPrompt = true;
    await daemon.bridge.send(pSame.taskId, { caller: "user", prompt: "G1_HELD_AUTH_PROMPT" });
    await turnEnteredP;

    resetCancelHold();
    const cancelEnteredP = new Promise<void>((r) => {
      cancelEntered = r;
    });
    holdCancelSid = cSame.sessionId;
    const stopPP = daemon.bridge.stop(pSame.taskId, { cascade: true });
    await cancelEnteredP;

    // Resume G2 on SAME instance I and HOLD G2 active across G1's delayed auth settlement (G2-R5-N01)!
    resetG2Hold();
    holdG2Prompt = "G2_SAME_INST_ACTIVE";
    await daemon.bridge.send(pSame.taskId, { caller: "user", prompt: "G2_SAME_INST_ACTIVE" });
    await g2EnteredP;
    expect(daemon.bridge.resolveTask(pSame.taskId)?.status).toBe("running");
    expect(daemon.getSessionRuntimeInstanceId(pSame.sessionId)).toBe(instI);

    // Let aborted G1 return delayed auth failure while G2 is demonstrably STILL running!
    releaseTurn();
    await new Promise((r) => setTimeout(r, 35));
    expect(daemon.bridge.resolveTask(pSame.taskId)?.status).toBe("running");
    expect(daemon.getSessionRuntimeInstanceId(pSame.sessionId)).toBe(instI);
    expect((await daemon.getAdapter("codex")!.runtime.getSessionStatus(pSame.sessionId))?.status).toBe("idle");

    releaseG2();
    await waitOn(daemon, pSame.taskId, ["idle"]);
    releaseCancel();
    await stopPP;

    expect(daemon.getSessionRuntimeInstanceId(pSame.sessionId)).toBe(instI);
    expect((await daemon.getAdapter("codex")!.runtime.getSessionStatus(pSame.sessionId))?.status).toBe("idle");
    expect(turns.some((t) => t.sessionId === pSame.sessionId && t.prompt.includes("G2_SAME_INST_ACTIVE"))).toBe(true);

    // ---- R4-T08a: Concurrent wake() calls on one attachment-only queued turn execute strictly ONCE ----
    const textB64 = Buffer.from("r4t08-attach", "utf8").toString("base64");
    const tWake = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t08-wake",
      cwd: workDir,
      prompt: "FAIL_FOR_CONC_WAKE",
    });
    await waitOn(daemon, tWake.taskId, ["failed"]);
    const qAttach = await httpJson(
      conn.url,
      conn.token,
      `/api/sessions/${encodeURIComponent(tWake.sessionId)}/turn`,
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "",
          files: [{ name: "only-once.txt", mimeType: "text/plain", base64Data: textB64 }],
        }),
      },
    );
    expect(qAttach.status).toBe(200);
    await waitOn(daemon, tWake.taskId, ["idle", "failed"]);
    // Seed failed task with one attachment-only item directly so two concurrent wake() race on the identical head!
    daemon.db.run(
      `UPDATE plexus_bridge_tasks SET status = 'failed', queued_json = ? WHERE task_id = ?`,
      JSON.stringify([
        {
          turnId: "qt_r4t08_once",
          prompt: "",
          files: [{ name: "only-once.txt", mimeType: "text/plain", base64Data: textB64 }],
          report: true,
          enqueuedAt: 1_730_000_111_222,
          source: "send",
        },
      ]),
      tWake.taskId,
    );
    const turnsBeforeRace = turns.filter((t) => t.sessionId === tWake.sessionId && t.files?.some((f) => f.name === "only-once.txt")).length;
    resetSecondAvail();
    holdSecondAvailSid = tWake.sessionId;
    const w1P = daemon.bridge.wake(tWake.taskId, { caller: "user" });
    const w2P = daemon.bridge.wake(tWake.taskId, { caller: "user" });
    await secondAvailEnteredP;
    const w1Res = await w1P;
    await waitOn(daemon, tWake.taskId, ["idle"]);
    releaseSecondAvail();
    const w2Res = await w2P;
    expect(w1Res.woke).toBe(true);
    expect(w2Res.delivery === "already_claimed" || w2Res.delivery === "already_running").toBe(true);
    const turnsAfterRace = turns.filter((t) => t.sessionId === tWake.sessionId && t.files?.some((f) => f.name === "only-once.txt")).length;
    expect(turnsAfterRace - turnsBeforeRace).toBe(1);

    // ---- R4-T08b: Two neighboring queued items with IDENTICAL enqueuedAt ms execute cleanly via distinct turnId ----
    const sameMs = 1_730_000_999_000;
    daemon.db.run(
      `UPDATE plexus_bridge_tasks SET status = 'idle', queued_json = ? WHERE task_id = ?`,
      JSON.stringify([
        { turnId: "qt_same_ms_1", prompt: "SAME_MS_FIRST", report: true, enqueuedAt: sameMs, source: "send" },
        { turnId: "qt_same_ms_2", prompt: "SAME_MS_SECOND", report: true, enqueuedAt: sameMs, source: "send" },
      ]),
      tWake.taskId,
    );
    await daemon.bridge.wake(tWake.taskId, { caller: "user" });
    const waitBothDeadline = Date.now() + 3_000;
    while (
      Date.now() < waitBothDeadline &&
      !turns.some((t) => t.sessionId === tWake.sessionId && t.prompt.includes("SAME_MS_SECOND"))
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await waitOn(daemon, tWake.taskId, ["idle"]);
    expect(turns.filter((t) => t.sessionId === tWake.sessionId && t.prompt.includes("SAME_MS_FIRST"))).toHaveLength(1);
    expect(turns.filter((t) => t.sessionId === tWake.sessionId && t.prompt.includes("SAME_MS_SECOND"))).toHaveLength(1);

    // ---- R4-T08c: Missing adapter during follow-up drain keeps queued_json durably intact ----
    hideAdapterAfterFirstTurn = true;
    await daemon.bridge.send(tWake.taskId, { caller: "user", prompt: "FIRST_BEFORE_MISSING_ADP" });
    await daemon.bridge.send(tWake.taskId, { caller: "user", prompt: "KEEP_DURABLE_ON_MISSING_ADP", now: false });
    await waitOn(daemon, tWake.taskId, ["idle"]);
    const qAfterMissing = (
      daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tWake.taskId) as {
        queued_json: string;
      }
    ).queued_json;
    expect(JSON.parse(qAfterMissing)).toHaveLength(1);
    expect(turns.some((t) => t.sessionId === tWake.sessionId && t.prompt.includes("KEEP_DURABLE_ON_MISSING_ADP"))).toBe(false);

    // ---- R4-T09a: Proactive parent admission vs concurrent inbox() delivers child event E strictly ONCE ----
    const pArb = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t09-arb-p",
      cwd: workDir,
      prompt: "init arb P",
    });
    await waitOn(daemon, pArb.taskId, ["idle"]);
    const cArb = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${pArb.taskId}`,
      name: "r4t09-arb-c",
      cwd: workDir,
      prompt: "init arb C",
    });
    await waitOn(daemon, cArb.taskId, ["idle"]);
    await waitOn(daemon, pArb.taskId, ["idle"]);
    await daemon.bridge.inbox({ caller: `task:${pArb.taskId}` });

    resetNextAvail();
    holdAvailNextForSid = pArb.sessionId;
    daemon.bridge.ask({ caller: `task:${cArb.taskId}`, question: "EXCLUSIVE_EVENT_E" });
    await nextAvailEnteredP;
    const inboxE = await daemon.bridge.inbox({ caller: `task:${pArb.taskId}` });
    expect(inboxE.items.some((it) => it.event.body?.includes("EXCLUSIVE_EVENT_E"))).toBe(true);
    releaseNextAvail();
    await new Promise((r) => setTimeout(r, 80));
    await waitOn(daemon, pArb.taskId, ["idle"]);
    expect(
      turns.filter((t) => t.sessionId === pArb.sessionId && t.prompt.includes("EXCLUSIVE_EVENT_E")),
    ).toHaveLength(0);

    // ---- R4-T09b: Generic scoped POST /api/interactions from child of attached plain Standalone parent ----
    const plainSid = "sess_r4t09_plain";
    daemon.sessions.upsert(
      {
        sessionId: plainSid,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${plainSid}`, metadata: { effectivePermissionPolicy: "full-auto" } },
    );
    const attPlain = (await daemon.bridge.attach({ sessionId: plainSid, caller: "user" })).task;
    const cPlain = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: `task:${attPlain.taskId}`,
      name: "r4t09-child-plain",
      cwd: workDir,
      prompt: "init cPlain",
    });
    await waitOn(daemon, cPlain.taskId, ["idle"]);
    await waitOn(daemon, attPlain.taskId, ["idle"]);
    const wakeOutboxBefore = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE topic = 'interaction.wake_parent' AND owner_session_id = ?`)
        .get(plainSid) as { c: number }
    ).c;
    const cPlainTok = daemon.issueSessionToken({ sessionId: cPlain.sessionId, scope: `bridge:${cPlain.taskId}` });
    const genIntRes = await fetch(`${conn.url}/api/interactions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cPlainTok}`,
        "Content-Type": "application/json",
        "X-Plexus-Caller": `task:${cPlain.taskId}`,
      },
      body: JSON.stringify({
        sourceKind: "user_input",
        title: "Generic scoped question",
        prompt: "GENERIC_SCOPED_BRIDGE_Q",
      }),
    });
    expect(genIntRes.status).toBe(201);
    const genIntBody = (await genIntRes.json()) as { interaction: { responderId?: string } };
    expect(genIntBody.interaction.responderId).toBe(`task:${attPlain.taskId}`);
    await new Promise((r) => setTimeout(r, 120));
    await waitOn(daemon, attPlain.taskId, ["idle"]);
    const wakeOutboxAfter = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE topic = 'interaction.wake_parent' AND owner_session_id = ?`)
        .get(plainSid) as { c: number }
    ).c;
    expect(wakeOutboxAfter - wakeOutboxBefore).toBe(0);
    expect(
      turns.filter((t) => t.sessionId === plainSid && t.prompt.includes("GENERIC_SCOPED_BRIDGE_Q")),
    ).toHaveLength(1);
  }, 20_000);

  it("closes G2-R4-08, G2-R4-09, and G2-R4-10 (R4-T06, R4-T07): offline external preemption preserves active dispatch & slot, and busy external queue checks exact live target capacity", async () => {
    const root = createTempRoot("plexus-v017-g2r4-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const posts: Array<{ url: string; sessionId: string; message: string }> = [];
    let ownerBridgeB = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (ownerBridgeB && url.includes(":49962")) {
          return new Response(
            JSON.stringify({
              ok: true,
              sessions: ids.map((sid) => ({
                hostKind: "kettu",
                sessionId: sid,
                cwd: workDir,
                updatedAt: fakeNow,
                runtimeState: "busy",
              })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (!ownerBridgeB && url.includes(":49961")) {
          return new Response(
            JSON.stringify({
              ok: true,
              sessions: ids.map((sid) => ({
                hostKind: "kettu",
                sessionId: sid,
                cwd: workDir,
                updatedAt: fakeNow,
                runtimeState: "idle",
                queueState: "empty",
              })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, sessions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      posts.push({
        url,
        sessionId: String(body.sessionId ?? body.hostSessionId ?? ""),
        message: String(body.message ?? ""),
      });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({ harnessId: "codex" });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.bridges.register({
      bridgeId: "br-r4-large-A",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49961/wakeup",
      callbackToken: "tok-r4-large-A-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r4-offline", cwd: workDir, updatedAt: fakeNow }],
    });

    // ---- R4-T06a: Offline owner during preemption rejects 503 & leaves dispatch A + gen intact ----
    const tOff = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r4-offline", cwd: workDir })).task;
    await daemon.bridge.send(tOff.taskId, { prompt: "ACTIVE_A_OFFLINE" });
    const dispA = daemon.bridge.externalDispatches.getActiveDispatchForTask(tOff.taskId)!;
    const genA = daemon.bridge.resolveTask(tOff.taskId)!.executionGen;
    const postsBeforeOff = posts.length;
    daemon.bridges.unregister("br-r4-large-A");
    await expect(
      daemon.bridge.send(tOff.taskId, { prompt: "PREEMPT_B_OFFLINE", now: true }),
    ).rejects.toMatchObject({ status: 503, code: "external_host_bridge_unavailable" });
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tOff.taskId)?.dispatch_id).toBe(dispA.dispatch_id);
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tOff.taskId)?.state).toBe("dispatched");
    expect(daemon.bridge.resolveTask(tOff.taskId)!.executionGen).toBe(genA);
    expect(posts.length).toBe(postsBeforeOff);
    // Detach tOff so it cannot confound R4-T06b's isolated maxActivePerCaller=1 slot check (G2-R5-N02)!
    await daemon.bridge.detach(tOff.taskId, { caller: "user" });

    // ---- R4-T07 & R4-T06b: Small owner B + unrelated large bridge A -> busy now:false rejects 400 before queue; failed preemption preserves A's slot ----
    daemon.bridges.register({
      bridgeId: "br-r4-large-A-re",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49961/wakeup",
      callbackToken: "tok-r4-large-A2-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [],
    });
    daemon.bridges.register({
      bridgeId: "br-r4-small-B",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49962/wakeup",
      callbackToken: "tok-r4-small-B-0123456789abcdef",
      capabilities: { maxMessageChars: 500, maxBodyBytes: 4_096, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r4-small-q", cwd: workDir, updatedAt: fakeNow }],
    });
    ownerBridgeB = true;
    const tSmall = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r4-small-q", cwd: workDir })).task;
    await daemon.bridge.send(tSmall.taskId, { prompt: "short-turn-on-B" });
    const dispB = daemon.bridge.externalDispatches.getActiveDispatchForTask(tSmall.taskId)!;
    expect(dispB.state).toBe("dispatched");

    // Busy now:false with 600-char prompt -> rejects 400 BEFORE queue insertion!
    await expect(
      daemon.bridge.send(tSmall.taskId, { prompt: "Q".repeat(600), now: false }),
    ).rejects.toMatchObject({ status: 400 });
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tSmall.taskId)?.dispatch_id).toBe(dispB.dispatch_id);
    const qRow = daemon.db
      .prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`)
      .get(tSmall.taskId) as { queued_json: string };
    expect(qRow.queued_json).toBe("[]");

    // Failed external preemption (`now: true`, 600 chars) preserves active slot (maxActivePerCaller = 1)
    await expect(
      daemon.bridge.send(tSmall.taskId, { prompt: "P".repeat(600), now: true }),
    ).rejects.toMatchObject({ status: 400 });
    const tExtra = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t06b-blocked",
      cwd: workDir,
      prompt: "must wait for slot",
    });
    expect(tExtra.status).toBe("queued");

    // ---- G2-R4-10 Repro A: Stale G1 spawn cleanup MUST NOT release active G2's token-owned slot! ----
    const rootSlot = createTempRoot("plexus-v017-r4t06-repro-a-");
    const slotWork = join(rootSlot, "workspace");
    mkdirSync(slotWork, { recursive: true });
    let holdSlotSpawn = true;
    let slotSpawnEntered!: () => void;
    const slotSpawnEnteredP = new Promise<void>((r) => {
      slotSpawnEntered = r;
    });
    let releaseSlotSpawn!: () => void;
    const slotSpawnGate = new Promise<void>((r) => {
      releaseSlotSpawn = r;
    });
    let holdG2Turn = true;
    let g2TurnEntered!: () => void;
    const g2TurnEnteredP = new Promise<void>((r) => {
      g2TurnEntered = r;
    });
    let releaseG2Turn!: () => void;
    const g2TurnGate = new Promise<void>((r) => {
      releaseG2Turn = r;
    });
    const dSlot = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(rootSlot, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1 },
    });
    const slotMock = makeMockAdapter({
      harnessId: "codex",
      onSpawn: async () => {
        if (holdSlotSpawn) {
          holdSlotSpawn = false;
          slotSpawnEntered();
          await slotSpawnGate;
        }
      },
      onTurn: async (input) => {
        if (holdG2Turn && input.prompt.includes("G2_SLOT_HOLDER")) {
          holdG2Turn = false;
          g2TurnEntered();
          await g2TurnGate;
        }
        return { status: "completed", text: `ok:${input.prompt}` };
      },
    });
    dSlot.registerAdapter(slotMock.adapter, "codex");
    await dSlot.start();
    cleanups.push(() => dSlot.stop());

    const g1SlotP = dSlot.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t06a-slot-race",
      cwd: slotWork,
      prompt: "G1_SLOT_INIT",
    });
    const g1SlotSettled = g1SlotP.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    await slotSpawnEnteredP;
    const slotTask = dSlot.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r4t06a-slot-race")!;
    await dSlot.bridge.stop(slotTask.taskId, { cascade: true });
    await dSlot.bridge.send(slotTask.taskId, { caller: "user", prompt: "G2_SLOT_HOLDER" });
    await g2TurnEnteredP;
    releaseSlotSpawn();
    await g1SlotSettled;
    const tSlotBlocked = await dSlot.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r4t06a-must-queue",
      cwd: slotWork,
      prompt: "must stay queued while G2 holds slot",
    });
    expect(tSlotBlocked.status).toBe("queued");
    releaseG2Turn();
  }, 15_000);

  it("closes G2-R5-03, G2-R5-04, G2-R5-05, G2-R5-09, and G2-R5-10 (R5-T03, R5-T04, R5-T05, R5-T09, R5-T10): bound reply retries, 122/123/128-char IDs, post-prep superseded dispatch guard, admission-failure retry, and atomic interaction+event commit", async () => {
    const root = createTempRoot("plexus-v017-g2r5-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const sharedPaths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    let avail = true;
    const turns: Array<{ sessionId: string; prompt: string }> = [];
    const live = new Map<string, SessionRecord>();
    let holdG2Prompt: string | undefined;
    let g2Entered!: () => void;
    let g2EnteredP = new Promise<void>(() => {});
    let g2Gate = new Promise<void>(() => {});
    let releaseG2!: () => void;
    const resetG2 = () => {
      g2EnteredP = new Promise<void>((r) => {
        g2Entered = r;
      });
      g2Gate = new Promise<void>((r) => {
        releaseG2 = r;
      });
    };
    let transientOnceSid: string | undefined;
    let holdResumeSid: string | undefined;
    let resumeEntered!: () => void;
    let resumeEnteredP = new Promise<void>(() => {});
    let resumeGate = new Promise<void>(() => {});
    let releaseResume!: () => void;
    const resetResume = () => {
      resumeEnteredP = new Promise<void>((r) => {
        resumeEntered = r;
      });
      resumeGate = new Promise<void>((r) => {
        releaseResume = r;
      });
    };

    const makeR5LocalAdapter = (): HarnessAdapter => ({
      capabilities: async () => ({
        harnessId: "codex",
        displayName: "codex",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["codex"],
      }),
      staticDescriptor: () => ({
        harnessId: "codex",
        displayName: "codex",
        enabled: true,
        ownedModelPrefixes: ["codex"],
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
      }),
      runtime: {
        harnessId: "codex",
        tier: "L1",
        isAvailable: async () => avail,
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
        spawnSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `nat_r5_${input.sessionId}`,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          if (holdResumeSid === input.sessionId) {
            holdResumeSid = undefined;
            resumeEntered();
            await resumeGate;
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId: "codex", providerId: "codex", modelId: "default" },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          turns.push({ sessionId: input.sessionId, prompt: input.prompt });
          if (holdG2Prompt && input.prompt.includes(holdG2Prompt)) {
            holdG2Prompt = undefined;
            g2Entered();
            await g2Gate;
          }
          if (transientOnceSid === input.sessionId) {
            transientOnceSid = undefined;
            live.delete(input.sessionId);
            return { status: "failed", text: "", error: "502 Bad Gateway transient", errorClass: "transient" };
          }
          await new Promise((r) => setTimeout(r, 10));
          return { status: "completed", text: `ok:${input.prompt.slice(0, 40)}` };
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          live.delete(sid);
        },
        getSessionStatus: async (sid) => live.get(sid),
      },
    });

    const waitOn = async (d: PlexusDaemon, tid: string, statuses: string[]) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = d.bridge.resolveTask(tid);
        if (cur && statuses.includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(tid);
    };

    const d1 = new PlexusDaemon({
      paths: sharedPaths,
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    d1.registerAdapter(makeR5LocalAdapter(), "codex");
    const conn1 = await d1.start();

    // ---- R5-T03a: Fail answer admission -> stop task before retry fires -> restore adapter -> NO resurrection & NO nudge ----
    const tStop = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t03-stop", cwd: workDir, prompt: "init" });
    await waitOn(d1, tStop.taskId, ["idle"]);
    const qStop = d1.bridge.ask({ caller: `task:${tStop.taskId}`, question: "Q before stop" });
    avail = false;
    await expect(d1.bridge.reply(qStop.qid, "NEVER_DELIVER", "user")).rejects.toMatchObject({ status: 400 });
    const turnsStopBefore = turns.filter((t) => t.sessionId === tStop.sessionId).length;
    await d1.bridge.stop(tStop.taskId, { cascade: true });
    avail = true;
    await new Promise((r) => setTimeout(r, 260));
    expect(d1.bridge.resolveTask(tStop.taskId)?.status).toBe("cancelled");
    expect(turns.filter((t) => t.sessionId === tStop.sessionId).length).toBe(turnsStopBefore);
    expect(turns.some((t) => t.sessionId === tStop.sessionId && t.prompt.includes("Resume your assigned task"))).toBe(false);

    // ---- R5-T03b: Fail answer admission -> manual wake consumes BEFORE retry timer fires -> strictly ONE delivery & NO nudge ----
    const tWake = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t03-wake", cwd: workDir, prompt: "init" });
    await waitOn(d1, tWake.taskId, ["idle"]);
    const qWake = d1.bridge.ask({ caller: `task:${tWake.taskId}`, question: "Q manual wake" });
    avail = false;
    await expect(d1.bridge.reply(qWake.qid, "ONCE_BEFORE_TIMER", "user")).rejects.toMatchObject({ status: 400 });
    avail = true;
    await d1.bridge.wake(tWake.taskId, { caller: "user" });
    await waitOn(d1, tWake.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 260));
    expect(turns.filter((t) => t.sessionId === tWake.sessionId && t.prompt.includes("ONCE_BEFORE_TIMER"))).toHaveLength(1);
    expect(turns.some((t) => t.sessionId === tWake.sessionId && t.prompt.includes("Resume your assigned task"))).toBe(false);

    // ---- R5-T05a: Hold G1 turnRollback.beginTurn() -> stop -> active G2 -> release G1 -> ZERO stale driver dispatch ----
    const tPrep = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t05-prep", cwd: workDir, prompt: "init" });
    await waitOn(d1, tPrep.taskId, ["idle"]);
    const origBeginTurn = d1.turnRollback.beginTurn.bind(d1.turnRollback);
    let rbEntered!: () => void;
    const rbEnteredP = new Promise<void>((r) => {
      rbEntered = r;
    });
    let releaseRb!: () => void;
    const rbGate = new Promise<void>((r) => {
      releaseRb = r;
    });
    let holdRbOnce = true;
    d1.turnRollback.beginTurn = async (arg) => {
      if (holdRbOnce && arg.sessionId === tPrep.sessionId) {
        holdRbOnce = false;
        rbEntered();
        await rbGate;
      }
      return origBeginTurn(arg);
    };
    await d1.bridge.send(tPrep.taskId, { caller: "user", prompt: "G1_STALE_AFTER_RB" });
    await rbEnteredP;
    await d1.bridge.stop(tPrep.taskId, { cascade: true });
    resetG2();
    holdG2Prompt = "G2_LIVE_OVER_RB";
    await d1.bridge.send(tPrep.taskId, { caller: "user", prompt: "G2_LIVE_OVER_RB" });
    await g2EnteredP;
    releaseRb();
    await new Promise((r) => setTimeout(r, 30));
    expect(turns.some((t) => t.sessionId === tPrep.sessionId && t.prompt.includes("G1_STALE_AFTER_RB"))).toBe(false);
    expect(d1.bridge.resolveTask(tPrep.taskId)?.status).toBe("running");
    releaseG2();
    await waitOn(d1, tPrep.taskId, ["idle"]);
    d1.turnRollback.beginTurn = origBeginTurn;

    // ---- R5-T05b: Hold G1 transient recovery resumeSession() -> stop -> active G2 -> release G1 -> ZERO stale dispatch ----
    resetResume();
    holdResumeSid = tPrep.sessionId;
    transientOnceSid = tPrep.sessionId;
    await d1.bridge.send(tPrep.taskId, { caller: "user", prompt: "G1_TRANSIENT_RECOVER" });
    await resumeEnteredP;
    const turnsBeforeRecStop = turns.filter((t) => t.sessionId === tPrep.sessionId).length;
    await d1.bridge.stop(tPrep.taskId, { cascade: true });
    resetG2();
    holdG2Prompt = "G2_LIVE_OVER_REC";
    await d1.bridge.send(tPrep.taskId, { caller: "user", prompt: "G2_LIVE_OVER_REC" });
    await g2EnteredP;
    releaseResume();
    await new Promise((r) => setTimeout(r, 30));
    expect(turns.filter((t) => t.sessionId === tPrep.sessionId).length).toBe(turnsBeforeRecStop + 1);
    releaseG2();
    await waitOn(d1, tPrep.taskId, ["idle"]);

    // ---- R5-T09a & R5-T09b: One-time SQLite turn_started abort trigger on initial spawn & delayed-slot admission -> recovers via bound retry ----
    d1.db.exec(`
      CREATE TRIGGER r5t09_fail_once
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_turn_started_fail');
      END;
    `);
    const tInitFail = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t09-init", cwd: workDir, prompt: "INIT_SURVIVE_SQL_FAIL" });
    expect(tInitFail.status).toBe("queued");
    d1.db.exec(`DROP TRIGGER r5t09_fail_once;`);
    const initRecDeadline = Date.now() + 2_000;
    while (Date.now() < initRecDeadline && d1.bridge.resolveTask(tInitFail.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.filter((t) => t.sessionId === tInitFail.sessionId && t.prompt.includes("INIT_SURVIVE_SQL_FAIL"))).toHaveLength(1);

    // Delayed-slot R5-T09b (maxActivePerCaller = 1)
    resetG2();
    holdG2Prompt = "SLOT_HOLDER_R5T09";
    const tHold = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t09-holder", cwd: workDir, prompt: "SLOT_HOLDER_R5T09" });
    await g2EnteredP;
    const tDelayed = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t09-delayed", cwd: workDir, prompt: "DELAYED_SURVIVE_SQL_FAIL" });
    expect(tDelayed.status).toBe("queued");
    d1.db.exec(`
      CREATE TRIGGER r5t09_slot_fail_once
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_slot_turn_started_fail');
      END;
    `);
    releaseG2();
    await waitOn(d1, tHold.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 40));
    expect(d1.bridge.resolveTask(tDelayed.taskId)?.status).toBe("queued");
    d1.db.exec(`DROP TRIGGER r5t09_slot_fail_once;`);
    const delRecDeadline = Date.now() + 2_000;
    while (Date.now() < delRecDeadline && d1.bridge.resolveTask(tDelayed.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.filter((t) => t.sessionId === tDelayed.sessionId && t.prompt.includes("DELAYED_SURVIVE_SQL_FAIL"))).toHaveLength(1);

    // ---- R5-T10: Atomic outer SQLite tx for generic Bridge POST /api/interactions & POST /api/escalations ----
    const plainSid = "sess_r5t10_plain";
    d1.sessions.upsert(
      {
        sessionId: plainSid,
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: workDir,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${plainSid}`, metadata: { effectivePermissionPolicy: "full-auto" } },
    );
    const attPlain = (await d1.bridge.attach({ sessionId: plainSid, caller: "user" })).task;
    const cAtomic = await d1.bridge.spawn({ harnessId: "codex", caller: `task:${attPlain.taskId}`, name: "r5t10-c", cwd: workDir, prompt: "init" });
    await waitOn(d1, cAtomic.taskId, ["idle"]);
    await waitOn(d1, attPlain.taskId, ["idle"]);
    const cTok = d1.issueSessionToken({ sessionId: cAtomic.sessionId, scope: `bridge:${cAtomic.taskId}` });
    const cHeaders = { Authorization: `Bearer ${cTok}`, "Content-Type": "application/json", "X-Plexus-Caller": `task:${cAtomic.taskId}` };
    const intBefore = d1.interactions.list({ scope: `bridge:${cAtomic.taskId}` }).length;
    const escBefore = (d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_escalations`).get() as { c: number }).c;

    d1.db.exec(`
      CREATE TRIGGER r5t10_fail_ev
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'question'
      BEGIN
        SELECT RAISE(ABORT, 'inject_bridge_ev_fail');
      END;
    `);
    const failIntRes = await fetch(`${conn1.url}/api/interactions`, {
      method: "POST",
      headers: cHeaders,
      body: JSON.stringify({ sourceKind: "user_input", title: "Atomic Int", prompt: "ATOMIC_INT_Q" }),
    });
    expect(failIntRes.status).toBeGreaterThanOrEqual(400);
    expect(d1.interactions.list({ scope: `bridge:${cAtomic.taskId}` }).length).toBe(intBefore);

    const failEscRes = await fetch(`${conn1.url}/api/escalations`, {
      method: "POST",
      headers: cHeaders,
      body: JSON.stringify({ actorId: cAtomic.sessionId, question: "ATOMIC_ESC_Q" }),
    });
    expect(failEscRes.status).toBeGreaterThanOrEqual(400);
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_escalations`).get() as { c: number }).c).toBe(escBefore);
    expect(d1.interactions.list({ scope: `bridge:${cAtomic.taskId}` }).length).toBe(intBefore);

    d1.db.exec(`DROP TRIGGER r5t10_fail_ev;`);
    const wakeBefore = (d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE topic = 'interaction.wake_parent' AND owner_session_id = ?`).get(plainSid) as { c: number }).c;
    const okIntRes = await fetch(`${conn1.url}/api/interactions`, {
      method: "POST",
      headers: cHeaders,
      body: JSON.stringify({ sourceKind: "user_input", title: "Atomic Int Retry", prompt: "ATOMIC_INT_RETRY" }),
    });
    expect(okIntRes.status).toBe(201);
    const okEscRes = await fetch(`${conn1.url}/api/escalations`, {
      method: "POST",
      headers: cHeaders,
      body: JSON.stringify({ actorId: cAtomic.sessionId, question: "ATOMIC_ESC_RETRY" }),
    });
    expect(okEscRes.status).toBe(201);
    const retryWaitDeadline = Date.now() + 2_000;
    while (
      Date.now() < retryWaitDeadline &&
      turns.filter((t) => t.sessionId === plainSid && t.prompt.includes("ATOMIC_ESC_RETRY")).length < 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(turns.filter((t) => t.sessionId === plainSid && t.prompt.includes("ATOMIC_INT_RETRY"))).toHaveLength(1);
    expect(turns.filter((t) => t.sessionId === plainSid && t.prompt.includes("ATOMIC_ESC_RETRY"))).toHaveLength(1);
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE topic = 'interaction.wake_parent' AND owner_session_id = ?`).get(plainSid) as { c: number }).c).toBe(wakeBefore);

    // ---- R5-T04: Max legal interaction IDs (122, 123, 128 chars) persist schema-valid durable turns across restart ----
    const tLong = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r5t04-long", cwd: workDir, prompt: "init" });
    await waitOn(d1, tLong.taskId, ["idle"]);
    const longIds = [122, 123, 128].map((len) => `i${len}_${"x".repeat(len - String(len).length - 2)}`);
    avail = false;
    for (const qid of longIds) {
      expect(qid.length).toBeGreaterThanOrEqual(122);
      d1.interactions.raise({
        interactionId: qid,
        scope: `bridge:${tLong.taskId}`,
        sourceKind: "user_input",
        sessionId: tLong.sessionId,
        responderId: "user",
        title: `Long ${qid.length}`,
        prompt: `Long question ${qid.length}`,
      });
      await expect(d1.bridge.reply(qid, `ANS_LEN_${qid.length}`, "user")).rejects.toMatchObject({ status: 400 });
    }
    const storedQ = JSON.parse(
      (d1.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tLong.taskId) as { queued_json: string }).queued_json,
    ) as unknown[];
    expect(storedQ).toHaveLength(3);
    for (const item of storedQ) {
      expect(QueuedBridgeTurnSchema.safeParse(item).success).toBe(true);
    }
    await d1.stop();

    // Restart on SAME SQLite DB -> all 3 execute strictly once & replay is 409!
    avail = true;
    const d2 = new PlexusDaemon({ paths: sharedPaths, port: 0, enableLock: false });
    d2.registerAdapter(makeR5LocalAdapter(), "codex");
    await d2.start();
    cleanups.push(() => d2.stop());
    const longDeadline = Date.now() + 3_000;
    while (
      Date.now() < longDeadline &&
      longIds.some((qid) => !turns.some((t) => t.sessionId === tLong.sessionId && t.prompt.includes(`ANS_LEN_${qid.length}`)))
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    for (const qid of longIds) {
      expect(turns.filter((t) => t.sessionId === tLong.sessionId && t.prompt.includes(`ANS_LEN_${qid.length}`))).toHaveLength(1);
      await expect(d2.bridge.reply(qid, "DUP", "user")).rejects.toMatchObject({ status: 409, code: "already_resolved" });
    }
  }, 25_000);

  it("closes G2-R5-07 and G2-R5-08 (R5-T07, R5-T08): rejects indeterminate/archived live probes and preserves preemption slot when prior dispatch settles mid-probe", async () => {
    const root = createTempRoot("plexus-v017-g2r5-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let probeBehavior: "normal" | "503" | "archived" | "hold_once" = "normal";
    let holdEntered!: () => void;
    const holdEnteredP = new Promise<void>((r) => {
      holdEntered = r;
    });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((r) => {
      releaseHold = r;
    });
    const posts: Array<{ url: string; sessionId: string; message: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (probeBehavior === "503") {
          return new Response(JSON.stringify({ ok: false, error: "transient" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (probeBehavior === "archived") {
          return new Response(
            JSON.stringify({
              ok: true,
              sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, archived: true })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (probeBehavior === "hold_once" && url.includes(":49971")) {
          probeBehavior = "normal";
          holdEntered();
          await holdGate;
        }
        if (url.includes(":49971")) {
          return new Response(
            JSON.stringify({
              ok: true,
              sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      posts.push({ url, sessionId: String(body.sessionId ?? body.hostSessionId ?? ""), message: String(body.message ?? "") });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    daemon.registerAdapter(makeMockAdapter({ harnessId: "codex" }).adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.bridges.register({
      bridgeId: "br-r5-large",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49971/wakeup",
      callbackToken: "tok-r5-large-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r5-ext", cwd: workDir, updatedAt: fakeNow }],
    });
    const tExt = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r5-ext", cwd: workDir })).task;
    await daemon.bridge.send(tExt.taskId, { prompt: "DISPATCH_A_R5" });
    const dispA = daemon.bridge.externalDispatches.getActiveDispatchForTask(tExt.taskId)!;
    const msgA = posts.at(-1)!.message;
    const genA = daemon.bridge.resolveTask(tExt.taskId)!.executionGen;

    // ---- R5-T07a & b: Forced-live 503 (`unknown`) rejects BOTH preemption & busy enqueue with 503 ----
    probeBehavior = "503";
    await expect(daemon.bridge.send(tExt.taskId, { prompt: "PREEMPT_UNKNOWN", now: true })).rejects.toMatchObject({
      status: 503,
      code: "external_host_bridge_unavailable",
    });
    await expect(daemon.bridge.send(tExt.taskId, { prompt: "Q".repeat(600), now: false })).rejects.toMatchObject({
      status: 503,
      code: "external_host_bridge_unavailable",
    });
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tExt.taskId)?.dispatch_id).toBe(dispA.dispatch_id);
    expect(daemon.bridge.resolveTask(tExt.taskId)!.executionGen).toBe(genA);
    expect((daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tExt.taskId) as { queued_json: string }).queued_json).toBe("[]");

    // ---- R5-T07c: Forced-live `archived: true` rejects 404 without preempting or enqueuing ----
    probeBehavior = "archived";
    await expect(daemon.bridge.send(tExt.taskId, { prompt: "PREEMPT_ARCHIVED", now: true })).rejects.toMatchObject({ status: 404 });
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tExt.taskId)?.dispatch_id).toBe(dispA.dispatch_id);
    expect(daemon.bridge.resolveTask(tExt.taskId)!.executionGen).toBe(genA);

    // ---- R5-T08: Hold preemption B probe -> settle A via verified transcript -> release B -> B retains active slot! ----
    probeBehavior = "hold_once";
    const preemptBP = daemon.bridge.send(tExt.taskId, { prompt: "PREEMPT_B_AFTER_A_SETTLE", now: true });
    await holdEnteredP;
    transcriptBySid["ks-r5-ext"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgA, complete: true },
        { pos: 2, kind: "agent", text: "A_SETTLED_MID_PROBE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    releaseHold();
    const resB = await preemptBP;
    expect(resB.delivery).toBe("resumed");
    const dispB = daemon.bridge.externalDispatches.getActiveDispatchForTask(tExt.taskId);
    expect(dispB && dispB.dispatch_id !== dispA.dispatch_id).toBe(true);
    const tBlocked = await daemon.bridge.spawn({
      harnessId: "codex",
      caller: "user",
      name: "r5t08-must-queue",
      cwd: workDir,
      prompt: "must stay queued while B holds slot",
    });
    expect(tBlocked.status).toBe("queued");
  }, 15_000);

  it("closes G2-R6-02, G2-R6-03, G2-R6-08a, G2-R6-09, and G2-R6-10 (R6-T02, R6-T03, R6-T08a, R6-T09, R6-T10): same-process FIFO multi-reply retry, timeout during recovery, slot-capped retry, native fork recovery, and no restart auto-exec of failed spawn", async () => {
    const root = createTempRoot("plexus-v017-g2r6-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    const sharedPaths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    let avail = true;
    let failSpawnOnce = false;
    let transientOncePrompt: string | undefined;
    let holdResumeSid: string | undefined;
    let resumeEntered!: () => void;
    let resumeEnteredP = new Promise<void>(() => {});
    let resumeGate = new Promise<void>(() => {});
    let releaseResume!: () => void;
    const resetResume = () => {
      resumeEnteredP = new Promise<void>((r) => {
        resumeEntered = r;
      });
      resumeGate = new Promise<void>((r) => {
        releaseResume = r;
      });
    };
    let holdTurnPrompt: string | undefined;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>(() => {});
    let turnGate = new Promise<void>(() => {});
    let releaseTurn!: () => void;
    const resetTurn = () => {
      turnEnteredP = new Promise<void>((r) => {
        turnEntered = r;
      });
      turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
    };
    const turns: Array<{ sessionId: string; prompt: string }> = [];
    const live = new Map<string, SessionRecord>();

    const makeR6Adapter = (): HarnessAdapter => ({
      capabilities: async () => ({
        harnessId: "codex",
        displayName: "codex",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["codex"],
      }),
      staticDescriptor: () => ({
        harnessId: "codex",
        displayName: "codex",
        enabled: true,
        ownedModelPrefixes: ["codex"],
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
      }),
      runtime: {
        harnessId: "codex",
        tier: "L1",
        isAvailable: async () => avail,
        ownsModel: (t) => t.harnessId === "codex" || t.providerId === "codex",
        spawnSession: async (input) => {
          if (failSpawnOnce) {
            failSpawnOnce = false;
            throw new Error("terminal_initial_spawn_boom");
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `nat_r6_${input.sessionId}`,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.sessionId, rec);
          return rec;
        },
        forkSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.newSessionId,
            nativeSessionId: `nat_fork_${input.newSessionId}`,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId: "codex", providerId: "codex", modelId: "default" },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.newSessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          if (holdResumeSid === input.sessionId) {
            holdResumeSid = undefined;
            resumeEntered();
            await resumeGate;
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId: "codex",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId: "codex", providerId: "codex", modelId: "default" },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          live.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          turns.push({ sessionId: input.sessionId, prompt: input.prompt });
          if (holdTurnPrompt && input.prompt.includes(holdTurnPrompt)) {
            holdTurnPrompt = undefined;
            turnEntered();
            await turnGate;
          }
          if (transientOncePrompt && input.prompt.includes(transientOncePrompt)) {
            transientOncePrompt = undefined;
            live.delete(input.sessionId);
            return { status: "failed", text: "", error: "502 Bad Gateway", errorClass: "transient" };
          }
          await new Promise((r) => setTimeout(r, 8));
          return { status: "completed", text: `ok:${input.prompt.slice(0, 40)}` };
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          live.delete(sid);
        },
        getSessionStatus: async (sid) => live.get(sid),
      },
    });

    const waitOn = async (d: PlexusDaemon, tid: string, statuses: string[]) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const cur = d.bridge.resolveTask(tid);
        if (cur && statuses.includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(tid);
    };

    const d1 = new PlexusDaemon({
      paths: sharedPaths,
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    d1.registerAdapter(makeR6Adapter(), "codex");
    await d1.start();

    // ---- R6-T02: Three failed durable replies recover in strict FIFO order WITHOUT restarting daemon ----
    const tMulti = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r6t02-multi", cwd: workDir, prompt: "init" });
    await waitOn(d1, tMulti.taskId, ["idle"]);
    const qs = ["REPLY_A", "REPLY_B", "REPLY_C"].map((tag) =>
      d1.bridge.ask({ caller: `task:${tMulti.taskId}`, question: `Q_${tag}` }),
    );
    avail = false;
    for (let i = 0; i < qs.length; i += 1) {
      await expect(d1.bridge.reply(qs[i]!.qid, `ANS_${i + 1}`, "user")).rejects.toMatchObject({ status: 400 });
    }
    avail = true;
    const fifoDeadline = Date.now() + 3_000;
    while (
      Date.now() < fifoDeadline &&
      turns.filter((t) => t.sessionId === tMulti.sessionId && t.prompt.includes("ANS_3")).length < 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitOn(d1, tMulti.taskId, ["idle"]);
    const ansOrder = turns
      .filter((t) => t.sessionId === tMulti.sessionId && t.prompt.includes("[Answer to "))
      .map((t) => t.prompt.match(/ANS_[123]/)?.[0]);
    expect(ansOrder).toEqual(["ANS_1", "ANS_2", "ANS_3"]);

    // ---- R6-T03: Timeout during held transient recovery settles durably as `interrupted` with ZERO stale dispatch ----
    resetResume();
    holdResumeSid = tMulti.sessionId;
    transientOncePrompt = "TRIGGER_TIMEOUT_IN_RECOVERY";
    await d1.bridge.send(tMulti.taskId, { caller: "user", prompt: "TRIGGER_TIMEOUT_IN_RECOVERY", timeoutMs: 120 });
    await resumeEnteredP;
    const sendsBeforeTimeout = turns.filter((t) => t.sessionId === tMulti.sessionId).length;
    await new Promise((r) => setTimeout(r, 180));
    releaseResume();
    await waitOn(d1, tMulti.taskId, ["interrupted"]);
    expect(d1.bridge.resolveTask(tMulti.taskId)?.status).toBe("interrupted");
    expect(turns.filter((t) => t.sessionId === tMulti.sessionId).length).toBe(sendsBeforeTimeout);
    const intEvents = d1.db
      .prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'interrupted'`)
      .get(tMulti.taskId) as { c: number };
    expect(intEvents.c).toBe(1);
    const lastTxStatus = d1.transcripts
      .list(tMulti.sessionId)
      .filter((e) => e.kind === "turn_status")
      .at(-1) as { status?: string } | undefined;
    expect(lastTxStatus?.status).toBe("cancelled");

    // ---- R6-T08a: Durable admission retry respects maxActivePerCaller=1 under competing active task B ----
    d1.db.exec(`
      CREATE TRIGGER r6t08a_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r6t08a');
      END;
    `);
    const tRetryA = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r6t08a-a", cwd: workDir, prompt: "RETRY_A_PROMPT" });
    expect(tRetryA.status).toBe("queued");
    d1.db.exec(`DROP TRIGGER r6t08a_fail;`);

    resetTurn();
    holdTurnPrompt = "COMPETING_B_HOLD";
    const tCompB = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r6t08a-b", cwd: workDir, prompt: "COMPETING_B_HOLD" });
    await turnEnteredP;
    // Wait past A's 150ms retry delay while B holds the single caller slot!
    await new Promise((r) => setTimeout(r, 240));
    expect(turns.some((t) => t.sessionId === tRetryA.sessionId)).toBe(false);
    releaseTurn();
    await waitOn(d1, tCompB.taskId, ["idle"]);
    const aDeadline = Date.now() + 3_000;
    while (Date.now() < aDeadline && d1.bridge.resolveTask(tRetryA.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.filter((t) => t.sessionId === tRetryA.sessionId && t.prompt.includes("RETRY_A_PROMPT"))).toHaveLength(1);

    // ---- R6-T09: Native fork `turn_started` abort trigger recovers exactly once (no orphaned queued state) ----
    d1.db.exec(`
      CREATE TRIGGER r6t09_fork_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r6t09_fork');
      END;
    `);
    const forkRes = await d1.bridge.fork(tCompB.taskId, {
      caller: "user",
      name: "r6t09-native-fork",
      prompt: "NATIVE_FORK_RECOVER_ONCE",
    });
    expect(forkRes.forkMode).toBe("native");
    expect(forkRes.task.status).toBe("queued");
    d1.db.exec(`DROP TRIGGER r6t09_fork_fail;`);
    const forkDeadline = Date.now() + 3_000;
    while (Date.now() < forkDeadline && d1.bridge.resolveTask(forkRes.task.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.filter((t) => t.sessionId === forkRes.task.sessionId && t.prompt.includes("NATIVE_FORK_RECOVER_ONCE"))).toHaveLength(1);

    // ---- R6-T10: Terminal initial spawn failure does NOT auto-execute on daemon restart ----
    failSpawnOnce = true;
    await expect(
      d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r6t10-failed-spawn", cwd: workDir, prompt: "MUST_NOT_AUTO_RUN_ON_RESTART" }),
    ).rejects.toThrow("terminal_initial_spawn_boom");
    const failedSpawnRow = d1.bridge.listTasks({ caller: "user" }).find((t) => t.name === "r6t10-failed-spawn")!;
    expect(failedSpawnRow.status).toBe("failed");
    await d1.stop();

    const d2 = new PlexusDaemon({ paths: sharedPaths, port: 0, enableLock: false });
    d2.registerAdapter(makeR6Adapter(), "codex");
    await d2.start();
    cleanups.push(() => d2.stop());
    await new Promise((r) => setTimeout(r, 200));
    expect(d2.bridge.resolveTask(failedSpawnRow.taskId)?.status).toBe("failed");
    expect(turns.some((t) => t.sessionId === failedSpawnRow.sessionId && t.prompt.includes("MUST_NOT_AUTO_RUN_ON_RESTART"))).toBe(false);
  }, 20_000);

  it("closes G2-R6-05, G2-R6-06, G2-R6-07, and G2-R6-08b (R6-T05, R6-T06, R6-T07, R6-T08b): indeterminate drain retention, archived failover skip, preemption tx rollback slot restore, and competing queued task on settledBeforePreempt", async () => {
    const root = createTempRoot("plexus-v017-g2r6-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let mode: "normal" | "503" | "failover_410" | "hold_preempt" = "normal";
    let holdEntered!: () => void;
    const holdEnteredP = new Promise<void>((r) => {
      holdEntered = r;
    });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((r) => {
      releaseHold = r;
    });
    const startHealthStub = async (): Promise<number> => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected TCP address for health stub");
      }
      return addr.port;
    };
    const portA = await startHealthStub();
    const portB = await startHealthStub();
    const portC = await startHealthStub();
    const tagA = `:${portA}`;
    const tagB = `:${portB}`;
    const tagC = `:${portC}`;

    const posts: Array<{ url: string; sessionId: string; message: string }> = [];
    const attemptedWakeupUrls: string[] = [];
    const probedResolveUrls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        probedResolveUrls.push(url);
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (mode === "503") {
          return new Response(JSON.stringify({ ok: false }), { status: 503, headers: { "Content-Type": "application/json" } });
        }
        if (mode === "failover_410") {
          if (url.includes(tagA)) {
            return new Response(
              JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.includes(tagB)) {
            return new Response(
              JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, archived: true })) }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.includes(tagC)) {
            return new Response(
              JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (mode === "hold_preempt" && url.includes(tagA)) {
          mode = "normal";
          holdEntered();
          await holdGate;
        }
        if (url.includes(tagA)) {
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      attemptedWakeupUrls.push(url);
      if (mode === "failover_410" && url.includes(tagA)) {
        return new Response(JSON.stringify({ ok: false, code: "session_not_found" }), { status: 410, headers: { "Content-Type": "application/json" } });
      }
      posts.push({ url, sessionId: String(body.sessionId ?? body.hostSessionId ?? ""), message: String(body.message ?? "") });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    let holdLocalCPrompt: string | undefined;
    let localCEntered!: () => void;
    const localCEnteredP = new Promise<void>((r) => {
      localCEntered = r;
    });
    let releaseLocalC!: () => void;
    const localCGate = new Promise<void>((r) => {
      releaseLocalC = r;
    });
    const localTurns: Array<{ sessionId: string; prompt: string }> = [];

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({
      harnessId: "codex",
      onTurn: async (input) => {
        localTurns.push({ sessionId: input.sessionId, prompt: input.prompt });
        if (holdLocalCPrompt && input.prompt.includes(holdLocalCPrompt)) {
          holdLocalCPrompt = undefined;
          localCEntered();
          await localCGate;
        }
        return { status: "completed", text: `ok:${input.prompt}` };
      },
    });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-r6-a",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portA}/wakeup`,
      callbackToken: "tok-r6-a-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-r6-drain", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r6-arch", cwd: workDir, updatedAt: fakeNow },
      ],
    });

    // ---- R6-T05: Indeterminate owner during drain preserves queued turn B & retries cleanly once recovered ----
    const tDrain = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r6-drain", cwd: workDir })).task;
    await daemon.bridge.send(tDrain.taskId, { prompt: "DRAIN_A" });
    const msgDrainA = posts.at(-1)!.message;
    expect((await daemon.bridge.send(tDrain.taskId, { prompt: "DRAIN_B_PRESERVED" })).delivery).toBe("queued");

    mode = "503";
    transcriptBySid["ks-r6-drain"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgDrainA, complete: true },
        { pos: 2, kind: "agent", text: "DRAIN_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await new Promise((r) => setTimeout(r, 40));
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tDrain.taskId)).toBeUndefined();
    expect(JSON.parse((daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tDrain.taskId) as { queued_json: string }).queued_json)).toHaveLength(1);

    mode = "normal";
    const drainBDead = Date.now() + 3_000;
    while (Date.now() < drainBDead && !posts.some((p) => p.sessionId === "ks-r6-drain" && p.message.includes("DRAIN_B_PRESERVED"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(posts.filter((p) => p.sessionId === "ks-r6-drain" && p.message.includes("DRAIN_B_PRESERVED"))).toHaveLength(1);

    // ---- R6-T07: Preemption tx rollback restores A's slot token, dispatch, and execution_gen ----
    const dispBActive = daemon.bridge.externalDispatches.getActiveDispatchForTask(tDrain.taskId)!;
    const genB = daemon.bridge.resolveTask(tDrain.taskId)!.executionGen;
    daemon.db.exec(`
      CREATE TRIGGER r6t07_rollback_preempt
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r6t07');
      END;
    `);
    await expect(daemon.bridge.send(tDrain.taskId, { prompt: "PREEMPT_ROLLBACK", now: true })).rejects.toThrow(/inject_r6t07/);
    daemon.db.exec(`DROP TRIGGER r6t07_rollback_preempt;`);
    expect(daemon.bridge.externalDispatches.getActiveDispatchForTask(tDrain.taskId)?.dispatch_id).toBe(dispBActive.dispatch_id);
    expect(daemon.bridge.resolveTask(tDrain.taskId)!.executionGen).toBe(genB);
    // Competing same-caller task C MUST remain queued because A/B's original slot token was restored!
    holdLocalCPrompt = "COMPETING_C_SLOT";
    const tCompC = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r6t08b-c", cwd: workDir, prompt: "COMPETING_C_SLOT" });
    expect(tCompC.status).toBe("queued");

    // ---- R6-T08b: Hold preemption probe -> settle B (releases slot so C launches!) -> release probe -> preemption B queues behind C! ----
    const msgDrainB = posts.filter((p) => p.sessionId === "ks-r6-drain").at(-1)!.message;
    mode = "hold_preempt";
    const preemptBehindCP = daemon.bridge.send(tDrain.taskId, { prompt: "PREEMPT_QUEUED_BEHIND_C", now: true });
    await holdEnteredP;
    transcriptBySid["ks-r6-drain"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgDrainA, complete: true },
        { pos: 2, kind: "agent", text: "DRAIN_A_DONE", complete: true },
        { pos: 3, kind: "user", text: msgDrainB, complete: true },
        { pos: 4, kind: "agent", text: "DRAIN_B_DONE", complete: true },
      ],
      totalUserCount: 2,
      maxPos: 4,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await localCEnteredP;
    releaseHold();
    const resBehindC = await preemptBehindCP;
    expect(resBehindC.delivery).toBe("queued");
    expect(posts.some((p) => p.message.includes("PREEMPT_QUEUED_BEHIND_C"))).toBe(false);
    releaseLocalC();
    const cWaitDead = Date.now() + 3_000;
    while (Date.now() < cWaitDead && !posts.some((p) => p.message.includes("PREEMPT_QUEUED_BEHIND_C"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(posts.filter((p) => p.message.includes("PREEMPT_QUEUED_BEHIND_C"))).toHaveLength(1);
    await daemon.bridge.detach(tDrain.taskId, { caller: "user" });

    // ---- R6-T06: Primary 410 -> archived fallback B receives ZERO POSTs, healthy fallback C succeeds! ----
    // Order heartbeats strictly A > B > C so initial probe selects A, failover probes archived B, then succeeds on C.
    await daemon.bridges.register({
      bridgeId: "br-r6-c-ok",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portC}/wakeup`,
      callbackToken: "tok-r6-c-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [],
    });
    await new Promise((r) => setTimeout(r, 15));
    await daemon.bridges.register({
      bridgeId: "br-r6-b-arch",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portB}/wakeup`,
      callbackToken: "tok-r6-b-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r6-arch", cwd: workDir, updatedAt: fakeNow }],
    });
    await new Promise((r) => setTimeout(r, 15));
    await daemon.bridges.register({
      bridgeId: "br-r6-a",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portA}/wakeup`,
      callbackToken: "tok-r6-a-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r6-arch", cwd: workDir, updatedAt: fakeNow }],
    });
    const tArch = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r6-arch", cwd: workDir })).task;
    attemptedWakeupUrls.length = 0;
    probedResolveUrls.length = 0;
    mode = "failover_410";
    await daemon.bridge.externalDispatches.dispatchTurn({
      taskId: tArch.taskId,
      hostKind: "kettu",
      hostSessionId: "ks-r6-arch",
      executionGen: 1,
      dispatchTurnSeq: 1,
      prompt: "SKIP_ARCHIVED_FAILOVER",
      report: true,
    });
    expect(probedResolveUrls.some((u) => u.includes(tagB))).toBe(true);
    expect(attemptedWakeupUrls[0]).toContain(tagA);
    expect(attemptedWakeupUrls.some((u) => u.includes(tagB))).toBe(false);
    expect(posts.some((p) => p.url.includes(tagB))).toBe(false);
    expect(posts.some((p) => p.url.includes(tagC) && p.message.includes("SKIP_ARCHIVED_FAILOVER"))).toBe(true);
  }, 15_000);

  it("closes G2-R7-02, G2-R7-05, G2-R7-06, and G2-R7-N01 (R7-T02, R7-T05, R7-T06): slot reservation across retry async admission, durable reply survival across slot wait, delayed-slot spawn failure retirement, and native-fork retry continuity", async () => {
    const root = createTempRoot("plexus-v017-g2r7-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let avail = true;
    let holdAvailCount = 0;
    let availEntered!: () => void;
    let availEnteredP = new Promise<void>((r) => {
      availEntered = r;
    });
    let releaseAvail!: () => void;
    let availGate = new Promise<void>((r) => {
      releaseAvail = r;
    });
    const resetAvail = () => {
      availEnteredP = new Promise<void>((r) => {
        availEntered = r;
      });
      availGate = new Promise<void>((r) => {
        releaseAvail = r;
      });
    };

    let holdTurnPrompt: string | undefined;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>((r) => {
      turnEntered = r;
    });
    let releaseTurn!: () => void;
    let turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const resetTurn = () => {
      turnEnteredP = new Promise<void>((r) => {
        turnEntered = r;
      });
      turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
    };

    let activeTurnsCount = 0;
    let peakActiveTurns = 0;
    const turns: Array<{ sessionId: string; prompt: string }> = [];
    const baseSessions = new Map<string, { status: "idle" | "running" | "failed" | "cancelled"; nativeSessionId: string; cwd: string; modelTarget: { harnessId: string; providerId: string; modelId: string }; runtimeTier: "L1"; workspaceMode: "inherit"; createdAt: number; updatedAt: number; sessionId: string }>();

    const adapter: HarnessAdapter = {
      profile: {
        id: "codex",
        displayName: "codex",
        transport: "acp",
        command: "mock",
        args: [],
        modelInjection: { mode: "none" },
        permissionPolicy: "full-auto",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      runtime: {
        harnessId: "codex",
        tier: "L1",
        isAvailable: async () => {
          if (holdAvailCount > 0) {
            holdAvailCount -= 1;
            availEntered();
            await availGate;
          }
          return avail;
        },
        getSessionStatus: async (sid) => baseSessions.get(sid),
        spawnSession: async (input) => {
          const rec = {
            sessionId: input.sessionId,
            harnessId: "codex",
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: `nat_${input.sessionId}`,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          const rec = {
            sessionId: input.sessionId,
            harnessId: "codex",
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        forkSession: async (input) => {
          const rec = {
            sessionId: input.newSessionId,
            harnessId: "codex",
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: `fork_${input.newSessionId}`,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.newSessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          activeTurnsCount += 1;
          peakActiveTurns = Math.max(peakActiveTurns, activeTurnsCount);
          turns.push({ sessionId: input.sessionId, prompt: input.prompt });
          try {
            if (holdTurnPrompt && input.prompt.includes(holdTurnPrompt)) {
              holdTurnPrompt = undefined;
              turnEntered();
              await turnGate;
            }
            return { status: "completed", text: `ok:${input.prompt}` };
          } finally {
            activeTurnsCount -= 1;
          }
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          baseSessions.delete(sid);
        },
      },
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    daemon.registerAdapter(adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const waitStatus = async (taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = daemon.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(taskId)?.status;
    };

    // ---- R7-T02: Retry holds slot across async `isAvailable()` so competing B never runs concurrently ----
    peakActiveTurns = 0;
    daemon.db.exec(`
      CREATE TRIGGER r7t02_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r7t02');
      END;
    `);
    const tA = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r7t02-a", cwd: workDir, prompt: "R7T02_A" });
    expect(tA.status).toBe("queued");
    daemon.db.exec(`DROP TRIGGER r7t02_fail;`);
    resetAvail();
    holdAvailCount = 1;
    await availEnteredP;

    resetTurn();
    holdTurnPrompt = "R7T02_B";
    const tB = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r7t02-b", cwd: workDir, prompt: "R7T02_B" });
    expect(tB.status).toBe("queued");
    releaseAvail();
    await waitStatus(tA.taskId, ["idle"]);
    await turnEnteredP;
    releaseTurn();
    await waitStatus(tB.taskId, ["idle"]);
    expect(peakActiveTurns).toBe(1);

    // ---- R7-T05: Durable reply survives slot-wait unavailability and delivers once after adapter restore ----
    const q = daemon.bridge.ask({ caller: `task:${tA.taskId}`, question: "Q_R7T05" });
    avail = false;
    await expect(daemon.bridge.reply(q.qid, "R7T05_DURABLE_ANS", "user")).rejects.toMatchObject({ status: 400 });
    avail = true;
    resetTurn();
    holdTurnPrompt = "R7T05_OCCUPY_B";
    await daemon.bridge.send(tB.taskId, { caller: "user", prompt: "R7T05_OCCUPY_B" });
    await turnEnteredP;
    // Wait long enough for A's 150ms retry to fire and enter `pendingSlotQueue` behind B.
    await new Promise((r) => setTimeout(r, 220));
    avail = false;
    releaseTurn();
    await waitStatus(tB.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 120));
    avail = true;
    const ansDead = Date.now() + 3_000;
    while (
      Date.now() < ansDead &&
      turns.filter((t) => t.sessionId === tA.sessionId && t.prompt.includes("R7T05_DURABLE_ANS")).length < 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.filter((t) => t.sessionId === tA.sessionId && t.prompt.includes("R7T05_DURABLE_ANS"))).toHaveLength(1);
    await waitStatus(tA.taskId, ["idle"]);

    // ---- R7-T06: Delayed-slot initial spawn failure retires `source === "spawn"` prompt before replacement ----
    resetTurn();
    holdTurnPrompt = "R7T06_HOLD_A";
    await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R7T06_HOLD_A" });
    await turnEnteredP;
    const tDelayed = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r7t06-delayed", cwd: workDir, prompt: "R7T06_ORIGINAL_NEVER_RUN" });
    expect(tDelayed.status).toBe("queued");
    avail = false;
    releaseTurn();
    await waitStatus(tDelayed.taskId, ["failed"]);
    const queuedAfterFail = JSON.parse(
      (daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tDelayed.taskId) as { queued_json: string }).queued_json,
    ) as unknown[];
    expect(queuedAfterFail).toHaveLength(0);
    avail = true;
    await daemon.bridge.send(tDelayed.taskId, { caller: "user", prompt: "R7T06_REPLACEMENT" });
    await waitStatus(tDelayed.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 80));
    expect(turns.filter((t) => t.sessionId === tDelayed.sessionId && t.prompt.includes("R7T06_REPLACEMENT"))).toHaveLength(1);
    expect(turns.some((t) => t.sessionId === tDelayed.sessionId && t.prompt.includes("R7T06_ORIGINAL_NEVER_RUN"))).toBe(false);

    // ---- R7-N01: Native fork admission retry preserves native continuity (no redundant fallback handoff header) ----
    daemon.db.exec(`
      CREATE TRIGGER r7n01_fork_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r7n01_fork');
      END;
    `);
    const forkRes = await daemon.bridge.fork(tA.taskId, {
      caller: "user",
      name: "r7n01-fork",
      prompt: "R7N01_PURE_PROMPT",
    });
    expect(forkRes.forkMode).toBe("native");
    daemon.db.exec(`DROP TRIGGER r7n01_fork_fail;`);
    const forkDead = Date.now() + 3_000;
    while (Date.now() < forkDead && daemon.bridge.resolveTask(forkRes.task.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 20));
    }
    const forkTurns = turns.filter((t) => t.sessionId === forkRes.task.sessionId);
    expect(forkTurns).toHaveLength(1);
    expect(forkTurns[0]!.prompt).toBe("R7N01_PURE_PROMPT");
  }, 20_000);

  it("closes G2-R7-03 and G2-R7-04 (R7-T03, R7-T04): external ordinary send queues behind slot-waiting preemption in FIFO order, and transient 503->permanent 404 terminates retry loop cleanly", async () => {
    const root = createTempRoot("plexus-v017-g2r7-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let mode: "normal" | "503" | "missing" | "hold_preempt" = "normal";
    let resolveCountMissing = 0;
    let holdEntered!: () => void;
    const holdEnteredP = new Promise<void>((r) => {
      holdEntered = r;
    });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((r) => {
      releaseHold = r;
    });
    const posts: Array<{ url: string; sessionId: string; message: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (mode === "503") {
          return new Response(JSON.stringify({ ok: false }), { status: 503, headers: { "Content-Type": "application/json" } });
        }
        if (mode === "missing") {
          resolveCountMissing += 1;
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (mode === "hold_preempt") {
          mode = "normal";
          holdEntered();
          await holdGate;
        }
        return new Response(
          JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      posts.push({ url, sessionId: String(body.sessionId ?? body.hostSessionId ?? ""), message: String(body.message ?? "") });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    let holdLocalCPrompt: string | undefined;
    let localCEntered!: () => void;
    const localCEnteredP = new Promise<void>((r) => {
      localCEntered = r;
    });
    let releaseLocalC!: () => void;
    const localCGate = new Promise<void>((r) => {
      releaseLocalC = r;
    });
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({
      harnessId: "codex",
      onTurn: async (input) => {
        if (holdLocalCPrompt && input.prompt.includes(holdLocalCPrompt)) {
          holdLocalCPrompt = undefined;
          localCEntered();
          await localCGate;
        }
        return { status: "completed", text: `ok:${input.prompt}` };
      },
    });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-r7-a",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49971/wakeup",
      callbackToken: "tok-r7-a-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-r7-fifo", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r7-perm", cwd: workDir, updatedAt: fakeNow },
      ],
    });

    // ---- R7-T03: Ordinary external send D during slot-wait queues behind B without overtaking ----
    const tFifo = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r7-fifo", cwd: workDir })).task;
    await daemon.bridge.send(tFifo.taskId, { prompt: "R7_A" });
    const msgA = posts.at(-1)!.message;
    holdLocalCPrompt = "R7_COMPETING_C";
    const tC = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r7t03-c", cwd: workDir, prompt: "R7_COMPETING_C" });
    expect(tC.status).toBe("queued");

    mode = "hold_preempt";
    const preemptBP = daemon.bridge.send(tFifo.taskId, { prompt: "R7_PREEMPT_B", now: true });
    await holdEnteredP;
    transcriptBySid["ks-r7-fifo"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgA, complete: true },
        { pos: 2, kind: "agent", text: "R7_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await localCEnteredP;
    releaseHold();
    expect((await preemptBP).delivery).toBe("queued");

    // Submit ordinary D while C STILL holds the sole caller slot!
    const sendDRes = await daemon.bridge.send(tFifo.taskId, { prompt: "R7_ORDINARY_D", now: false });
    expect(sendDRes.delivery).toBe("queued");
    expect(posts.some((p) => p.message.includes("R7_PREEMPT_B"))).toBe(false);
    expect(posts.some((p) => p.message.includes("R7_ORDINARY_D"))).toBe(false);

    releaseLocalC();
    const bDead = Date.now() + 3_000;
    while (Date.now() < bDead && !posts.some((p) => p.message.includes("R7_PREEMPT_B"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const msgB = posts.filter((p) => p.sessionId === "ks-r7-fifo").at(-1)!.message;
    transcriptBySid["ks-r7-fifo"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgA, complete: true },
        { pos: 2, kind: "agent", text: "R7_A_DONE", complete: true },
        { pos: 3, kind: "user", text: msgB, complete: true },
        { pos: 4, kind: "agent", text: "R7_B_DONE", complete: true },
      ],
      totalUserCount: 2,
      maxPos: 4,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    const dDead = Date.now() + 3_000;
    while (Date.now() < dDead && !posts.some((p) => p.message.includes("R7_ORDINARY_D"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const seqOrder = posts
      .filter((p) => p.sessionId === "ks-r7-fifo")
      .map((p) => p.message.match(/R7_(?:A|PREEMPT_B|ORDINARY_D)/)?.[0]);
    expect(seqOrder).toEqual(["R7_A", "R7_PREEMPT_B", "R7_ORDINARY_D"]);
    await daemon.bridge.detach(tFifo.taskId, { caller: "user" });

    // ---- R7-T04: Transient 503 followed by permanent 404 commits one terminal failure & stops retry loop ----
    const tPerm = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r7-perm", cwd: workDir })).task;
    await daemon.bridge.send(tPerm.taskId, { prompt: "R7_PERM_A" });
    const msgPermA = posts.filter((p) => p.sessionId === "ks-r7-perm").at(-1)!.message;
    expect((await daemon.bridge.send(tPerm.taskId, { prompt: "R7_PERM_B" })).delivery).toBe("queued");
    mode = "503";
    transcriptBySid["ks-r7-perm"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgPermA, complete: true },
        { pos: 2, kind: "agent", text: "R7_PERM_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await new Promise((r) => setTimeout(r, 30));
    mode = "missing";
    const failDead = Date.now() + 3_000;
    while (Date.now() < failDead && daemon.bridge.resolveTask(tPerm.taskId)?.status !== "failed") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.bridge.resolveTask(tPerm.taskId)?.status).toBe("failed");
    const qAfterPerm = JSON.parse(
      (daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tPerm.taskId) as { queued_json: string }).queued_json,
    ) as unknown[];
    expect(qAfterPerm).toHaveLength(0);
    const failCount = (daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tPerm.taskId) as { c: number }).c;
    expect(failCount).toBe(1);
    const countBeforeWait = resolveCountMissing;
    await new Promise((r) => setTimeout(r, 400));
    expect(resolveCountMissing).toBe(countBeforeWait);
  }, 20_000);

  it("closes G2-R8-02, G2-R8-03b, G2-R8-05, and G2-R8-07 (R8-T02, R8-T03b, R8-T05, R8-T07): idle-task caller quota, local retry FIFO, rejected isAvailable() recovery, and fresh native-fork handoff promotion", async () => {
    const root = createTempRoot("plexus-v017-g2r8-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let availMode: "ok" | "false" | "reject_once" = "ok";
    let holdTurnPrompt: string | undefined;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>((r) => {
      turnEntered = r;
    });
    let releaseTurn!: () => void;
    let turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const resetTurn = () => {
      turnEnteredP = new Promise<void>((r) => {
        turnEntered = r;
      });
      turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
    };

    let activeTurnsCount = 0;
    let peakActiveTurns = 0;
    let failResumeIds = new Set<string>();
    let failAuthOncePrompt: string | undefined;
    const turns: Array<{ sessionId: string; prompt: string }> = [];
    const baseSessions = new Map<string, { status: "idle" | "running" | "failed" | "cancelled"; nativeSessionId: string; cwd: string; modelTarget: { harnessId: string; providerId: string; modelId: string }; runtimeTier: "L1"; workspaceMode: "inherit"; createdAt: number; updatedAt: number; sessionId: string }>();

    let forkSeq = 0;
    const adapter: HarnessAdapter = {
      profile: {
        id: "codex",
        displayName: "codex",
        transport: "acp",
        command: "mock",
        args: [],
        modelInjection: { mode: "none" },
        permissionPolicy: "full-auto",
        advertiseFsWrite: false,
        injectPlexusMcp: false,
        enabled: true,
        defaultForExternalModels: false,
      },
      runtime: {
        harnessId: "codex",
        tier: "L1",
        isAvailable: async () => {
          if (availMode === "reject_once") {
            availMode = "false";
            throw new Error("transient_avail_probe_boom");
          }
          return availMode === "ok";
        },
        getSessionStatus: async (sid) => baseSessions.get(sid),
        spawnSession: async (input) => {
          forkSeq += 1;
          const rec = {
            sessionId: input.sessionId,
            harnessId: "codex",
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: `nat_${input.sessionId}_${forkSeq}`,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          if (failResumeIds.has(input.nativeSessionId)) {
            throw new Error(`Session not found: ${input.nativeSessionId}`);
          }
          const rec = {
            sessionId: input.sessionId,
            harnessId: "codex",
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        forkSession: async (input) => {
          const rec = {
            sessionId: input.newSessionId,
            harnessId: "codex",
            runtimeTier: "L1" as const,
            modelTarget: input.modelTarget,
            nativeSessionId: `fork_N0_${input.newSessionId}`,
            cwd: input.cwd,
            workspaceMode: "inherit" as const,
            status: "idle" as const,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.newSessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          activeTurnsCount += 1;
          peakActiveTurns = Math.max(peakActiveTurns, activeTurnsCount);
          turns.push({ sessionId: input.sessionId, prompt: input.prompt });
          try {
            if (failAuthOncePrompt && input.prompt.includes(failAuthOncePrompt)) {
              failAuthOncePrompt = undefined;
              return { status: "failed", text: "", error: "401 Unauthorized: token expired" };
            }
            if (holdTurnPrompt && input.prompt.includes(holdTurnPrompt)) {
              holdTurnPrompt = undefined;
              turnEntered();
              await turnGate;
            }
            return { status: "completed", text: `ok:${input.prompt}` };
          } finally {
            activeTurnsCount -= 1;
          }
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          baseSessions.delete(sid);
        },
      },
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    daemon.registerAdapter(adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const waitStatus = async (taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = daemon.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(taskId)?.status;
    };

    // ---- R8-T02: Two existing idle tasks under maxActivePerCaller=1 never execute concurrently ----
    const tA = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r8t02-a", cwd: workDir, prompt: "INIT_A" });
    await waitStatus(tA.taskId, ["idle"]);
    const tB = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r8t02-b", cwd: workDir, prompt: "INIT_B" });
    await waitStatus(tB.taskId, ["idle"]);
    peakActiveTurns = 0;
    resetTurn();
    holdTurnPrompt = "R8T02_HOLD_A";
    const sendAP = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R8T02_HOLD_A" });
    await turnEnteredP;
    const sendBRes = await daemon.bridge.send(tB.taskId, { caller: "user", prompt: "R8T02_WAIT_B" });
    expect(sendBRes.delivery).toBe("queued");
    await new Promise((r) => setTimeout(r, 80));
    expect(turns.some((t) => t.sessionId === tB.sessionId && t.prompt.includes("R8T02_WAIT_B"))).toBe(false);
    releaseTurn();
    await sendAP;
    await waitStatus(tA.taskId, ["idle"]);
    await waitStatus(tB.taskId, ["idle"]);
    expect(turns.some((t) => t.sessionId === tB.sessionId && t.prompt.includes("R8T02_WAIT_B"))).toBe(true);
    expect(peakActiveTurns).toBe(1);

    // ---- R8-T03b: Ordinary follow-up submitted before local admission retry preserves strict FIFO ----
    daemon.db.exec(`
      CREATE TRIGGER r8t03b_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r8t03b');
      END;
    `);
    const tFifo = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r8t03b-local", cwd: workDir, prompt: "R8T03B_FIRST" });
    expect(tFifo.status).toBe("queued");
    daemon.db.exec(`DROP TRIGGER r8t03b_fail;`);
    // Immediately send follow-up BEFORE 150ms retry timer fires!
    const followRes = await daemon.bridge.send(tFifo.taskId, { caller: "user", prompt: "R8T03B_SECOND" });
    expect(followRes.delivery).toBe("queued");
    const fifoDead = Date.now() + 3_000;
    while (
      Date.now() < fifoDead &&
      turns.filter((t) => t.sessionId === tFifo.sessionId && t.prompt.includes("R8T03B_SECOND")).length < 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitStatus(tFifo.taskId, ["idle"]);
    const fifoOrder = turns
      .filter((t) => t.sessionId === tFifo.sessionId)
      .map((t) => t.prompt.match(/R8T03B_(?:FIRST|SECOND)/)?.[0]);
    expect(fifoOrder).toEqual(["R8T03B_FIRST", "R8T03B_SECOND"]);

    // ---- R8-T05: Rejected `isAvailable()` promise during delayed-slot execution recovers durable reply without unhandled rejection ----
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const q = daemon.bridge.ask({ caller: `task:${tA.taskId}`, question: "Q_R8T05" });
      availMode = "false";
      await expect(daemon.bridge.reply(q.qid, "R8T05_ANS", "user")).rejects.toMatchObject({ status: 400 });
      availMode = "ok";
      resetTurn();
      holdTurnPrompt = "R8T05_OCCUPY_B";
      await daemon.bridge.send(tB.taskId, { caller: "user", prompt: "R8T05_OCCUPY_B" });
      await turnEnteredP;
      await new Promise((r) => setTimeout(r, 220));
      // Now make isAvailable() REJECT once when B releases the slot!
      availMode = "reject_once";
      releaseTurn();
      await waitStatus(tB.taskId, ["idle"]);
      await new Promise((r) => setTimeout(r, 120));
      availMode = "ok";
      const r8AnsDead = Date.now() + 3_000;
      while (
        Date.now() < r8AnsDead &&
        turns.filter((t) => t.sessionId === tA.sessionId && t.prompt.includes("R8T05_ANS")).length < 1
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(turns.filter((t) => t.sessionId === tA.sessionId && t.prompt.includes("R8T05_ANS"))).toHaveLength(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // ---- R8-T07: Native fork loses N0 -> fresh N1 fails zero-output auth -> resume(N1) STILL delivers H exactly once ----
    await waitStatus(tA.taskId, ["idle"]);
    const fRes = await daemon.bridge.fork(tA.taskId, { caller: "user", name: "r8t07-fork" });
    expect(fRes.forkMode).toBe("native");
    const forkSid = fRes.task.sessionId;
    const forkMeta0 = daemon.sessions.getWithMetadata(forkSid)!;
    const n0 = forkMeta0.session.nativeSessionId!;
    expect(forkMeta0.metadata.handoffFallbackOnly).toBe(true);
    expect(typeof forkMeta0.metadata.pendingHandoffContext).toBe("string");
    // Drop N0 from memory and make resume(N0) fail session_not_found so fresh N1 spawns!
    baseSessions.delete(forkSid);
    failResumeIds.add(n0);
    failAuthOncePrompt = "R8T07_TURN";
    await daemon.bridge.send(fRes.task.taskId, { caller: "user", prompt: "R8T07_TURN" });
    await waitStatus(fRes.task.taskId, ["failed"]);
    // Handoff MUST have been promoted to required (`handoffFallbackOnly === false`) before N1 spawned!
    const forkMetaAfterAuth = daemon.sessions.getWithMetadata(forkSid)!;
    expect(forkMetaAfterAuth.metadata.handoffFallbackOnly).toBe(false);
    expect(typeof forkMetaAfterAuth.metadata.pendingHandoffContext).toBe("string");
    // Drop N1 from memory so retry genuinely calls resumeSession(N1) (`resumedOrReusedLiveNative === true`)!
    const n1 = forkMetaAfterAuth.session.nativeSessionId!;
    expect(n1).not.toBe(n0);
    baseSessions.delete(forkSid);
    await daemon.bridge.send(fRes.task.taskId, { caller: "user", prompt: "R8T07_RETRY" });
    await waitStatus(fRes.task.taskId, ["idle"]);
    const forkTurns = turns.filter((t) => t.sessionId === forkSid);
    const retryTurn = forkTurns.find((t) => t.prompt.includes("R8T07_RETRY"))!;
    expect(retryTurn.prompt).toContain(String(forkMetaAfterAuth.metadata.pendingHandoffContext));
    // Cleared only AFTER successful completion CAS!
    expect(daemon.sessions.getWithMetadata(forkSid)?.metadata.pendingHandoffContext).toBeUndefined();
  }, 20_000);

  it("closes G2-R8-03a and G2-R8-04 (R8-T03a, R8-T04): external timer-to-lane FIFO precedence and SQLite rollback recovery on permanent external rejection", async () => {
    const root = createTempRoot("plexus-v017-g2r8-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let mode: "normal" | "503" | "missing" | "hold_d_probe" = "normal";
    let dProbeEntered!: () => void;
    const dProbeEnteredP = new Promise<void>((r) => {
      dProbeEntered = r;
    });
    let releaseDProbe!: () => void;
    const dProbeGate = new Promise<void>((r) => {
      releaseDProbe = r;
    });
    const posts: Array<{ url: string; sessionId: string; message: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (mode === "503") {
          return new Response(JSON.stringify({ ok: false }), { status: 503, headers: { "Content-Type": "application/json" } });
        }
        if (mode === "missing") {
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (mode === "hold_d_probe") {
          mode = "normal";
          dProbeEntered();
          await dProbeGate;
        }
        return new Response(
          JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      posts.push({ url, sessionId: String(body.sessionId ?? body.hostSessionId ?? ""), message: String(body.message ?? "") });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({ harnessId: "codex" });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-r8-a",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49961/wakeup",
      callbackToken: "tok-r8-a-0123456789abcdef",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-r8-timer", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r8-rb", cwd: workDir, updatedAt: fakeNow },
      ],
    });

    // ---- R8-T03a: External timer fires behind held D probe -> D STILL queues behind B (FIFO) ----
    const tTimer = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r8-timer", cwd: workDir })).task;
    await daemon.bridge.send(tTimer.taskId, { prompt: "R8E_A" });
    const msgA = posts.at(-1)!.message;
    expect((await daemon.bridge.send(tTimer.taskId, { prompt: "R8E_B" })).delivery).toBe("queued");
    mode = "503";
    transcriptBySid["ks-r8-timer"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgA, complete: true },
        { pos: 2, kind: "agent", text: "R8E_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    // Hold D's live capacity probe past B's 150ms retry timer!
    mode = "hold_d_probe";
    const sendDP = daemon.bridge.send(tTimer.taskId, { prompt: "R8E_D", now: false });
    await dProbeEnteredP;
    await new Promise((r) => setTimeout(r, 220));
    releaseDProbe();
    expect((await sendDP).delivery).toBe("queued");
    const bDead = Date.now() + 3_000;
    while (Date.now() < bDead && !posts.some((p) => p.sessionId === "ks-r8-timer" && p.message.includes("R8E_B"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(posts.some((p) => p.sessionId === "ks-r8-timer" && p.message.includes("R8E_D"))).toBe(false);
    const msgB = posts.filter((p) => p.sessionId === "ks-r8-timer").at(-1)!.message;
    transcriptBySid["ks-r8-timer"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgA, complete: true },
        { pos: 2, kind: "agent", text: "R8E_A_DONE", complete: true },
        { pos: 3, kind: "user", text: msgB, complete: true },
        { pos: 4, kind: "agent", text: "R8E_B_DONE", complete: true },
      ],
      totalUserCount: 2,
      maxPos: 4,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    const dDead = Date.now() + 3_000;
    while (Date.now() < dDead && !posts.some((p) => p.sessionId === "ks-r8-timer" && p.message.includes("R8E_D"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(posts.filter((p) => p.sessionId === "ks-r8-timer").map((p) => p.message.match(/R8E_[ABD]/)?.[0])).toEqual([
      "R8E_A",
      "R8E_B",
      "R8E_D",
    ]);
    await daemon.bridge.detach(tTimer.taskId, { caller: "user" });

    // ---- R8-T04: One-time SQLite rollback during permanent external rejection releases slot & commits once without re-sending ----
    const tRb = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r8-rb", cwd: workDir })).task;
    await daemon.bridge.send(tRb.taskId, { prompt: "R8RB_A" });
    const msgRbA = posts.filter((p) => p.sessionId === "ks-r8-rb").at(-1)!.message;
    expect((await daemon.bridge.send(tRb.taskId, { prompt: "R8RB_B_MISSING" })).delivery).toBe("queued");
    mode = "missing";
    daemon.db.exec(`
      CREATE TRIGGER r8t04_fail_once
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'failed'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r8t04_rb');
      END;
    `);
    transcriptBySid["ks-r8-rb"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgRbA, complete: true },
        { pos: 2, kind: "agent", text: "R8RB_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    const postsBeforeRb = posts.filter((p) => p.sessionId === "ks-r8-rb").length;
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await new Promise((r) => setTimeout(r, 60));
    // Slot MUST be released immediately so competing local task runs!
    const tComp = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r8t04-comp", cwd: workDir, prompt: "COMP_RUNS" });
    const compDead = Date.now() + 2_000;
    while (Date.now() < compDead && daemon.bridge.resolveTask(tComp.taskId)?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.bridge.resolveTask(tComp.taskId)?.status).toBe("idle");
    // Drop fault trigger -> retry commits terminal failure strictly ONCE without re-POSTing B!
    daemon.db.exec(`DROP TRIGGER r8t04_fail_once;`);
    const rbFailDead = Date.now() + 3_000;
    while (Date.now() < rbFailDead && daemon.bridge.resolveTask(tRb.taskId)?.status !== "failed") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.bridge.resolveTask(tRb.taskId)?.status).toBe("failed");
    expect(posts.filter((p) => p.sessionId === "ks-r8-rb").length).toBe(postsBeforeRb);
    const rbFailEvents = (daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tRb.taskId) as { c: number }).c;
    expect(rbFailEvents).toBe(1);
    const rbQAfter = JSON.parse(
      (daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tRb.taskId) as { queued_json: string }).queued_json,
    ) as unknown[];
    expect(rbQAfter).toHaveLength(0);
  }, 20_000);

  it("closes G2-R9-02, G2-R9-03, G2-R9-06, G2-R9-07, and G2-R9-08 (R9-T02, R9-T03, R9-T06, R9-T07, R9-T08): switch_agent & preemption caller quota, urgent now=true over queued B, GC protects durable reply, post-stop queued admission, and stranded-queue recovery", async () => {
    const root = createTempRoot("plexus-v017-g2r9-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let avail = true;
    let hideAdapter = false;
    let steerSupported = false;
    let steeredPrompts: string[] = [];
    let holdTurnPrompt: string | undefined;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>((r) => {
      turnEntered = r;
    });
    let releaseTurn!: () => void;
    let turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const resetTurn = () => {
      turnEnteredP = new Promise<void>((r) => {
        turnEntered = r;
      });
      turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
    };
    let activeTurnsCount = 0;
    let peakActiveTurns = 0;
    const turns: Array<{ sessionId: string; prompt: string }> = [];
    const baseSessions = new Map<string, SessionRecord>();

    const makeAdapter = (id: string): HarnessAdapter => ({
      capabilities: async () => ({
        harnessId: id,
        displayName: id,
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: [`${id}/`],
      }),
      runtime: {
        harnessId: id,
        tier: "L1",
        ownsModel: () => true,
        isAvailable: async () => avail,
        getSessionStatus: async (sid) => baseSessions.get(sid),
        spawnSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: id,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `nat_${id}_${input.sessionId}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: id,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        steerTurn: async (_sid, prompt) => {
          if (!steerSupported) return false;
          steeredPrompts.push(prompt);
          return true;
        },
        sendTurn: async (input) => {
          activeTurnsCount += 1;
          peakActiveTurns = Math.max(peakActiveTurns, activeTurnsCount);
          turns.push({ sessionId: input.sessionId, prompt: input.prompt });
          try {
            if (holdTurnPrompt && input.prompt.includes(holdTurnPrompt)) {
              holdTurnPrompt = undefined;
              turnEntered();
              await new Promise<void>((resolve) => {
                const onAbort = () => resolve();
                input.signal?.addEventListener("abort", onAbort, { once: true });
                void turnGate.then(() => {
                  input.signal?.removeEventListener("abort", onAbort);
                  resolve();
                });
              });
              if (input.signal?.aborted) return { status: "cancelled", text: "" };
            }
            return { status: "completed", text: `ok:${input.prompt}` };
          } finally {
            activeTurnsCount -= 1;
          }
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          baseSessions.delete(sid);
        },
      },
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    const codexAdapter = makeAdapter("codex");
    const claudeAdapter = makeAdapter("claude");
    daemon.registerAdapter(codexAdapter, "codex");
    daemon.registerAdapter(claudeAdapter, "claude");
    const origGetAdapter = daemon.getAdapterForSession.bind(daemon);
    daemon.getAdapterForSession = (sid, h) => (hideAdapter ? undefined : origGetAdapter(sid, h));
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const waitStatus = async (taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = daemon.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(taskId)?.status;
    };

    // ---- R9-T02a: switch_agent(prompt) honors maxActivePerCaller=1 ----
    const tA = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r9t02-a", cwd: workDir, prompt: "INIT_A" });
    await waitStatus(tA.taskId, ["idle"]);
    const tB = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r9t02-b", cwd: workDir, prompt: "INIT_B" });
    await waitStatus(tB.taskId, ["idle"]);
    peakActiveTurns = 0;
    resetTurn();
    holdTurnPrompt = "R9T02_HOLD_A";
    const sendAP = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T02_HOLD_A" });
    await turnEnteredP;
    const swRes = await daemon.bridge.switchAgent(tB.taskId, { caller: "user", harnessId: "claude", prompt: "R9T02_SWITCH_B" });
    expect(swRes.delivery).toBe("queued");
    await new Promise((r) => setTimeout(r, 60));
    expect(turns.some((t) => t.sessionId === tB.sessionId && t.prompt.includes("R9T02_SWITCH_B"))).toBe(false);
    releaseTurn();
    await sendAP;
    await waitStatus(tA.taskId, ["idle"]);
    await waitStatus(tB.taskId, ["idle"]);
    expect(turns.some((t) => t.sessionId === tB.sessionId && t.prompt.includes("R9T02_SWITCH_B"))).toBe(true);
    expect(peakActiveTurns).toBe(1);

    // ---- R9-T02b & R9-T03 (non-steer): A running -> B queued -> C urgent (now=true) preempts A without releasing slot to waiting D ----
    const tD = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r9t02-d", cwd: workDir, prompt: "INIT_D" });
    await waitStatus(tD.taskId, ["idle"]);
    peakActiveTurns = 0;
    resetTurn();
    holdTurnPrompt = "R9T03_A";
    const pA = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T03_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T03_B_QUEUED", now: false })).delivery).toBe("queued");
    expect((await daemon.bridge.send(tD.taskId, { caller: "user", prompt: "R9T02_WAIT_D", now: false })).delivery).toBe("queued");
    steerSupported = false;
    const pC = await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T03_C_URGENT", now: true });
    expect(pC.delivery).toBe("resumed");
    releaseTurn();
    await pA;
    await waitStatus(tA.taskId, ["idle"]);
    await waitStatus(tD.taskId, ["idle"]);
    expect(peakActiveTurns).toBe(1);
    const tAPrompts = turns.filter((t) => t.sessionId === tA.sessionId).map((t) => t.prompt.match(/R9T03_(?:A|B_QUEUED|C_URGENT)/)?.[0]).filter(Boolean);
    expect(tAPrompts).toEqual(["R9T03_A", "R9T03_C_URGENT", "R9T03_B_QUEUED"]);

    // ---- R9-T03 (steer-capable): A running -> B queued -> C urgent steers active turn preserving B ----
    steerSupported = true;
    steeredPrompts = [];
    resetTurn();
    holdTurnPrompt = "R9T03S_A";
    const pSA = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T03S_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T03S_B", now: false })).delivery).toBe("queued");
    const pSC = await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T03S_C_STEER", now: true });
    expect(pSC.delivery).toBe("steered");
    expect(steeredPrompts).toContain("R9T03S_C_STEER");
    releaseTurn();
    await pSA;
    await waitStatus(tA.taskId, ["idle"]);
    expect(turns.some((t) => t.sessionId === tA.sessionId && t.prompt.includes("R9T03S_B"))).toBe(true);

    // ---- R9-T06: GC MUST NOT delete idle task holding an undelivered durable reply ----
    const qGc = daemon.bridge.ask({ caller: `task:${tA.taskId}`, question: "Q_R9T06" });
    avail = false;
    await expect(daemon.bridge.reply(qGc.qid, "R9T06_PROTECTED_ANS", "user")).rejects.toMatchObject({ status: 400 });
    const gcRes = daemon.bridge.gc({ caller: "user", olderThanMs: 0 });
    expect(gcRes.removed).not.toContain(tA.taskId);
    expect(daemon.bridge.resolveTask(tA.taskId)).toBeDefined();
    avail = true;
    const gcAnsDead = Date.now() + 3_000;
    while (Date.now() < gcAnsDead && !turns.some((t) => t.sessionId === tA.sessionId && t.prompt.includes("R9T06_PROTECTED_ANS"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.some((t) => t.sessionId === tA.sessionId && t.prompt.includes("R9T06_PROTECTED_ANS"))).toBe(true);
    await waitStatus(tA.taskId, ["idle"]);

    // ---- R9-T07: Explicit post-stop send while caller slot is occupied queues cleanly with ONE generation bump (G2-R10-N02) ----
    const tStop = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r9t07-stop", cwd: workDir, prompt: "INIT_STOP" });
    await waitStatus(tStop.taskId, ["idle"]);
    await daemon.bridge.stop(tStop.taskId, { caller: "user" });
    const genAfterStop = daemon.bridge.resolveTask(tStop.taskId)!.executionGen ?? 1;
    resetTurn();
    holdTurnPrompt = "R9T07_HOLD_A";
    const pHold = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T07_HOLD_A" });
    await turnEnteredP;
    const postStopRes = await daemon.bridge.send(tStop.taskId, { caller: "user", prompt: "R9T07_AFTER_STOP" });
    expect(postStopRes.delivery).toBe("queued");
    expect(postStopRes.task.executionGen).toBe(genAfterStop + 1);
    releaseTurn();
    await pHold;
    await waitStatus(tStop.taskId, ["idle"]);
    expect(turns.filter((t) => t.sessionId === tStop.sessionId && t.prompt.includes("R9T07_AFTER_STOP"))).toHaveLength(1);

    // ---- R9-T08a: Missing adapter during follow-up drain schedules recovery so B then C execute after restore ----
    resetTurn();
    holdTurnPrompt = "R9T08A_A";
    const p8A = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T08A_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T08A_B" })).delivery).toBe("queued");
    hideAdapter = true;
    releaseTurn();
    await p8A;
    await waitStatus(tA.taskId, ["idle"]);
    hideAdapter = false;
    expect((await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T08A_C" })).delivery).toBe("queued");
    const r8aDead = Date.now() + 3_000;
    while (Date.now() < r8aDead && !turns.some((t) => t.sessionId === tA.sessionId && t.prompt.includes("R9T08A_C"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const r8aOrder = turns.filter((t) => t.sessionId === tA.sessionId).map((t) => t.prompt.match(/R9T08A_[ABC]/)?.[0]).filter(Boolean);
    expect(r8aOrder).toEqual(["R9T08A_A", "R9T08A_B", "R9T08A_C"]);

    // ---- R9-T08b: SQLite rollback during delayed initial spawn failure retries failure settlement without running prompt ----
    resetTurn();
    holdTurnPrompt = "R9T08B_HOLD";
    const p8B = daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T08B_HOLD" });
    await turnEnteredP;
    const tInitRb = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r9t08b-rb", cwd: workDir, prompt: "R9T08B_NEVER_RUN" });
    expect(tInitRb.status).toBe("queued");
    daemon.db.exec(`
      CREATE TRIGGER r9t08b_fail_once
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'failed'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r9t08b');
      END;
    `);
    avail = false;
    releaseTurn();
    await p8B;
    await new Promise((r) => setTimeout(r, 60));
    avail = true;
    daemon.db.exec(`DROP TRIGGER r9t08b_fail_once;`);
    expect(await waitStatus(tInitRb.taskId, ["failed"])).toBe("failed");
    expect(JSON.parse((daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tInitRb.taskId) as { queued_json: string }).queued_json)).toHaveLength(0);
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tInitRb.taskId) as { c: number }).c).toBe(1);
    expect(turns.some((t) => t.sessionId === tInitRb.sessionId && t.prompt.includes("R9T08B_NEVER_RUN"))).toBe(false);
    // Confirm caller slot was cleanly released after failure settlement (G2-R10-N01).
    const postRbCheck = await daemon.bridge.send(tA.taskId, { caller: "user", prompt: "R9T08B_SLOT_FREE" });
    expect(postRbCheck.delivery).toBe("resumed");
    await waitStatus(tA.taskId, ["idle"]);
  }, 25_000);

  it("closes G2-R9-04 and G2-R9-09 (R9-T04, R9-T09): slot-limited idle external send validates live target capacity before enqueueing, and manual wake() never re-POSTs a rolled-back permanent rejection", async () => {
    const root = createTempRoot("plexus-v017-g2r9-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let mode: "normal" | "missing" = "normal";
    const posts: Array<{ url: string; sessionId: string; message: string }> = [];

    const startHealthStub = async (): Promise<number> => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      return addr.port;
    };
    const portLarge = await startHealthStub();
    const portSmall = await startHealthStub();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (mode === "missing") {
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes(`:${portSmall}`)) {
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.filter((s) => s === "ks-r9-small").map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, sessions: ids.filter((s) => s === "ks-r9-perm").map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      posts.push({ url, sessionId: String(body.sessionId ?? body.hostSessionId ?? ""), message: String(body.message ?? "") });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    let holdLocal!: () => void;
    const localEnteredP = new Promise<void>((r) => {
      holdLocal = r;
    });
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((r) => {
      releaseLocal = r;
    });
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({
      harnessId: "codex",
      onTurn: async (input) => {
        if (input.prompt.includes("HOLD_SLOT")) {
          holdLocal();
          await localGate;
        }
        return { status: "completed", text: "ok" };
      },
    });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-r9-large",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portLarge}/wakeup`,
      callbackToken: "tok-r9-large-0123456789abc",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r9-perm", cwd: workDir, updatedAt: fakeNow }],
    });
    await daemon.bridges.register({
      bridgeId: "br-r9-small",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portSmall}/wakeup`,
      callbackToken: "tok-r9-small-0123456789abc",
      capabilities: { maxMessageChars: 500, maxBodyBytes: 4_096, resolveSessions: true },
      sessions: [{ hostKind: "kettu", sessionId: "ks-r9-small", cwd: workDir, updatedAt: fakeNow }],
    });

    // ---- R9-T04: Slot-limited idle external send validates REAL owner's 500-char limit BEFORE enqueueing ----
    await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r9t04-holder", cwd: workDir, prompt: "HOLD_SLOT" });
    await localEnteredP;
    const tSmall = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r9-small", cwd: workDir })).task;
    await expect(
      daemon.bridge.send(tSmall.taskId, { prompt: "X".repeat(600) }),
    ).rejects.toMatchObject({ status: 400, code: "prompt_exceeds_host_transport_limit" });
    expect(JSON.parse((daemon.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tSmall.taskId) as { queued_json: string }).queued_json)).toHaveLength(0);
    releaseLocal();
    await new Promise((r) => setTimeout(r, 80));

    // ---- R9-T09: Healthy host + manual wake() AFTER rolled-back permanent rejection NEVER re-POSTs rejected B ----
    const tPerm = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r9-perm", cwd: workDir })).task;
    await daemon.bridge.send(tPerm.taskId, { prompt: "R9PERM_A" });
    const msgPermA = posts.filter((p) => p.sessionId === "ks-r9-perm").at(-1)!.message;
    expect((await daemon.bridge.send(tPerm.taskId, { prompt: "R9PERM_B_NEVER_REPOST" })).delivery).toBe("queued");
    mode = "missing";
    daemon.db.exec(`
      CREATE TRIGGER r9t09_fail_once
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'failed'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r9t09');
      END;
    `);
    transcriptBySid["ks-r9-perm"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgPermA, complete: true },
        { pos: 2, kind: "agent", text: "R9PERM_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await new Promise((r) => setTimeout(r, 40));
    // Restore host to healthy (`normal`) BEFORE manual wake() and BEFORE dropping trigger!
    mode = "normal";
    await daemon.bridge.wake(tPerm.taskId, { caller: "user" });
    expect(posts.some((p) => p.message.includes("R9PERM_B_NEVER_REPOST"))).toBe(false);
    daemon.db.exec(`DROP TRIGGER r9t09_fail_once;`);
    const permDead = Date.now() + 3_000;
    while (Date.now() < permDead && daemon.bridge.resolveTask(tPerm.taskId)?.status !== "failed") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.bridge.resolveTask(tPerm.taskId)?.status).toBe("failed");
    expect(posts.some((p) => p.message.includes("R9PERM_B_NEVER_REPOST"))).toBe(false);
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tPerm.taskId) as { c: number }).c).toBe(1);
  }, 20_000);

  it("closes G2-R10-01, G2-R10-02, G2-R10-03, G2-R10-04, and G2-R10-07 (R10-T01, R10-T02a/b, R10-T03, R10-T04, R10-T07): slot-token rotation on initial-spawn preemption, async steer identity recheck, post-steer persistence retry without resend, failed preemption settlement, and switch_agent empty-queue guard", async () => {
    const root = createTempRoot("plexus-v017-g2r10-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let avail = true;
    let steerSupported = false;
    let holdSteer = false;
    let failResumeError: string | undefined;
    let holdFirstSpawn = false;
    let holdSpawnTaskId: string | undefined;
    let spawnEntered!: () => void;
    let spawnEnteredP = new Promise<void>((r) => {
      spawnEntered = r;
    });
    let releaseSpawn!: () => void;
    let spawnGate = new Promise<void>((r) => {
      releaseSpawn = r;
    });
    const resetSpawnGate = () => {
      spawnEnteredP = new Promise<void>((r) => {
        spawnEntered = r;
      });
      spawnGate = new Promise<void>((r) => {
        releaseSpawn = r;
      });
    };

    let steerEntered!: () => void;
    let steerEnteredP = new Promise<void>((r) => {
      steerEntered = r;
    });
    let releaseSteer!: (accepted: boolean) => void;
    let steerGate = new Promise<boolean>((r) => {
      releaseSteer = r;
    });
    const resetSteerGate = () => {
      steerEnteredP = new Promise<void>((r) => {
        steerEntered = r;
      });
      steerGate = new Promise<boolean>((r) => {
        releaseSteer = r;
      });
    };

    let holdTurnPrompt: string | undefined;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>((r) => {
      turnEntered = r;
    });
    let releaseTurn!: () => void;
    let turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const resetTurnGate = () => {
      turnEnteredP = new Promise<void>((r) => {
        turnEntered = r;
      });
      turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
    };

    let activeTurnsCount = 0;
    let peakActiveTurns = 0;
    const turns: Array<{ sessionId: string; prompt: string; aborted: boolean }> = [];
    const steerCalls: string[] = [];
    const baseSessions = new Map<string, SessionRecord>();

    const makeAdapter = (id: string): HarnessAdapter => ({
      capabilities: async () => ({
        harnessId: id,
        displayName: id,
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: [`${id}/`],
      }),
      runtime: {
        harnessId: id,
        tier: "L1",
        ownsModel: () => true,
        isAvailable: async () => avail,
        getSessionStatus: async (sid) => (failResumeError ? undefined : baseSessions.get(sid)),
        spawnSession: async (input) => {
          if (holdFirstSpawn) {
            holdFirstSpawn = false;
            spawnEntered();
            await spawnGate;
          } else if (holdSpawnTaskId && input.envOverrides?.PLEXUS_BRIDGE_TASK_ID === holdSpawnTaskId) {
            holdSpawnTaskId = undefined;
            spawnEntered();
            await spawnGate;
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: id,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `nat_${id}_${input.sessionId}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        resumeSession: async (input) => {
          if (failResumeError) {
            throw new Error(failResumeError);
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: id,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          baseSessions.set(input.sessionId, rec);
          return rec;
        },
        steerTurn: async (_sid, prompt) => {
          steerCalls.push(prompt);
          if (holdSteer) {
            steerEntered();
            return await steerGate;
          }
          return steerSupported;
        },
        sendTurn: async (input) => {
          activeTurnsCount += 1;
          peakActiveTurns = Math.max(peakActiveTurns, activeTurnsCount);
          const rec = { sessionId: input.sessionId, prompt: input.prompt, aborted: false };
          turns.push(rec);
          try {
            if (holdTurnPrompt && input.prompt.includes(holdTurnPrompt)) {
              holdTurnPrompt = undefined;
              turnEntered();
              await new Promise<void>((resolve) => {
                const onAbort = () => {
                  rec.aborted = true;
                  resolve();
                };
                input.signal?.addEventListener("abort", onAbort, { once: true });
                void turnGate.then(() => {
                  input.signal?.removeEventListener("abort", onAbort);
                  resolve();
                });
              });
              if (input.signal?.aborted) return { status: "cancelled", text: "" };
            }
            return { status: "completed", text: `ok:${input.prompt}` };
          } finally {
            activeTurnsCount -= 1;
          }
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          baseSessions.delete(sid);
        },
      },
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    daemon.registerAdapter(makeAdapter("codex"), "codex");
    daemon.registerAdapter(makeAdapter("claude"), "claude");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const waitStatus = async (taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = daemon.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return daemon.bridge.resolveTask(taskId)?.status;
    };

    // ---- R10-T01: Initial spawnSession() preempted by now=true rotates slot token so late G1 cleanup cannot free G2's slot ----
    resetSpawnGate();
    resetTurnGate();
    holdFirstSpawn = true;
    const spawnAP = daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t01-a", cwd: workDir, prompt: "R10T01_G1_INIT" });
    await spawnEnteredP;
    const tR10A = daemon.bridge.resolveTask("r10t01-a", "user")!;
    peakActiveTurns = 0;
    holdTurnPrompt = "R10T01_G2";
    const g2Res = await daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T01_G2", now: true });
    expect(g2Res.delivery).toBe("resumed");
    await turnEnteredP;
    const tR10B = await daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t01-b", cwd: workDir, prompt: "R10T01_B" });
    expect(tR10B.status).toBe("queued");
    // Release late G1 spawnSession -> G1 exits via `accepted === false` calling releaseActiveSlot(oldToken).
    releaseSpawn();
    await spawnAP;
    await new Promise((r) => setTimeout(r, 60));
    expect(turns.some((t) => t.sessionId === tR10B.sessionId && t.prompt.includes("R10T01_B"))).toBe(false);
    releaseTurn();
    await waitStatus(tR10A.taskId, ["idle"]);
    await waitStatus(tR10B.taskId, ["idle"]);
    expect(turns.some((t) => t.sessionId === tR10B.sessionId && t.prompt.includes("R10T01_B"))).toBe(true);
    expect(peakActiveTurns).toBe(1);

    // ---- R10-T02a: Late steerTurn() returning false after A finished & D took the sole slot queues C instead of exceeding limit ----
    peakActiveTurns = 0;
    resetTurnGate();
    resetSteerGate();
    holdTurnPrompt = "R10T02A_A";
    const p2aA = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T02A_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tR10B.taskId, { caller: "user", prompt: "R10T02A_D", now: false })).delivery).toBe("queued");
    holdSteer = true;
    const p2aC = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T02A_C", now: true });
    await steerEnteredP;
    // Prepare next gate to hold D inside sendTurn().
    const releaseA = releaseTurn;
    resetTurnGate();
    holdTurnPrompt = "R10T02A_D";
    releaseA();
    await p2aA;
    await turnEnteredP;
    // Now D is running in the sole slot; resolve late steer for A to false.
    holdSteer = false;
    releaseSteer(false);
    const r2aC = await p2aC;
    expect(r2aC.delivery).toBe("queued");
    expect(turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T02A_C"))).toBe(false);
    releaseTurn();
    await waitStatus(tR10B.taskId, ["idle"]);
    await waitStatus(tR10A.taskId, ["idle"]);
    expect(turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T02A_C"))).toBe(true);
    expect(peakActiveTurns).toBe(1);

    // ---- R10-T02b: Late steerTurn() returning false after A ended & same loop started queued B must NOT cancel B ----
    peakActiveTurns = 0;
    resetTurnGate();
    resetSteerGate();
    holdTurnPrompt = "R10T02B_A";
    const p2bA = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T02B_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T02B_B", now: false })).delivery).toBe("queued");
    holdSteer = true;
    const p2bC = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T02B_C", now: true });
    await steerEnteredP;
    const release2bA = releaseTurn;
    resetTurnGate();
    holdTurnPrompt = "R10T02B_B";
    release2bA();
    await turnEnteredP;
    // Queued B is genuinely active now; resolve stale steer for A to false.
    holdSteer = false;
    releaseSteer(false);
    const r2bC = await p2bC;
    expect(r2bC.delivery).toBe("queued");
    releaseTurn();
    await p2bA;
    await waitStatus(tR10A.taskId, ["idle"]);
    const rec2bB = turns.find((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T02B_B"));
    expect(rec2bB?.aborted).toBe(false);
    const order2b = turns.filter((t) => t.sessionId === tR10A.sessionId).map((t) => t.prompt.match(/R10T02B_[ABC]/)?.[0]).filter(Boolean);
    expect(order2b).toEqual(["R10T02B_A", "R10T02B_B", "R10T02B_C"]);
    expect(peakActiveTurns).toBe(1);

    // ---- R10-T03: Accepted steerTurn() followed by SQLite `steered` event failure retries persistence WITHOUT re-dispatch ----
    steerSupported = true;
    holdSteer = false;
    steerCalls.length = 0;
    resetTurnGate();
    holdTurnPrompt = "R10T03_A";
    const p3A = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T03_A" });
    await turnEnteredP;
    daemon.db.exec(`
      CREATE TRIGGER r10t03_steer_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'steered'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r10t03');
      END;
    `);
    const p3C = await daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T03_C_ONCE", now: true });
    expect(p3C.delivery).toBe("steered");
    expect(steerCalls.filter((s) => s.includes("R10T03_C_ONCE"))).toHaveLength(1);
    expect(turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T03_C_ONCE"))).toBe(false);
    expect(turns.find((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T03_A"))?.aborted).toBe(false);
    daemon.db.exec(`DROP TRIGGER r10t03_steer_fail;`);
    // Wait BEFORE releasing A so independent retry timer (NOT finally flush) proves persistence (G2-R11-N01)!
    const steerDead = Date.now() + 3_000;
    while (
      Date.now() < steerDead &&
      (daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered'`).get(tR10A.taskId) as { c: number }).c < 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.bridge.resolveTask(tR10A.taskId)?.status).toBe("running");
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered'`).get(tR10A.taskId) as { c: number }).c).toBe(1);
    expect(daemon.transcripts.list(tR10A.sessionId).filter((e) => e.kind === "user_message" && e.text?.includes("R10T03_C_ONCE"))).toHaveLength(1);
    releaseTurn();
    await p3A;
    await waitStatus(tR10A.taskId, ["idle"]);
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered'`).get(tR10A.taskId) as { c: number }).c).toBe(1);
    expect(steerCalls.filter((s) => s.includes("R10T03_C_ONCE"))).toHaveLength(1);
    expect(turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T03_C_ONCE"))).toBe(false);

    // ---- R10-T04: Failed local preemption NEVER leaves task orphaned in `running` ----
    // (a) With queued B + resumeSession() throw -> `interrupted`, session `idle`, B recovers!
    steerSupported = false;
    resetTurnGate();
    holdTurnPrompt = "R10T04A_A";
    const p4aA = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04A_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04A_B", now: false })).delivery).toBe("queued");
    failResumeError = "r10t04a_resume_boom";
    await expect(daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04A_C", now: true })).rejects.toThrow("r10t04a_resume_boom");
    await p4aA;
    expect(daemon.bridge.resolveTask(tR10A.taskId)?.status).toBe("interrupted");
    expect(daemon.sessions.get(tR10A.sessionId)?.status).toBe("idle");
    failResumeError = undefined;
    const wait4aDead = Date.now() + 3_000;
    while (Date.now() < wait4aDead && !turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T04A_B"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T04A_B"))).toBe(true);
    await waitStatus(tR10A.taskId, ["idle"]);

    // (b) With queued B + `turn_started` SQLite rollback -> `interrupted`, drop trigger, B recovers!
    resetTurnGate();
    holdTurnPrompt = "R10T04B_A";
    const p4bA = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04B_A" });
    await turnEnteredP;
    expect((await daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04B_B", now: false })).delivery).toBe("queued");
    daemon.db.exec(`
      CREATE TRIGGER r10t04b_turn_started_fail
      BEFORE INSERT ON plexus_bridge_events
      WHEN NEW.kind = 'turn_started'
      BEGIN
        SELECT RAISE(ABORT, 'inject_r10t04b');
      END;
    `);
    await expect(daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04B_C", now: true })).rejects.toThrow(/inject_r10t04b/);
    await p4bA;
    expect(daemon.bridge.resolveTask(tR10A.taskId)?.status).toBe("interrupted");
    daemon.db.exec(`DROP TRIGGER r10t04b_turn_started_fail;`);
    const wait4bDead = Date.now() + 3_000;
    while (Date.now() < wait4bDead && !turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T04B_B"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.some((t) => t.sessionId === tR10A.sessionId && t.prompt.includes("R10T04B_B"))).toBe(true);
    await waitStatus(tR10A.taskId, ["idle"]);

    // (c) With empty queue + resumeSession() throw -> `failed`, session `failed` (never stuck `running`)!
    resetTurnGate();
    holdTurnPrompt = "R10T04C_A";
    const p4cA = daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04C_A" });
    await turnEnteredP;
    failResumeError = "r10t04c_empty_boom";
    await expect(daemon.bridge.send(tR10A.taskId, { caller: "user", prompt: "R10T04C_C", now: true })).rejects.toThrow("r10t04c_empty_boom");
    await p4cA;
    expect(daemon.bridge.resolveTask(tR10A.taskId)?.status).toBe("failed");
    expect(daemon.sessions.get(tR10A.sessionId)?.status).toBe("failed");
    failResumeError = undefined;

    // ---- R10-T07: switch_agent MUST reject with 409 while idle task holds answered durable reply H + retry timer ----
    const qSw = daemon.bridge.ask({ caller: `task:${tR10B.taskId}`, question: "Q_R10T07" });
    avail = false;
    await expect(daemon.bridge.reply(qSw.qid, "R10T07_H_ANS", "user")).rejects.toMatchObject({ status: 400 });
    const genBeforeSw = daemon.bridge.resolveTask(tR10B.taskId)!.executionGen ?? 1;
    avail = true;
    await expect(
      daemon.bridge.switchAgent(tR10B.taskId, { caller: "user", harnessId: "claude" }),
    ).rejects.toMatchObject({ status: 409, code: "bridge_task_busy" });
    expect(daemon.bridge.resolveTask(tR10B.taskId)!.executionGen).toBe(genBeforeSw);
    const swAnsDead = Date.now() + 3_000;
    while (Date.now() < swAnsDead && !turns.some((t) => t.sessionId === tR10B.sessionId && t.prompt.includes("R10T07_H_ANS"))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(turns.some((t) => t.sessionId === tR10B.sessionId && t.prompt.includes("R10T07_H_ANS"))).toBe(true);
    await waitStatus(tR10B.taskId, ["idle"]);
  }, 30_000);

  it("closes G2-R10-05 (R10-T05a/b/c): persisted initial-spawn failure settlements block manual wake(), survive daemon restart, and protect direct spawn() rollbacks", async () => {
    const makeLocalHarness = (state: { avail: boolean; failSpawn?: string; turns: Array<{ sessionId: string; prompt: string }>; holdPrompt?: string; onHold?: () => void; holdGate?: Promise<void> }): HarnessAdapter => {
      const sessions = new Map<string, SessionRecord>();
      return {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "codex",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => state.avail,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            if (state.failSpawn) throw new Error(state.failSpawn);
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: `nat_r10t05_${input.sessionId}`,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: input.nativeSessionId,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            state.turns.push({ sessionId: input.sessionId, prompt: input.prompt });
            if (state.holdPrompt && input.prompt.includes(state.holdPrompt)) {
              state.holdPrompt = undefined;
              state.onHold?.();
              await state.holdGate;
            }
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            sessions.delete(sid);
          },
        },
      };
    };

    const waitStatus = async (d: PlexusDaemon, taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = d.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(taskId)?.status;
    };

    // ---- R10-T05a & R10-T05c: manual wake() + direct spawn() failure rollback ----
    const rootA = createTempRoot("plexus-v017-g2r10-init-a-");
    const workA = join(rootA, "workspace");
    mkdirSync(workA, { recursive: true });
    let onHoldA!: () => void;
    const holdEnteredA = new Promise<void>((r) => { onHoldA = r; });
    let relHoldA!: () => void;
    const gateA = new Promise<void>((r) => { relHoldA = r; });
    const stateA = { avail: true, failSpawn: undefined as string | undefined, turns: [] as Array<{ sessionId: string; prompt: string }>, holdPrompt: "HOLD_5A" as string | undefined, onHold: onHoldA, holdGate: gateA };
    const dA = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(rootA, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    dA.registerAdapter(makeLocalHarness(stateA), "codex");
    await dA.start();
    cleanups.push(() => dA.stop());

    const holderA = await dA.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t05-holder", cwd: workA, prompt: "HOLD_5A" });
    await holdEnteredA;
    const t5a = await dA.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t05a", cwd: workA, prompt: "R10T05A_NEVER_RUN" });
    expect(t5a.status).toBe("queued");
    dA.db.exec(`CREATE TRIGGER r10t05_fail_once BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r10t05'); END;`);
    stateA.avail = false;
    relHoldA();
    await waitStatus(dA, holderA.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 50));
    stateA.avail = true;
    const wake5a = await dA.bridge.wake(t5a.taskId, { caller: "user" });
    expect(wake5a.woke).toBe(false);
    expect(wake5a.delivery).toBe("already_claimed");
    expect(stateA.turns.some((t) => t.sessionId === t5a.sessionId && t.prompt.includes("R10T05A_NEVER_RUN"))).toBe(false);
    dA.db.exec(`DROP TRIGGER r10t05_fail_once;`);
    expect(await waitStatus(dA, t5a.taskId, ["failed"])).toBe("failed");
    expect(stateA.turns.some((t) => t.sessionId === t5a.sessionId && t.prompt.includes("R10T05A_NEVER_RUN"))).toBe(false);
    expect((dA.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(t5a.taskId) as { c: number }).c).toBe(1);

    // R10-T05c: direct initial spawn() failure rollback persists `bridge_init_fail:<id>:1` and settles without executing prompt
    dA.db.exec(`CREATE TRIGGER r10t05c_fail_once BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r10t05c'); END;`);
    stateA.failSpawn = "r10t05c_spawn_boom";
    await expect(
      dA.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t05c", cwd: workA, prompt: "R10T05C_NEVER_RUN" }),
    ).rejects.toThrow("r10t05c_spawn_boom");
    const t5c = dA.bridge.resolveTask("r10t05c", "user")!;
    expect(dA.db.getMeta(`bridge_init_fail:${t5c.taskId}:1`)).toBeDefined();
    stateA.failSpawn = undefined;
    dA.db.exec(`DROP TRIGGER r10t05c_fail_once;`);
    expect(await waitStatus(dA, t5c.taskId, ["failed"])).toBe("failed");
    expect(JSON.parse((dA.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(t5c.taskId) as { queued_json: string }).queued_json)).toHaveLength(0);
    expect(stateA.turns.some((t) => t.sessionId === t5c.sessionId && t.prompt.includes("R10T05C_NEVER_RUN"))).toBe(false);

    // ---- R10-T05b: Rolled-back delayed initial failure survives daemon restart and settles to `failed` ----
    const rootB = createTempRoot("plexus-v017-g2r10-init-b-");
    const workB = join(rootB, "workspace");
    mkdirSync(workB, { recursive: true });
    let onHoldB!: () => void;
    const holdEnteredB = new Promise<void>((r) => { onHoldB = r; });
    let relHoldB!: () => void;
    const gateB = new Promise<void>((r) => { relHoldB = r; });
    const stateB1 = { avail: true, turns: [] as Array<{ sessionId: string; prompt: string }>, holdPrompt: "HOLD_5B" as string | undefined, onHold: onHoldB, holdGate: gateB };
    const pathsB = resolvePlexusPaths({ plexusHome: join(rootB, ".plexus") });
    const dB1 = new PlexusDaemon({ paths: pathsB, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
    dB1.registerAdapter(makeLocalHarness(stateB1), "codex");
    await dB1.start();
    const holderB = await dB1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t05b-holder", cwd: workB, prompt: "HOLD_5B" });
    await holdEnteredB;
    const t5b = await dB1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r10t05b", cwd: workB, prompt: "R10T05B_NEVER_RUN" });
    dB1.db.exec(`CREATE TRIGGER r10t05b_fail_once BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r10t05b'); END;`);
    stateB1.avail = false;
    relHoldB();
    await waitStatus(dB1, holderB.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 60));
    expect(dB1.db.getMeta(`bridge_init_fail:${t5b.taskId}:1`)).toBeDefined();
    dB1.db.exec(`DROP TRIGGER r10t05b_fail_once;`);
    await dB1.stop();

    const stateB2 = { avail: true, turns: [] as Array<{ sessionId: string; prompt: string }> };
    const dB2 = new PlexusDaemon({ paths: pathsB, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
    dB2.registerAdapter(makeLocalHarness(stateB2), "codex");
    await dB2.start();
    cleanups.push(() => dB2.stop());
    expect(await waitStatus(dB2, t5b.taskId, ["failed"])).toBe("failed");
    expect(JSON.parse((dB2.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(t5b.taskId) as { queued_json: string }).queued_json)).toHaveLength(0);
    expect((dB2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(t5b.taskId) as { c: number }).c).toBe(1);
    expect(stateB2.turns.some((t) => t.sessionId === t5b.sessionId && t.prompt.includes("R10T05B_NEVER_RUN"))).toBe(false);
  }, 25_000);

  it("closes G2-R10-06 and G2-R10-08 (R10-T06, R10-T08): pre-queued wake() re-checks permanent rejection inside task lane, and cancelled external resume validates exact target executionGen JSON byte budget across 9->10 and 99->100", async () => {
    const root = createTempRoot("plexus-v017-g2r10-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let mode: "normal" | "missing" = "normal";
    let gateNextResolveProbe = false;
    let probeEntered!: () => void;
    let probeEnteredP = new Promise<void>((r) => { probeEntered = r; });
    let releaseProbe!: () => void;
    let probeGate = new Promise<void>((r) => { releaseProbe = r; });
    let gateLaneResolveProbe = false;
    let laneEntered!: () => void;
    let laneEnteredP = new Promise<void>((r) => { laneEntered = r; });
    let releaseLane!: () => void;
    let laneGate = new Promise<void>((r) => { releaseLane = r; });
    const posts: Array<{ url: string; sessionId: string; message: string; rawBody: string }> = [];

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const rawBody = init?.body ? String(init.body) : "{}";
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (ids.includes("ks-r10-race")) {
          if (gateNextResolveProbe) {
            gateNextResolveProbe = false;
            probeEntered();
            await probeGate;
          } else if (gateLaneResolveProbe) {
            gateLaneResolveProbe = false;
            laneEntered();
            await laneGate;
          }
        }
        if (mode === "missing") {
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      posts.push({ url, sessionId: String(body.sessionId ?? body.hostSessionId ?? ""), message: String(body.message ?? ""), rawBody });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    let holdLocal!: () => void;
    let localEnteredP = new Promise<void>((r) => { holdLocal = r; });
    let releaseLocal!: () => void;
    let localGate = new Promise<void>((r) => { releaseLocal = r; });
    const resetLocalGate = () => {
      localEnteredP = new Promise<void>((r) => { holdLocal = r; });
      localGate = new Promise<void>((r) => { releaseLocal = r; });
    };

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({
      harnessId: "codex",
      onTurn: async (input) => {
        if (input.prompt.includes("HOLD_EXT_SLOT")) {
          holdLocal();
          await localGate;
        }
        return { status: "completed", text: "ok" };
      },
    });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-r10-kettu",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${addr.port}/wakeup`,
      callbackToken: "tok-r10-kettu-0123456789abc",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-r10-race", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r10-b9", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r10-b99", cwd: workDir, updatedAt: fakeNow },
      ],
    });

    // ---- R10-T06: Pre-queued wake() re-checks permanent rejection INSIDE `bridge-task:${taskId}` lane ----
    const tRace = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r10-race", cwd: workDir })).task;
    await daemon.bridge.send(tRace.taskId, { prompt: "R10T06_A" });
    const msgRaceA = posts.filter((p) => p.sessionId === "ks-r10-race").at(-1)!.message;
    expect((await daemon.bridge.send(tRace.taskId, { prompt: "R10T06_B_NEVER_REPOST" })).delivery).toBe("queued");

    mode = "missing";
    gateNextResolveProbe = true;
    transcriptBySid["ks-r10-race"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgRaceA, complete: true },
        { pos: 2, kind: "agent", text: "R10T06_A_DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    const verifyP = daemon.bridge.runExternalDispatchVerificationOnce();
    await probeEnteredP;

    // Hold `bridge-task:${tRace.taskId}` lane via send(D) inside validateTargetCapacityLive.
    gateLaneResolveProbe = true;
    const sendDP = daemon.bridge.send(tRace.taskId, { prompt: "R10T06_D" });
    await laneEnteredP;

    // Invoke wake() while B is NOT yet permanently rejected (pre-lane check passes, wake waits on lane D).
    const wakeRaceP = daemon.bridge.wake(tRace.taskId, { caller: "user" });
    await new Promise((r) => setTimeout(r, 30));

    // Inject rollback trigger, release B's probe -> permanent rejection recorded in memory + SQLite!
    daemon.db.exec(`CREATE TRIGGER r10t06_fail_once BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r10t06'); END;`);
    releaseProbe();
    await verifyP;
    await new Promise((r) => setTimeout(r, 40));

    // Restore healthy host & release lane D -> D queues cleanly AND queued wake() inside lane MUST NOT re-POST B (G2-R11-N01)!
    mode = "normal";
    releaseLane();
    const sendDRes = await sendDP;
    expect(sendDRes.delivery).toBe("queued");
    const wakeRaceRes = await wakeRaceP;
    expect(wakeRaceRes.woke).toBe(false);
    expect(wakeRaceRes.delivery).toBe("already_claimed");
    expect(posts.some((p) => p.message.includes("R10T06_B_NEVER_REPOST"))).toBe(false);

    daemon.db.exec(`DROP TRIGGER r10t06_fail_once;`);
    const raceDead = Date.now() + 3_000;
    while (Date.now() < raceDead && daemon.bridge.resolveTask(tRace.taskId)?.status !== "failed") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.bridge.resolveTask(tRace.taskId)?.status).toBe("failed");
    expect(posts.some((p) => p.message.includes("R10T06_B_NEVER_REPOST"))).toBe(false);
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tRace.taskId) as { c: number }).c).toBe(1);
    await daemon.bridge.stop(tRace.taskId, { caller: "user" });

    // ---- R10-T08: Exact JSON UTF-8 byte boundary across cancelled external resume 9->10 and 99->100 ----
    const buildExactPromptForGen = (hostSessionId: string, taskId: string, gen: number, targetTotalBodyBytes: number): string => {
      const envBytes = computeJsonEnvelopeOverheadBytes({
        wakeId: "bridge-dispatch:dsp_000000000000",
        eventSeq: 0,
        eventType: "bridge.dispatch",
        ownerHost: "kettu",
        sessionId: hostSessionId,
        message: "",
        metadata: { dispatchId: "dsp_000000000000", taskId, executionGen: gen },
      });
      // `finalOutboundText = prompt + "\n\n<!-- plexus-dispatch:dsp_000000000000 -->"`
      const markerSuffix = "\n\n<!-- plexus-dispatch:dsp_000000000000 -->";
      const budgetForSerializedMsg = targetTotalBodyBytes - envBytes;
      const suffixBytes = measureUtf8Bytes(JSON.stringify(markerSuffix)) - 2;
      const promptBytes = budgetForSerializedMsg - 2 - suffixBytes;
      const cjkCount = Math.floor(promptBytes / 3);
      const asciiRem = promptBytes - cjkCount * 3;
      return "中".repeat(cjkCount) + "a".repeat(asciiRem);
    };

    for (const [sid, baseGen] of [["ks-r10-b9", 9], ["ks-r10-b99", 99]] as const) {
      const tBound = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: sid, cwd: workDir })).task;
      daemon.db.run(
        `UPDATE plexus_bridge_tasks SET status = 'cancelled', execution_gen = ?, queued_json = '[]' WHERE task_id = ?`,
        baseGen,
        tBound.taskId,
      );
      resetLocalGate();
      const holderName = `r10t08-h-${baseGen}`;
      const hSpawnP = daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: holderName, cwd: workDir, prompt: "HOLD_EXT_SLOT" });
      await localEnteredP;

      // Exact 262,144 bytes at `baseGen` => 262,145 bytes at `baseGen + 1` -> MUST reject 400 before enqueue!
      const overPrompt = buildExactPromptForGen(sid, tBound.taskId, baseGen, 262_144);
      await expect(
        daemon.bridge.send(tBound.taskId, { prompt: overPrompt }),
      ).rejects.toMatchObject({ status: 400, code: "prompt_exceeds_host_transport_limit" });
      const rowAfterReject = daemon.db.prepare(`SELECT execution_gen, queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tBound.taskId) as { execution_gen: number; queued_json: string };
      expect(rowAfterReject.execution_gen).toBe(baseGen);
      expect(JSON.parse(rowAfterReject.queued_json)).toHaveLength(0);

      // Exact 262,144 bytes at `baseGen + 1` -> MUST queue cleanly and dispatch exact 262,144-byte JSON body!
      const fitPrompt = buildExactPromptForGen(sid, tBound.taskId, baseGen + 1, 262_144);
      const qRes = await daemon.bridge.send(tBound.taskId, { prompt: fitPrompt });
      expect(qRes.delivery).toBe("queued");
      expect(qRes.task.executionGen).toBe(baseGen + 1);

      releaseLocal();
      await hSpawnP;
      const postDead = Date.now() + 3_000;
      while (Date.now() < postDead && !posts.some((p) => p.sessionId === sid)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const dispatched = posts.find((p) => p.sessionId === sid);
      expect(dispatched).toBeDefined();
      expect(measureUtf8Bytes(dispatched!.rawBody)).toBe(262_144);
      await daemon.bridge.stop(tBound.taskId, { caller: "user" });
      await new Promise((r) => setTimeout(r, 30));
    }
  }, 25_000);

  it("closes G2-R11-01, G2-R11-02, G2-R11-03 (local), G2-R11-04, and G2-R11-05 (R11-T01..T05): late steer=true turn binding, steer persistence across preemption & stop, atomic meta deletion rollback, hard-blocked direct send during pending settlement, and monotonic turn boundaries", async () => {
    const makeLocalAdapter = (state: {
      avail: boolean;
      steerMode: "true" | "false" | "hold";
      failSpawn?: string;
      failResume?: string;
      holdFirstSpawn?: boolean;
      holdTurnPrompt?: string;
      onSpawnEntered?: () => void;
      spawnGate?: Promise<void>;
      onTurnEntered?: () => void;
      turnGate?: Promise<void>;
      onSteerEntered?: () => void;
      steerGate?: Promise<boolean>;
      turns: Array<{ sessionId: string; prompt: string; aborted: boolean }>;
      steerCalls: string[];
    }): HarnessAdapter => {
      const sessions = new Map<string, SessionRecord>();
      return {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "codex",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => state.avail,
          getSessionStatus: async (sid) => (state.failResume ? undefined : sessions.get(sid)),
          spawnSession: async (input) => {
            if (state.holdFirstSpawn) {
              state.holdFirstSpawn = false;
              state.onSpawnEntered?.();
              await state.spawnGate;
            }
            if (state.failSpawn) throw new Error(state.failSpawn);
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: `nat_r11_${input.sessionId}`,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            if (state.failResume) throw new Error(state.failResume);
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: input.nativeSessionId,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          steerTurn: async (_sid, prompt) => {
            state.steerCalls.push(prompt);
            if (state.steerMode === "hold") {
              state.onSteerEntered?.();
              return await state.steerGate!;
            }
            return state.steerMode === "true";
          },
          sendTurn: async (input) => {
            const rec = { sessionId: input.sessionId, prompt: input.prompt, aborted: false };
            state.turns.push(rec);
            if (state.holdTurnPrompt && input.prompt.includes(state.holdTurnPrompt)) {
              state.holdTurnPrompt = undefined;
              state.onTurnEntered?.();
              await new Promise<void>((resolve) => {
                const onAbort = () => {
                  rec.aborted = true;
                  resolve();
                };
                input.signal?.addEventListener("abort", onAbort, { once: true });
                void state.turnGate?.then(() => {
                  input.signal?.removeEventListener("abort", onAbort);
                  resolve();
                });
              });
              if (input.signal?.aborted) return { status: "cancelled", text: "" };
            }
            return { status: "completed", text: `ok:${input.prompt}` };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            sessions.delete(sid);
          },
        },
      };
    };

    const waitStatus = async (d: PlexusDaemon, taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = d.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(taskId)?.status;
    };

    const root = createTempRoot("plexus-v017-g2r11-local-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let releaseTurn!: () => void;
    let turnEntered!: () => void;
    let turnEnteredP = new Promise<void>((r) => { turnEntered = r; });
    let releaseSteer!: (accepted: boolean) => void;
    let steerEntered!: () => void;
    let steerEnteredP = new Promise<void>((r) => { steerEntered = r; });
    let releaseSpawn!: () => void;
    let spawnEntered!: () => void;
    let spawnEnteredP = new Promise<void>((r) => { spawnEntered = r; });
    const state = {
      avail: true,
      steerMode: "false" as "true" | "false" | "hold",
      failSpawn: undefined as string | undefined,
      failResume: undefined as string | undefined,
      holdFirstSpawn: false,
      holdTurnPrompt: undefined as string | undefined,
      onSpawnEntered: () => spawnEntered(),
      spawnGate: new Promise<void>((r) => { releaseSpawn = r; }),
      onTurnEntered: () => turnEntered(),
      turnGate: new Promise<void>((r) => { releaseTurn = r; }),
      onSteerEntered: () => steerEntered(),
      steerGate: new Promise<boolean>((r) => { releaseSteer = r; }),
      turns: [] as Array<{ sessionId: string; prompt: string; aborted: boolean }>,
      steerCalls: [] as string[],
    };
    const resetTurn = () => {
      turnEnteredP = new Promise<void>((r) => { turnEntered = r; });
      state.turnGate = new Promise<void>((r) => { releaseTurn = r; });
    };
    const resetSteer = () => {
      steerEnteredP = new Promise<void>((r) => { steerEntered = r; });
      state.steerGate = new Promise<boolean>((r) => { releaseSteer = r; });
    };

    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const d1 = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    d1.registerAdapter(makeLocalAdapter(state), "codex");
    await d1.start();

    const tA = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r11-a", cwd: workDir, prompt: "INIT_A" });
    await waitStatus(d1, tA.taskId, ["idle"]);

    // ---- R11-T01: Late steerTurn()===true after A ended & B started binds C strictly to turn A ----
    resetTurn();
    resetSteer();
    state.holdTurnPrompt = "R11T01_A";
    const p1A = d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T01_A" });
    await turnEnteredP;
    const turnNumA = d1.bridge.resolveTask(tA.taskId)!.lastTurnSeq!;
    expect((await d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T01_B", now: false })).delivery).toBe("queued");
    state.steerMode = "hold";
    const p1C = d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T01_C_LATE_TRUE", now: true });
    await steerEnteredP;
    const rel1A = releaseTurn;
    resetTurn();
    state.holdTurnPrompt = "R11T01_B";
    rel1A();
    await turnEnteredP;
    const turnNumB = d1.bridge.resolveTask(tA.taskId)!.lastTurnSeq!;
    expect(turnNumB).toBe(turnNumA + 1);
    releaseSteer(true);
    const r1C = await p1C;
    expect(r1C.delivery).toBe("steered");
    releaseTurn();
    await p1A;
    await waitStatus(d1, tA.taskId, ["idle"]);
    const hist1 = d1.bridge.getHistory(tA.taskId, { caller: "user", limit: 20 }).turns;
    expect(hist1.find((t) => t.turn === turnNumA)?.user).toContain("R11T01_C_LATE_TRUE");
    expect(hist1.find((t) => t.turn === turnNumB)?.user ?? "").not.toContain("R11T01_C_LATE_TRUE");
    expect(state.steerCalls.filter((s) => s.includes("R11T01_C_LATE_TRUE"))).toHaveLength(1);
    const evt1 = d1.db.prepare(`SELECT turn FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T01_C_LATE_TRUE%'`).get(tA.taskId) as { turn: number };
    expect(evt1.turn).toBe(turnNumA);

    // ---- R11-T02a: Pending steer survives subsequent preemption (G1->G2) and commits strictly once ----
    resetTurn();
    state.steerMode = "true";
    state.holdTurnPrompt = "R11T02A_A";
    const p2aA = d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T02A_A" });
    await turnEnteredP;
    const turn2a = d1.bridge.resolveTask(tA.taskId)!.lastTurnSeq!;
    d1.db.exec(`CREATE TRIGGER r11t02_block BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'steered' BEGIN SELECT RAISE(ABORT, 'inject_r11t02'); END;`);
    expect((await d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T02A_C_SURVIVE", now: true })).delivery).toBe("steered");
    state.steerMode = "false";
    // Preempt A immediately BEFORE retry timer fires!
    await d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T02A_D_PREEMPT", now: true });
    await p2aA;
    await waitStatus(d1, tA.taskId, ["idle"]);
    d1.db.exec(`DROP TRIGGER r11t02_block;`);
    const dead2a = Date.now() + 3_000;
    while (
      Date.now() < dead2a &&
      (d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T02A_C_SURVIVE%'`).get(tA.taskId) as { c: number }).c < 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T02A_C_SURVIVE%'`).get(tA.taskId) as { c: number }).c).toBe(1);
    expect((d1.db.prepare(`SELECT turn FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T02A_C_SURVIVE%'`).get(tA.taskId) as { turn: number }).turn).toBe(turn2a);
    // ---- R11-T05a: Successful preemption emitted explicit `cancelled` boundary on turn2a ----
    const hist2a = d1.bridge.getHistory(tA.taskId, { caller: "user", limit: 20 }).turns;
    expect(hist2a.find((t) => t.turn === turn2a)?.status).toBe("cancelled");
    expect(hist2a.find((t) => t.turn === turn2a + 1)?.status).toBe("completed");

    // ---- R11-T02b + R11-T03 (steer): Pending steer survives `stop()` AND meta DELETE failure rolls back atomically ----
    resetTurn();
    state.steerMode = "true";
    state.holdTurnPrompt = "R11T02B_A";
    const p2bA = d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T02B_A" });
    await turnEnteredP;
    d1.db.exec(`CREATE TRIGGER r11t03_del_steer BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_pending_steer:%' BEGIN SELECT RAISE(ABORT, 'inject_del_steer'); END;`);
    d1.db.exec(`CREATE TRIGGER r11t02b_block BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'steered' BEGIN SELECT RAISE(ABORT, 'inject_r11t02b'); END;`);
    expect((await d1.bridge.send(tA.taskId, { caller: "user", prompt: "R11T02B_C_STOP", now: true })).delivery).toBe("steered");
    d1.db.exec(`DROP TRIGGER r11t02b_block;`);
    await d1.bridge.stop(tA.taskId, { caller: "user" });
    await p2bA;
    await new Promise((r) => setTimeout(r, 200));
    // While meta DELETE trigger is active, business tx MUST roll back completely (0 committed steered events)!
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T02B_C_STOP%'`).get(tA.taskId) as { c: number }).c).toBe(0);
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_pending_steer:${tA.taskId}:%`) as { c: number }).c).toBe(1);
    d1.db.exec(`DROP TRIGGER r11t03_del_steer;`);
    const dead2b = Date.now() + 3_000;
    while (
      Date.now() < dead2b &&
      (d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T02B_C_STOP%'`).get(tA.taskId) as { c: number }).c < 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R11T02B_C_STOP%'`).get(tA.taskId) as { c: number }).c).toBe(1);
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_pending_steer:${tA.taskId}:%`) as { c: number }).c).toBe(0);

    // ---- R11-T04 + R11-T03 (init_fail): Direct send(now:true) hard-blocked 503 while init_fail unresolved; meta DELETE rollback keeps status queued ----
    d1.db.exec(`CREATE TRIGGER r11t04_fail_block BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r11t04'); END;`);
    d1.db.exec(`CREATE TRIGGER r11t03_del_init BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_init_fail:%' BEGIN SELECT RAISE(ABORT, 'inject_del_init'); END;`);
    state.failSpawn = "r11t04_spawn_boom";
    await expect(d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r11-init", cwd: workDir, prompt: "R11T04_INIT_NEVER" })).rejects.toThrow("r11t04_spawn_boom");
    const tInit = d1.bridge.resolveTask("r11-init", "user")!;
    state.failSpawn = undefined;
    // Direct urgent send MUST be hard-blocked with 503 while init_fail stays unresolved!
    await expect(d1.bridge.send(tInit.taskId, { caller: "user", prompt: "R11T04_D_URGENT", now: true })).rejects.toMatchObject({ status: 503, code: "bridge_pending_settlement_unresolved" });
    d1.db.exec(`DROP TRIGGER r11t04_fail_block;`);
    await new Promise((r) => setTimeout(r, 200));
    // Meta DELETE trigger rolled back the entire init_fail tx!
    expect(d1.bridge.resolveTask(tInit.taskId)?.status).toBe("queued");
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tInit.taskId) as { c: number }).c).toBe(0);
    expect(d1.db.getMeta(`bridge_init_fail:${tInit.taskId}:1`)).toBeDefined();
    d1.db.exec(`DROP TRIGGER r11t03_del_init;`);
    expect(await waitStatus(d1, tInit.taskId, ["failed"])).toBe("failed");
    expect(d1.db.getMeta(`bridge_init_fail:${tInit.taskId}:1`)).toBeUndefined();
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tInit.taskId) as { c: number }).c).toBe(1);
    // Once settled cleanly, explicit send(D, now:true) succeeds and remains `idle` past the original retry window (G2-R12-N01).
    expect((await d1.bridge.send(tInit.taskId, { caller: "user", prompt: "R11T04_D_URGENT", now: true })).delivery).toBe("resumed");
    await waitStatus(d1, tInit.taskId, ["idle"]);
    await new Promise((r) => setTimeout(r, 250));
    expect(d1.bridge.resolveTask(tInit.taskId)?.status).toBe("idle");
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tInit.taskId) as { c: number }).c).toBe(1);
    expect(state.turns.filter((t) => t.prompt.includes("R11T04_D_URGENT"))).toHaveLength(1);
    expect(d1.db.getMeta(`bridge_init_fail:${tInit.taskId}:1`)).toBeUndefined();

    // ---- R11-T05b + R11-T03 (preempt_fail) + G2-R11-N01 (R10-T04 double rollback across restart): ----
    state.steerMode = "false";
    state.holdFirstSpawn = true;
    const spawn5bP = d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r11-preempt-init", cwd: workDir, prompt: "R11T05B_INIT" });
    await spawnEnteredP;
    const tPreInit = d1.bridge.resolveTask("r11-preempt-init", "user")!;
    expect(tPreInit.lastTurnSeq).toBe(0);
    // Block `interrupted` event so preemption failure rolls back -> persists `bridge_preempt_fail:`!
    d1.db.exec(`CREATE TRIGGER r11t05_int_block BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'interrupted' BEGIN SELECT RAISE(ABORT, 'inject_r11t05'); END;`);
    d1.db.exec(`CREATE TRIGGER r11t03_del_pre BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_preempt_fail:%' BEGIN SELECT RAISE(ABORT, 'inject_del_pre'); END;`);
    state.failSpawn = "r11t05b_resume_boom";
    state.failResume = "r11t05b_resume_boom";
    await expect(d1.bridge.send(tPreInit.taskId, { caller: "user", prompt: "R11T05B_PREEMPT", now: true })).rejects.toThrow("r11t05b_resume_boom");
    state.failSpawn = undefined;
    state.failResume = undefined;
    releaseSpawn();
    await spawn5bP;
    expect(d1.db.getMeta(`bridge_preempt_fail:${tPreInit.taskId}:2`)).toBeDefined();
    d1.db.exec(`DROP TRIGGER r11t05_int_block;`);
    await new Promise((r) => setTimeout(r, 200));
    expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'interrupted'`).get(tPreInit.taskId) as { c: number }).c).toBe(0);
    d1.db.exec(`DROP TRIGGER r11t03_del_pre;`);
    await d1.stop();

    // Restart fresh daemon on SAME DB: commits `interrupted` ONCE (turn 1), deletes meta, then executes R11T05B_INIT on turn 2!
    const state2 = {
      avail: true,
      steerMode: "false" as const,
      turns: [] as Array<{ sessionId: string; prompt: string; aborted: boolean }>,
      steerCalls: [] as string[],
    };
    const d2 = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
    });
    d2.registerAdapter(makeLocalAdapter(state2), "codex");
    await d2.start();
    cleanups.push(() => d2.stop());
    expect(await waitStatus(d2, tPreInit.taskId, ["idle"])).toBe("idle");
    expect(d2.db.getMeta(`bridge_preempt_fail:${tPreInit.taskId}:2`)).toBeUndefined();
    expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'interrupted'`).get(tPreInit.taskId) as { c: number }).c).toBe(1);
    const hist5b = d2.bridge.getHistory(tPreInit.taskId, { caller: "user", limit: 20 }).turns;
    expect(hist5b.find((t) => t.turn === 1)?.status).toBe("cancelled");
    expect(hist5b.find((t) => t.turn === 2)?.user).toContain("R11T05B_INIT");
    expect(hist5b.find((t) => t.turn === 2)?.status).toBe("completed");
  }, 30_000);

  it("closes G2-R11-03 (perm_reject) and G2-R11-06 (R11-T06a/b/c): atomic perm_reject meta deletion rollback and uniform cancelled external resume byte budget across free slot, unrelated large bridge, and slot freed during probe", async () => {
    const root = createTempRoot("plexus-v017-g2r11-ext-");
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });
    let fakeNow = 1_730_000_000_000;
    const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
    let mode: "normal" | "missing" = "normal";
    let gateProbeSid: string | undefined;
    let probeEntered!: () => void;
    let probeEnteredP = new Promise<void>((r) => { probeEntered = r; });
    let releaseProbe!: () => void;
    let probeGate = new Promise<void>((r) => { releaseProbe = r; });
    const posts: Array<{ url: string; sessionId: string; message: string; rawBody: string }> = [];

    const startStub = async (): Promise<number> => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
      const a = srv.address();
      if (!a || typeof a === "string") throw new Error("Expected TCP address");
      return a.port;
    };
    const portTarget = await startStub();
    const portLarge = await startStub();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const rawBody = init?.body ? String(init.body) : "{}";
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      if (url.includes("/resolve-sessions")) {
        const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
        if (gateProbeSid && ids.includes(gateProbeSid)) {
          gateProbeSid = undefined;
          probeEntered();
          await probeGate;
        }
        if (mode === "missing") {
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes(`:${portLarge}`)) {
          return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      posts.push({ url, sessionId: String(body.sessionId ?? ""), message: String(body.message ?? ""), rawBody });
      return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    let holdLocal!: () => void;
    const localEnteredP = new Promise<void>((r) => { holdLocal = r; });
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((r) => { releaseLocal = r; });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      bridgeServiceOptions: {
        maxActivePerCaller: 1,
        externalDispatchOptions: {
          now: () => fakeNow,
          fetchImpl: mockFetch,
          readTranscriptOverride: ({ hostSessionId }) =>
            transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
          fastPathRetryDelaysMs: [0],
          basePollDelayMs: 60_000,
          confirmProbeDelayMs: 60_000,
        },
      },
    });
    const localMock = makeMockAdapter({
      harnessId: "codex",
      onTurn: async (input) => {
        if (input.prompt.includes("HOLD_R11_SLOT")) {
          holdLocal();
          await localGate;
        }
        return { status: "completed", text: "ok" };
      },
    });
    daemon.registerAdapter(localMock.adapter, "codex");
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.bridges.register({
      bridgeId: "br-r11-target",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portTarget}/wakeup`,
      callbackToken: "tok-r11-target-0123456789abc",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
      sessions: [
        { hostKind: "kettu", sessionId: "ks-r11-perm", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r11-free", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r11-large", cwd: workDir, updatedAt: fakeNow },
        { hostKind: "kettu", sessionId: "ks-r11-probe", cwd: workDir, updatedAt: fakeNow },
      ],
    });

    // ---- R11-T03 (perm_reject): meta DELETE failure rolls back entire permanent rejection tx ----
    const tPerm = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r11-perm", cwd: workDir })).task;
    await daemon.bridge.send(tPerm.taskId, { prompt: "R11_PERM_A" });
    const msgPermA = posts.filter((p) => p.sessionId === "ks-r11-perm").at(-1)!.message;
    expect((await daemon.bridge.send(tPerm.taskId, { prompt: "R11_PERM_B_NEVER" })).delivery).toBe("queued");
    mode = "missing";
    daemon.db.exec(`CREATE TRIGGER r11t03_fail_evt BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r11t03_evt'); END;`);
    daemon.db.exec(`CREATE TRIGGER r11t03_del_perm BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_perm_reject:%' BEGIN SELECT RAISE(ABORT, 'inject_del_perm'); END;`);
    transcriptBySid["ks-r11-perm"] = {
      available: true,
      entries: [
        { pos: 1, kind: "user", text: msgPermA, complete: true },
        { pos: 2, kind: "agent", text: "DONE", complete: true },
      ],
      totalUserCount: 1,
      maxPos: 2,
    };
    await daemon.bridge.runExternalDispatchVerificationOnce();
    await new Promise((r) => setTimeout(r, 40));
    daemon.db.exec(`DROP TRIGGER r11t03_fail_evt;`);
    await new Promise((r) => setTimeout(r, 200));
    // Meta DELETE trigger keeps entire permanent rejection rolled back!
    expect(daemon.bridge.resolveTask(tPerm.taskId)?.status).not.toBe("failed");
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tPerm.taskId) as { c: number }).c).toBe(0);
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${tPerm.taskId}:%`) as { c: number }).c).toBe(1);
    daemon.db.exec(`DROP TRIGGER r11t03_del_perm;`);
    const permDead = Date.now() + 3_000;
    while (Date.now() < permDead && daemon.bridge.resolveTask(tPerm.taskId)?.status !== "failed") {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.bridge.resolveTask(tPerm.taskId)?.status).toBe("failed");
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${tPerm.taskId}:%`) as { c: number }).c).toBe(0);
    expect((daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tPerm.taskId) as { c: number }).c).toBe(1);
    expect(posts.some((p) => p.message.includes("R11_PERM_B_NEVER"))).toBe(false);
    mode = "normal";

    const buildExactPromptForGen = (hostSessionId: string, taskId: string, gen: number, targetTotalBodyBytes: number): string => {
      const envBytes = computeJsonEnvelopeOverheadBytes({
        wakeId: "bridge-dispatch:dsp_000000000000",
        eventSeq: 0,
        eventType: "bridge.dispatch",
        ownerHost: "kettu",
        sessionId: hostSessionId,
        message: "",
        metadata: { dispatchId: "dsp_000000000000", taskId, executionGen: gen },
      });
      const markerSuffix = "\n\n<!-- plexus-dispatch:dsp_000000000000 -->";
      const suffixBytes = measureUtf8Bytes(JSON.stringify(markerSuffix)) - 2;
      const promptBytes = targetTotalBodyBytes - envBytes - 2 - suffixBytes;
      const cjkCount = Math.floor(promptBytes / 3);
      return "中".repeat(cjkCount) + "a".repeat(promptBytes - cjkCount * 3);
    };

    // ---- R11-T06a: Free-slot cancelled external resume uses exact gen 10 (not 9) ----
    const tFree = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r11-free", cwd: workDir })).task;
    daemon.db.run(`UPDATE plexus_bridge_tasks SET status = 'cancelled', execution_gen = 9, queued_json = '[]' WHERE task_id = ?`, tFree.taskId);
    const over9 = buildExactPromptForGen("ks-r11-free", tFree.taskId, 9, 262_144);
    await expect(daemon.bridge.send(tFree.taskId, { prompt: over9 })).rejects.toMatchObject({ status: 400, code: "prompt_exceeds_host_transport_limit" });
    const fit10 = buildExactPromptForGen("ks-r11-free", tFree.taskId, 10, 262_144);
    const rFree = await daemon.bridge.send(tFree.taskId, { prompt: fit10 });
    expect(rFree.delivery).toBe("resumed");
    expect(rFree.task.executionGen).toBe(10);
    const postFree = posts.find((p) => p.sessionId === "ks-r11-free")!;
    expect(measureUtf8Bytes(postFree.rawBody)).toBe(262_144);
    expect((JSON.parse(postFree.rawBody) as { metadata: { executionGen: number } }).metadata.executionGen).toBe(10);
    await daemon.bridge.stop(tFree.taskId, { caller: "user" });

    // ---- R11-T06b: Same exact gen-10 rejection/acceptance even with unrelated 1MB bridge registered ----
    await daemon.bridges.register({
      bridgeId: "br-r11-large",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${portLarge}/wakeup`,
      callbackToken: "tok-r11-large-0123456789abc",
      capabilities: { maxMessageChars: 1_000_000, maxBodyBytes: 1_048_576, resolveSessions: true },
      sessions: [],
    });
    const tLarge = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r11-large", cwd: workDir })).task;
    daemon.db.run(`UPDATE plexus_bridge_tasks SET status = 'cancelled', execution_gen = 9, queued_json = '[]' WHERE task_id = ?`, tLarge.taskId);
    await expect(daemon.bridge.send(tLarge.taskId, { prompt: buildExactPromptForGen("ks-r11-large", tLarge.taskId, 9, 262_144) })).rejects.toMatchObject({ status: 400, code: "prompt_exceeds_host_transport_limit" });
    const rLarge = await daemon.bridge.send(tLarge.taskId, { prompt: buildExactPromptForGen("ks-r11-large", tLarge.taskId, 10, 262_144) });
    expect(rLarge.delivery).toBe("resumed");
    expect(rLarge.task.executionGen).toBe(10);
    const postLarge = posts.find((p) => p.sessionId === "ks-r11-large")!;
    expect(measureUtf8Bytes(postLarge.rawBody)).toBe(262_144);
    expect((JSON.parse(postLarge.rawBody) as { metadata: { executionGen: number } }).metadata.executionGen).toBe(10);
    await daemon.bridge.stop(tLarge.taskId, { caller: "user" });

    // ---- R11-T06c: Occupied at entry -> slot frees during live probe -> direct dispatch uses exact gen 10 ----
    const hSpawnP = daemon.bridge.spawn({ harnessId: "codex", caller: "user", name: "r11t06c-holder", cwd: workDir, prompt: "HOLD_R11_SLOT" });
    await localEnteredP;
    const tProbe = (await daemon.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r11-probe", cwd: workDir })).task;
    daemon.db.run(`UPDATE plexus_bridge_tasks SET status = 'cancelled', execution_gen = 9, queued_json = '[]' WHERE task_id = ?`, tProbe.taskId);
    gateProbeSid = "ks-r11-probe";
    const probeSendP = daemon.bridge.send(tProbe.taskId, { prompt: buildExactPromptForGen("ks-r11-probe", tProbe.taskId, 10, 262_144) });
    await probeEnteredP;
    releaseLocal();
    await hSpawnP;
    const waitHolderDead = Date.now() + 3_000;
    while (Date.now() < waitHolderDead && daemon.bridge.resolveTask("r11t06c-holder", "user")?.status !== "idle") {
      await new Promise((r) => setTimeout(r, 15));
    }
    releaseProbe();
    const rProbe = await probeSendP;
    expect(rProbe.delivery).toBe("resumed");
    expect(rProbe.task.executionGen).toBe(10);
    const postProbe = posts.find((p) => p.sessionId === "ks-r11-probe")!;
    expect(measureUtf8Bytes(postProbe.rawBody)).toBe(262_144);
    expect((JSON.parse(postProbe.rawBody) as { metadata: { executionGen: number } }).metadata.executionGen).toBe(10);
  }, 30_000);

  it("closes G2-R12-01..06 (R12-T01..R12-T06): detach steer preservation, logical turn boot recovery, reply retry preservation, idle-slot preemption, gen-scoped startup protection, and explicit stop/detach/cancel turn boundaries", async () => {
    interface R12AdapterState {
      avail: boolean;
      availHook?: () => Promise<boolean> | boolean;
      steerMode: "true" | "false" | "hold";
      holdTurnPrompt?: string;
      onTurnEntered?: () => void;
      turnGate?: Promise<void>;
      onSteerEntered?: () => void;
      steerGate?: Promise<boolean>;
      spawnedSessionIds?: string[];
      turns: Array<{ sessionId: string; prompt: string; aborted: boolean }>;
      steerCalls: string[];
    }
    const makeAdapter = (st: R12AdapterState): HarnessAdapter => {
      const sessions = new Map<string, SessionRecord>();
      return {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex R12",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => (st.availHook ? await st.availHook() : st.avail),
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            st.spawnedSessionIds?.push(input.sessionId);
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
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
          resumeSession: async (input) => {
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: input.nativeSessionId,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          steerTurn: async (_sid, prompt) => {
            st.steerCalls.push(prompt);
            if (st.steerMode === "hold") {
              st.onSteerEntered?.();
              return await st.steerGate!;
            }
            return st.steerMode === "true";
          },
          sendTurn: async (input) => {
            const rec = { sessionId: input.sessionId, prompt: input.prompt, aborted: false };
            st.turns.push(rec);
            if (st.holdTurnPrompt && input.prompt.includes(st.holdTurnPrompt)) {
              st.holdTurnPrompt = undefined;
              st.onTurnEntered?.();
              await new Promise<void>((resolve) => {
                const onAbort = () => {
                  rec.aborted = true;
                  resolve();
                };
                input.signal?.addEventListener("abort", onAbort, { once: true });
                void st.turnGate?.then(() => {
                  input.signal?.removeEventListener("abort", onAbort);
                  resolve();
                });
              });
              if (input.signal?.aborted) return { status: "cancelled", text: "" };
            }
            return { status: "completed", text: `ok:${input.prompt}` };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            sessions.delete(sid);
          },
        },
      };
    };

    const waitStatus = async (d: PlexusDaemon, taskId: string, targets: string[], timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        const st = d.bridge.resolveTask(taskId)?.status;
        if (st && targets.includes(st)) return st;
        await new Promise((r) => setTimeout(r, 15));
      }
      return d.bridge.resolveTask(taskId)?.status;
    };
    const waitUntil = async (fn: () => boolean, timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return fn();
    };
    const makeGate = <T = void>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };

    // ---- R12-T01a (live timer) & R12-T01b (parent detach descendant): accepted steer survives detach() ----
    {
      const root = createTempRoot("plexus-v017-g2r12-t01-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const st: R12AdapterState = { avail: true, steerMode: "true", turns: [], steerCalls: [] };
      const d1 = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 2, transientRetryBaseMs: 5 } });
      d1.registerAdapter(makeAdapter(st), "codex");
      await d1.start();

      const sidStandalone = "sess_r12_t01a";
      d1.sessions.upsert(
        {
          sessionId: sidStandalone,
          harnessId: "codex",
          runtimeTier: "L1",
          modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" },
          nativeSessionId: "nat_r12_t01a",
          cwd: workDir,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        { mode: "session", scopeId: `session:${sidStandalone}`, metadata: {} },
      );
      const tAtt = (await d1.bridge.attach({ sessionId: sidStandalone, name: "r12-t01a", cwd: workDir })).task;

      const entered = makeGate<void>();
      const gate = makeGate<void>();
      st.holdTurnPrompt = "R12T01A_A";
      st.onTurnEntered = () => entered.resolve();
      st.turnGate = gate.promise;
      const pA = d1.bridge.send(tAtt.taskId, { caller: "user", prompt: "R12T01A_A" });
      await entered.promise;

      d1.db.exec(`CREATE TRIGGER r12t01_block_steer BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'steered' BEGIN SELECT RAISE(ABORT, 'inject_r12t01'); END;`);
      expect((await d1.bridge.send(tAtt.taskId, { caller: "user", prompt: "R12T01A_C_DETACH", now: true })).delivery).toBe("steered");
      expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_pending_steer:${tAtt.taskId}:%`) as { c: number }).c).toBe(1);

      const detA = await d1.bridge.detach(tAtt.taskId, { caller: "user" });
      expect(detA.restored).toBe(true);
      gate.resolve();
      await pA;
      expect(d1.sessions.getWithMetadata(sidStandalone)?.mode).toBe("session");

      // Drop trigger; live retry timer must commit C strictly once to transcript + event with zero extra driver calls.
      d1.db.exec(`DROP TRIGGER r12t01_block_steer;`);
      expect(await waitUntil(() =>
        (d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R12T01A_C_DETACH%'`).get(tAtt.taskId) as { c: number }).c === 1,
      )).toBe(true);
      expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_pending_steer:${tAtt.taskId}:%`) as { c: number }).c).toBe(0);
      expect(d1.transcripts.list(sidStandalone).filter((e) => e.kind === "user_message" && "text" in e && e.text.includes("R12T01A_C_DETACH"))).toHaveLength(1);
      expect(st.turns.filter((t) => t.prompt.includes("R12T01A_C_DETACH"))).toHaveLength(0);
      expect(st.steerCalls.filter((s) => s.includes("R12T01A_C_DETACH"))).toHaveLength(1);

      // R12-T01b: Parent attached_plexus detach cancels child while preserving child's pending steer across restart.
      const sidParent = "sess_r12_t01b";
      d1.sessions.upsert(
        {
          sessionId: sidParent,
          harnessId: "codex",
          runtimeTier: "L1",
          modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" },
          nativeSessionId: "nat_r12_t01b",
          cwd: workDir,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        { mode: "session", scopeId: `session:${sidParent}`, metadata: {} },
      );
      const tParent = (await d1.bridge.attach({ sessionId: sidParent, name: "r12-t01b-parent", cwd: workDir })).task;
      const childEntered = makeGate<void>();
      const childGate = makeGate<void>();
      st.holdTurnPrompt = "R12T01B_CHILD_A";
      st.onTurnEntered = () => childEntered.resolve();
      st.turnGate = childGate.promise;
      const tChild = await d1.bridge.spawn({ harnessId: "codex", caller: `task:${tParent.taskId}`, name: "r12-t01b-child", cwd: workDir, prompt: "R12T01B_CHILD_A" });
      await childEntered.promise;
      d1.db.exec(`CREATE TRIGGER r12t01b_block_steer BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'steered' BEGIN SELECT RAISE(ABORT, 'inject_r12t01b'); END;`);
      expect((await d1.bridge.send(tChild.taskId, { caller: `task:${tParent.taskId}`, prompt: "R12T01B_CHILD_C", now: true })).delivery).toBe("steered");
      await d1.bridge.detach(tParent.taskId, { caller: "user" });
      childGate.resolve();
      expect(d1.bridge.resolveTask(tChild.taskId)?.status).toBe("cancelled");
      expect((d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_pending_steer:${tChild.taskId}:%`) as { c: number }).c).toBe(1);
      await d1.stop();

      const st2: R12AdapterState = { avail: true, steerMode: "false", turns: [], steerCalls: [] };
      const d2 = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 2, transientRetryBaseMs: 5 } });
      d2.registerAdapter(makeAdapter(st2), "codex");
      d2.db.exec(`DROP TRIGGER r12t01b_block_steer;`);
      await d2.start();
      cleanups.push(() => d2.stop());
      expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'steered' AND body LIKE '%R12T01B_CHILD_C%'`).get(tChild.taskId) as { c: number }).c).toBe(1);
      expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_pending_steer:${tChild.taskId}:%`) as { c: number }).c).toBe(0);
      expect(d2.transcripts.list(tChild.sessionId).filter((e) => e.kind === "user_message" && "text" in e && e.text.includes("R12T01B_CHILD_C"))).toHaveLength(1);
      expect(st2.turns).toHaveLength(0);
      expect(st2.steerCalls).toHaveLength(0);
    }

    // ---- R12-T02 (G2-R12-02): Late steer appended to completed turn A does NOT mislead boot recovery ----
    {
      const root = createTempRoot("plexus-v017-g2r12-t02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const st: R12AdapterState = { avail: true, steerMode: "false", turns: [], steerCalls: [] };
      const d1 = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      d1.registerAdapter(makeAdapter(st), "codex");
      await d1.start();

      const t = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t02", cwd: workDir, prompt: "R12T02_A" });
      await waitStatus(d1, t.taskId, ["idle"]);
      const turnA = d1.bridge.resolveTask(t.taskId)!.lastTurnSeq!;

      const bEntered = makeGate<void>();
      const bGate = makeGate<void>();
      st.holdTurnPrompt = "R12T02_B";
      st.onTurnEntered = () => bEntered.resolve();
      st.turnGate = bGate.promise;
      const pB = d1.bridge.send(t.taskId, { caller: "user", prompt: "R12T02_B" });
      await bEntered.promise;
      const turnB = d1.bridge.resolveTask(t.taskId)!.lastTurnSeq!;
      expect(turnB).toBe(turnA + 1);

      // Simulate late steer bound to completed turn A becoming the physical last transcript row while B is running.
      d1.transcripts.append(
        {
          sessionId: t.sessionId,
          turnIndex: turnA,
          timestamp: Date.now(),
          kind: "user_message",
          text: "R12T02_C_LATE_ON_A",
        },
        { scopeId: `bridge:${t.taskId}` },
      );

      // Non-Bridge Standalone session: turn 1 completed, turn 2 started, late entry appended with turnIndex=1.
      const standaloneSid = "sess_r12_t02_standalone";
      d1.sessions.upsert(
        {
          sessionId: standaloneSid,
          harnessId: "codex",
          runtimeTier: "L1",
          modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" },
          nativeSessionId: "nat_r12_t02_s",
          cwd: workDir,
          workspaceMode: "inherit",
          status: "running",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        { mode: "session", scopeId: `session:${standaloneSid}`, metadata: {} },
      );
      d1.transcripts.append({ sessionId: standaloneSid, turnIndex: 1, timestamp: Date.now(), kind: "user_message", text: "S1" });
      d1.transcripts.append({ sessionId: standaloneSid, turnIndex: 1, timestamp: Date.now(), kind: "turn_status", status: "completed" });
      d1.transcripts.append({ sessionId: standaloneSid, turnIndex: 2, timestamp: Date.now(), kind: "user_message", text: "S2" });
      d1.transcripts.append({ sessionId: standaloneSid, turnIndex: 1, timestamp: Date.now(), kind: "user_message", text: "S1_LATE" });

      // Simulate daemon crash while B is still running (force status='running' before d2 starts).
      bGate.resolve();
      await d1.stop();
      await pB.catch(() => {});

      const dRaw = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      dRaw.db.run(`UPDATE plexus_sessions SET status = 'running' WHERE session_id IN (?, ?)`, t.sessionId, standaloneSid);
      dRaw.db.run(`DELETE FROM plexus_session_events WHERE session_id = ? AND turn_index = ? AND kind = 'turn_status'`, t.sessionId, turnB);
      dRaw.db.run(`UPDATE plexus_bridge_tasks SET status = 'running' WHERE task_id = ?`, t.taskId);
      await dRaw.stop();

      const d2 = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      d2.registerAdapter(makeAdapter({ avail: true, steerMode: "false", turns: [], steerCalls: [] }), "codex");
      await d2.start();
      cleanups.push(() => d2.stop());

      expect(d2.bridge.resolveTask(t.taskId)?.status).toBe("interrupted");
      const hist = d2.bridge.getHistory(t.taskId, { caller: "user", limit: 20 }).turns;
      expect(hist.find((x) => x.turn === turnA)?.status).toBe("completed");
      expect(hist.find((x) => x.turn === turnA)?.user).toContain("R12T02_C_LATE_ON_A");
      expect(hist.find((x) => x.turn === turnB)?.status).toBe("cancelled");
      expect(d2.transcripts.list(t.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === turnB && e.status === "cancelled")).toHaveLength(1);
      expect(d2.transcripts.list(t.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === turnA && e.status === "cancelled")).toHaveLength(0);

      expect(d2.transcripts.list(standaloneSid).filter((e) => e.kind === "turn_status" && e.turnIndex === 1 && e.status === "cancelled")).toHaveLength(0);
      expect(d2.transcripts.list(standaloneSid).filter((e) => e.kind === "turn_status" && e.turnIndex === 2 && e.status === "cancelled")).toHaveLength(1);
    }

    // ---- R12-T03 (G2-R12-03): reply() during unresolved preemption failure preserves retry timer without restart/manual wake ----
    {
      const root = createTempRoot("plexus-v017-g2r12-t03-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const st: R12AdapterState = { avail: true, steerMode: "false", turns: [], steerCalls: [] };
      const d = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      d.registerAdapter(makeAdapter(st), "codex");
      await d.start();
      cleanups.push(() => d.stop());

      const entered = makeGate<void>();
      const gate = makeGate<void>();
      st.holdTurnPrompt = "R12T03_A";
      st.onTurnEntered = () => entered.resolve();
      st.turnGate = gate.promise;
      const t = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t03", cwd: workDir, prompt: "R12T03_A" });
      await entered.promise;
      const asked = d.bridge.ask({ caller: `task:${t.taskId}`, question: "Need H?" });

      d.db.exec(`CREATE TRIGGER r12t03_block_ts BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'turn_started' BEGIN SELECT RAISE(ABORT, 'inject_ts'); END;`);
      d.db.exec(`CREATE TRIGGER r12t03_block_int BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind IN ('failed', 'interrupted') BEGIN SELECT RAISE(ABORT, 'inject_fail_or_int'); END;`);
      await expect(d.bridge.send(t.taskId, { caller: "user", prompt: "R12T03_C_PREEMPT", now: true })).rejects.toThrow("inject_ts");
      gate.resolve();
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_preempt_fail:${t.taskId}:%`) as { c: number }).c).toBe(1);

      d.db.exec(`DROP TRIGGER r12t03_block_ts;`);
      d.db.exec(`DROP TRIGGER r12t03_block_int;`);
      const rep = await d.bridge.reply(asked.qid, "R12T03_H_ANSWER", "user");
      expect(rep.ok).toBe(true);
      expect(await waitUntil(() => st.turns.some((x) => x.prompt.includes("R12T03_H_ANSWER")) && d.bridge.resolveTask(t.taskId)?.status === "idle")).toBe(true);
      expect(st.turns.filter((x) => x.prompt.includes("R12T03_H_ANSWER"))).toHaveLength(1);
    }

    // ---- R12-T04 (G2-R12-04): idle durable reply preempted during preparingTasks retains queue and auto-runs H ----
    {
      const root = createTempRoot("plexus-v017-g2r12-t04-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const st: R12AdapterState = { avail: true, steerMode: "false", turns: [], steerCalls: [] };
      const d = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      d.registerAdapter(makeAdapter(st), "codex");
      await d.start();
      cleanups.push(() => d.stop());

      const tA = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t04-a", cwd: workDir, prompt: "R12T04_TURN1" });
      await waitStatus(d, tA.taskId, ["idle"]);
      const asked = d.bridge.ask({ caller: `task:${tA.taskId}`, question: "Idle question?" });

      // Reply H arrives while adapter is unavailable -> stays durably queued with A at status 'idle'.
      st.avail = false;
      await d.bridge.reply(asked.qid, "R12T04_H_REPLY", "user").catch(() => {});
      expect(d.bridge.resolveTask(tA.taskId)?.status).toBe("idle");

      // Hold sole caller slot with task B; allow A's retry timer to place A in pendingSlots while still 'idle'.
      st.avail = true;
      const bEntered = makeGate<void>();
      const bGate = makeGate<void>();
      st.holdTurnPrompt = "R12T04_B_HOLD";
      st.onTurnEntered = () => bEntered.resolve();
      st.turnGate = bGate.promise;
      await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t04-b", cwd: workDir, prompt: "R12T04_B_HOLD" });
      await bEntered.promise;
      await new Promise((r) => setTimeout(r, 200));

      // Block first isAvailable() probe when A enters startQueuedSlot (preparingTasks); second probe returns true for urgent C.
      const availEntered = makeGate<void>();
      const availGate = makeGate<boolean>();
      let availCalls = 0;
      st.availHook = async () => {
        availCalls += 1;
        if (availCalls === 1) {
          availEntered.resolve();
          return await availGate.promise;
        }
        return true;
      };
      bGate.resolve();
      await availEntered.promise;
      expect(d.bridge.resolveTask(tA.taskId)?.status).toBe("idle");

      d.db.exec(`CREATE TRIGGER r12t04_block_ts BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'turn_started' BEGIN SELECT RAISE(ABORT, 'inject_r12t04_ts'); END;`);
      await expect(d.bridge.send(tA.taskId, { caller: "user", prompt: "R12T04_C_URGENT", now: true })).rejects.toThrow("inject_r12t04_ts");
      st.availHook = undefined;
      availGate.resolve(true);
      d.db.exec(`DROP TRIGGER r12t04_block_ts;`);

      expect(await waitUntil(() => st.turns.some((x) => x.prompt.includes("R12T04_H_REPLY")) && d.bridge.resolveTask(tA.taskId)?.status === "idle")).toBe(true);
      expect(st.turns.filter((x) => x.prompt.includes("R12T04_H_REPLY"))).toHaveLength(1);
      const hist4 = d.bridge.getHistory(tA.taskId, { caller: "user", limit: 20 }).turns;
      expect(hist4.find((x) => x.turn === 1)?.status).toBe("completed");
      expect(hist4.find((x) => x.turn === 2)?.status).toBe("cancelled");
      expect(hist4.find((x) => x.turn === 3)?.user).toContain("R12T04_H_REPLY");
      expect(hist4.find((x) => x.turn === 3)?.status).toBe("completed");
    }

    // ---- R12-T05 (G2-R12-05): stop() deletes executable meta atomically & stale G1 meta never masks G3 boot recovery ----
    {
      const root = createTempRoot("plexus-v017-g2r12-t05-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const st: R12AdapterState = { avail: true, steerMode: "false", turns: [], steerCalls: [] };
      const d1 = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      d1.registerAdapter(makeAdapter(st), "codex");
      await d1.start();

      const t = await d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t05", cwd: workDir, prompt: "R12T05_INIT" });
      await waitStatus(d1, t.taskId, ["idle"]);
      d1.db.setMeta(`bridge_init_fail:${t.taskId}:1`, JSON.stringify({
        taskId: t.taskId,
        sessionId: t.sessionId,
        executionGen: 1,
        caller: "user",
        errText: "stale_init_fail",
      }));
      d1.db.setMeta(`bridge_pending_steer:${t.taskId}:keep1`, JSON.stringify({
        steerId: "keep1",
        taskId: t.taskId,
        sessionId: t.sessionId,
        executionGen: 1,
        turnIndex: 1,
        timestamp: Date.now(),
        prompt: "R12T05_STEER_KEEP",
        rawPrompt: "R12T05_STEER_KEEP",
        skills: [],
        redactBusPayload: false,
        caller: "user",
      }));
      // Part (a): meta DELETE failure rolls back stop() Phase 1 tx atomically.
      d1.db.exec(`CREATE TRIGGER r12t05_del_block BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_init_fail:%' BEGIN SELECT RAISE(ABORT, 'inject_r12t05_del'); END;`);
      await expect(d1.bridge.stop(t.taskId, { caller: "user" })).rejects.toThrow("inject_r12t05_del");
      expect(d1.bridge.resolveTask(t.taskId)?.status).toBe("idle");
      expect(d1.db.getMeta(`bridge_init_fail:${t.taskId}:1`)).toBeDefined();
      d1.db.exec(`DROP TRIGGER r12t05_del_block;`);
      await d1.bridge.stop(t.taskId, { caller: "user" });
      expect(d1.bridge.resolveTask(t.taskId)?.status).toBe("cancelled");
      expect(d1.db.getMeta(`bridge_init_fail:${t.taskId}:1`)).toBeUndefined();
      expect(d1.db.getMeta(`bridge_pending_steer:${t.taskId}:keep1`)).toBeDefined();

      // Part (b): Resume task into G3 running with queue empty, inject stale G1 bridge_init_fail meta, restart daemon.
      const g3Entered = makeGate<void>();
      const g3Gate = makeGate<void>();
      st.holdTurnPrompt = "R12T05_G3_RUN";
      st.onTurnEntered = () => g3Entered.resolve();
      st.turnGate = g3Gate.promise;
      const pG3 = d1.bridge.send(t.taskId, { caller: "user", prompt: "R12T05_G3_RUN" });
      await g3Entered.promise;
      const g3Row = d1.bridge.resolveTask(t.taskId)!;
      expect(g3Row.executionGen).toBe(3);
      const g3Turn = g3Row.lastTurnSeq!;
      g3Gate.resolve();
      await d1.stop();
      await pG3.catch(() => {});

      const dPrep = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      dPrep.db.setMeta(`bridge_init_fail:${t.taskId}:1`, JSON.stringify({
        taskId: t.taskId,
        sessionId: t.sessionId,
        executionGen: 1,
        caller: "user",
        errText: "stale_g1_should_never_mask_g3",
      }));
      dPrep.db.run(`UPDATE plexus_bridge_tasks SET status = 'running', queued_json = '[]' WHERE task_id = ?`, t.taskId);
      dPrep.db.run(`UPDATE plexus_sessions SET status = 'running' WHERE session_id = ?`, t.sessionId);
      dPrep.db.run(`DELETE FROM plexus_session_events WHERE session_id = ? AND turn_index = ? AND kind = 'turn_status'`, t.sessionId, g3Turn);
      await dPrep.stop();

      const d2 = new PlexusDaemon({ paths, port: 0, enableLock: false, bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 } });
      d2.registerAdapter(makeAdapter({ avail: true, steerMode: "false", turns: [], steerCalls: [] }), "codex");
      await d2.start();
      cleanups.push(() => d2.stop());
      expect(d2.db.getMeta(`bridge_init_fail:${t.taskId}:1`)).toBeUndefined();
      expect(d2.bridge.resolveTask(t.taskId)?.status).toBe("interrupted");
      expect(d2.sessions.get(t.sessionId)?.status).toBe("idle");
      expect(d2.transcripts.list(t.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === g3Turn && e.status === "cancelled")).toHaveLength(1);
    }

    // ---- R12-T06 (G2-R12-06): explicit turn_status:'cancelled' on stop(), cascade stop(), cancel(), and external stop() ----
    {
      const root = createTempRoot("plexus-v017-g2r12-t06-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const stub = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        if ((req.url ?? "").includes("/resolve-sessions")) {
          res.end(
            JSON.stringify({
              ok: true,
              sessions: [{ hostKind: "kettu", sessionId: "ks-r12-t06c", cwd: workDir, updatedAt: Date.now(), runtimeState: "idle", queueState: "empty" }],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ ok: true, delivered: "sent" }));
      });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const addr = stub.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const st: R12AdapterState = { avail: true, steerMode: "false", turns: [], steerCalls: [] };
      const d = new PlexusDaemon({
        paths,
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 4,
          transientRetryBaseMs: 5,
          externalDispatchOptions: {
            readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      d.registerAdapter(makeAdapter(st), "codex");
      await d.start();
      cleanups.push(() => d.stop());

      // (a) Single active local stop() -> exact single cancelled boundary, resume allocates turn + 1.
      const sEntered = makeGate<void>();
      const sGate = makeGate<void>();
      st.holdTurnPrompt = "R12T06A_RUN";
      st.onTurnEntered = () => sEntered.resolve();
      st.turnGate = sGate.promise;
      const tSingle = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t06a", cwd: workDir, prompt: "R12T06A_RUN" });
      await sEntered.promise;
      const tSingleTurn = d.bridge.resolveTask(tSingle.taskId)!.lastTurnSeq!;
      await d.bridge.stop(tSingle.taskId, { caller: "user" });
      sGate.resolve();
      expect(d.bridge.getHistory(tSingle.taskId, { caller: "user", limit: 10 }).turns.find((x) => x.turn === tSingleTurn)?.status).toBe("cancelled");
      expect(d.transcripts.list(tSingle.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === tSingleTurn && e.status === "cancelled")).toHaveLength(1);
      await d.bridge.send(tSingle.taskId, { caller: "user", prompt: "R12T06A_RESUME" });
      await waitStatus(d, tSingle.taskId, ["idle"]);
      const hSingle = d.bridge.getHistory(tSingle.taskId, { caller: "user", limit: 10 }).turns;
      expect(hSingle.find((x) => x.turn === tSingleTurn + 1)?.status).toBe("completed");

      // (b) G2-R13-N02: Real slot-exhaustion cascade stop (unstarted child NEVER calls spawnSession/sendTurn)
      {
        const bRoot = createTempRoot("plexus-v017-g2r12-t06b-");
        const bWorkDir = join(bRoot, "ws");
        mkdirSync(bWorkDir, { recursive: true });
        const bPaths = resolvePlexusPaths({ plexusHome: join(bRoot, ".plexus") });
        const bSt: R12AdapterState = {
          avail: true,
          steerMode: "false",
          spawnedSessionIds: [],
          turns: [],
          steerCalls: [],
        };
        const dB = new PlexusDaemon({
          paths: bPaths,
          port: 0,
          enableLock: false,
          bridgeServiceOptions: { maxActivePerCaller: 1, transientRetryBaseMs: 5 },
        });
        dB.registerAdapter(makeAdapter(bSt), "codex");
        await dB.start();
        cleanups.push(() => dB.stop());

        const pEntered = makeGate<void>();
        const pGate = makeGate<void>();
        bSt.holdTurnPrompt = "R12T06B_PARENT";
        bSt.onTurnEntered = () => pEntered.resolve();
        bSt.turnGate = pGate.promise;
        const tP = await dB.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t06b-p", cwd: bWorkDir, prompt: "R12T06B_PARENT" });
        await pEntered.promise;
        const pTurn = dB.bridge.resolveTask(tP.taskId)!.lastTurnSeq!;

        const cEntered = makeGate<void>();
        const cGate = makeGate<void>();
        bSt.holdTurnPrompt = "R12T06B_CHILD";
        bSt.onTurnEntered = () => cEntered.resolve();
        bSt.turnGate = cGate.promise;
        const tC = await dB.bridge.spawn({ harnessId: "codex", caller: `task:${tP.taskId}`, name: "r12-t06b-c", cwd: bWorkDir, prompt: "R12T06B_CHILD" });
        await cEntered.promise;
        const cTurn = dB.bridge.resolveTask(tC.taskId)!.lastTurnSeq!;

        // Genuinely blocked behind tC's sole caller slot (1/1): stays `queued`, lastTurnSeq === 0, zero spawnSession/sendTurn calls.
        const tU = await dB.bridge.spawn({ harnessId: "codex", caller: `task:${tP.taskId}`, name: "r12-t06b-u", cwd: bWorkDir, prompt: "R12T06B_UNSTARTED" });
        expect(dB.bridge.resolveTask(tU.taskId)?.status).toBe("queued");
        expect(dB.bridge.resolveTask(tU.taskId)?.lastTurnSeq ?? 0).toBe(0);
        expect(bSt.spawnedSessionIds).not.toContain(tU.sessionId);
        expect(bSt.turns.some((x) => x.prompt.includes("R12T06B_UNSTARTED"))).toBe(false);

        await dB.bridge.stop(tP.taskId, { caller: "user", cascade: true });
        pGate.resolve();
        cGate.resolve();
        expect(dB.bridge.getHistory(tP.taskId, { caller: "user", limit: 10 }).turns.find((x) => x.turn === pTurn)?.status).toBe("cancelled");
        expect(dB.bridge.getHistory(tC.taskId, { caller: `task:${tP.taskId}`, limit: 10 }).turns.find((x) => x.turn === cTurn)?.status).toBe("cancelled");
        expect(dB.bridge.getHistory(tU.taskId, { caller: `task:${tP.taskId}`, limit: 10 }).turns).toHaveLength(0);
        expect(bSt.spawnedSessionIds).not.toContain(tU.sessionId);
        expect(bSt.turns.some((x) => x.prompt.includes("R12T06B_UNSTARTED"))).toBe(false);

        await dB.bridge.send(tU.taskId, { caller: `task:${tP.taskId}`, prompt: "R12T06B_U_FIRST" });
        await waitStatus(dB, tU.taskId, ["idle"]);
        expect(dB.bridge.getHistory(tU.taskId, { caller: `task:${tP.taskId}`, limit: 10 }).turns[0]?.turn).toBe(1);
        expect(dB.bridge.getHistory(tU.taskId, { caller: `task:${tP.taskId}`, limit: 10 }).turns[0]?.status).toBe("completed");
      }

      // Compatibility alias cancel()
      const kEntered = makeGate<void>();
      const kGate = makeGate<void>();
      st.holdTurnPrompt = "R12T06B_CANCEL";
      st.onTurnEntered = () => kEntered.resolve();
      st.turnGate = kGate.promise;
      const tK = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r12-t06b-k", cwd: workDir, prompt: "R12T06B_CANCEL" });
      await kEntered.promise;
      const kTurn = d.bridge.resolveTask(tK.taskId)!.lastTurnSeq!;
      await d.bridge.cancel(tK.taskId, "user");
      kGate.resolve();
      expect(d.bridge.getHistory(tK.taskId, { caller: "user", limit: 10 }).turns.find((x) => x.turn === kTurn)?.status).toBe("cancelled");

      // (c) External attached_native dispatch stopped via stop() writes explicit cancelled boundary on dispatch_turn_seq.
      await d.bridges.register({
        bridgeId: "br-r12-ext",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${addr.port}/wakeup`,
        callbackToken: "tok-r12-ext-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ sessionId: "ks-r12-t06c", hostKind: "kettu", title: "Kettu R12", cwd: workDir, updatedAt: Date.now() }],
      });
      const tExt = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r12-t06c", cwd: workDir })).task;
      await d.bridge.send(tExt.taskId, { prompt: "R12T06C_EXT_DISPATCH" });
      const disp = d.db.prepare(`SELECT dispatch_turn_seq FROM plexus_bridge_external_dispatches WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`).get(tExt.taskId) as { dispatch_turn_seq: number };
      await d.bridge.stop(tExt.taskId, { caller: "user" });
      expect(d.bridge.getHistory(tExt.taskId, { caller: "user", limit: 10 }).turns.find((x) => x.turn === disp.dispatch_turn_seq)?.status).toBe("cancelled");
      expect(d.transcripts.list(tExt.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === disp.dispatch_turn_seq && e.status === "cancelled")).toHaveLength(1);
    }
  }, 45_000);

  it("closes G2-R13-01..06 (R13-T01..R13-T06a/b/c): atomic HTTP delete rollback, gen-scoped retry timer isolation, perm_reject startup protection, deferred /wake transcript binding, Standalone steer turnIndex binding, and external preemption cancelled boundaries", async () => {
    const makeGate = <T = void>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const waitUntil = async (fn: () => boolean, timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return fn();
    };
    const makeTypedAdapter = (cfg: {
      holdTurnPrompt?: string;
      onTurnEntered?: (prompt: string) => void;
      turnGate?: () => Promise<void> | undefined;
      steerMode?: "true" | "false" | "hold";
      onSteerEntered?: () => void;
      steerGate?: () => Promise<boolean>;
      replyText?: (prompt: string) => string;
      turns: Array<{ sessionId: string; prompt: string; aborted: boolean }>;
      steerCalls: string[];
    }): HarnessAdapter => {
      const sessions = new Map<string, SessionRecord>();
      return {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex R13",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: `nat_r13_${input.sessionId}`,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = {
              sessionId: input.sessionId,
              harnessId: "codex",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              nativeSessionId: input.nativeSessionId,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          steerTurn: async (_sid, prompt) => {
            cfg.steerCalls.push(prompt);
            if (cfg.steerMode === "hold") {
              cfg.onSteerEntered?.();
              return cfg.steerGate ? await cfg.steerGate() : true;
            }
            return cfg.steerMode === "true";
          },
          sendTurn: async (input) => {
            const rec = { sessionId: input.sessionId, prompt: input.prompt, aborted: false };
            cfg.turns.push(rec);
            if (cfg.holdTurnPrompt && input.prompt.includes(cfg.holdTurnPrompt)) {
              cfg.holdTurnPrompt = undefined;
              cfg.onTurnEntered?.(input.prompt);
              const g = cfg.turnGate?.();
              if (g) {
                await new Promise<void>((resolve) => {
                  const onAbort = () => {
                    rec.aborted = true;
                    resolve();
                  };
                  input.signal?.addEventListener("abort", onAbort, { once: true });
                  void g.then(() => {
                    input.signal?.removeEventListener("abort", onAbort);
                    resolve();
                  });
                });
              }
              if (input.signal?.aborted) return { status: "cancelled", text: "" };
            }
            return { status: "completed", text: cfg.replyText ? cfg.replyText(input.prompt) : `ok:${input.prompt}` };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            sessions.delete(sid);
          },
        },
      };
    };

    // ---- R13-T01 (G2-R13-01): HTTP DELETE /api/sessions/:id rolls back atomically on meta DELETE trigger ----
    {
      const root = createTempRoot("plexus-v017-g2r13-t01-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(makeTypedAdapter({ turns: [], steerCalls: [] }), "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());

      const t = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r13-t01", cwd: workDir, prompt: "R13T01_INIT" });
      expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "idle")).toBe(true);
      d.db.setMeta(`bridge_pending_steer:${t.taskId}:s1`, JSON.stringify({ steerId: "s1", taskId: t.taskId, sessionId: t.sessionId, executionGen: 1, turnIndex: 1, timestamp: Date.now(), prompt: "keep", rawPrompt: "keep", skills: [], redactBusPayload: false, caller: "user" }));
      d.db.run(`INSERT OR REPLACE INTO plexus_bridge_cursors (caller, task_id, last_seq, updated_at) VALUES ('user', ?, 0, ?)`, t.taskId, Date.now());
      d.db.exec(`CREATE TRIGGER r13t01_block_del BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_pending_steer:%' BEGIN SELECT RAISE(ABORT, 'inject_r13t01_del'); END;`);

      const failRes = await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" });
      expect(failRes.status).toBe(500);
      expect(d.bridge.resolveTask(t.taskId)).toBeDefined();
      expect(d.sessions.get(t.sessionId)).toBeDefined();
      expect(d.transcripts.list(t.sessionId).length).toBeGreaterThan(0);
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ?`).get(t.taskId) as { c: number }).c).toBeGreaterThan(0);
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_cursors WHERE task_id = ?`).get(t.taskId) as { c: number }).c).toBe(1);
      expect(d.db.getMeta(`bridge_pending_steer:${t.taskId}:s1`)).toBeDefined();

      d.db.exec(`DROP TRIGGER r13t01_block_del;`);
      const okRes = await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" });
      expect(okRes.status).toBe(200);
      expect(d.bridge.resolveTask(t.taskId)).toBeUndefined();
      expect(d.sessions.get(t.sessionId)).toBeUndefined();
      expect(d.transcripts.list(t.sessionId)).toHaveLength(0);
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ?`).get(t.taskId) as { c: number }).c).toBe(0);
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_cursors WHERE task_id = ?`).get(t.taskId) as { c: number }).c).toBe(0);
      expect(d.db.getMeta(`bridge_pending_steer:${t.taskId}:s1`)).toBeUndefined();
    }

    // ---- R13-T02 (G2-R13-02): Stale G1 external drain probe exit never clears G3 retry timer ----
    {
      const root = createTempRoot("plexus-v017-g2r13-t02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      let fakeNow = 1_740_000_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string; rawBody: string }> = [];
      let bProbeEntered = makeGate<void>();
      let bProbeGate = makeGate<void>();
      let armDDrain503 = false;
      let blockNextB = false;

      const stub = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const rawBody = init?.body ? String(init.body) : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          if (blockNextB) {
            blockNextB = false;
            bProbeEntered.resolve();
            await bProbeGate.promise;
          }
          if (armDDrain503) {
            armDDrain503 = false;
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          }
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? ""), rawBody });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 2,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r13-t02",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r13-t02-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ hostKind: "kettu", sessionId: "ks-r13-t02", cwd: workDir, updatedAt: fakeNow }],
      });

      const t = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r13-t02", cwd: workDir })).task;
      await d.bridge.send(t.taskId, { prompt: "R13T02_A" });
      const msgA = posts.at(-1)!.message;
      expect((await d.bridge.send(t.taskId, { prompt: "R13T02_B", now: false })).delivery).toBe("queued");

      // Complete A so G1 drain starts probing B and pauses in bProbeGate.
      blockNextB = true;
      transcriptBySid["ks-r13-t02"] = {
        available: true,
        entries: [
          { kind: "user", text: msgA, createdAt: fakeNow + 10 },
          { kind: "agent", text: "done A", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      await bProbeEntered.promise;

      // Stop (G2), resume C (G3), queue D (G3), settle C -> D hits transient 503 and arms G3 retry timer.
      await d.bridge.stop(t.taskId, { caller: "user" });
      await d.bridge.send(t.taskId, { prompt: "R13T02_C" });
      const msgC = posts.at(-1)!.message;
      expect((await d.bridge.send(t.taskId, { prompt: "R13T02_D", now: false })).delivery).toBe("queued");
      transcriptBySid["ks-r13-t02"] = {
        available: true,
        entries: [
          ...transcriptBySid["ks-r13-t02"].entries,
          { kind: "user", text: msgC, createdAt: fakeNow + 30 },
          { kind: "agent", text: "done C", complete: true, createdAt: fakeNow + 40 },
        ],
        totalUserCount: 2,
        maxPos: 4,
      };
      armDDrain503 = true;
      await d.bridge.runExternalDispatchVerificationOnce();
      await new Promise((r) => setTimeout(r, 30));
      // Now release stale G1 B probe (throws bridge_task_generation_changed) — must NOT clear G3 retry timer for D!
      bProbeGate.resolve();
      expect(await waitUntil(() => posts.some((p) => p.message.includes("R13T02_D")), 3_000)).toBe(true);
      expect(posts.filter((p) => p.message.includes("R13T02_D"))).toHaveLength(1);
      expect(posts.some((p) => p.message.includes("R13T02_B"))).toBe(false);
    }

    // ---- R13-T03 (G2-R13-03): Current-gen queued bridge_perm_reject protected across restart rollback (zero spurious interrupted) ----
    {
      const root = createTempRoot("plexus-v017-g2r13-t03-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      let fakeNow = 1_740_100_000_000;
      let probeMode: "found" | "missing" = "found";
      const posts: Array<{ sessionId: string; message: string }> = [];

      const stub = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;

      const makeFetch = (): typeof fetch => async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          if (probeMode === "missing") {
            return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const holderEntered = makeGate<void>();
      const holderGate = makeGate<void>();
      const d1 = new PlexusDaemon({
        paths,
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 1,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: makeFetch(),
            readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      d1.registerAdapter(makeTypedAdapter({ holdTurnPrompt: "R13T03_HOLD", onTurnEntered: () => holderEntered.resolve(), turnGate: () => holderGate.promise, turns: [], steerCalls: [] }), "codex");
      await d1.start();
      await d1.bridges.register({
        bridgeId: "br-r13-t03",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r13-t03-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ hostKind: "kettu", sessionId: "ks-r13-t03", cwd: workDir, updatedAt: fakeNow }],
      });

      const hSpawnP = d1.bridge.spawn({ harnessId: "codex", caller: "user", name: "r13-t03-holder", cwd: workDir, prompt: "R13T03_HOLD" });
      await holderEntered.promise;
      const tExt = (await d1.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r13-t03", cwd: workDir })).task;
      expect((await d1.bridge.send(tExt.taskId, { prompt: "R13T03_B_NEVER" })).delivery).toBe("queued");
      expect(d1.bridge.resolveTask(tExt.taskId)?.status).toBe("queued");

      d1.db.exec(`CREATE TRIGGER r13t03_block_fail BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r13t03_fail'); END;`);
      d1.db.exec(`CREATE TRIGGER r13t03_block_del BEFORE DELETE ON plexus_daemon_meta WHEN OLD.key LIKE 'bridge_perm_reject:%' BEGIN SELECT RAISE(ABORT, 'inject_r13t03_del'); END;`);
      probeMode = "missing";
      holderGate.resolve();
      await hSpawnP;
      expect(await waitUntil(() =>
        (d1.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${tExt.taskId}:%`) as { c: number }).c === 1,
      )).toBe(true);
      d1.db.exec(`DROP TRIGGER r13t03_block_fail;`);
      await d1.stop();

      // Restart with meta DELETE trigger still active: MUST NOT emit spurious `interrupted` event!
      const d2 = new PlexusDaemon({
        paths,
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 1,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: makeFetch(),
            readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      await d2.start();
      cleanups.push(() => d2.stop());
      await new Promise((r) => setTimeout(r, 120));
      expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'interrupted'`).get(tExt.taskId) as { c: number }).c).toBe(0);
      expect(d2.bridge.resolveTask(tExt.taskId)?.status).not.toBe("interrupted");

      d2.db.exec(`DROP TRIGGER r13t03_block_del;`);
      expect(await waitUntil(() => d2.bridge.resolveTask(tExt.taskId)?.status === "failed")).toBe(true);
      expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'failed'`).get(tExt.taskId) as { c: number }).c).toBe(1);
      expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_events WHERE task_id = ? AND kind = 'interrupted'`).get(tExt.taskId) as { c: number }).c).toBe(0);
      expect((d2.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${tExt.taskId}:%`) as { c: number }).c).toBe(0);
      expect(posts.some((p) => p.message.includes("R13T03_B_NEVER"))).toBe(false);
    }

    // ---- R13-T04a/b (G2-R13-04): Bridge /wake defers transcript append until admission with exact turnIndex and bus redaction ----
    {
      const root = createTempRoot("plexus-v017-g2r13-t04-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const st = { holdTurnPrompt: "R13T04_A" as string | undefined, onTurnEntered: () => {}, turnGate: () => Promise.resolve(), replyText: () => "ok:done", turns: [] as Array<{ sessionId: string; prompt: string; aborted: boolean }>, steerCalls: [] as string[] };
      const aEntered = makeGate<void>();
      const aGate = makeGate<void>();
      st.onTurnEntered = () => aEntered.resolve();
      st.turnGate = () => aGate.promise;
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(makeTypedAdapter(st), "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());

      // (a) A running (1) -> B queued -> HTTP /wake secret W queued -> release A -> verify 1=A, 2=B, 3=W & bus redacted
      const t = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r13-t04a", cwd: workDir, prompt: "R13T04_A" });
      await aEntered.promise;
      expect((await d.bridge.send(t.taskId, { caller: "user", prompt: "R13T04_B", now: false })).delivery).toBe("queued");
      const secretW = "R13T04_SECRET_WAKE_PAYLOAD_8831";
      const wakeRes = await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}/wake`, { method: "POST", body: JSON.stringify({ prompt: secretW }) });
      expect(wakeRes.status).toBe(200);
      expect(d.transcripts.list(t.sessionId).some((e) => "text" in e && e.text.includes(secretW))).toBe(false);
      expect(JSON.stringify(d.bus.list({ limit: 200 }))).not.toContain(secretW);

      aGate.resolve();
      expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "idle" && d.bridge.resolveTask(t.taskId)?.lastTurnSeq === 3)).toBe(true);
      const hist = d.bridge.getHistory(t.taskId, { caller: "user", limit: 10 }).turns;
      expect(hist.find((x) => x.turn === 1)?.user).toContain("R13T04_A");
      expect(hist.find((x) => x.turn === 2)?.user).toContain("R13T04_B");
      expect(hist.find((x) => x.turn === 2)?.user).not.toContain(secretW);
      expect(hist.find((x) => x.turn === 3)?.user).toContain(secretW);
      expect(d.transcripts.list(t.sessionId).filter((e) => e.kind === "user_message" && "text" in e && e.text.includes(secretW))).toHaveLength(1);
      const busAfter = d.bus.list({ limit: 200 });
      expect(JSON.stringify(busAfter)).not.toContain(secretW);
      expect(busAfter.some((e) => e.type === "session.transcript" && (e.payload as { redacted?: boolean; sessionId?: string }).sessionId === t.sessionId && (e.payload as { redacted?: boolean }).redacted === true)).toBe(true);

      // (b) Stop before queued W2 runs -> zero ghost transcript rows for W2; next resume runs cleanly as Turn 2.
      const bEntered = makeGate<void>();
      const bGate = makeGate<void>();
      st.holdTurnPrompt = "R13T04B_A";
      st.onTurnEntered = () => bEntered.resolve();
      st.turnGate = () => bGate.promise;
      const tB = await d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r13-t04b", cwd: workDir, prompt: "R13T04B_A" });
      await bEntered.promise;
      const secretW2 = "R13T04B_STOPPED_SECRET_W2";
      const wake2Res = await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(tB.sessionId)}/wake`, { method: "POST", body: JSON.stringify({ prompt: secretW2 }) });
      // G2-R14-N02: prove W2 genuinely entered queued_json with redactBusPayload=true and zero pre-appended transcript before stop().
      expect(wake2Res.status).toBe(200);
      expect(wake2Res.body.delivery).toBe("queued");
      const queuedBeforeStop = JSON.parse(
        (d.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tB.taskId) as { queued_json: string }).queued_json,
      ) as Array<{ prompt: string; redactBusPayload?: boolean }>;
      expect(queuedBeforeStop.filter((q) => q.prompt.includes(secretW2))).toHaveLength(1);
      expect(queuedBeforeStop.find((q) => q.prompt.includes(secretW2))?.redactBusPayload).toBe(true);
      expect(d.transcripts.list(tB.sessionId).some((e) => "text" in e && e.text.includes(secretW2))).toBe(false);
      await d.bridge.stop(tB.taskId, { caller: "user" });
      bGate.resolve();
      expect(d.transcripts.list(tB.sessionId).some((e) => "text" in e && e.text.includes(secretW2))).toBe(false);
      await d.bridge.send(tB.taskId, { caller: "user", prompt: "R13T04B_RESUME" });
      expect(await waitUntil(() => d.bridge.resolveTask(tB.taskId)?.status === "idle")).toBe(true);
      const histB = d.bridge.getHistory(tB.taskId, { caller: "user", limit: 10 }).turns;
      expect(histB.find((x) => x.turn === 2)?.user).toContain("R13T04B_RESUME");
      expect(histB.find((x) => x.turn === 2)?.user).not.toContain(secretW2);
    }

    // ---- R13-T05a/b (G2-R13-05): Real Standalone HTTP steer binds to captured inflightForSteer.turnIndex ----
    {
      const root = createTempRoot("plexus-v017-g2r13-t05-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
      const t1Entered = makeGate<void>();
      const t1Gate = makeGate<void>();
      const st = {
        holdTurnPrompt: "R13T05A_T1" as string | undefined,
        onTurnEntered: () => t1Entered.resolve(),
        turnGate: () => t1Gate.promise,
        steerMode: "true" as "true" | "false" | "hold",
        onSteerEntered: () => {},
        steerGate: () => Promise.resolve(true),
        turns: [] as Array<{ sessionId: string; prompt: string; aborted: boolean }>,
        steerCalls: [] as string[],
      };
      const d1 = new PlexusDaemon({ paths, port: 0, enableLock: false });
      d1.registerAdapter(makeTypedAdapter(st), "codex");
      const conn1 = await d1.start();

      // (a) Active Turn 0 (Standalone is 0-based) steered cleanly -> transcript row gets turnIndex 0; crash + restart cancels Turn 0 only.
      const sidA = "sess_r13_t05a";
      d1.sessions.upsert({ sessionId: sidA, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() }, { mode: "session", scopeId: `session:${sidA}`, metadata: {} });
      const pT1 = httpJson(conn1.url, conn1.token, `/api/sessions/${sidA}/turn`, { method: "POST", body: JSON.stringify({ prompt: "R13T05A_T1" }) });
      await t1Entered.promise;
      const steerA = await httpJson(conn1.url, conn1.token, `/api/sessions/${sidA}/turn`, { method: "POST", body: JSON.stringify({ prompt: "STEER_S1", steer: true }) });
      expect(steerA.status).toBe(200);
      expect(d1.transcripts.list(sidA).find((e) => e.kind === "user_message" && "text" in e && e.text.includes("STEER_S1"))?.turnIndex).toBe(0);
      expect(d1.transcripts.list(sidA).some((e) => e.turnIndex === 1)).toBe(false);

      // (b) Late steer accepted AFTER Turn 0 completed & Turn 1 started -> binds to Turn 0; restart keeps Turn 0 completed and cancels Turn 1 only.
      const sidB = "sess_r13_t05b";
      d1.sessions.upsert({ sessionId: sidB, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() }, { mode: "session", scopeId: `session:${sidB}`, metadata: {} });
      const b1Entered = makeGate<void>();
      const b1Gate = makeGate<void>();
      const steerEntered = makeGate<void>();
      const steerGate = makeGate<boolean>();
      st.holdTurnPrompt = "R13T05B_T1";
      st.onTurnEntered = () => b1Entered.resolve();
      st.turnGate = () => b1Gate.promise;
      st.steerMode = "hold";
      st.onSteerEntered = () => steerEntered.resolve();
      st.steerGate = () => steerGate.promise;
      const pB1 = httpJson(conn1.url, conn1.token, `/api/sessions/${sidB}/turn`, { method: "POST", body: JSON.stringify({ prompt: "R13T05B_T1" }) });
      await b1Entered.promise;
      const pLateSteer = httpJson(conn1.url, conn1.token, `/api/sessions/${sidB}/turn`, { method: "POST", body: JSON.stringify({ prompt: "STEER_LATE_S1", steer: true }) });
      await steerEntered.promise;

      const b2Entered = makeGate<void>();
      const b2Gate = makeGate<void>();
      st.holdTurnPrompt = "R13T05B_T2";
      st.onTurnEntered = () => b2Entered.resolve();
      st.turnGate = () => b2Gate.promise;
      b1Gate.resolve();
      await pB1;
      const pB2 = httpJson(conn1.url, conn1.token, `/api/sessions/${sidB}/turn`, { method: "POST", body: JSON.stringify({ prompt: "R13T05B_T2" }) });
      await b2Entered.promise;
      steerGate.resolve(true);
      expect((await pLateSteer).status).toBe(200);
      expect(d1.transcripts.list(sidB).find((e) => e.kind === "user_message" && "text" in e && e.text.includes("STEER_LATE_S1"))?.turnIndex).toBe(0);
      expect(d1.transcripts.list(sidB).some((e) => e.turnIndex === 2)).toBe(false);

      t1Gate.resolve();
      b2Gate.resolve();
      await d1.stop();
      await Promise.allSettled([pT1, pB2]);

      const dPrep = new PlexusDaemon({ paths, port: 0, enableLock: false });
      dPrep.db.run(`UPDATE plexus_sessions SET status = 'running' WHERE session_id IN (?, ?)`, sidA, sidB);
      dPrep.db.run(`DELETE FROM plexus_session_events WHERE session_id = ? AND turn_index = 0 AND kind = 'turn_status'`, sidA);
      dPrep.db.run(`DELETE FROM plexus_session_events WHERE session_id = ? AND turn_index = 1 AND kind = 'turn_status'`, sidB);
      await dPrep.stop();

      const d2 = new PlexusDaemon({ paths, port: 0, enableLock: false });
      await d2.start();
      cleanups.push(() => d2.stop());
      expect(d2.transcripts.list(sidA).filter((e) => e.kind === "turn_status" && e.turnIndex === 0 && e.status === "cancelled")).toHaveLength(1);
      expect(d2.transcripts.list(sidA).some((e) => e.turnIndex === 1)).toBe(false);
      expect(d2.transcripts.list(sidB).filter((e) => e.kind === "turn_status" && e.turnIndex === 0 && e.status === "completed")).toHaveLength(1);
      expect(d2.transcripts.list(sidB).filter((e) => e.kind === "turn_status" && e.turnIndex === 0 && e.status === "cancelled")).toHaveLength(0);
      expect(d2.transcripts.list(sidB).filter((e) => e.kind === "turn_status" && e.turnIndex === 1 && e.status === "cancelled")).toHaveLength(1);
    }

    // ---- R13-T06a/b/c (G2-R13-06): External preemption explicit cancelled boundary, rollback atomicity, and settledBeforePreempt ----
    {
      const root = createTempRoot("plexus-v017-g2r13-t06-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      let fakeNow = 1_740_200_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string }> = [];
      let holdProbeSid: string | undefined;
      const probeEntered = makeGate<void>();
      const probeGate = makeGate<void>();

      const stub = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          if (holdProbeSid && ids.includes(holdProbeSid)) {
            holdProbeSid = undefined;
            probeEntered.resolve();
            await probeGate.promise;
          }
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 4,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r13-t06",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r13-t06-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [
          { hostKind: "kettu", sessionId: "ks-r13-t06a", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-r13-t06b", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-r13-t06c", cwd: workDir, updatedAt: fakeNow },
        ],
      });

      // (a) Successful external preemption writes cancelled boundary on Turn 1; late A reply never overwrites Turn 1/2.
      const tA = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r13-t06a", cwd: workDir })).task;
      await d.bridge.send(tA.taskId, { prompt: "R13T06A_A" });
      const msg6aA = posts.filter((p) => p.sessionId === "ks-r13-t06a").at(-1)!.message;
      await d.bridge.send(tA.taskId, { prompt: "R13T06A_B", now: true });
      const msg6aB = posts.filter((p) => p.sessionId === "ks-r13-t06a").at(-1)!.message;
      // G2-R14-N01: supply A's late reply WHILE B is still active so reconcileSupersededDispatches() actually runs!
      transcriptBySid["ks-r13-t06a"] = {
        available: true,
        entries: [
          { kind: "user", text: msg6aA, createdAt: fakeNow + 5 },
          { kind: "agent", text: "late A", complete: true, createdAt: fakeNow + 12 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      const dispAState = (d.db.prepare(`SELECT state FROM plexus_bridge_external_dispatches WHERE task_id = ? ORDER BY dispatch_turn_seq ASC LIMIT 1`).get(tA.taskId) as { state: string }).state;
      expect(dispAState).toBe("superseded_settled");
      // Now settle B cleanly; Turn 1 must stay `cancelled` (single row) and Turn 2 must be `completed`.
      transcriptBySid["ks-r13-t06a"] = {
        available: true,
        entries: [
          { kind: "user", text: msg6aA, createdAt: fakeNow + 5 },
          { kind: "agent", text: "late A", complete: true, createdAt: fakeNow + 12 },
          { kind: "user", text: msg6aB, createdAt: fakeNow + 15 },
          { kind: "agent", text: "done B", complete: true, createdAt: fakeNow + 25 },
        ],
        totalUserCount: 2,
        maxPos: 4,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      const hist6a = d.bridge.getHistory(tA.taskId, { caller: "user", limit: 10 }).turns;
      expect(hist6a.find((x) => x.turn === 1)?.status).toBe("cancelled");
      expect(d.transcripts.list(tA.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === 1 && e.status === "cancelled")).toHaveLength(1);
      expect(hist6a.find((x) => x.turn === 2)?.status).toBe("completed");

      // (b) Preemption tx rollback leaves A active with zero cancelled boundary; A then completes cleanly.
      const tB = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r13-t06b", cwd: workDir })).task;
      await d.bridge.send(tB.taskId, { prompt: "R13T06B_A" });
      const msg6bA = posts.filter((p) => p.sessionId === "ks-r13-t06b").at(-1)!.message;
      d.db.exec(`CREATE TRIGGER r13t06b_block_ins BEFORE INSERT ON plexus_bridge_external_dispatches BEGIN SELECT RAISE(ABORT, 'inject_r13t06b_ins'); END;`);
      await expect(d.bridge.send(tB.taskId, { prompt: "R13T06B_B_FAIL", now: true })).rejects.toThrow("inject_r13t06b_ins");
      d.db.exec(`DROP TRIGGER r13t06b_block_ins;`);
      expect(d.transcripts.list(tB.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === 1 && e.status === "cancelled")).toHaveLength(0);
      expect((d.db.prepare(`SELECT state FROM plexus_bridge_external_dispatches WHERE task_id = ?`).get(tB.taskId) as { state: string }).state).toBe("dispatched");
      transcriptBySid["ks-r13-t06b"] = {
        available: true,
        entries: [
          { kind: "user", text: msg6bA, createdAt: fakeNow + 10 },
          { kind: "agent", text: "done A after rollback", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      expect(d.bridge.getHistory(tB.taskId, { caller: "user", limit: 10 }).turns.find((x) => x.turn === 1)?.status).toBe("completed");

      // (c) A finishes while B's preemption probe is held (settledBeforePreempt) -> Turn 1 stays completed, Turn 2 runs & completes!
      const tC = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r13-t06c", cwd: workDir })).task;
      await d.bridge.send(tC.taskId, { prompt: "R13T06C_A" });
      const msg6cA = posts.filter((p) => p.sessionId === "ks-r13-t06c").at(-1)!.message;
      holdProbeSid = "ks-r13-t06c";
      const pPreemptC = d.bridge.send(tC.taskId, { prompt: "R13T06C_B", now: true });
      await probeEntered.promise;
      transcriptBySid["ks-r13-t06c"] = {
        available: true,
        entries: [
          { kind: "user", text: msg6cA, createdAt: fakeNow + 10 },
          { kind: "agent", text: "A finished before preempt", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      probeGate.resolve();
      expect((await pPreemptC).delivery).toBe("resumed");
      const msg6cB = posts.filter((p) => p.sessionId === "ks-r13-t06c").at(-1)!.message;
      transcriptBySid["ks-r13-t06c"] = {
        available: true,
        entries: [
          ...transcriptBySid["ks-r13-t06c"].entries,
          { kind: "user", text: msg6cB, createdAt: fakeNow + 30 },
          { kind: "agent", text: "B done", complete: true, createdAt: fakeNow + 40 },
        ],
        totalUserCount: 2,
        maxPos: 4,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      const hist6c = d.bridge.getHistory(tC.taskId, { caller: "user", limit: 10 }).turns;
      expect(hist6c.find((x) => x.turn === 1)?.status).toBe("completed");
      expect(d.transcripts.list(tC.sessionId).filter((e) => e.kind === "turn_status" && e.turnIndex === 1 && e.status === "cancelled")).toHaveLength(0);
      expect(hist6c.find((x) => x.turn === 2)?.status).toBe("completed");
    }
  }, 45_000);

  it("closes G2-R14-01..05 (R14-T01..R14-T05a/b): delete teardown writer lease, same-gen late HTTP ACK timer preservation, canonical same-turn awaitingFullPromptDelivery binding, late steer after delete/recreate, and external preemption successor/capacity guards", async () => {
    const makeGate = <T = void>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const waitUntil = async (fn: () => boolean, timeoutMs = 4_000) => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return fn();
    };

    // ---- R14-T01 (G2-R14-01): DELETE holds native writer lease across terminateSession() and fails closed on throw ----
    {
      const root = createTempRoot("plexus-v017-g2r14-t01-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      let terminateEntered = makeGate<void>();
      let terminateGate = makeGate<void>();
      let blockTerminate = false;
      let throwTerminate = false;
      const sessions = new Map<string, SessionRecord>();
      const adapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex R14",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => ({ status: "completed", text: `ok:${input.prompt}` }),
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            if (blockTerminate) {
              blockTerminate = false;
              terminateEntered.resolve();
              await terminateGate.promise;
            }
            if (throwTerminate) {
              throw new Error("terminate_stuck_boom");
            }
            sessions.delete(sid);
          },
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());
      const kanban = new KanbanService(d);
      const groups = new GroupService(d, kanban);
      const grp = groups.createGroup({ name: "R14Lock", cwd: workDir });

      const t1 = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r14_t01", cwd: workDir })).task;
      await d.bridge.send(t1.taskId, { caller: "user", prompt: "R14T01_RUN" });
      expect(await waitUntil(() => d.bridge.resolveTask(t1.taskId)?.status === "idle")).toBe(true);

      blockTerminate = true;
      const delP = httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t1.sessionId)}`, { method: "DELETE" });
      await terminateEntered.promise;
      // DB rows are already deleted while terminateSession() is still blocked!
      expect(d.bridge.resolveTask(t1.taskId)).toBeUndefined();
      expect(d.sessions.get(t1.sessionId)).toBeUndefined();
      // Both Bridge attach AND Group addMember MUST return 409 while old runtime is exiting.
      await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r14_t01", cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId: "codex", nativeSessionId: "nat_r14_t01", alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);

      terminateGate.resolve();
      expect((await delP).status).toBe(200);
      // After clean runtime exit, re-attach succeeds.
      const t2 = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r14_t01", cwd: workDir })).task;
      expect(t2.nativeSessionId).toBe("nat_r14_t01");

      // Failed terminateSession() keeps teardown lease quarantined fail-closed (409).
      await d.bridge.send(t2.taskId, { caller: "user", prompt: "R14T01_RUN2" });
      expect(await waitUntil(() => d.bridge.resolveTask(t2.taskId)?.status === "idle")).toBe(true);
      throwTerminate = true;
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t2.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r14_t01", cwd: workDir })).rejects.toMatchObject({ status: 409 });
    }

    // ---- R14-T02 (G2-R14-02): Same-gen B settled before HTTP ACK; late B ACK never clears D's retry timer ----
    {
      const root = createTempRoot("plexus-v017-g2r14-t02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_000_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string }> = [];
      let bWakeEntered = makeGate<void>();
      let bWakeGate = makeGate<void>();
      let holdNextBWake = true;
      let armD503 = false;

      const stub = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          if (armD503) {
            armD503 = false;
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          }
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const msg = String(body.message ?? "");
        posts.push({ sessionId: String(body.sessionId ?? ""), message: msg });
        if (holdNextBWake && msg.includes("R14T02_B")) {
          holdNextBWake = false;
          bWakeEntered.resolve();
          await bWakeGate.promise;
        }
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const hEntered = makeGate<void>();
      const hGate = makeGate<void>();
      const sessions = new Map<string, SessionRecord>();
      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 1,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      d.registerAdapter({
        capabilities: async () => ({ harnessId: "codex", displayName: "Codex", tiers: ["L1"], nativeRuntimeAvailable: true, nativeUiPushAvailable: false, supportsNativeDeepLink: false, ownedModelPrefixes: ["codex/"] }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            if (input.prompt.includes("R14T02_HOLD")) {
              hEntered.resolve();
              await hGate.promise;
            }
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => { sessions.delete(sid); },
        },
      }, "codex");
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r14-t02",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r14-t02-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ hostKind: "kettu", sessionId: "ks-r14-t02", cwd: workDir, updatedAt: fakeNow }],
      });

      const hP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r14-t02-h", cwd: workDir, prompt: "R14T02_HOLD" });
      await hEntered.promise;
      const tExt = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r14-t02", cwd: workDir })).task;
      expect((await d.bridge.send(tExt.taskId, { prompt: "R14T02_B" })).delivery).toBe("queued");
      expect((await d.bridge.send(tExt.taskId, { prompt: "R14T02_D" })).delivery).toBe("queued");

      // Release H -> startQueuedSlot dispatches B and stalls waiting for B's HTTP ACK.
      hGate.resolve();
      await hP;
      await bWakeEntered.promise;
      const msgB = posts.find((p) => p.message.includes("R14T02_B"))!.message;

      // Settle B from pending_send via transcript while B's HTTP ACK is STILL held; D's first probe hits 503.
      armD503 = true;
      transcriptBySid["ks-r14-t02"] = {
        available: true,
        entries: [
          { kind: "user", text: msgB, createdAt: fakeNow + 10 },
          { kind: "agent", text: "B done before HTTP ACK", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      await new Promise((r) => setTimeout(r, 30));
      // Now release B's late HTTP ACK — must NOT clear D's same-gen retry timer!
      bWakeGate.resolve();
      expect(await waitUntil(() => posts.some((p) => p.message.includes("R14T02_D")), 3_000)).toBe(true);
      expect(posts.filter((p) => p.message.includes("R14T02_D"))).toHaveLength(1);
    }

    // ---- R14-T03 (G2-R14-03): Same-turn steer + zero-output auth marks original P; retry sends full P, zero retryLastTurn() ----
    {
      const root = createTempRoot("plexus-v017-g2r14-t03-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      let t1Entered = makeGate<void>();
      let t1Gate = makeGate<void>();
      let failFirstAuth = true;
      let retryLastTurnCalls = 0;
      const sendTurnPrompts: string[] = [];
      const adapter: HarnessAdapter = {
        capabilities: async () => ({ harnessId: "codex", displayName: "Codex", tiers: ["L1"], nativeRuntimeAvailable: true, nativeUiPushAvailable: false, supportsNativeDeepLink: false, ownedModelPrefixes: ["codex/"] }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          steerTurn: async () => true,
          retryLastTurn: async () => {
            retryLastTurnCalls += 1;
            return { status: "completed", text: "wrong_retry_last_turn" };
          },
          sendTurn: async (input) => {
            sendTurnPrompts.push(input.prompt);
            if (failFirstAuth) {
              failFirstAuth = false;
              t1Entered.resolve();
              await t1Gate.promise;
              return { status: "failed", text: "", error: "401 unauthorized", errorClass: "auth" };
            }
            return { status: "completed", text: "ok_full_retry" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => { sessions.delete(sid); },
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());

      const sid = "sess_r14_t03";
      d.sessions.upsert({ sessionId: sid, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() }, { mode: "session", scopeId: `session:${sid}`, metadata: {} });
      const p1 = httpJson(conn.url, conn.token, `/api/sessions/${sid}/turn`, { method: "POST", body: JSON.stringify({ prompt: "ORIGINAL_PROMPT_P" }) });
      await t1Entered.promise;
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${sid}/turn`, { method: "POST", body: JSON.stringify({ prompt: "STEER_SAME_TURN_C", steer: true }) })).status).toBe(200);
      t1Gate.resolve();
      expect((await p1).status).toBe(200);

      const userMsgsAfterFail = d.transcripts.list(sid).filter((e) => e.kind === "user_message" && e.turnIndex === 0);
      expect(userMsgsAfterFail).toHaveLength(2);
      const origP = userMsgsAfterFail.find((e) => "text" in e && e.text === "ORIGINAL_PROMPT_P");
      expect(origP && "awaitingFullPromptDelivery" in origP ? origP.awaitingFullPromptDelivery : false).toBe(true);

      // Retry P after credential refresh (resumeSession succeeds) — MUST NOT invoke retryLastTurn() and MUST resend full P!
      const retryRes = await httpJson(conn.url, conn.token, `/api/sessions/${sid}/turn`, { method: "POST", body: JSON.stringify({ prompt: "ORIGINAL_PROMPT_P" }) });
      expect(retryRes.status).toBe(200);
      expect(retryLastTurnCalls).toBe(0);
      expect(sendTurnPrompts.at(-1)).toContain("ORIGINAL_PROMPT_P");
      expect(sendTurnPrompts.at(-1)).not.toContain("[Retry]");
      const userMsgsAfterRetry = d.transcripts.list(sid).filter((e) => e.kind === "user_message" && e.turnIndex === 0);
      expect(userMsgsAfterRetry).toHaveLength(2);
      const origPAfter = userMsgsAfterRetry.find((e) => "text" in e && e.text === "ORIGINAL_PROMPT_P");
      expect(origPAfter).toBeDefined();
      expect(origPAfter?.seq).toBe(origP?.seq);
      expect(origPAfter && "awaitingFullPromptDelivery" in origPAfter ? origPAfter.awaitingFullPromptDelivery : undefined).toBeUndefined();
      const steerCAfterFail = userMsgsAfterFail.find((e) => "text" in e && e.text === "STEER_SAME_TURN_C");
      const steerCAfterRetry = userMsgsAfterRetry.find((e) => "text" in e && e.text === "STEER_SAME_TURN_C");
      expect(steerCAfterFail).toBeDefined();
      expect(steerCAfterFail && "awaitingFullPromptDelivery" in steerCAfterFail ? steerCAfterFail.awaitingFullPromptDelivery : undefined).toBeUndefined();
      expect(steerCAfterRetry).toBeDefined();
      expect(steerCAfterRetry && "awaitingFullPromptDelivery" in steerCAfterRetry ? steerCAfterRetry.awaitingFullPromptDelivery : undefined).toBeUndefined();
    }

    // ---- R14-T04a/b (G2-R14-04): Late Standalone steer after DELETE (and same-ID recreate) returns 409 with zero orphan/polluted rows ----
    {
      const root = createTempRoot("plexus-v017-g2r14-t04-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      let turnEntered = makeGate<void>();
      let turnGate = makeGate<void>();
      let steerEntered = makeGate<void>();
      let steerGate = makeGate<boolean>();
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter({
        capabilities: async () => ({ harnessId: "codex", displayName: "Codex", tiers: ["L1"], nativeRuntimeAvailable: true, nativeUiPushAvailable: false, supportsNativeDeepLink: false, ownedModelPrefixes: ["codex/"] }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          steerTurn: async () => {
            steerEntered.resolve();
            return await steerGate.promise;
          },
          sendTurn: async () => {
            turnEntered.resolve();
            await turnGate.promise;
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => { sessions.delete(sid); },
        },
      }, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());

      // (a) Deleted session — zero orphan transcript, zero meta, zero session.transcript bus events.
      const sidA = "sess_r14_t04a";
      d.sessions.upsert({ sessionId: sidA, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: 1000, updatedAt: 1000 }, { mode: "session", scopeId: `session:${sidA}`, metadata: {} });
      const pA = httpJson(conn.url, conn.token, `/api/sessions/${sidA}/turn`, { method: "POST", body: JSON.stringify({ prompt: "A" }) });
      await turnEntered.promise;
      const pSteerA = httpJson(conn.url, conn.token, `/api/sessions/${sidA}/turn`, { method: "POST", body: JSON.stringify({ prompt: "ORPHAN_STEER_A", steer: true }) });
      await steerEntered.promise;
      turnGate.resolve();
      await pA;
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${sidA}`, { method: "DELETE" })).status).toBe(200);
      const busSeqBefore = d.bus.latestSequence();
      steerGate.resolve(true);
      const steerARes = await pSteerA;
      expect(steerARes.status).toBe(409);
      expect(steerARes.body.code).toBe("session_deleted");
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_session_events WHERE session_id = ?`).get(sidA) as { c: number }).c).toBe(0);
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_session_transcript_meta WHERE session_id = ?`).get(sidA) as { c: number }).c).toBe(0);
      expect(d.bus.list({ afterSeq: busSeqBefore, limit: 50 }).some((e) => e.type === "session.transcript" && (e.payload as { sessionId?: string }).sessionId === sidA)).toBe(false);

      // (b) Recreated session with EXACT SAME sessionId AND pinned createdAt — zero contamination!
      turnEntered = makeGate<void>();
      turnGate = makeGate<void>();
      steerEntered = makeGate<void>();
      steerGate = makeGate<boolean>();
      const sidB = "sess_r14_t04b";
      d.sessions.upsert({ sessionId: sidB, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: 2000, updatedAt: 2000 }, { mode: "session", scopeId: `session:${sidB}`, metadata: {} });
      const pB = httpJson(conn.url, conn.token, `/api/sessions/${sidB}/turn`, { method: "POST", body: JSON.stringify({ prompt: "B" }) });
      await turnEntered.promise;
      const pSteerB = httpJson(conn.url, conn.token, `/api/sessions/${sidB}/turn`, { method: "POST", body: JSON.stringify({ prompt: "POLLUTING_STEER_B", steer: true }) });
      await steerEntered.promise;
      turnGate.resolve();
      await pB;
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${sidB}`, { method: "DELETE" })).status).toBe(200);
      d.sessions.upsert({ sessionId: sidB, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: 2000, updatedAt: 2000 }, { mode: "session", scopeId: `session:${sidB}`, metadata: {} });
      steerGate.resolve(true);
      const steerBRes = await pSteerB;
      expect(steerBRes.status).toBe(409);
      expect(steerBRes.body.code).toBe("session_deleted");
      expect(d.transcripts.list(sidB)).toHaveLength(0);
    }

    // ---- R14-T05a (G2-R14-05 Window A): A finishes & starts queued D while B preempt probe held -> B queues, D keeps slot (peak <= 2) ----
    {
      const root = createTempRoot("plexus-v017-g2r14-t05a-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_100_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string }> = [];
      let bProbeEntered = makeGate<void>();
      let bProbeGate = makeGate<void>();
      let blockNextProbe = false;

      const stub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          if (blockNextProbe) {
            blockNextProbe = false;
            bProbeEntered.resolve();
            await bProbeGate.promise;
          }
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 2,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r14-t05a",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r14-t05a-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [
          { hostKind: "kettu", sessionId: "ks-r14-5a-t", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-r14-5a-x", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-r14-5a-y", cwd: workDir, updatedAt: fakeNow },
        ],
      });

      const tT = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r14-5a-t", cwd: workDir })).task;
      await d.bridge.send(tT.taskId, { prompt: "R14T05A_A" });
      const msgA = posts.at(-1)!.message;
      expect((await d.bridge.send(tT.taskId, { prompt: "R14T05A_D", now: false })).delivery).toBe("queued");

      blockNextProbe = true;
      const pB = d.bridge.send(tT.taskId, { prompt: "R14T05A_B_URGENT", now: true });
      await bProbeEntered.promise;
      // Settle A while B's probe is held -> A's post-settlement hook automatically dispatches D (holding slot 1/2)!
      transcriptBySid["ks-r14-5a-t"] = {
        available: true,
        entries: [
          { kind: "user", text: msgA, createdAt: fakeNow + 10 },
          { kind: "agent", text: "A done", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      expect(await waitUntil(() => posts.some((p) => p.message.includes("R14T05A_D")))).toBe(true);
      const msgD = posts.find((p) => p.message.includes("R14T05A_D"))!.message;

      // Release B's probe -> MUST return queued (NOT overwrite D's slot token, NOT 409)!
      bProbeGate.resolve();
      expect((await pB).delivery).toBe("queued");

      // Prove D STILL occupies slot 1/2: X takes slot 2/2 (resumed), Y MUST queue at 2/2!
      const tX = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r14-5a-x", cwd: workDir })).task;
      const tY = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r14-5a-y", cwd: workDir })).task;
      expect((await d.bridge.send(tX.taskId, { prompt: "R14T05A_X" })).delivery).toBe("resumed");
      expect((await d.bridge.send(tY.taskId, { prompt: "R14T05A_Y" })).delivery).toBe("queued");

      // Complete D -> queued B automatically dispatches once.
      transcriptBySid["ks-r14-5a-t"] = {
        available: true,
        entries: [
          ...transcriptBySid["ks-r14-5a-t"].entries,
          { kind: "user", text: msgD, createdAt: fakeNow + 30 },
          { kind: "agent", text: "D done", complete: true, createdAt: fakeNow + 40 },
        ],
        totalUserCount: 2,
        maxPos: 4,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      expect(await waitUntil(() => posts.some((p) => p.message.includes("R14T05A_B_URGENT")))).toBe(true);
      expect(posts.filter((p) => p.message.includes("R14T05A_B_URGENT"))).toHaveLength(1);
    }

    // ---- R14-T05b (G2-R14-05 Window B): Preparing external A fails & releases sole slot; X claims 1/1; late B preemption MUST queue ----
    {
      const root = createTempRoot("plexus-v017-g2r14-t05b-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_200_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string }> = [];
      let aProbeEntered = makeGate<void>();
      let aProbeGate = makeGate<"ok" | "503">();
      let bProbeEntered = makeGate<void>();
      let bProbeGate = makeGate<void>();
      let probeStage: "normal" | "holdA" | "holdB" = "normal";

      const stub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          if (ids.includes("ks-r14-5b-t") && probeStage === "holdA") {
            probeStage = "holdB";
            aProbeEntered.resolve();
            const mode = await aProbeGate.promise;
            if (mode === "503") return new Response(JSON.stringify({ ok: false }), { status: 503 });
          } else if (ids.includes("ks-r14-5b-t") && probeStage === "holdB") {
            probeStage = "normal";
            bProbeEntered.resolve();
            await bProbeGate.promise;
          }
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const hEntered = makeGate<void>();
      const hGate = makeGate<void>();
      const sessions = new Map<string, SessionRecord>();
      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 1,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      d.registerAdapter({
        capabilities: async () => ({ harnessId: "codex", displayName: "Codex", tiers: ["L1"], nativeRuntimeAvailable: true, nativeUiPushAvailable: false, supportsNativeDeepLink: false, ownedModelPrefixes: ["codex/"] }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            if (input.prompt.includes("R14T05B_HOLD")) {
              hEntered.resolve();
              await hGate.promise;
            }
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => { sessions.delete(sid); },
        },
      }, "codex");
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r14-t05b",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r14-t05b-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [
          { hostKind: "kettu", sessionId: "ks-r14-5b-t", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-r14-5b-x", cwd: workDir, updatedAt: fakeNow },
        ],
      });

      const hP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r14-t05b-h", cwd: workDir, prompt: "R14T05B_HOLD" });
      await hEntered.promise;
      const tT = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r14-5b-t", cwd: workDir })).task;
      const tX = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r14-5b-x", cwd: workDir })).task;
      expect((await d.bridge.send(tT.taskId, { prompt: "R14T05B_A" })).delivery).toBe("queued");

      // Release H -> startQueuedSlot starts preparing A (no dispatch_id yet) and pauses in holdA.
      probeStage = "holdA";
      hGate.resolve();
      await hP;
      await aProbeEntered.promise;

      // Urgent B sees preparingTasks(tT) and pauses in holdB.
      const pB = d.bridge.send(tT.taskId, { prompt: "R14T05B_B_URGENT", now: true });
      await bProbeEntered.promise;

      // Fail A's probe (503) so A releases the sole caller slot; X immediately claims 1/1!
      aProbeGate.resolve("503");
      expect(await waitUntil(() => posts.length === 0 && d.bridge.resolveTask(tT.taskId)?.status === "queued")).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect((await d.bridge.send(tX.taskId, { prompt: "R14T05B_X" })).delivery).toBe("resumed");
      const msgX = posts.find((p) => p.message.includes("R14T05B_X"))!.message;

      // Release B's probe — MUST respect maxActivePerCaller=1 and queue behind X (never dispatch concurrently)!
      bProbeGate.resolve();
      expect((await pB).delivery).toBe("queued");
      expect(posts.some((p) => p.message.includes("R14T05B_B_URGENT"))).toBe(false);

      // Once X finishes, BOTH queued turns (A and B) MUST drain one by one strictly under slot limit 1 (G2-R15-N01).
      transcriptBySid["ks-r14-5b-x"] = {
        available: true,
        entries: [
          { kind: "user", text: msgX, createdAt: fakeNow + 10 },
          { kind: "agent", text: "X done", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      const countActiveDispatches = () =>
        (d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_external_dispatches WHERE task_id IN (?, ?) AND state IN ('pending_send', 'dispatched')`).get(tT.taskId, tX.taskId) as { c: number }).c;
      const tEntries: Array<{ kind: "user" | "agent"; text: string; complete?: boolean; createdAt: number }> = [];
      const seenMessages = new Set<string>();
      for (let round = 0; round < 2; round += 1) {
        expect(
          await waitUntil(() => posts.some((p) => p.sessionId === "ks-r14-5b-t" && !seenMessages.has(p.message)), 3_000),
        ).toBe(true);
        expect(countActiveDispatches()).toBeLessThanOrEqual(1);
        const nextPost = posts.find((p) => p.sessionId === "ks-r14-5b-t" && !seenMessages.has(p.message))!;
        seenMessages.add(nextPost.message);
        tEntries.push(
          { kind: "user", text: nextPost.message, createdAt: fakeNow + 30 + round * 20 },
          { kind: "agent", text: `done_${round}`, complete: true, createdAt: fakeNow + 40 + round * 20 },
        );
        transcriptBySid["ks-r14-5b-t"] = {
          available: true,
          entries: [...tEntries],
          totalUserCount: round + 1,
          maxPos: (round + 1) * 2,
        };
        await d.bridge.runExternalDispatchVerificationOnce();
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(posts.filter((p) => p.message.includes("R14T05B_A"))).toHaveLength(1);
      expect(posts.filter((p) => p.message.includes("R14T05B_B_URGENT"))).toHaveLength(1);
      expect(countActiveDispatches()).toBe(0);
      expect((d.db.prepare(`SELECT queued_json FROM plexus_bridge_tasks WHERE task_id = ?`).get(tT.taskId) as { queued_json: string }).queued_json).toBe("[]");
    }

    // ---- R15-T01 (G2-R15-01): Stateful adapter missing terminateSession() quarantines writer lease on DELETE when live handle exists ----
    {
      const root = createTempRoot("plexus-v017-g2r15-t01-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const noTermAdapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex NoTerm",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "completed", text: "ok" }),
          // Intentionally leaves handle alive in `sessions` and omits `terminateSession`.
          cancelSession: async () => {},
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(noTermAdapter, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());
      const groups = new GroupService(d, new KanbanService(d));
      const grp = groups.createGroup({ name: "R15T01", cwd: workDir });

      // Control: attached session that NEVER started a runtime -> DELETE releases lease cleanly.
      const tNeverStarted = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r15_t01_ctrl", cwd: workDir })).task;
      expect(await noTermAdapter.runtime.getSessionStatus(tNeverStarted.sessionId)).toBeUndefined();
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(tNeverStarted.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      const tCtrlReattach = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r15_t01_ctrl", cwd: workDir })).task;
      expect(tCtrlReattach.nativeSessionId).toBe("nat_r15_t01_ctrl");

      // Active stateful handle without terminateSession() -> DELETE quarantines lease fail-closed!
      const tLive = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r15_t01_live", cwd: workDir })).task;
      await d.bridge.send(tLive.taskId, { caller: "user", prompt: "R15T01_LIVE" });
      expect(await waitUntil(() => d.bridge.resolveTask(tLive.taskId)?.status === "idle")).toBe(true);
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(tLive.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      expect(await noTermAdapter.runtime.getSessionStatus(tLive.sessionId)).toBeDefined();
      await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r15_t01_live", cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId: "codex", nativeSessionId: "nat_r15_t01_live", alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);
    }

    // ---- R15-T03a (G2-R15-03 Window A): Auto-drained B settles early before ACK, D queues while preparing, ACK exit auto-runs D ----
    {
      const root = createTempRoot("plexus-v017-g2r15-t03a-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_300_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string }> = [];
      let bWakeEntered = makeGate<void>();
      let bWakeGate = makeGate<void>();

      const stub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const msg = String(body.message ?? "");
        posts.push({ sessionId: String(body.sessionId ?? ""), message: msg });
        if (msg.includes("R15T03A_B")) {
          bWakeEntered.resolve();
          await bWakeGate.promise;
        }
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 2,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r15-t03a",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r15-t03a-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ hostKind: "kettu", sessionId: "ks-r15-3a", cwd: workDir, updatedAt: fakeNow }],
      });

      const t = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r15-3a", cwd: workDir })).task;
      await d.bridge.send(t.taskId, { prompt: "R15T03A_A" });
      const msgA = posts.find((p) => p.message.includes("R15T03A_A"))!.message;
      expect((await d.bridge.send(t.taskId, { prompt: "R15T03A_B", now: false })).delivery).toBe("queued");

      // Settle A -> post-settlement hook auto-dispatches B (whose HTTP ACK hangs in bWakeGate).
      transcriptBySid["ks-r15-3a"] = {
        available: true,
        entries: [
          { kind: "user", text: msgA, createdAt: fakeNow + 10 },
          { kind: "agent", text: "A done", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      await bWakeEntered.promise;
      const msgB = posts.find((p) => p.message.includes("R15T03A_B"))!.message;

      // Settle B early via transcript while B's HTTP ACK is still suspended (queue empty).
      transcriptBySid["ks-r15-3a"] = {
        available: true,
        entries: [
          ...transcriptBySid["ks-r15-3a"].entries,
          { kind: "user", text: msgB, createdAt: fakeNow + 30 },
          { kind: "agent", text: "B done", complete: true, createdAt: fakeNow + 40 },
        ],
        totalUserCount: 2,
        maxPos: 4,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      expect(d.bridge.externalDispatches.getActiveDispatchForTask(t.taskId)).toBeUndefined();

      // Submit ordinary D while B's preparing claim is still held -> MUST queue.
      expect((await d.bridge.send(t.taskId, { prompt: "R15T03A_D", now: false })).delivery).toBe("queued");
      expect(posts.some((p) => p.message.includes("R15T03A_D"))).toBe(false);

      // Release B's HTTP ACK -> preparation exit MUST reconcile live queue and auto-dispatch D exactly once!
      bWakeGate.resolve();
      expect(await waitUntil(() => posts.some((p) => p.message.includes("R15T03A_D")), 3_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(posts.filter((p) => p.message.includes("R15T03A_D"))).toHaveLength(1);
    }

    // ---- R15-T03b (G2-R15-03 Window B): A probe 503s, B preempt probe held past retry window then 503s, recovery auto-runs A ----
    {
      const root = createTempRoot("plexus-v017-g2r15-t03b-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_400_000_000;
      const posts: Array<{ sessionId: string; message: string }> = [];
      let aProbeEntered = makeGate<void>();
      let aProbeGate = makeGate<"503">();
      let bProbeEntered = makeGate<void>();
      let bProbeGate = makeGate<"503">();
      let probeStage: "normal" | "holdA" | "holdB" | "healthy" = "normal";

      const stub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          if (ids.includes("ks-r15-3b") && probeStage === "holdA") {
            probeStage = "holdB";
            aProbeEntered.resolve();
            await aProbeGate.promise;
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          }
          if (ids.includes("ks-r15-3b") && probeStage === "holdB") {
            probeStage = "healthy";
            bProbeEntered.resolve();
            await bProbeGate.promise;
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          }
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const hEntered = makeGate<void>();
      const hGate = makeGate<void>();
      const sessions = new Map<string, SessionRecord>();
      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 1,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      d.registerAdapter({
        capabilities: async () => ({ harnessId: "codex", displayName: "Codex", tiers: ["L1"], nativeRuntimeAvailable: true, nativeUiPushAvailable: false, supportsNativeDeepLink: false, ownedModelPrefixes: ["codex/"] }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            if (input.prompt.includes("R15T03B_HOLD")) {
              hEntered.resolve();
              await hGate.promise;
            }
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => { sessions.delete(sid); },
        },
      }, "codex");
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r15-t03b",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r15-t03b-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ hostKind: "kettu", sessionId: "ks-r15-3b", cwd: workDir, updatedAt: fakeNow }],
      });

      const hP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r15-t03b-h", cwd: workDir, prompt: "R15T03B_HOLD" });
      await hEntered.promise;
      const t = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r15-3b", cwd: workDir })).task;
      expect((await d.bridge.send(t.taskId, { prompt: "R15T03B_A" })).delivery).toBe("queued");

      probeStage = "holdA";
      hGate.resolve();
      await hP;
      await aProbeEntered.promise;

      const pB = d.bridge.send(t.taskId, { prompt: "R15T03B_B_URGENT", now: true });
      await bProbeEntered.promise;

      // Fail A's probe (503) and wait PAST A's 150ms retry window while B's probe still occupies preparingTasks.
      aProbeGate.resolve("503");
      await new Promise((r) => setTimeout(r, 260));
      expect(posts).toHaveLength(0);

      // Fail B's probe (503) -> host is healthy now; exiting final preparing claim MUST re-arm A on live gen G!
      bProbeGate.resolve("503");
      await expect(pB).rejects.toMatchObject({ status: 503 });
      expect(await waitUntil(() => posts.some((p) => p.message.includes("R15T03B_A")), 3_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 60));
      expect(posts.filter((p) => p.message.includes("R15T03B_A"))).toHaveLength(1);
    }

    // ---- R15-T04 (G2-R15-04): Rolled-back permanent rejection blocks B's settledBeforePreempt fallback (0 POSTs) and never clobbers B2 ----
    {
      const root = createTempRoot("plexus-v017-g2r15-t04-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_500_000_000;
      const posts: Array<{ sessionId: string; message: string }> = [];
      let aProbeEntered = makeGate<void>();
      let aProbeGate = makeGate<void>();
      let bProbeEntered = makeGate<void>();
      let bProbeGate = makeGate<void>();
      let probeStage: "normal" | "holdA404" | "holdB" | "healthy" = "normal";

      const stub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          if (ids.includes("ks-r15-4-t") && probeStage === "holdA404") {
            probeStage = "holdB";
            aProbeEntered.resolve();
            await aProbeGate.promise;
            return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (ids.includes("ks-r15-4-t") && probeStage === "holdB") {
            probeStage = "healthy";
            bProbeEntered.resolve();
            await bProbeGate.promise;
          }
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const hEntered = makeGate<void>();
      const hGate = makeGate<void>();
      const sessions = new Map<string, SessionRecord>();
      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 1,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: () => ({ available: true, entries: [], totalUserCount: 0, maxPos: 0 }),
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      d.registerAdapter({
        capabilities: async () => ({ harnessId: "codex", displayName: "Codex", tiers: ["L1"], nativeRuntimeAvailable: true, nativeUiPushAvailable: false, supportsNativeDeepLink: false, ownedModelPrefixes: ["codex/"] }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            if (input.prompt.includes("R15T04_HOLD")) {
              hEntered.resolve();
              await hGate.promise;
            }
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => { sessions.delete(sid); },
        },
      }, "codex");
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r15-t04",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r15-t04-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [
          { hostKind: "kettu", sessionId: "ks-r15-4-t", cwd: workDir, updatedAt: fakeNow },
          { hostKind: "kettu", sessionId: "ks-r15-4-x", cwd: workDir, updatedAt: fakeNow },
        ],
      });

      const hP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r15-t04-h", cwd: workDir, prompt: "R15T04_HOLD" });
      await hEntered.promise;
      const tT = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r15-4-t", cwd: workDir })).task;
      const tX = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r15-4-x", cwd: workDir })).task;
      expect((await d.bridge.send(tT.taskId, { prompt: "R15T04_A" })).delivery).toBe("queued");

      probeStage = "holdA404";
      hGate.resolve();
      await hP;
      await aProbeEntered.promise;

      const pB = d.bridge.send(tT.taskId, { prompt: "R15T04_B_URGENT", now: true });
      await bProbeEntered.promise;

      // Block A's terminal failure commit via SQLite trigger so bridge_perm_reject persists durably!
      d.db.exec(`CREATE TRIGGER r15t04_block_fail BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r15t04'); END;`);
      aProbeGate.resolve();
      expect(
        await waitUntil(
          () => (d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${tT.taskId}:%`) as { c: number }).c === 1,
          3_000,
        ),
      ).toBe(true);

      // Release B's probe (host is healthy again) -> MUST fail 503 with ZERO B POSTs!
      bProbeGate.resolve();
      await expect(pB).rejects.toMatchObject({ status: 503, code: "bridge_pending_settlement_unresolved" });
      expect(posts.some((p) => p.message.includes("R15T04_B_URGENT"))).toBe(false);

      // Drop trigger and let A's permanent rejection commit cleanly.
      d.db.exec(`DROP TRIGGER r15t04_block_fail;`);
      expect(await waitUntil(() => d.bridge.resolveTask(tT.taskId)?.status === "failed", 3_000)).toBe(true);
      expect((d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${tT.taskId}:%`) as { c: number }).c).toBe(0);

      // Now B2 runs cleanly on slot 1/1; submitting C while B2 runs leaves B2 running and X queued!
      expect((await d.bridge.send(tT.taskId, { prompt: "R15T04_B2" })).delivery).toBe("resumed");
      expect(posts.filter((p) => p.message.includes("R15T04_B2"))).toHaveLength(1);
      expect((await d.bridge.send(tT.taskId, { prompt: "R15T04_C", now: false })).delivery).toBe("queued");
      expect(d.bridge.resolveTask(tT.taskId)?.status).toBe("running");
      expect((await d.bridge.send(tX.taskId, { prompt: "R15T04_X" })).delivery).toBe("queued");
    }
  }, 45_000);

  it("closes G2-R16-01..04 and G2-R16-N01 (R16-T01, R16-T02a/b, R16-T03, R16-T04a/b/c, R16-N01)", async () => {
    const makeGate = <T = void>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((r, rej) => { resolve = r; reject = rej; });
      return { promise, resolve, reject };
    };
    const waitUntil = async (fn: () => boolean, timeoutMs = 4_000): Promise<boolean> => {
      const dead = Date.now() + timeoutMs;
      while (Date.now() < dead) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return fn();
    };

    // ---- R16-T01 (G2-R16-01): Tainted no-terminateSession stateful handle stays quarantined on DELETE after auth / usage_limit ----
    for (const errClass of ["auth", "usage_limit"] as const) {
      const root = createTempRoot(`plexus-v017-g2r16-t01-${errClass}-`);
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const noTermAdapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex R16T01",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({
            status: "failed",
            text: "",
            error: errClass === "auth" ? "401 unauthorized" : "429 quota exceeded",
            errorClass: errClass,
          }),
          // Leaves raw handle alive and omits terminateSession().
          cancelSession: async () => {},
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(noTermAdapter, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());
      const groups = new GroupService(d, new KanbanService(d));
      const grp = groups.createGroup({ name: `R16T01-${errClass}`, cwd: workDir });

      const nativeId = `nat_r16_t01_${errClass}`;
      const t = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).task;
      await d.bridge.send(t.taskId, { caller: "user", prompt: `TRIGGER_${errClass}` });
      expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "failed")).toBe(true);
      // Proxy projects tainted handle as failed, yet raw adapter Map still retains live handle!
      expect((await noTermAdapter.runtime.getSessionStatus(t.sessionId))?.nativeSessionId).toBe(nativeId);
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      expect(sessions.has(t.sessionId)).toBe(true);
      await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId: "codex", nativeSessionId: nativeId, alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);
    }

    // ---- R16-T02a/b (G2-R16-02): Hookless adapter late G1 spawn/resume return NEVER terminates or unpins G2 ----
    {
      const root = createTempRoot("plexus-v017-g2r16-t02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const terminateCalls: string[] = [];
      let spawnCount = 0;
      let g1SpawnEntered = makeGate<void>();
      let g1SpawnGate = makeGate<SessionRecord>();

      const hooklessAdapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex Hookless",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            spawnCount += 1;
            const seq = spawnCount;
            if (seq === 1) {
              g1SpawnEntered.resolve();
              return await g1SpawnGate.promise;
            }
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_spawn_g${seq}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => ({
            status: "completed",
            text: `ok:${sessions.get(input.sessionId)?.nativeSessionId}:${input.prompt}`,
          }),
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            terminateCalls.push(sid);
            sessions.delete(sid);
          },
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(hooklessAdapter, "codex");
      await d.start();
      cleanups.push(() => d.stop());

      // (a) spawnSession G1 late success -> G2 stays active and pinned!
      const tSpawnP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r16-t02a", cwd: workDir, prompt: "G1_SPAWN" });
      const tSpawnSettled = tSpawnP.then(
        () => ({ ok: true as const }),
        (err) => ({ ok: false as const, err }),
      );
      await g1SpawnEntered.promise;
      const tSpawn = d.bridge.resolveTask("r16-t02a")!;
      expect(tSpawn).toBeTruthy();
      await d.bridge.stop(tSpawn.taskId, { caller: "user" });
      await d.bridge.send(tSpawn.taskId, { caller: "user", prompt: "G2_SPAWN_T1" });
      expect(await waitUntil(() => d.bridge.resolveTask(tSpawn.taskId)?.status === "idle")).toBe(true);
      const g2SpawnInst = d.getSessionRuntimeInstanceId(tSpawn.sessionId);
      expect(g2SpawnInst).toBeTruthy();
      expect(sessions.get(tSpawn.sessionId)?.nativeSessionId).toBe("nat_spawn_g2");
      const termBeforeSpawnG1 = terminateCalls.length;
      g1SpawnGate.resolve({ sessionId: tSpawn.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" }, nativeSessionId: "nat_spawn_g1", cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() });
      expect((await tSpawnSettled).ok).toBe(false);
      await new Promise((r) => setTimeout(r, 80));
      expect(terminateCalls.length).toBe(termBeforeSpawnG1);
      expect(d.getSessionRuntimeInstanceId(tSpawn.sessionId)).toBe(g2SpawnInst);
      expect(sessions.get(tSpawn.sessionId)?.nativeSessionId).toBe("nat_spawn_g2");
      await d.bridge.send(tSpawn.taskId, { caller: "user", prompt: "G2_SPAWN_T2" });
      expect(await waitUntil(() => d.bridge.resolveTask(tSpawn.taskId)?.lastResult?.includes("G2_SPAWN_T2") ?? false)).toBe(true);

      // (b) resumeSession G1 late success -> G2 stays active and pinned!
      // Launch G1 via maxActivePerCaller=1 delayed slot (`startQueuedSlot` calls resumeSession outside task lane).
      const rootB = createTempRoot("plexus-v017-g2r16-t02b-");
      const workDirB = join(rootB, "ws");
      mkdirSync(workDirB, { recursive: true });
      const sessionsB = new Map<string, SessionRecord>();
      const terminateCallsB: string[] = [];
      let resumeCountB = 0;
      const hEnteredB = makeGate<void>();
      const hGateB = makeGate<void>();
      const g1ResEnteredB = makeGate<void>();
      const g1ResGateB = makeGate<SessionRecord>();
      const adapterB: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex Hookless B",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessionsB.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessionsB.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            resumeCountB += 1;
            if (resumeCountB === 1) {
              g1ResEnteredB.resolve();
              return await g1ResGateB.promise;
            }
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessionsB.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            if (input.prompt.includes("R16T02B_HOLD")) {
              hEnteredB.resolve();
              await hGateB.promise;
            }
            return { status: "completed", text: `ok:${sessionsB.get(input.sessionId)?.nativeSessionId}:${input.prompt}` };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            terminateCallsB.push(sid);
            sessionsB.delete(sid);
          },
        },
      };
      const dB = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(rootB, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: { maxActivePerCaller: 1 },
      });
      dB.registerAdapter(adapterB, "codex");
      await dB.start();
      cleanups.push(() => dB.stop());

      const hP = dB.bridge.spawn({ harnessId: "codex", caller: "user", name: "r16-t02b-h", cwd: workDirB, prompt: "R16T02B_HOLD" });
      await hEnteredB.promise;
      const tRes = (await dB.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r16_t02b", cwd: workDirB })).task;
      expect((await dB.bridge.send(tRes.taskId, { caller: "user", prompt: "G1_RESUME" })).delivery).toBe("queued");
      hGateB.resolve();
      await hP;
      await g1ResEnteredB.promise;
      await dB.bridge.stop(tRes.taskId, { caller: "user" });
      await dB.bridge.send(tRes.taskId, { caller: "user", prompt: "G2_RESUME_T1" });
      expect(await waitUntil(() => dB.bridge.resolveTask(tRes.taskId)?.status === "idle")).toBe(true);
      const g2ResInst = dB.getSessionRuntimeInstanceId(tRes.sessionId);
      expect(g2ResInst).toBeTruthy();
      const termBeforeResG1 = terminateCallsB.length;
      g1ResGateB.resolve({ sessionId: tRes.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" }, nativeSessionId: "nat_r16_t02b", cwd: workDirB, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() });
      await new Promise((r) => setTimeout(r, 80));
      expect(terminateCallsB.length).toBe(termBeforeResG1);
      expect(dB.getSessionRuntimeInstanceId(tRes.sessionId)).toBe(g2ResInst);
      expect(sessionsB.get(tRes.sessionId)?.nativeSessionId).toBe("nat_r16_t02b");
      await dB.bridge.send(tRes.taskId, { caller: "user", prompt: "G2_RESUME_T2" });
      expect(await waitUntil(() => dB.bridge.resolveTask(tRes.taskId)?.lastResult?.includes("G2_RESUME_T2") ?? false)).toBe(true);
    }

    // ---- R16-T03 (G2-R16-03): Hookless Standalone resume keeps self-lease exempt for pinAfterAcquire + policy recording ----
    for (const includeTerminate of [true, false]) {
      const root = createTempRoot(`plexus-v017-g2r16-t03-${includeTerminate ? "term" : "noterm"}-`);
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      let resumeCalls = 0;
      let terminateCalls = 0;
      let firstResumeEntered = makeGate<void>();
      let firstResumeGate = makeGate<void>();
      let holdFirst = includeTerminate;

      const adapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex Standalone",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            resumeCalls += 1;
            if (holdFirst) {
              holdFirst = false;
              firstResumeEntered.resolve();
              await firstResumeGate.promise;
            }
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => ({ status: "completed", text: `ok:${input.prompt}` }),
          cancelSession: async () => {},
          ...(includeTerminate
            ? {
                terminateSession: async (sid: string) => {
                  terminateCalls += 1;
                  sessions.delete(sid);
                },
              }
            : {}),
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());

      const sid = `sess_r16_t03_${includeTerminate ? "term" : "noterm"}`;
      const nativeId = `nat_r16_t03_${includeTerminate ? "term" : "noterm"}`;
      d.sessions.upsert(
        { sessionId: sid, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "mock" }, nativeSessionId: nativeId, cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() },
        { mode: "session", scopeId: `session:${sid}`, metadata: { effectivePermissionPolicy: "auto-edit" } },
      );

      const t1P = httpJson(conn.url, conn.token, `/api/sessions/${sid}/turn`, { method: "POST", body: JSON.stringify({ prompt: "TURN_1" }) });
      if (includeTerminate) {
        await firstResumeEntered.promise;
        // Competing session MUST still observe the native writer lease while sid is resuming!
        await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).rejects.toMatchObject({ status: 409 });
        firstResumeGate.resolve();
      }
      expect((await t1P).status).toBe(200);
      const inst1 = d.getSessionRuntimeInstanceId(sid);
      expect(inst1).toBeTruthy();
      expect(d.getSessionRuntimePolicy(sid)).toBe("auto-edit");
      expect(resumeCalls).toBe(1);
      expect(terminateCalls).toBe(0);

      // Turn 2 reuses the exact same instance with ZERO extra terminateSession/resumeSession (and zero 409 on noTerm)!
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${sid}/turn`, { method: "POST", body: JSON.stringify({ prompt: "TURN_2" }) })).status).toBe(200);
      expect(d.getSessionRuntimeInstanceId(sid)).toBe(inst1);
      expect(resumeCalls).toBe(1);
      expect(terminateCalls).toBe(0);
    }

    // ---- R16-T04a/b/c (G2-R16-04): Post-acquisition CLI detach, Group removeMember & deleteGroup hold teardown leases ----
    for (const exitKind of ["detach", "removeMember", "deleteGroup"] as const) {
      const root = createTempRoot(`plexus-v017-g2r16-t04-${exitKind}-`);
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const turnCompletedBySid = new Map<string, number>();
      let blockTerminate = false;
      let throwTerminate = false;
      let termEntered = makeGate<void>();
      let termGate = makeGate<void>();

      const makeAdapter = (withTerm: boolean): HarnessAdapter => ({
        capabilities: async () => ({
          harnessId: withTerm ? "claude" : "noterm",
          displayName: withTerm ? "Claude" : "NoTerm",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: [withTerm ? "claude/" : "noterm/"],
        }),
        runtime: {
          harnessId: withTerm ? "claude" : "noterm",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: withTerm ? "claude" : "noterm", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: withTerm ? "claude" : "noterm", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            turnCompletedBySid.set(input.sessionId, (turnCompletedBySid.get(input.sessionId) ?? 0) + 1);
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          ...(withTerm
            ? {
                terminateSession: async (sid: string) => {
                  if (blockTerminate) {
                    blockTerminate = false;
                    termEntered.resolve();
                    await termGate.promise;
                  }
                  if (throwTerminate) {
                    throw new Error("teardown_boom");
                  }
                  sessions.delete(sid);
                },
              }
            : {}),
        },
      });

      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(makeAdapter(true), "claude");
      d.registerAdapter(makeAdapter(false), "noterm");
      await d.start();
      cleanups.push(() => d.stop());
      const groups = new GroupService(d, new KanbanService(d));
      const guardGrp = groups.createGroup({ name: `Guard-${exitKind}`, cwd: workDir });

      const runExitCycle = async (harness: "claude" | "noterm", nativeId: string, runTurn: boolean) => {
        if (exitKind === "detach") {
          const t = (await d.bridge.attach({ harnessId: harness, nativeSessionId: nativeId, cwd: workDir })).task;
          if (runTurn) {
            await d.bridge.send(t.taskId, { caller: "user", prompt: "TURN" });
            expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "idle")).toBe(true);
          }
          return () => d.bridge.detach(t.taskId, { caller: "user" });
        }
        const g = groups.createGroup({
          name: `Room-${nativeId}`,
          cwd: workDir,
          members: [{ harnessId: harness, nativeSessionId: nativeId, alias: "worker", cwd: workDir }],
        });
        if (runTurn) {
          const m = g.members[0]!;
          groups.postMessage(g.id, { fromKind: "user", body: "@worker hi" });
          expect(
            await waitUntil(
              () =>
                (turnCompletedBySid.get(m.mirrorSessionId) ?? 0) >= 1 &&
                Boolean(d.getSessionRuntimeInstanceId(m.mirrorSessionId)) &&
                groups
                  .getGroup(g.id)
                  ?.members.find((x) => x.memberInstanceId === m.memberInstanceId)?.state ===
                  "waiting",
            ),
          ).toBe(true);
        }
        return exitKind === "removeMember"
          ? () => groups.removeMember(g.id, "worker")
          : () => groups.deleteGroup(g.id);
      };

      // 1) Hung terminateSession blocks both attach and addMember until released, then re-bind succeeds.
      const n1 = `nat_r16_t04_${exitKind}_1`;
      const doExit1 = await runExitCycle("claude", n1, true);
      blockTerminate = true;
      termEntered = makeGate<void>();
      termGate = makeGate<void>();
      const exit1P = doExit1();
      await termEntered.promise;
      await expect(d.bridge.attach({ harnessId: "claude", nativeSessionId: n1, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(guardGrp.id, { harnessId: "claude", nativeSessionId: n1, alias: "blocked1", cwd: workDir }),
      ).toThrow(/in-flight/i);
      termGate.resolve();
      await exit1P;
      const rebound = (await d.bridge.attach({ harnessId: "claude", nativeSessionId: n1, cwd: workDir })).task;
      expect(rebound.nativeSessionId).toBe(n1);

      // 2) Throwing terminateSession keeps teardown lease quarantined fail-closed (409).
      const n2 = `nat_r16_t04_${exitKind}_2`;
      const doExit2 = await runExitCycle("claude", n2, true);
      throwTerminate = true;
      await doExit2();
      throwTerminate = false;
      await expect(d.bridge.attach({ harnessId: "claude", nativeSessionId: n2, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(guardGrp.id, { harnessId: "claude", nativeSessionId: n2, alias: "blocked2", cwd: workDir }),
      ).toThrow(/in-flight/i);

      // 3) Missing terminateSession on live handle keeps quarantined; never-started control releases cleanly.
      const n3 = `nat_r16_t04_${exitKind}_3`;
      const doExit3 = await runExitCycle("noterm", n3, true);
      await doExit3();
      await expect(d.bridge.attach({ harnessId: "noterm", nativeSessionId: n3, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(guardGrp.id, { harnessId: "noterm", nativeSessionId: n3, alias: "blocked3", cwd: workDir }),
      ).toThrow(/in-flight/i);

      const nCtrl = `nat_r16_t04_${exitKind}_ctrl`;
      const doExitCtrl = await runExitCycle("noterm", nCtrl, false);
      await doExitCtrl();
      expect((await d.bridge.attach({ harnessId: "noterm", nativeSessionId: nCtrl, cwd: workDir })).task.nativeSessionId).toBe(nCtrl);
    }

    // ---- R16-N01 (G2-R16-N01): Independently verify settledBeforePreempt fallback blocks uncommitted bridge_perm_reject ----
    {
      const root = createTempRoot("plexus-v017-g2r16-n01-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const fakeNow = 1_750_600_000_000;
      const transcriptBySid: Record<string, ReadExternalTranscriptResult> = {};
      const posts: Array<{ sessionId: string; message: string }> = [];
      let bProbeEntered = makeGate<void>();
      let bProbeGate = makeGate<void>();
      let probeMode: "normal" | "holdB" | "missingQ" = "normal";
      let ksResolveCount = 0;

      const stub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
      const port = (stub.address() as { port: number }).port;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(init?.body ? String(init.body) : "{}") as Record<string, unknown>;
        if (url.includes("/resolve-sessions")) {
          const ids = Array.isArray(body.sessionIds) ? (body.sessionIds as string[]) : [];
          if (ids.includes("ks-r16-n01")) {
            ksResolveCount += 1;
          }
          if (ids.includes("ks-r16-n01") && probeMode === "holdB") {
            probeMode = "missingQ";
            bProbeEntered.resolve();
            await bProbeGate.promise;
            return new Response(
              JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (ids.includes("ks-r16-n01") && probeMode === "missingQ") {
            return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return new Response(
            JSON.stringify({ ok: true, sessions: ids.map((sid) => ({ hostKind: "kettu", sessionId: sid, cwd: workDir, updatedAt: fakeNow, runtimeState: "idle", queueState: "empty" })) }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        posts.push({ sessionId: String(body.sessionId ?? ""), message: String(body.message ?? "") });
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), { status: 200, headers: { "Content-Type": "application/json" } });
      };

      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: {
          maxActivePerCaller: 2,
          externalDispatchOptions: {
            now: () => fakeNow,
            fetchImpl: mockFetch,
            readTranscriptOverride: ({ hostSessionId }) => transcriptBySid[hostSessionId] ?? { available: true, entries: [], totalUserCount: 0, maxPos: 0 },
            fastPathRetryDelaysMs: [0],
            basePollDelayMs: 60_000,
            confirmProbeDelayMs: 60_000,
          },
        },
      });
      await d.start();
      cleanups.push(() => d.stop());
      await d.bridges.register({
        bridgeId: "br-r16-n01",
        hostKind: "kettu",
        callbackUrl: `http://127.0.0.1:${port}/wakeup`,
        callbackToken: "tok-r16-n01-0123456789abcdef",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144, resolveSessions: true },
        sessions: [{ hostKind: "kettu", sessionId: "ks-r16-n01", cwd: workDir, updatedAt: fakeNow }],
      });

      const t = (await d.bridge.attach({ harnessId: "kettu", nativeSessionId: "ks-r16-n01", cwd: workDir })).task;
      await d.bridge.send(t.taskId, { prompt: "R16N01_A" });
      const msgA = posts.find((p) => p.message.includes("R16N01_A"))!.message;
      expect((await d.bridge.send(t.taskId, { prompt: "R16N01_Q", now: false })).delivery).toBe("queued");

      // Hold urgent B (captured preemptDispatchId = dsp_A) inside B's first resolve probe.
      probeMode = "holdB";
      const pB = d.bridge.send(t.taskId, { prompt: "R16N01_B_URGENT", now: true });
      await bProbeEntered.promise;

      // Settle A while blocking `failed` insert so Q's auto-drain 404 persists bridge_perm_reject!
      d.db.exec(`CREATE TRIGGER r16n01_block_fail BEFORE INSERT ON plexus_bridge_events WHEN NEW.kind = 'failed' BEGIN SELECT RAISE(ABORT, 'inject_r16n01'); END;`);
      transcriptBySid["ks-r16-n01"] = {
        available: true,
        entries: [
          { kind: "user", text: msgA, createdAt: fakeNow + 10 },
          { kind: "agent", text: "A done", complete: true, createdAt: fakeNow + 20 },
        ],
        totalUserCount: 1,
        maxPos: 2,
      };
      await d.bridge.runExternalDispatchVerificationOnce();
      expect(
        await waitUntil(
          () => (d.db.prepare(`SELECT COUNT(*) AS c FROM plexus_daemon_meta WHERE key LIKE ?`).get(`bridge_perm_reject:${t.taskId}:%`) as { c: number }).c === 1,
          3_000,
        ),
      ).toBe(true);

      // Restore healthy host and release B -> dsp_A is gone so external-dispatch throws AbortExternalDispatchTx(true)
      // straight into `if (res.settledBeforePreempt)`, where recheckPendingSettlementsInLane returns 503 with ZERO extra probe or POST!
      probeMode = "normal";
      const resolveCountBeforeReleaseB = ksResolveCount;
      bProbeGate.resolve();
      await expect(pB).rejects.toMatchObject({ status: 503, code: "bridge_pending_settlement_unresolved" });
      expect(posts.some((p) => p.message.includes("R16N01_B_URGENT"))).toBe(false);
      expect(ksResolveCount).toBe(resolveCountBeforeReleaseB);
      d.db.exec(`DROP TRIGGER r16n01_block_fail;`);
    }

    // ---- R17-T01a (G2-R17-01): G2 bound while G1 waits on capabilities() in teardownCancelledAcquisition (success) ----
    {
      const root = createTempRoot("plexus-v017-g2r17-t01a-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const terminateCalls: string[] = [];
      let spawnCount = 0;
      let blockNextCaps = false;
      const g1SpawnEntered = makeGate<void>();
      const g1SpawnGate = makeGate<SessionRecord>();
      const capsEntered = makeGate<void>();
      const capsGate = makeGate<void>();

      const adapter: HarnessAdapter = {
        capabilities: async () => {
          if (blockNextCaps) {
            blockNextCaps = false;
            capsEntered.resolve();
            await capsGate.promise;
          }
          return {
            harnessId: "codex",
            displayName: "Codex R17T01a",
            tiers: ["L1"],
            nativeRuntimeAvailable: true,
            nativeUiPushAvailable: false,
            supportsNativeDeepLink: false,
            ownedModelPrefixes: ["codex/"],
          };
        },
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            spawnCount += 1;
            const seq = spawnCount;
            if (seq === 1) {
              g1SpawnEntered.resolve();
              return await g1SpawnGate.promise;
            }
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_r17_t01a_g${seq}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => ({
            status: "completed",
            text: `ok:${sessions.get(input.sessionId)?.nativeSessionId}:${input.prompt}`,
          }),
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            terminateCalls.push(sid);
            sessions.delete(sid);
          },
        },
      };
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, "codex");
      await d.start();
      cleanups.push(() => d.stop());

      const tP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r17-t01a", cwd: workDir, prompt: "G1_SPAWN" });
      const tSettled = tP.then(() => ({ ok: true as const }), (err) => ({ ok: false as const, err }));
      await g1SpawnEntered.promise;
      const task = d.bridge.resolveTask("r17-t01a")!;
      await d.bridge.stop(task.taskId, { caller: "user" });

      // Hold G1 inside teardownCancelledAcquisition() awaiting capabilities(), THEN spawn & bind G2.
      blockNextCaps = true;
      g1SpawnGate.resolve({ sessionId: task.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" }, nativeSessionId: "nat_r17_t01a_g1", cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() });
      await capsEntered.promise;

      await d.bridge.send(task.taskId, { caller: "user", prompt: "G2_SPAWN_T1" });
      expect(await waitUntil(() => d.bridge.resolveTask(task.taskId)?.status === "idle")).toBe(true);
      const g2Inst = d.getSessionRuntimeInstanceId(task.sessionId);
      expect(g2Inst).toBeTruthy();
      expect(sessions.get(task.sessionId)?.nativeSessionId).toBe("nat_r17_t01a_g2");

      capsGate.resolve();
      expect((await tSettled).ok).toBe(false);
      await new Promise((r) => setTimeout(r, 60));
      expect(terminateCalls).toHaveLength(0);
      expect(d.getSessionRuntimeInstanceId(task.sessionId)).toBe(g2Inst);
      expect(sessions.get(task.sessionId)?.nativeSessionId).toBe("nat_r17_t01a_g2");
      await d.bridge.send(task.taskId, { caller: "user", prompt: "G2_SPAWN_T2" });
      expect(await waitUntil(() => d.bridge.resolveTask(task.taskId)?.lastResult?.includes("G2_SPAWN_T2") ?? false)).toBe(true);
      expect(d.getSessionRuntimeInstanceId(task.sessionId)).toBe(g2Inst);
    }

    // ---- R17-T01b (G2-R17-01): G2 bound while G1 waits on capabilities() in fromError teardown branch ----
    {
      const root = createTempRoot("plexus-v017-g2r17-t01b-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const terminateCalls: string[] = [];
      let resumeCount = 0;
      let blockNextCaps = false;
      const hEntered = makeGate<void>();
      const hGate = makeGate<void>();
      const g1ResEntered = makeGate<void>();
      const g1ResGate = makeGate<SessionRecord>();
      const capsEntered = makeGate<void>();
      const capsGate = makeGate<void>();

      const adapter: HarnessAdapter = {
        capabilities: async () => {
          if (blockNextCaps) {
            blockNextCaps = false;
            capsEntered.resolve();
            await capsGate.promise;
          }
          return {
            harnessId: "codex",
            displayName: "Codex R17T01b",
            tiers: ["L1"],
            nativeRuntimeAvailable: true,
            nativeUiPushAvailable: false,
            supportsNativeDeepLink: false,
            ownedModelPrefixes: ["codex/"],
          };
        },
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            resumeCount += 1;
            if (resumeCount === 1) {
              g1ResEntered.resolve();
              return await g1ResGate.promise;
            }
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            if (input.prompt.includes("R17T01B_HOLD")) {
              hEntered.resolve();
              await hGate.promise;
            }
            return { status: "completed", text: `ok:${sessions.get(input.sessionId)?.nativeSessionId}:${input.prompt}` };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            terminateCalls.push(sid);
            sessions.delete(sid);
          },
        },
      };
      const d = new PlexusDaemon({
        paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
        port: 0,
        enableLock: false,
        bridgeServiceOptions: { maxActivePerCaller: 1 },
      });
      d.registerAdapter(adapter, "codex");
      await d.start();
      cleanups.push(() => d.stop());

      const hP = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r17-t01b-h", cwd: workDir, prompt: "R17T01B_HOLD" });
      await hEntered.promise;
      const tRes = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: "nat_r17_t01b", cwd: workDir })).task;
      expect((await d.bridge.send(tRes.taskId, { caller: "user", prompt: "G1_RESUME" })).delivery).toBe("queued");
      hGate.resolve();
      await hP;
      await g1ResEntered.promise;
      await d.bridge.stop(tRes.taskId, { caller: "user" });

      // Reject G1 so it enters fromError teardown branch and pauses on capabilities(), THEN bind G2.
      blockNextCaps = true;
      g1ResGate.reject(new Error("g1_resume_boom"));
      await capsEntered.promise;

      await d.bridge.send(tRes.taskId, { caller: "user", prompt: "G2_RESUME_T1" });
      expect(await waitUntil(() => d.bridge.resolveTask(tRes.taskId)?.status === "idle")).toBe(true);
      const g2Inst = d.getSessionRuntimeInstanceId(tRes.sessionId);
      expect(g2Inst).toBeTruthy();

      capsGate.resolve();
      await new Promise((r) => setTimeout(r, 60));
      expect(terminateCalls).toHaveLength(0);
      expect(d.getSessionRuntimeInstanceId(tRes.sessionId)).toBe(g2Inst);
      expect(sessions.get(tRes.sessionId)?.nativeSessionId).toBe("nat_r17_t01b");
      await d.bridge.send(tRes.taskId, { caller: "user", prompt: "G2_RESUME_T2" });
      expect(await waitUntil(() => d.bridge.resolveTask(tRes.taskId)?.lastResult?.includes("G2_RESUME_T2") ?? false)).toBe(true);
      expect(d.getSessionRuntimeInstanceId(tRes.sessionId)).toBe(g2Inst);
    }

    // ---- R17-T02 (G2-R17-02): Same-named replacement adapter B cannot clear A's unterminated taint ----
    {
      const root = createTempRoot("plexus-v017-g2r17-t02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const handlesA = new Map<string, SessionRecord>();
      const handlesB = new Map<string, SessionRecord>();
      let bTerminateCalls = 0;

      const adapterA: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex A",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => handlesA.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesA.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesA.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "failed", text: "", error: "401 unauthorized", errorClass: "auth" }),
          cancelSession: async () => {},
        },
      };
      const adapterB: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex B",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => handlesB.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesB.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesB.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "completed", text: "ok-b" }),
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            bTerminateCalls += 1;
            handlesB.delete(sid);
          },
        },
      };

      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapterA, "codex");
      const conn = await d.start();
      cleanups.push(() => d.stop());
      const groups = new GroupService(d, new KanbanService(d));
      const grp = groups.createGroup({ name: "R17T02", cwd: workDir });

      const nativeId = "nat_r17_t02";
      const t = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).task;
      await d.bridge.send(t.taskId, { caller: "user", prompt: "TRIGGER_AUTH" });
      expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "failed")).toBe(true);
      expect(handlesA.has(t.sessionId)).toBe(true);

      // Register same-named replacement B with no-op terminateSession.
      d.registerAdapter(adapterB, "codex");
      await expect(d.retireSessionRuntimeForPolicyChange(t.sessionId, "codex")).rejects.toMatchObject({ status: 409 });
      expect(bTerminateCalls).toBe(0);

      expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      expect(handlesA.has(t.sessionId)).toBe(true);
      await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId: "codex", nativeSessionId: nativeId, alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);
    }

    // ---- R17-T03a/b (G2-R17-03): Sync throw in capabilities() or retireSessionRuntimeForDeletion keeps DELETE leases quarantined ----
    for (const variant of ["sync_caps", "sync_retire_500"] as const) {
      const root = createTempRoot(`plexus-v017-g2r17-t03-${variant}-`);
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      let throwCapsSync = false;

      const adapter: HarnessAdapter = {
        capabilities: () => {
          if (throwCapsSync) {
            throw new Error("capability_probe_failed");
          }
          return Promise.resolve({
            harnessId: variant === "sync_caps" ? "noterm" : "claude",
            displayName: `R17T03-${variant}`,
            tiers: ["L1"],
            nativeRuntimeAvailable: true,
            nativeUiPushAvailable: false,
            supportsNativeDeepLink: false,
            ownedModelPrefixes: [variant === "sync_caps" ? "noterm/" : "claude/"],
          });
        },
        runtime: {
          harnessId: variant === "sync_caps" ? "noterm" : "claude",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: variant === "sync_caps" ? "noterm" : "claude", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: variant === "sync_caps" ? "noterm" : "claude", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "completed", text: "ok" }),
          cancelSession: async () => {},
          ...(variant === "sync_retire_500"
            ? {
                terminateSession: async (sid: string) => {
                  sessions.delete(sid);
                },
              }
            : {}),
        },
      };

      const harnessId = variant === "sync_caps" ? "noterm" : "claude";
      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, harnessId);
      const conn = await d.start();
      cleanups.push(() => d.stop());
      const groups = new GroupService(d, new KanbanService(d));
      const grp = groups.createGroup({ name: `R17T03-${variant}`, cwd: workDir });

      const nativeId = `nat_r17_t03_${variant}`;
      const t = (await d.bridge.attach({ harnessId, nativeSessionId: nativeId, cwd: workDir })).task;
      await d.bridge.send(t.taskId, { caller: "user", prompt: "TURN_1" });
      expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "idle")).toBe(true);
      expect(sessions.has(t.sessionId)).toBe(true);

      if (variant === "sync_caps") {
        throwCapsSync = true;
        expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      } else {
        (d as unknown as { retireSessionRuntimeForDeletion: () => never }).retireSessionRuntimeForDeletion = () => {
          throw new Error("sync_retire_boom");
        };
        expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" })).status).toBe(500);
      }
      expect(sessions.has(t.sessionId)).toBe(true);
      await expect(d.bridge.attach({ harnessId, nativeSessionId: nativeId, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId, nativeSessionId: nativeId, alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);
    }

    // ---- R17-N02 (G2-R17-N02): Delayed removeMember re-reads post-exit Group snapshot so member B is preserved ----
    {
      const root = createTempRoot("plexus-v017-g2r17-n02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const turnCompletedBySid = new Map<string, number>();
      let blockTerminate = false;
      const termEntered = makeGate<void>();
      const termGate = makeGate<void>();

      const adapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "claude",
          displayName: "Claude R17N02",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["claude/"],
        }),
        runtime: {
          harnessId: "claude",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "claude", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "claude", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            turnCompletedBySid.set(input.sessionId, (turnCompletedBySid.get(input.sessionId) ?? 0) + 1);
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            if (blockTerminate) {
              blockTerminate = false;
              termEntered.resolve();
              await termGate.promise;
            }
            sessions.delete(sid);
          },
        },
      };

      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, "claude");
      await d.start();
      cleanups.push(() => d.stop());
      const groups = new GroupService(d, new KanbanService(d));
      const g = groups.createGroup({
        name: "R17N02",
        cwd: workDir,
        members: [{ harnessId: "claude", nativeSessionId: "nat_r17_n02_a", alias: "worker", cwd: workDir }],
      });
      const memberA = g.members[0]!;
      groups.postMessage(g.id, { fromKind: "user", body: "@worker hi" });
      expect(
        await waitUntil(
          () =>
            (turnCompletedBySid.get(memberA.mirrorSessionId) ?? 0) >= 1 &&
            Boolean(d.getSessionRuntimeInstanceId(memberA.mirrorSessionId)) &&
            groups
              .getGroup(g.id)
              ?.members.find((x) => x.memberInstanceId === memberA.memberInstanceId)?.state ===
              "waiting",
        ),
      ).toBe(true);

      const removedEvents: Array<{ memberInstanceId?: string; group?: { members: Array<{ memberInstanceId: string; alias: string }> } }> = [];
      const unsubscribe = d.bus.subscribe((env) => {
        if (env.scope === `group:${g.id}` && env.type === "group.member_removed") {
          removedEvents.push(env.payload as { memberInstanceId?: string; group?: { members: Array<{ memberInstanceId: string; alias: string }> } });
        }
      });
      cleanups.push(unsubscribe);

      blockTerminate = true;
      const removeP = groups.removeMember(g.id, "worker");
      await termEntered.promise;

      const addedB = groups.addMember(g.id, {
        harnessId: "claude",
        nativeSessionId: "nat_r17_n02_b",
        alias: "worker",
        cwd: workDir,
      });

      termGate.resolve();
      const updated = await removeP;
      expect(
        updated.members.some(
          (m) => m.memberInstanceId === addedB.member.memberInstanceId && m.alias === "worker",
        ),
      ).toBe(true);
      expect(removedEvents).toHaveLength(1);
      expect(removedEvents[0]?.memberInstanceId).toBe(memberA.memberInstanceId);
      expect(
        removedEvents[0]?.group?.members.some(
          (m) => m.memberInstanceId === addedB.member.memberInstanceId && m.alias === "worker",
        ),
      ).toBe(true);
    }

    // ---- R18-T01 (G2-R18-01): G2 passes initial retirement check and pauses in getSessionStatus() before G1 starts terminateSession() ----
    {
      const root = createTempRoot("plexus-v017-g2r18-t01-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      let spawnCount = 0;
      let statusCount = 0;
      let blockNextStatus = false;
      let g2SpawnedWhileG1Terminating = false;
      let g1Terminating = false;
      const g1SpawnEntered = makeGate<void>();
      const g1SpawnGate = makeGate<SessionRecord>();
      const g2StatusEntered = makeGate<void>();
      const g2StatusGate = makeGate<void>();
      const g1TermEntered = makeGate<void>();
      const g1TermGate = makeGate<void>();

      const adapter: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex R18T01",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => {
            statusCount += 1;
            if (blockNextStatus) {
              blockNextStatus = false;
              g2StatusEntered.resolve();
              await g2StatusGate.promise;
            }
            return sessions.get(sid);
          },
          spawnSession: async (input) => {
            spawnCount += 1;
            const seq = spawnCount;
            if (seq === 1) {
              g1SpawnEntered.resolve();
              return await g1SpawnGate.promise;
            }
            if (g1Terminating) {
              g2SpawnedWhileG1Terminating = true;
            }
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_r18_t01_g${seq}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => ({
            status: "completed",
            text: `ok:${sessions.get(input.sessionId)?.nativeSessionId}:${input.prompt}`,
          }),
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            if (!g1Terminating && spawnCount === 1) {
              g1Terminating = true;
              g1TermEntered.resolve();
              await g1TermGate.promise;
              g1Terminating = false;
            }
            sessions.delete(sid);
          },
        },
      };

      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapter, "codex");
      await d.start();
      cleanups.push(() => d.stop());

      const g1P = d.bridge.spawn({ harnessId: "codex", caller: "user", name: "r18-t01", cwd: workDir, prompt: "G1_SPAWN" });
      const g1Settled = g1P.then(() => ({ ok: true as const }), (err) => ({ ok: false as const, err }));
      await g1SpawnEntered.promise;
      const task = d.bridge.resolveTask("r18-t01")!;
      await d.bridge.stop(task.taskId, { caller: "user" });

      // G2 passes initial awaitSessionRetirement() and pauses inside getSessionStatus().
      blockNextStatus = true;
      const g2P = d.bridge.send(task.taskId, { caller: "user", prompt: "G2_T1" });
      await g2StatusEntered.promise;

      // Release G1 so G1 enters teardownCancelledAcquisition() -> terminateSession() and holds there.
      g1SpawnGate.resolve({ sessionId: task.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" }, nativeSessionId: "nat_r18_t01_g1", cwd: workDir, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() });
      await g1TermEntered.promise;

      // Release G2's getSessionStatus() (returns undefined). G2 MUST wait for G1 retirement before spawning!
      g2StatusGate.resolve();
      await new Promise((r) => setTimeout(r, 80));
      expect(spawnCount).toBe(1);
      expect(g2SpawnedWhileG1Terminating).toBe(false);

      // Release G1 termination; G2 now spawns cleanly and remains intact across follow-up turn.
      g1TermGate.resolve();
      expect((await g1Settled).ok).toBe(false);
      await g2P;
      expect(await waitUntil(() => d.bridge.resolveTask(task.taskId)?.status === "idle")).toBe(true);
      expect(statusCount).toBeGreaterThanOrEqual(2);
      expect(g2SpawnedWhileG1Terminating).toBe(false);
      const g2Inst = d.getSessionRuntimeInstanceId(task.sessionId);
      expect(g2Inst).toBeTruthy();
      expect(sessions.get(task.sessionId)?.nativeSessionId).toBe("nat_r18_t01_g2");
      await d.bridge.send(task.taskId, { caller: "user", prompt: "G2_T2" });
      expect(await waitUntil(() => d.bridge.resolveTask(task.taskId)?.lastResult?.includes("G2_T2") ?? false)).toBe(true);
      expect(d.getSessionRuntimeInstanceId(task.sessionId)).toBe(g2Inst);
    }

    // ---- R18-T02 (G2-R18-02): Replaced tainted adapter A stays retained across syncConfiguredHarnesses() and is disposed exactly once on daemon.stop() ----
    {
      const root = createTempRoot("plexus-v017-g2r18-t02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const handlesA = new Map<string, SessionRecord>();
      const handlesB = new Map<string, SessionRecord>();
      let disposeCallsA = 0;
      let disposeCallsB = 0;

      const adapterA: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex A",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        dispose: async () => {
          disposeCallsA += 1;
          handlesA.clear();
        },
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => handlesA.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesA.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesA.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "failed", text: "", error: "401 unauthorized", errorClass: "auth" }),
          cancelSession: async () => {},
        },
      };
      const adapterB: HarnessAdapter = {
        capabilities: async () => ({
          harnessId: "codex",
          displayName: "Codex B",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["codex/"],
        }),
        dispose: async () => {
          disposeCallsB += 1;
          handlesB.clear();
        },
        runtime: {
          harnessId: "codex",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => handlesB.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesB.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: "codex", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            handlesB.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async () => ({ status: "completed", text: "ok-b" }),
          cancelSession: async () => {},
          terminateSession: async (sid) => {
            handlesB.delete(sid);
          },
        },
      };

      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(adapterA, "codex");
      const conn = await d.start();
      const groups = new GroupService(d, new KanbanService(d));
      const grp = groups.createGroup({ name: "R18T02", cwd: workDir });

      const nativeId = "nat_r18_t02";
      const t = (await d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).task;
      await d.bridge.send(t.taskId, { caller: "user", prompt: "TRIGGER_AUTH" });
      expect(await waitUntil(() => d.bridge.resolveTask(t.taskId)?.status === "failed")).toBe(true);
      expect(handlesA.has(t.sessionId)).toBe(true);

      // Replace A with B and resync configured harnesses -> tainted A MUST NOT be disposed early!
      d.registerAdapter(adapterB, "codex");
      await d.syncConfiguredHarnesses();
      expect(disposeCallsA).toBe(0);
      expect(handlesA.has(t.sessionId)).toBe(true);

      // DELETE still quarantines native N while A remains alive.
      expect((await httpJson(conn.url, conn.token, `/api/sessions/${encodeURIComponent(t.sessionId)}`, { method: "DELETE" })).status).toBe(200);
      await expect(d.bridge.attach({ harnessId: "codex", nativeSessionId: nativeId, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      expect(() =>
        groups.addMember(grp.id, { harnessId: "codex", nativeSessionId: nativeId, alias: "blocked", cwd: workDir }),
      ).toThrow(/in-flight/i);

      // Stopping the daemon disposes both A and B strictly once and clears A's retained handle.
      await d.stop();
      expect(disposeCallsA).toBe(1);
      expect(disposeCallsB).toBe(1);
      expect(handlesA.size).toBe(0);
    }

    // ---- R18-N02 (G2-R18-N02): Group cancel exceeding 1500ms deadline discharges quarantine once same-owner terminateSession confirms exit ----
    {
      const root = createTempRoot("plexus-v017-g2r18-n02-");
      const workDir = join(root, "ws");
      mkdirSync(workDir, { recursive: true });
      const sessions = new Map<string, SessionRecord>();
      const turnCompletedBySid = new Map<string, number>();
      const cancelRelease = makeGate<void>();
      const termEntered = makeGate<void>();
      const termGate = makeGate<void>();
      let hangCancel = false;
      let holdTerminate = false;

      const makeAdapter = (withTerm: boolean): HarnessAdapter => ({
        capabilities: async () => ({
          harnessId: withTerm ? "claude" : "noterm",
          displayName: withTerm ? "Claude R18N02" : "NoTerm R18N02",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: [withTerm ? "claude/" : "noterm/"],
        }),
        runtime: {
          harnessId: withTerm ? "claude" : "noterm",
          tier: "L1",
          ownsModel: () => true,
          isAvailable: async () => true,
          getSessionStatus: async (sid) => sessions.get(sid),
          spawnSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: withTerm ? "claude" : "noterm", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: `nat_${input.sessionId}`, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          resumeSession: async (input) => {
            const rec: SessionRecord = { sessionId: input.sessionId, harnessId: withTerm ? "claude" : "noterm", runtimeTier: "L1", modelTarget: input.modelTarget, nativeSessionId: input.nativeSessionId, cwd: input.cwd, workspaceMode: "inherit", status: "idle", createdAt: Date.now(), updatedAt: Date.now() };
            sessions.set(input.sessionId, rec);
            return rec;
          },
          sendTurn: async (input) => {
            turnCompletedBySid.set(input.sessionId, (turnCompletedBySid.get(input.sessionId) ?? 0) + 1);
            return { status: "completed", text: "ok" };
          },
          cancelSession: async () => {
            if (hangCancel) {
              await cancelRelease.promise;
            }
          },
          ...(withTerm
            ? {
                terminateSession: async (sid: string) => {
                  if (holdTerminate) {
                    holdTerminate = false;
                    termEntered.resolve();
                    await termGate.promise;
                  }
                  sessions.delete(sid);
                },
              }
            : {}),
        },
      });

      const d = new PlexusDaemon({ paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }), port: 0, enableLock: false });
      d.registerAdapter(makeAdapter(true), "claude");
      d.registerAdapter(makeAdapter(false), "noterm");
      await d.start();
      cleanups.push(() => {
        cancelRelease.resolve();
        termGate.resolve();
        return d.stop();
      });
      const groups = new GroupService(d, new KanbanService(d));

      // Positive: cancel exceeds 1,500ms deadline, then terminateSession confirms clean exit -> rebind succeeds!
      const nOk = "nat_r18_n02_ok";
      const gOk = groups.createGroup({
        name: "R18N02-Ok",
        cwd: workDir,
        members: [{ harnessId: "claude", nativeSessionId: nOk, alias: "worker", cwd: workDir }],
      });
      const mOk = gOk.members[0]!;
      groups.postMessage(gOk.id, { fromKind: "user", body: "@worker hi" });
      expect(
        await waitUntil(
          () =>
            (turnCompletedBySid.get(mOk.mirrorSessionId) ?? 0) >= 1 &&
            Boolean(d.getSessionRuntimeInstanceId(mOk.mirrorSessionId)) &&
            groups.getGroup(gOk.id)?.members.find((x) => x.memberInstanceId === mOk.memberInstanceId)?.state === "waiting",
        ),
      ).toBe(true);

      hangCancel = true;
      holdTerminate = true;
      const remOkP = groups.removeMember(gOk.id, "worker");
      await termEntered.promise;
      await expect(d.bridge.attach({ harnessId: "claude", nativeSessionId: nOk, cwd: workDir })).rejects.toMatchObject({ status: 409 });
      termGate.resolve();
      await remOkP;
      expect((await d.bridge.attach({ harnessId: "claude", nativeSessionId: nOk, cwd: workDir })).task.nativeSessionId).toBe(nOk);

      // Negative control: adapter missing terminateSession with hung cancel stays quarantined permanently.
      const nBad = "nat_r18_n02_bad";
      const gBad = groups.createGroup({
        name: "R18N02-Bad",
        cwd: workDir,
        members: [{ harnessId: "noterm", nativeSessionId: nBad, alias: "worker", cwd: workDir }],
      });
      const mBad = gBad.members[0]!;
      groups.postMessage(gBad.id, { fromKind: "user", body: "@worker hi" });
      expect(
        await waitUntil(
          () =>
            (turnCompletedBySid.get(mBad.mirrorSessionId) ?? 0) >= 1 &&
            Boolean(d.getSessionRuntimeInstanceId(mBad.mirrorSessionId)) &&
            groups.getGroup(gBad.id)?.members.find((x) => x.memberInstanceId === mBad.memberInstanceId)?.state === "waiting",
        ),
      ).toBe(true);
      await groups.removeMember(gBad.id, "worker");
      await expect(d.bridge.attach({ harnessId: "noterm", nativeSessionId: nBad, cwd: workDir })).rejects.toMatchObject({ status: 409 });
    }
  }, 60_000);
});
