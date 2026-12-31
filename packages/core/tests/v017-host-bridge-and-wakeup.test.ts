import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventBus,
  HostBridgeRegistry,
  HostWakeupDispatcher,
  OutboxStore,
  OutboxWorker,
  PlexusDatabase,
  SessionLaneRegistry,
  SessionRegistryStore,
  SqliteJournalStore,
  TOPIC_HOST_WAKEUP,
  WAKEUP_CURSOR_META_KEY,
  formatBudgetedBridgeReplyWakeup,
  formatBudgetedGroupWakeup,
} from "../src/index.js";

function withTempDb<T>(fn: (db: PlexusDatabase) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "plexus-v017-hb-"));
  const db = new PlexusDatabase({ dbPath: join(dir, "plexus.db") });
  return Promise.resolve()
    .then(() => fn(db))
    .finally(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

describe("v0.1.7 Task 2.1: HostBridgeRegistry staged sync, evictions, forced-live runtime & reaper", () => {
  it("fences staged catalog batches with baseCatalogVersion/sourceSeq, preserves confirmedSessions, and blocks legacy heartbeat resurrection after 410", async () => {
    let now = 1_700_000_000_000;
    const changeEvents: Array<{ reason: string; hostKind?: string }> = [];
    const registry = new HostBridgeRegistry({
      clock: { now: () => now },
      isPidAlive: () => true,
      onChange: (reason, hostKind) => changeEvents.push({ reason, hostKind }),
    });

    const reg = await registry.register({
      bridgeId: "kettu-main",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:41001/plexus/wakeup",
      callbackToken: "tok-secret-1234567890",
      pid: process.pid,
      capabilities: {
        maxMessageChars: 100_000,
        maxBodyBytes: 262_144,
        resolveSessions: true,
      },
      sessions: [
        { sessionId: "s-keep", hostKind: "kettu", title: "Keep", projectId: "proj-1", updatedAt: now },
        { sessionId: "s-evict", hostKind: "kettu", title: "Evict", updatedAt: now },
      ],
    });
    expect(reg.catalogVersion).toBe(1);
    const active = registry.getActiveBridgeById("kettu-main")!;
    expect(active).toBeDefined();

    // Confirm an on-demand session not in the upcoming bulk catalog
    const snap0 = registry.snapshotBridge(active);
    registry.upsertBridgeSession("kettu-main", snap0, {
      sessionId: "s-confirmed-extra",
      hostKind: "kettu",
      title: "Confirmed Extra",
      projectId: "proj-extra",
      updatedAt: now,
    });

    // Start a staged 2-batch sync BEFORE a 410 eviction occurs (baseCatalogVersion = current)
    const preEvictVer = active.catalogVersion;
    registry.updateSessions("kettu-main", {
      epoch: active.epoch,
      syncBatchId: "batch-1",
      replace: true,
      final: false,
      baseCatalogVersion: preEvictVer,
      sourceSeq: 10,
      sessions: [{ sessionId: "s-keep", hostKind: "kettu", title: "Keep v2", projectId: "proj-1", updatedAt: now + 10 }],
    });

    // Un-sequenced 410 eviction mid-batch sets requiresResolveToClear = true
    const snapBefore410 = registry.snapshotBridge(active);
    now += 100;
    expect(registry.evictSession("kettu-main", snapBefore410, "s-evict", { reason: "410" })).toBe("deleted");
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(false);

    // Finalize staged batch carrying stale s-evict -> MUST be filtered out while s-confirmed-extra survives!
    registry.updateSessions("kettu-main", {
      epoch: active.epoch,
      syncBatchId: "batch-1",
      replace: false,
      final: true,
      baseCatalogVersion: preEvictVer,
      sourceSeq: 10,
      sessions: [{ sessionId: "s-evict", hostKind: "kettu", title: "Stale Evict", updatedAt: now + 500 }],
    });
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(false);
    expect(registry.hasSessionOnHost("kettu", "s-keep")).toBe(true);
    expect(registry.hasSessionOnHost("kettu", "s-confirmed-extra")).toBe(true);
    expect(registry.findSessionDescriptor("s-confirmed-extra", "kettu")?.projectId).toBe("proj-extra");

    // Un-sequenced 410 blocks even a late `unarchived` lifecycle_event AND legacy `/heartbeat.sessions`!
    registry.updateSessions("kettu-main", {
      epoch: active.epoch,
      replace: false,
      updateKind: "lifecycle_event",
      sourceSeq: 99,
      sessions: [{ sessionId: "s-evict", hostKind: "kettu", title: "Late Unarchive", updatedAt: now + 1_000 }],
    });
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(false);

    registry.heartbeat("kettu-main", {
      epoch: active.epoch,
      sessions: [{ sessionId: "s-evict", hostKind: "kettu", title: "Legacy Heartbeat", updatedAt: now + 2_000 }],
    });
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(false);

    // Authoritative `/resolve-sessions` clears the un-sequenced 410 barrier!
    const resolveFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          sessions: [
            {
              sessionId: "s-evict",
              hostKind: "kettu",
              title: "Recovered Live",
              runtimeState: "idle",
              lastTurnOutcome: "end_turn",
              lastTurnEndedAt: now + 1_500,
              waitingCount: 0,
              queueState: "empty",
              queuePaused: false,
              ownQueuedCount: 0,
              totalQueuedCount: 0,
              updatedAt: now + 2_500,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const live = await registry.resolveLiveSessionRuntime("kettu", "s-evict", resolveFetch);
    expect(live.status).toBe("found");
    if (live.status === "found") {
      expect(live.session.runtimeState).toBe("idle");
      expect(live.session.lastTurnOutcome).toBe("end_turn");
      expect(live.session.queueState).toBe("empty");
      expect(live.session.ownQueuedCount).toBe(0);
    }
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(true);

    // Out-of-order lifecycle_event: archived(seq=20) then late unarchived(seq=19) -> MUST remain archived!
    registry.updateSessions("kettu-main", {
      epoch: active.epoch,
      replace: false,
      updateKind: "lifecycle_event",
      sourceSeq: 20,
      sessions: [{ sessionId: "s-evict", hostKind: "kettu", archived: true, updatedAt: now + 3_000 }],
    });
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(false);

    registry.updateSessions("kettu-main", {
      epoch: active.epoch,
      replace: false,
      updateKind: "lifecycle_event",
      sourceSeq: 19,
      sessions: [{ sessionId: "s-evict", hostKind: "kettu", archived: false, updatedAt: now + 3_100 }],
    });
    expect(registry.hasSessionOnHost("kettu", "s-evict")).toBe(false);

    // Forced-live `resolveLiveSessionRuntime` MUST bypass cached catalog entries and hit network!
    let fetchCalls = 0;
    const liveBypassFetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          sessions: [
            {
              sessionId: "s-keep",
              hostKind: "kettu",
              title: "Keep Live Busy",
              runtimeState: "busy",
              waitingCount: 2,
              queueState: "has_items",
              ownQueuedCount: 1,
              updatedAt: now + 4_000,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const liveKeep = await registry.resolveLiveSessionRuntime("kettu", "s-keep", liveBypassFetch);
    expect(fetchCalls).toBe(1);
    expect(liveKeep.status).toBe("found");
    if (liveKeep.status === "found") {
      expect(liveKeep.session.runtimeState).toBe("busy");
      expect(liveKeep.session.waitingCount).toBe(2);
      expect(liveKeep.session.ownQueuedCount).toBe(1);
    }

    expect(changeEvents.some((e) => e.reason === "bridge_registered")).toBe(true);
    expect(changeEvents.some((e) => e.reason === "session_evicted")).toBe(true);
    expect(changeEvents.some((e) => e.reason === "session_confirmed")).toBe(true);
  });

  it("evicts expired bridges in background reaper and emits bridge_expired", async () => {
    let now = 1_700_000_000_000;
    const reasons: string[] = [];
    const registry = new HostBridgeRegistry({
      clock: { now: () => now },
      isPidAlive: () => true,
      onChange: (reason) => reasons.push(reason),
    });

    await registry.register({
      bridgeId: "agy-reap",
      hostKind: "antigravity",
      callbackUrl: "http://127.0.0.1:41002/plexus/wakeup",
      callbackToken: "tok-reap-1234567890",
      heartbeatIntervalMs: 10_000,
      leaseTtlMs: 180_000,
    });
    expect(registry.hasOnlineBridge("antigravity")).toBe(true);

    now += 200_000;
    registry.startReaper(500);
    try {
      await new Promise((r) => setTimeout(r, 600));
    } finally {
      registry.stopReaper();
    }
    expect(registry.hasOnlineBridge("antigravity")).toBe(false);
    expect(reasons).toContain("bridge_expired");
  });
});

describe("v0.1.7 Task 2.2: Outbox parked_offline, EventBus retention protection, ByteString safety, 413 shrink & Group/Bridge budgeting", () => {
  it("protects unconsumed bus events and active Outbox source_bus_seq across both maxAgeDays and maxRows pruning", async () => {
    await withTempDb((db) => {
      const bus = new EventBus(db);
      const outbox = new OutboxStore(db);
      const oldTs = Date.now() - 10 * 86_400_000;

      const e1 = bus.publish({ scope: "s", type: "old.consumed.unreferenced", payload: {} });
      const e2 = bus.publish({ scope: "s", type: "old.referenced.by.outbox", payload: {} });
      const e3 = bus.publish({ scope: "s", type: "old.unconsumed.after.cursor", payload: {} });
      db.prepare(`UPDATE plexus_bus_events SET created_at = ?`).run(oldTs);

      // Advance wakeup cursor to e2 -> e3 is strictly after cursor; e2 is pinned by active Outbox
      db.setMeta(WAKEUP_CURSOR_META_KEY, String(e2.sequence));
      outbox.enqueue({
        topic: TOPIC_HOST_WAKEUP,
        ownerHost: "kettu",
        ownerSessionId: "ks-1",
        sourceBusSeq: e2.sequence,
        bridgeTaskId: "bt-1",
        bridgeEventSeq: 7,
        payload: { test: true },
      });

      const deleted = bus.pruneExpired({ maxAgeDays: 1, maxRows: 1 });
      expect(deleted).toBe(1);

      const remaining = db
        .prepare(`SELECT sequence FROM plexus_bus_events ORDER BY sequence ASC`)
        .all() as Array<{ sequence: number }>;
      expect(remaining.map((r) => r.sequence)).toEqual([e2.sequence, e3.sequence]);
      expect(outbox.hasActiveBridgeRef("bt-1", 7)).toBe(true);
    });
  });

  it("handles Unicode wakeId without ByteString header error, shrinks on HTTP 413, formats Bridge/Group wakeups within physical ceilings, and advances Group last_read_seq atomically", async () => {
    await withTempDb(async (db) => {
      const bus = new EventBus(db);
      const outbox = new OutboxStore(db);
      const journal = new SqliteJournalStore(db);
      const sessions = new SessionRegistryStore(db);
      const bridges = new HostBridgeRegistry({ isPidAlive: () => true });

      const now = Date.now();
      const unicodeSid = "会话-中文-αβγ";
      // Insert a Group + Member (renamed offline from oldAlias -> 新别名) + huge 200k CJK message
      db.prepare(
        `INSERT INTO plexus_groups (group_id, name, cwd, board_id, created_at, updated_at)
         VALUES ('grp-1', '测试群', '/tmp', 'board-1', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO plexus_group_members (group_id, alias, harness_id, native_session_id, cwd, state, last_read_seq, joined_at, updated_at, member_instance_id)
         VALUES ('grp-1', '新别名', 'kettu', ?, '/tmp', 'idle', 0, ?, ?, 'gm_inst_001')`,
      ).run(unicodeSid, now, now);
      const hugeBody = "测".repeat(200_000);
      db.prepare(
        `INSERT INTO plexus_group_messages (group_id, seq, message_id, channel, from_kind, from_id, from_alias, body, mentions_json, created_at)
         VALUES ('grp-1', 42, 'msg-42', 'main', 'user', 'user:1', '用户', ?, '["@新别名"]', ?)`,
      ).run(hugeBody, now);

      // Register Kettu bridge with 100k char / 256 KiB ceiling
      await bridges.register({
        bridgeId: "kettu-1",
        hostKind: "kettu",
        callbackUrl: "http://127.0.0.1:41010/plexus/wakeup",
        callbackToken: "tok-kettu-1234567890",
        capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
        sessions: [{ sessionId: unicodeSid, hostKind: "kettu", title: "中文会话", updatedAt: now }],
      });

      const received: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
      let callIndex = 0;
      const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        callIndex += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        received.push({ headers, body });
        // Verify headers strictly pass Node.js Fetch ByteString validation!
        new Headers(headers);
        if (callIndex === 1) {
          // Simulate bridge returning 413 with a smaller ceiling
          return new Response(
            JSON.stringify({ code: "payload_too_large", maxContentChars: 1200, maxBodyBytes: 4096 }),
            { status: 413, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, delivered: "sent" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      let drainScheduled = 0;
      const dispatcher = new HostWakeupDispatcher({
        db,
        bus,
        outbox,
        bridges,
        journal,
        sessions,
        wakeLocalSession: async () => true,
        scheduleDrain: () => {
          drainScheduled += 1;
        },
        fetchImpl: fakeFetch,
      });

      const worker = new OutboxWorker({
        store: outbox,
        lanes: new SessionLaneRegistry(),
      });
      worker.registerHandler(TOPIC_HOST_WAKEUP, (entry) => dispatcher.handleOutboxEntry(entry));

      dispatcher.initCursorBaseline();
      dispatcher.start();

      // Publish compact group.native_wakeup with stale alias -> dispatcher MUST format with live renamed alias '新别名'
      bus.publish({
        scope: "group:grp-1",
        type: "group.native_wakeup",
        payload: {
          groupId: "grp-1",
          ownerHost: "kettu",
          harnessId: "kettu",
          targetConversationId: unicodeSid,
          memberInstanceId: "gm_inst_001",
          seq: 42,
          channel: "main",
          targetAlias: "oldAlias",
        },
      });

      expect(drainScheduled).toBeGreaterThanOrEqual(1);
      await worker.drainOnce();

      // Should have retried once after 413 with shrunk message strictly <= 1200 chars, omitting non-ASCII header
      expect(received.length).toBe(2);
      expect(received[0]!.headers["X-Plexus-Wake-Id"]).toBeUndefined();
      expect(typeof received[0]!.body.wakeId).toBe("string");
      expect(String(received[0]!.body.wakeId)).toContain(unicodeSid);
      expect(String(received[1]!.body.message).length).toBeLessThanOrEqual(1200);
      expect(String(received[1]!.body.message)).toContain("@新别名");
      expect(String(received[1]!.body.message)).toContain("plexus_group");

      // Single-source transactional OutboxStore.complete() MUST have atomically advanced last_read_seq to 42!
      const memberAfter = db
        .prepare(
          `SELECT last_read_seq FROM plexus_group_members
           WHERE group_id = 'grp-1' AND member_instance_id = 'gm_inst_001'`,
        )
        .get() as { last_read_seq: number };
      expect(memberAfter.last_read_seq).toBe(42);

      dispatcher.stop();
    });
  });

  it("parks offline wakeups without burning attempts and immediately wakes when bridge comes online concurrently", async () => {
    await withTempDb(async (db) => {
      const bus = new EventBus(db);
      const outbox = new OutboxStore(db);
      const journal = new SqliteJournalStore(db);
      const sessions = new SessionRegistryStore(db);
      const bridges = new HostBridgeRegistry({ isPidAlive: () => true });

      const dispatcher = new HostWakeupDispatcher({
        db,
        bus,
        outbox,
        bridges,
        journal,
        sessions,
        wakeLocalSession: async () => true,
        scheduleDrain: () => {},
      });
      const worker = new OutboxWorker({
        store: outbox,
        lanes: new SessionLaneRegistry(),
      });
      worker.registerHandler(TOPIC_HOST_WAKEUP, (entry) => dispatcher.handleOutboxEntry(entry));

      const enq = outbox.enqueue({
        topic: TOPIC_HOST_WAKEUP,
        laneKey: "owner:kettu:s-offline",
        ownerHost: "kettu",
        ownerSessionId: "s-offline",
        runId: "run-park-1",
        wakeId: "wake:1:kettu:s-offline",
        payload: {
          wakeId: "wake:1:kettu:s-offline",
          eventSeq: 1,
          eventType: "workflow.hole-reached",
          ownerHost: "kettu",
          sessionId: "s-offline",
          runId: "run-park-1",
          message: "Need input",
        },
      });
      expect(enq.enqueued).toBe(true);

      await worker.drainOnce();

      const row = db
        .prepare(`SELECT status, attempts FROM plexus_outbox WHERE id = ?`)
        .get(enq.id) as { status: string; attempts: number };
      expect(row.status).toBe("parked_offline");
      expect(row.attempts).toBe(0);

      // Retargeting run to online plexus immediately transitions parked_offline -> pending!
      const retargeted = outbox.retargetPendingByRun("run-park-1", {
        ownerHost: "plexus",
        ownerSessionId: "sess-local",
      });
      expect(retargeted).toBe(1);
      const rowAfterRetarget = db
        .prepare(`SELECT status, owner_host, owner_session_id FROM plexus_outbox WHERE id = ?`)
        .get(enq.id) as { status: string; owner_host: string; owner_session_id: string };
      expect(rowAfterRetarget.status).toBe("pending");
      expect(rowAfterRetarget.owner_host).toBe("plexus");
      expect(rowAfterRetarget.owner_session_id).toBe("sess-local");
    });
  });

  it("formats Bridge inline replies verbatim when under budget and slices cleanly with immutable event_seq + next_offset when over budget", () => {
    const shortReply = formatBudgetedBridgeReplyWakeup({
      taskId: "bt_1",
      name: "worker-a",
      kind: "turn_ended",
      turn: 3,
      eventSeq: 12,
      rawBody: "Done cleanly.\n</subagent-reply> literal tag neutralized",
      summary: "Done cleanly.",
      replyDelivery: "inline",
      capabilities: { maxMessageChars: 100_000, maxBodyBytes: 262_144 },
    });
    expect(shortReply).toContain('complete="true"');
    expect(shortReply).toContain('trust="untrusted-data"');
    expect(shortReply).not.toContain("</subagent-reply> literal");

    const hugeReply = "A".repeat(40_000);
    const slicedWin32 = formatBudgetedBridgeReplyWakeup({
      taskId: "bt_1",
      name: "worker-a",
      kind: "turn_ended",
      turn: 4,
      eventSeq: 15,
      rawBody: hugeReply,
      summary: "Huge reply",
      replyDelivery: "inline",
      capabilities: {
        argvEncoding: "win32_createprocess",
        maxArgvChars: 2000,
        maxBodyBytes: 65_536,
      },
    });
    expect(slicedWin32).toContain('complete="false"');
    expect(slicedWin32).toContain('event_seq="15"');
    expect(slicedWin32).toContain("next_offset=");
    expect(slicedWin32.length).toBeLessThanOrEqual(2000);

    const compactGroup = formatBudgetedGroupWakeup({
      groupId: "g1",
      groupName: "BigGroup",
      channel: "main",
      seq: 99,
      fromAlias: "user",
      targetAlias: "agent",
      body: "字".repeat(10_000),
      roster: Array.from({ length: 120 }, (_, i) => `@member_${i}`),
      skills: [],
      images: [],
      files: [],
      capabilities: { maxMessageChars: 1000, maxBodyBytes: 4096 },
    });
    expect(compactGroup.length).toBeLessThanOrEqual(1000);
    expect(compactGroup).toContain("seq: 99");
    expect(compactGroup).toMatch(/bodyOffset: \d+/);
    expect(compactGroup).toContain("共 120 位");
  });
});
