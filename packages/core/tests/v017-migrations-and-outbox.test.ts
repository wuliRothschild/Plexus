import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessAdapter, PermissionPolicy, SessionRecord } from "@plexus/protocol";
import {
  EventBus,
  OutboxStore,
  PlexusDaemon,
  PlexusDatabase,
  SessionRegistryStore,
  computeHandoffDigest,
  LEGACY_MEMBER_UNVERIFIABLE_REASON,
  resolvePlexusPaths,
} from "../src/index.js";

const tempDirs: string[] = [];
function makeTmpDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "plexus-v017-mig-"));
  tempDirs.push(dir);
  return join(dir, "plexus.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("v0.1.7 idempotent migrations, protected handoff store, Outbox parked_offline, and EventBus retention", () => {
  it("runs idempotent v0.1.7 migrations covering Group mirror lineage/collisions, dual-adapter Group notifications, policies, 128-char principal collisions, and legacy pendingHandoff backfill", () => {
    const dbPath = makeTmpDbPath();

    // Create a realistic pre-0.1.7 SQLite schema & rows directly via DatabaseSync before opening PlexusDatabase.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE plexus_daemon_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE plexus_bus_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
        sender_id TEXT, target_ids_json TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_sessions (
        session_id TEXT PRIMARY KEY, harness_id TEXT NOT NULL, tier TEXT NOT NULL, mode TEXT NOT NULL,
        scope_id TEXT NOT NULL, actor_name TEXT, native_session_id TEXT, resolved_model TEXT,
        status TEXT NOT NULL, workspace_id TEXT, cwd TEXT, metadata_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session_id TEXT NOT NULL,
        turn_index INTEGER, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, lane_key TEXT, dedupe_key TEXT,
        claim_token TEXT, delivery_epoch INTEGER NOT NULL DEFAULT 0, owner_host TEXT, owner_session_id TEXT,
        run_id TEXT, wake_id TEXT, dead_letter_reason TEXT, payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_bridge_tasks (
        task_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT, caller TEXT NOT NULL,
        parent_task_id TEXT, depth INTEGER NOT NULL DEFAULT 0, harness_id TEXT NOT NULL,
        model_ref TEXT, effort TEXT, tier TEXT NOT NULL, cwd TEXT NOT NULL,
        status TEXT NOT NULL, stalled INTEGER NOT NULL DEFAULT 0, turns_completed INTEGER NOT NULL DEFAULT 0,
        queued_json TEXT NOT NULL DEFAULT '[]', last_result TEXT, last_error TEXT, timeout_ms INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX plexus_bridge_tasks_caller_name_idx ON plexus_bridge_tasks(caller, name) WHERE name IS NOT NULL;
      CREATE TABLE plexus_bridge_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL,
        recipient TEXT NOT NULL, summary TEXT NOT NULL, body TEXT, turn INTEGER,
        ref_id TEXT, from_task_id TEXT, wakes_wait INTEGER NOT NULL DEFAULT 1,
        delivered_batch_id TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_bridge_cursors (
        caller TEXT NOT NULL, task_id TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, PRIMARY KEY(caller, task_id)
      );
      CREATE TABLE plexus_bridge_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, caller TEXT NOT NULL,
        task_id TEXT NOT NULL, via TEXT NOT NULL, event_seqs_json TEXT NOT NULL,
        result_turns_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_groups (
        group_id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, board_id TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1,
        channels_json TEXT NOT NULL DEFAULT '[]', loop_guard_json TEXT NOT NULL DEFAULT '{}',
        cooldown_until INTEGER, metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_group_members (
        group_id TEXT NOT NULL, alias TEXT NOT NULL, harness_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL, title TEXT, cwd TEXT, role TEXT, project_id TEXT,
        channels_json TEXT NOT NULL DEFAULT '["main"]', state TEXT NOT NULL DEFAULT 'waiting',
        last_read_seq INTEGER NOT NULL DEFAULT 0, last_post_seq INTEGER NOT NULL DEFAULT 0,
        joined_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, alias), UNIQUE(group_id, harness_id, native_session_id)
      );
      CREATE TABLE plexus_group_messages (
        group_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL DEFAULT 'main', from_kind TEXT NOT NULL, from_id TEXT NOT NULL,
        from_alias TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]',
        mention_all INTEGER NOT NULL DEFAULT 0, channel_mentions_json TEXT NOT NULL DEFAULT '[]',
        body TEXT NOT NULL, reply_to_seq INTEGER, metadata_json TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, seq)
      );
    `);

    // Seed Group G1:
    // - clean member alpha (renamed alpha -> alpha-v2, zero collisions)
    // - collided member 甲 -> 乙 -> beta (historical safeAlias `_` collided between 甲 and 乙!)
    // - same-ms replacement member gamma (joined_at === msg.created_at -> must veto legacy wakeup!)
    raw.prepare(`INSERT INTO plexus_groups VALUES ('g1','G1','/repo','b1',0,10,'[]','{}',NULL,'{}',1000,1000)`).run();
    raw.prepare(
      `INSERT INTO plexus_group_members VALUES
       ('g1','alpha-v2','kettu','k_alpha','Alpha','/repo',NULL,NULL,'["main"]','waiting',0,0,1000,1500),
       ('g1','beta','codex','c_beta','Beta','/repo',NULL,NULL,'["main"]','waiting',0,0,1000,1500),
       ('g1','gamma','kettu','k_gamma','Gamma','/repo',NULL,NULL,'["main"]','waiting',0,0,2000,2000)`
    ).run();
    raw.prepare(
      `INSERT INTO plexus_group_messages VALUES
       ('g1',1,'m1','main','system','system','system','[]',0,'[]','joined',NULL,'{"event":"member_joined","alias":"alpha","harnessId":"kettu","nativeSessionId":"k_alpha"}',1000),
       ('g1',2,'m2','main','system','system','system','[]',0,'[]','joined',NULL,'{"event":"member_joined","alias":"甲","harnessId":"codex","nativeSessionId":"c_old"}',1001),
       ('g1',3,'m3','main','system','system','system','[]',0,'[]','joined',NULL,'{"event":"member_joined","alias":"乙","harnessId":"codex","nativeSessionId":"c_beta"}',1002),
       ('g1',4,'m4','main','system','system','system','[]',0,'[]','renamed',NULL,'{"event":"member_renamed","oldAlias":"乙","alias":"beta"}',1003),
       ('g1',5,'m5','main','user','user','user','["alpha","gamma"]',0,'[]','hello',NULL,NULL,2000),
       ('g1',6,'m6','main','system','system','system','[]',0,'[]','renamed',NULL,'{"event":"member_renamed","oldAlias":"alpha","alias":"alpha-v2"}',2500)`
    ).run();

    // Legacy mirror rows for alpha-v2 (clean) and beta (historically collided via 乙 / 甲 -> `_`)
    raw.prepare(
      `INSERT INTO plexus_sessions VALUES
       ('grp_g1_alpha-v2','kettu','L1','group','group:g1','Alpha','k_alpha','{"harnessId":"kettu","providerId":"kettu","modelId":"native"}','idle',NULL,'/repo','{"groupId":"g1"}',1000,1500),
       ('grp_g1_beta','codex','L1','group','group:g1','Beta','c_beta','{"harnessId":"codex","providerId":"codex","modelId":"native"}','idle',NULL,'/repo','{"groupId":"g1"}',1000,1500),
       ('sess_legacy_handoff','codex','L1','session','session:sess_legacy_handoff','S','nat_h','{"harnessId":"codex","providerId":"codex","modelId":"gpt-5"}','idle',NULL,'/repo','{"pendingHandoffContext":"OLD_HISTORY","handoffFallbackOnly":true}',1000,1000)`
    ).run();
    raw.prepare(
      `INSERT INTO plexus_session_events (id, session_id, turn_index, kind, payload_json, created_at) VALUES
       ('e1','grp_g1_alpha-v2',0,'text','{"id":"e1","seq":1,"sessionId":"grp_g1_alpha-v2","timestamp":1000,"turnIndex":0,"kind":"text","text":"clean-alpha"}',1000),
       ('e2','grp_g1_beta',0,'text','{"id":"e2","seq":2,"sessionId":"grp_g1_beta","timestamp":1000,"turnIndex":0,"kind":"text","text":"contaminated-beta"}',1000)`
    ).run();

    // Adapter A: Legacy Outbox rows (alpha passes & picks up rename alpha-v2; gamma same-ms vetoed!)
    raw.prepare(
      `INSERT INTO plexus_outbox (topic, owner_host, owner_session_id, payload_json, status, available_at, created_at, updated_at) VALUES
       ('host.wakeup','kettu','k_alpha','{"eventType":"group.native_wakeup","message":"<plexus-group-message group_id=\\"g1\\" seq=\\"5\\" to=\\"@alpha\\">hi</plexus-group-message>"}','pending',2100,2100,2100),
       ('host.wakeup','kettu','k_gamma','{"eventType":"group.native_wakeup","message":"<plexus-group-message group_id=\\"g1\\" seq=\\"5\\" to=\\"@gamma\\">hi</plexus-group-message>"}','pending',2100,2100,2100)`
    ).run();

    // Adapter B: Un-consumed bus rows above durable wakeup cursor (seq > 10)
    raw.prepare(`INSERT INTO plexus_daemon_meta VALUES ('wakeup_dispatcher_cursor_seq','10',1000)`).run();
    raw.prepare(
      `INSERT INTO plexus_bus_events (sequence, scope_type, scope_id, kind, payload_json, created_at) VALUES
       (11,'group','group:g1','group.native_wakeup','{"groupId":"g1","seq":5,"targetAlias":"alpha","targetConversationId":"k_alpha","harnessId":"kettu"}',2200),
       (12,'group','group:g1','group.native_wakeup','{"groupId":"g1","seq":5,"targetAlias":"gamma","targetConversationId":"k_gamma","harnessId":"kettu"}',2200)`
    ).run();

    // Bridge tasks: 128-char name collision across agy:s1 vs antigravity:s1 + consistency-checked permission_policy + parent clamping
    const longName = "x".repeat(128);
    raw.prepare(
      `INSERT INTO plexus_sessions VALUES
       ('sess_t1','codex','L1','bridge','bridge:t1','T1',NULL,'{"harnessId":"codex","providerId":"codex","modelId":"gpt-5"}','idle',NULL,'/repo','{"permissionPolicy":"full-auto"}',1000,1000),
       ('sess_t2','codex','L1','bridge','bridge:t2','T2',NULL,'{"harnessId":"codex","providerId":"codex","modelId":"gpt-5"}','idle',NULL,'/repo','{"permissionPolicy":"ask"}',1000,1000),
       ('sess_t3','codex','L1','bridge','bridge:t3','T3',NULL,'{"harnessId":"codex","providerId":"codex","modelId":"gpt-5"}','idle',NULL,'/repo','{"permissionPolicy":"auto-edit"}',1000,1000)`
    ).run();
    raw.prepare(
      `INSERT INTO plexus_bridge_tasks (task_id, session_id, name, caller, parent_task_id, depth, harness_id, tier, cwd, status, turns_completed, created_at, updated_at) VALUES
       ('bt_t1','sess_t1',?,'antigravity:s1',NULL,0,'codex','read','/repo','idle',2,1000,1000),
       ('bt_t2','sess_t2',?,'agy:s1',NULL,0,'codex','work','/repo','idle',3,1001,1001),
       ('bt_t3','sess_t3','child','task:bt_t2','bt_t2',1,'codex','work','/repo','idle',0,1002,1002)`
    ).run(longName, longName);
    raw.prepare(
      `INSERT INTO plexus_bridge_events (seq, task_id, kind, recipient, summary, turn, delivered_batch_id, created_at) VALUES
       (1,'bt_t2','turn_ended','agy:s1','r1',1,'batch_1',1000),
       (2,'bt_t2','turn_ended','agy:s1','r2',2,NULL,1001)`
    ).run();
    raw.prepare(
      `INSERT INTO plexus_bridge_cursors VALUES ('agy:s1','bt_t2',1,1000),('antigravity:s1','bt_t2',2,1001)`
    ).run();
    raw.close();

    // Open with PlexusDatabase (runs v0.1.7 migrations idempotently)
    const db = new PlexusDatabase({ dbPath });
    try {
      // 1. Verify Group mirror migration: clean alpha-v2 migrated transcript; collided beta isolated!
      const alphaMember = db
        .prepare(`SELECT member_instance_id FROM plexus_group_members WHERE group_id='g1' AND alias='alpha-v2'`)
        .get() as { member_instance_id: string };
      const betaMember = db
        .prepare(`SELECT member_instance_id FROM plexus_group_members WHERE group_id='g1' AND alias='beta'`)
        .get() as { member_instance_id: string };
      expect(alphaMember.member_instance_id).toMatch(/^gm_/);
      expect(betaMember.member_instance_id).toMatch(/^gm_/);

      const alphaEvents = db
        .prepare(`SELECT payload_json FROM plexus_session_events WHERE session_id = ?`)
        .all(`grp_g1_${alphaMember.member_instance_id}`) as Array<{ payload_json: string }>;
      expect(alphaEvents).toHaveLength(1);
      expect(alphaEvents[0]!.payload_json).toContain("clean-alpha");

      const betaEvents = db
        .prepare(`SELECT payload_json FROM plexus_session_events WHERE session_id = ?`)
        .all(`grp_g1_${betaMember.member_instance_id}`) as Array<{ payload_json: string }>;
      expect(betaEvents).toHaveLength(0); // Contaminated legacy transcript NOT copied!
      const isolatedBeta = db
        .prepare(`SELECT mode FROM plexus_sessions WHERE session_id = 'grp_g1_beta'`)
        .get() as { mode: string };
      expect(isolatedBeta.mode).toBe("group_legacy_isolated");

      // 2. Verify Adapter A Outbox migration
      const obAlpha = db
        .prepare(`SELECT status, group_member_instance_id, group_message_seq FROM plexus_outbox WHERE owner_session_id='k_alpha'`)
        .get() as { status: string; group_member_instance_id: string; group_message_seq: number };
      expect(obAlpha.status).toBe("pending");
      expect(obAlpha.group_member_instance_id).toBe(alphaMember.member_instance_id);
      expect(obAlpha.group_message_seq).toBe(5);

      const obGamma = db
        .prepare(`SELECT status, dead_letter_reason FROM plexus_outbox WHERE owner_session_id='k_gamma'`)
        .get() as { status: string; dead_letter_reason: string };
      expect(obGamma.status).toBe("cancelled");
      expect(obGamma.dead_letter_reason).toBe(LEGACY_MEMBER_UNVERIFIABLE_REASON);

      // 3. Verify Adapter B bus-only migration
      const bus11 = JSON.parse(
        (db.prepare(`SELECT payload_json FROM plexus_bus_events WHERE sequence = 11`).get() as { payload_json: string })
          .payload_json,
      ) as Record<string, unknown>;
      expect(bus11.memberInstanceId).toBe(alphaMember.member_instance_id);
      expect(bus11.targetAlias).toBe("alpha-v2");

      const bus12 = JSON.parse(
        (db.prepare(`SELECT payload_json FROM plexus_bus_events WHERE sequence = 12`).get() as { payload_json: string })
          .payload_json,
      ) as Record<string, unknown>;
      expect(bus12.legacyUnverifiable).toBe(true);

      // 4. Verify 128-char caller/name collision resolution, unread cursor merge, & consistency-checked permission_policy + parent clamping
      const t1 = db.prepare(`SELECT caller, name, permission_policy, last_turn_seq FROM plexus_bridge_tasks WHERE task_id='bt_t1'`).get() as {
        caller: string; name: string; permission_policy: string; last_turn_seq: number;
      };
      const t2 = db.prepare(`SELECT caller, name, permission_policy, last_turn_seq FROM plexus_bridge_tasks WHERE task_id='bt_t2'`).get() as {
        caller: string; name: string; permission_policy: string; last_turn_seq: number;
      };
      const t3 = db.prepare(`SELECT permission_policy FROM plexus_bridge_tasks WHERE task_id='bt_t3'`).get() as {
        permission_policy: string;
      };
      expect(t1.permission_policy).toBe("read-only"); // tier=read overrides stale full-auto metadata!
      expect(t2.caller).toBe("antigravity:s1");
      expect(t2.name.length).toBeLessThanOrEqual(128);
      expect(t2.name).not.toBe(t1.name);
      expect(t2.permission_policy).toBe("ask"); // tier=work preserves ask!
      expect(t3.permission_policy).toBe("ask"); // child auto-edit clamped down to parent ask!
      expect(t1.last_turn_seq).toBe(2);
      expect(t2.last_turn_seq).toBe(3);

      const cursor = db
        .prepare(`SELECT last_seq FROM plexus_bridge_cursors WHERE caller='antigravity:s1' AND task_id='bt_t2'`)
        .get() as { last_seq: number };
      expect(cursor.last_seq).toBe(1); // Event seq=2 had delivered_batch_id IS NULL -> preserved unread!

      // 5. Verify legacy Standalone pendingHandoffContext backfill
      const sessStore = new SessionRegistryStore(db);
      const legacyH = sessStore.getWithMetadata("sess_legacy_handoff");
      expect(legacyH?.metadata.pendingHandoffDigest).toBe(computeHandoffDigest("OLD_HISTORY"));
      expect(legacyH?.metadata.pendingHandoffGeneration).toBe(0);
    } finally {
      db.close();
    }

    // Re-open to verify full idempotency on second boot
    const db2 = new PlexusDatabase({ dbPath });
    db2.close();
  });

  it("enforces protected handoff upsert encapsulation, atomic generation allocation, Outbox parked_offline + atomic last_read_seq, and EventBus retention guards", () => {
    const db = new PlexusDatabase({ dbPath: ":memory:" });
    try {
      const sessions = new SessionRegistryStore(db);
      const outbox = new OutboxStore(db);
      const bus = new EventBus(db);

      // 1. Protected handoff upsert isolation + atomic monotonic generation + cross-gen CAS
      const baseRec = {
        sessionId: "sess_h1",
        harnessId: "codex" as const,
        runtimeTier: "L1" as const,
        modelTarget: { harnessId: "codex" as const, providerId: "codex", modelId: "gpt-5" },
        cwd: "/repo",
        workspaceMode: "inherit" as const,
        status: "idle" as const,
        createdAt: 1000,
        updatedAt: 1000,
      };
      sessions.upsert(baseRec, { mode: "session", scopeId: "session:sess_h1" });
      const g1 = sessions.setPendingHandoffAtomic("sess_h1", { context: "HANDOFF_V1" });
      expect(g1).toEqual({ digest: computeHandoffDigest("HANDOFF_V1"), generation: 1 });

      // Stale snapshot upsert MUST NOT overwrite or erase pendingHandoff*!
      sessions.upsert(
        { ...baseRec, status: "running", updatedAt: 2000 },
        { mode: "session", scopeId: "session:sess_h1", metadata: { staleFlag: true } },
      );
      const afterStale = sessions.getWithMetadata("sess_h1");
      expect(afterStale?.metadata.pendingHandoffContext).toBe("HANDOFF_V1");
      expect(afterStale?.metadata.pendingHandoffGeneration).toBe(1);
      expect(afterStale?.metadata.staleFlag).toBe(true);

      // Concurrent/second same-digest handoff increments generation to 2
      const g2 = sessions.setPendingHandoffAtomic("sess_h1", { context: "HANDOFF_V1" });
      expect(g2).toEqual({ digest: g1!.digest, generation: 2 });

      // Late G1 completion (gen 1) MUST NOT clear gen 2!
      expect(
        sessions.consumePendingHandoffIfMatching("sess_h1", {
          expectedDigest: g1!.digest,
          expectedGeneration: 1,
          verifyRuntimeInstance: () => true,
        }),
      ).toBe(false);
      expect(sessions.getWithMetadata("sess_h1")?.metadata.pendingHandoffContext).toBe("HANDOFF_V1");

      // G2 completion clears context/digest but retains monotonic generation high-water = 2
      expect(
        sessions.consumePendingHandoffIfMatching("sess_h1", {
          expectedDigest: g2!.digest,
          expectedGeneration: 2,
          verifyRuntimeInstance: () => true,
        }),
      ).toBe(true);
      const afterClear = sessions.getWithMetadata("sess_h1");
      expect(afterClear?.metadata.pendingHandoffContext).toBeUndefined();
      expect(afterClear?.metadata.pendingHandoffGeneration).toBe(2);

      // Next handoff starts at generation 3 (never reuses 1!)
      const g3 = sessions.setPendingHandoffAtomic("sess_h1", { context: "HANDOFF_V1" });
      expect(g3?.generation).toBe(3);

      // 2. Outbox parked_offline full lifecycle + atomic complete() advancing last_read_seq
      db.run(`INSERT INTO plexus_groups VALUES ('g2','G2','/repo','b2',0,5,'[]','{}',NULL,'{}',1000,1000)`);
      db.run(
        `INSERT INTO plexus_group_members (group_id, alias, harness_id, native_session_id, member_instance_id, state, last_read_seq, last_post_seq, joined_at, updated_at)
         VALUES ('g2','k1','kettu','ks_1','gm_inst1','waiting',0,0,1000,1000)`,
      );

      const e1 = bus.publish({ scope: "group:g2", type: "group.native_wakeup", payload: { seq: 4 } });
      const e2 = bus.publish({ scope: "group:g2", type: "group.native_wakeup", payload: { seq: 5 } });
      db.setMeta("wakeup_dispatcher_cursor_seq", String(e1.sequence));

      const enq = outbox.enqueue({
        topic: "host.wakeup",
        dedupeKey: "grp:g2:k1:4",
        ownerHost: "kettu",
        ownerSessionId: "ks_1",
        wakeId: "wake:grp:g2:4",
        sourceBusSeq: e1.sequence,
        groupId: "g2",
        groupHarnessId: "kettu",
        groupNativeSessionId: "ks_1",
        groupMemberInstanceId: "gm_inst1",
        groupMessageSeq: 4,
        payload: { eventSeq: e1.sequence, eventType: "group.native_wakeup" },
      });
      expect(enq.enqueued).toBe(true);

      // Claim & park offline: attempts rolled back to 0, dedupe still blocks duplicates
      const claimed = outbox.claimBatch(10);
      expect(claimed).toHaveLength(1);
      expect(outbox.parkOffline(claimed[0]!.id, { claimToken: claimed[0]!.claimToken!, deliveryEpoch: claimed[0]!.deliveryEpoch }, "kettu offline")).toBe(true);
      expect(outbox.get(enq.id)?.status).toBe("parked_offline");
      expect(outbox.get(enq.id)?.attempts).toBe(0);
      expect(
        outbox.enqueue({
          topic: "host.wakeup",
          dedupeKey: "grp:g2:k1:4",
          ownerHost: "kettu",
          payload: {},
        }).enqueued,
      ).toBe(false);

      // EventBus.pruneExpired MUST NOT delete e1 (referenced by parked_offline Outbox) OR e2 (> durableCursor)!
      const pruned = bus.pruneExpired({ maxRows: 1, maxAgeDays: 0, now: Date.now() + 999_999_999 });
      expect(pruned).toBe(0);
      expect(bus.list({ afterSeq: 0 }).map((e) => e.sequence)).toEqual([e1.sequence, e2.sequence]);

      // Wake parked -> claim -> atomic complete advances last_read_seq in same tx!
      expect(outbox.wakeParkedForHost("kettu")).toBe(1);
      const claimed2 = outbox.claimBatch(10);
      expect(claimed2).toHaveLength(1);
      expect(claimed2[0]!.wakeId).toBe("wake:grp:g2:4");
      expect(
        outbox.complete(claimed2[0]!.id, {
          claimToken: claimed2[0]!.claimToken!,
          deliveryEpoch: claimed2[0]!.deliveryEpoch,
        }),
      ).toBe(true);
      const memberAfter = db
        .prepare(`SELECT last_read_seq FROM plexus_group_members WHERE group_id='g2' AND member_instance_id='gm_inst1'`)
        .get() as { last_read_seq: number };
      expect(memberAfter.last_read_seq).toBe(4);
    } finally {
      db.close();
    }
  });

  it("closes G2-01/G2-04/G2-05: preserves real bridgePermissionPolicy='ask' through upgrade and runtime resume, canonicalizes nested suffixed principals to task:<id>, and lets freshest active colliding alias win", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-v017-g2-mig-"));
    tempDirs.push(dir);
    const plexusHome = join(dir, ".plexus");
    mkdirSync(plexusHome, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome });
    const raw = new DatabaseSync(paths.dbPath);

    raw.exec(`
      CREATE TABLE plexus_daemon_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE plexus_bus_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
        sender_id TEXT, target_ids_json TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_sessions (
        session_id TEXT PRIMARY KEY, harness_id TEXT NOT NULL, tier TEXT NOT NULL, mode TEXT NOT NULL,
        scope_id TEXT NOT NULL, actor_name TEXT, native_session_id TEXT, resolved_model TEXT,
        status TEXT NOT NULL, workspace_id TEXT, cwd TEXT, metadata_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session_id TEXT NOT NULL,
        turn_index INTEGER, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, lane_key TEXT, dedupe_key TEXT,
        claim_token TEXT, delivery_epoch INTEGER NOT NULL DEFAULT 0, owner_host TEXT, owner_session_id TEXT,
        run_id TEXT, wake_id TEXT, dead_letter_reason TEXT, payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_bridge_tasks (
        task_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT, caller TEXT NOT NULL,
        parent_task_id TEXT, depth INTEGER NOT NULL DEFAULT 0, harness_id TEXT NOT NULL,
        model_ref TEXT, effort TEXT, tier TEXT NOT NULL, cwd TEXT NOT NULL,
        status TEXT NOT NULL, stalled INTEGER NOT NULL DEFAULT 0, turns_completed INTEGER NOT NULL DEFAULT 0,
        queued_json TEXT NOT NULL DEFAULT '[]', last_result TEXT, last_error TEXT, timeout_ms INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX plexus_bridge_tasks_caller_name_idx ON plexus_bridge_tasks(caller, name) WHERE name IS NOT NULL;
      CREATE TABLE plexus_bridge_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL,
        recipient TEXT NOT NULL, summary TEXT NOT NULL, body TEXT, turn INTEGER,
        ref_id TEXT, from_task_id TEXT, wakes_wait INTEGER NOT NULL DEFAULT 1,
        delivered_batch_id TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_bridge_cursors (
        caller TEXT NOT NULL, task_id TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, PRIMARY KEY(caller, task_id)
      );
      CREATE TABLE plexus_bridge_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, caller TEXT NOT NULL,
        task_id TEXT NOT NULL, via TEXT NOT NULL, event_seqs_json TEXT NOT NULL,
        result_turns_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_groups (
        group_id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, board_id TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1,
        channels_json TEXT NOT NULL DEFAULT '[]', loop_guard_json TEXT NOT NULL DEFAULT '{}',
        cooldown_until INTEGER, metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_group_members (
        group_id TEXT NOT NULL, alias TEXT NOT NULL, harness_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL, title TEXT, cwd TEXT, role TEXT, project_id TEXT,
        channels_json TEXT NOT NULL DEFAULT '["main"]', state TEXT NOT NULL DEFAULT 'waiting',
        last_read_seq INTEGER NOT NULL DEFAULT 0, last_post_seq INTEGER NOT NULL DEFAULT 0,
        joined_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, alias), UNIQUE(group_id, harness_id, native_session_id)
      );
      CREATE TABLE plexus_group_messages (
        group_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL DEFAULT 'main', from_kind TEXT NOT NULL, from_id TEXT NOT NULL,
        from_alias TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]',
        mention_all INTEGER NOT NULL DEFAULT 0, channel_mentions_json TEXT NOT NULL DEFAULT '[]',
        body TEXT NOT NULL, reply_to_seq INTEGER, metadata_json TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, seq)
      );
    `);

    const modelJson = JSON.stringify({ harnessId: "mock-mig", providerId: "mock-mig", modelId: "m1" });
    raw.prepare(
      `INSERT INTO plexus_sessions VALUES
       ('sess_ask_real','mock-mig','L1','bridge','bridge:bt_ask_real','AskReal','nat_ask_real',?,'idle',NULL,?,'{"bridgePermissionPolicy":"ask","bridgeTaskId":"bt_ask_real"}',1000,1000),
       ('sess_col_old','mock-mig','L1','bridge','bridge:bt_col_old','ColOld',NULL,?,'idle',NULL,?,'{"bridgePermissionPolicy":"auto-edit"}',1000,1000),
       ('sess_col_active','mock-mig','L1','bridge','bridge:bt_col_active','ColAct',NULL,?,'running',NULL,?,'{"bridgePermissionPolicy":"auto-edit"}',1001,2000),
       ('sess_nested_k','mock-mig','L1','bridge','bridge:bt_nested_k','NestK',NULL,?,'idle',NULL,?,'{"bridgePermissionPolicy":"ask"}',1002,1002),
       ('sess_nested_a','mock-mig','L1','bridge','bridge:bt_nested_a','NestA',NULL,?,'idle',NULL,?,'{"bridgePermissionPolicy":"ask"}',1003,1003)`,
    ).run(modelJson, dir, modelJson, dir, modelJson, dir, modelJson, dir, modelJson, dir);

    // G2-01: real pre-0.1.7 metadata key `bridgePermissionPolicy: "ask"` with `tier = "work"`
    // G2-04: nested suffixed principals (`task:bt_ask_real/kettu:ks-1` AND `task:bt_ask_real/agy:as-1`)
    // G2-05: older idle canonical (`antigravity:s_col`) vs newer active legacy (`agy:s_col`) sharing `'reviewer'`
    raw.prepare(
      `INSERT INTO plexus_bridge_tasks (task_id, session_id, name, caller, parent_task_id, depth, harness_id, tier, cwd, status, turns_completed, created_at, updated_at) VALUES
       ('bt_ask_real','sess_ask_real','lead-ask','user',NULL,0,'mock-mig','work',?,'idle',1,1000,1000),
       ('bt_col_old','sess_col_old','reviewer','antigravity:s_col',NULL,0,'mock-mig','work',?,'idle',1,1000,1000),
       ('bt_col_active','sess_col_active','reviewer','agy:s_col',NULL,0,'mock-mig','work',?,'running',1,1001,2000),
       ('bt_nested_k','sess_nested_k','sub-k','task:bt_ask_real/kettu:ks-1','bt_ask_real',1,'mock-mig','work',?,'idle',1,1002,1002),
       ('bt_nested_a','sess_nested_a','sub-a','task:bt_ask_real/agy:as-1','bt_ask_real',1,'mock-mig','work',?,'idle',1,1003,1003)`,
    ).run(dir, dir, dir, dir, dir);

    raw.prepare(
      `INSERT INTO plexus_bridge_events (seq, task_id, kind, recipient, summary, body, turn, delivered_batch_id, created_at) VALUES
       (1,'bt_nested_k','turn_ended','task:bt_ask_real/kettu:ks-1','k-read','read-body',1,'batch_k1',1002),
       (2,'bt_nested_k','turn_ended','task:bt_ask_real/kettu:ks-1','k-unread','unread-k-body',2,NULL,1004),
       (3,'bt_nested_a','turn_ended','task:bt_ask_real/agy:as-1','a-unread','unread-a-body',1,NULL,1005)`,
    ).run();
    raw.prepare(
      `INSERT INTO plexus_bridge_cursors VALUES
       ('task:bt_ask_real/kettu:ks-1','bt_nested_k',1,1002),
       ('task:bt_ask_real','bt_nested_k',2,1003),
       ('task:bt_ask_real/agy:as-1','bt_nested_a',0,1003)`,
    ).run();
    raw.prepare(
      `INSERT INTO plexus_bridge_deliveries (batch_id, caller, task_id, via, event_seqs_json, result_turns_json, created_at) VALUES
       ('batch_k1','task:bt_ask_real/kettu:ks-1','bt_nested_k','inbox','[1]','[1]',1002)`,
    ).run();
    raw.close();

    // Boot real PlexusDaemon over the upgraded SQLite DB and verify BOTH migrated rows AND resumed runtime permission!
    const resumedPolicies: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }> = [];
    const spawnedPolicies: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }> = [];
    const liveSessions = new Map<string, SessionRecord>();
    const mockAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-mig",
        tier: "L1",
        displayName: "mock-mig",
        supportsStreaming: false,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: false,
        supportsToolEvents: false,
        supportsPermissions: true,
        supportsUserInput: false,
        supportsModelCatalog: false,
        available: true,
      }),
      runtime: {
        harnessId: "mock-mig",
        tier: "L1",
        isAvailable: async () => true,
        spawnSession: async (input) => {
          spawnedPolicies.push({ sessionId: input.sessionId, permissionPolicy: input.permissionPolicy });
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "mock-mig",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `nat_new_${input.sessionId}`,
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
          resumedPolicies.push({ sessionId: input.sessionId, permissionPolicy: input.permissionPolicy });
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "mock-mig",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId: "mock-mig", providerId: "mock-mig", modelId: "m1" },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveSessions.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async () => ({ status: "completed", text: "resumed-under-ask" }),
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    };

    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.registerAdapter(mockAdapter, "mock-mig");
    await daemon.start();
    try {
      // G2-01: real `bridgePermissionPolicy: "ask"` survived DB upgrade AND actual resumed adapter receives `"ask"`!
      const askTask = daemon.bridge.resolveTask("bt_ask_real")!;
      expect(askTask.permissionPolicy).toBe("ask");
      expect(askTask.tier).toBe("work");

      await daemon.bridge.send("bt_ask_real", { caller: "user", prompt: "verify resumed ask policy" });
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && daemon.bridge.resolveTask("bt_ask_real")?.status === "running") {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(resumedPolicies.some((r) => r.sessionId === "sess_ask_real" && r.permissionPolicy === "ask")).toBe(true);
      expect(resumedPolicies.some((r) => r.permissionPolicy === "auto-edit")).toBe(false);
      expect(spawnedPolicies).toHaveLength(0);

      // G2-04: nested suffixed principals (`task:bt_ask_real/kettu:ks-1` & `task:bt_ask_real/agy:as-1`) canonicalized to `task:bt_ask_real`
      expect(daemon.bridge.resolveTask("bt_nested_k")?.caller).toBe("task:bt_ask_real");
      expect(daemon.bridge.resolveTask("bt_nested_a")?.caller).toBe("task:bt_ask_real");
      const unreadForParent = daemon.bridge.listUnreadEvents("task:bt_ask_real");
      expect(unreadForParent.map((e) => e.summary).sort()).toEqual(["a-unread", "k-unread"]);
      const deliveryRow = daemon.db
        .prepare(`SELECT caller FROM plexus_bridge_deliveries WHERE batch_id = 'batch_k1'`)
        .get() as { caller: string };
      expect(deliveryRow.caller).toBe("task:bt_ask_real");

      // G2-05: freshest active colliding task (`bt_col_active`, previously running under `agy:s_col`) wins `'reviewer'`;
      // older idle canonical task (`bt_col_old`) gets renamed with a deterministic suffix!
      const colActive = daemon.bridge.resolveTask("bt_col_active")!;
      const colOld = daemon.bridge.resolveTask("bt_col_old")!;
      expect(colActive.caller).toBe("antigravity:s_col");
      expect(colOld.caller).toBe("antigravity:s_col");
      expect(colActive.name).toBe("reviewer");
      expect(colOld.name).not.toBe("reviewer");
      expect(colOld.name).toMatch(/^reviewer-/);
    } finally {
      await daemon.stop();
    }
  });

  it("closes G2-R2-02 and G2-R2-04: aligns tier alongside cross-tier clamped permission_policy through real runtime resume and approver selection, and ranks waiting tasks as active in alias collisions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-v017-g2r2-mig-"));
    tempDirs.push(dir);
    const plexusHome = join(dir, ".plexus");
    mkdirSync(plexusHome, { recursive: true });
    const paths = resolvePlexusPaths({ plexusHome });
    const raw = new DatabaseSync(paths.dbPath);

    raw.exec(`
      CREATE TABLE plexus_daemon_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE plexus_bus_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
        sender_id TEXT, target_ids_json TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_sessions (
        session_id TEXT PRIMARY KEY, harness_id TEXT NOT NULL, tier TEXT NOT NULL, mode TEXT NOT NULL,
        scope_id TEXT NOT NULL, actor_name TEXT, native_session_id TEXT, resolved_model TEXT,
        status TEXT NOT NULL, workspace_id TEXT, cwd TEXT, metadata_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_session_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session_id TEXT NOT NULL,
        turn_index INTEGER, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, lane_key TEXT, dedupe_key TEXT,
        claim_token TEXT, delivery_epoch INTEGER NOT NULL DEFAULT 0, owner_host TEXT, owner_session_id TEXT,
        run_id TEXT, wake_id TEXT, dead_letter_reason TEXT, payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_bridge_tasks (
        task_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT, caller TEXT NOT NULL,
        parent_task_id TEXT, depth INTEGER NOT NULL DEFAULT 0, harness_id TEXT NOT NULL,
        model_ref TEXT, effort TEXT, tier TEXT NOT NULL, cwd TEXT NOT NULL,
        status TEXT NOT NULL, stalled INTEGER NOT NULL DEFAULT 0, turns_completed INTEGER NOT NULL DEFAULT 0,
        queued_json TEXT NOT NULL DEFAULT '[]', last_result TEXT, last_error TEXT, timeout_ms INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX plexus_bridge_tasks_caller_name_idx ON plexus_bridge_tasks(caller, name) WHERE name IS NOT NULL;
      CREATE TABLE plexus_bridge_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL,
        recipient TEXT NOT NULL, summary TEXT NOT NULL, body TEXT, turn INTEGER,
        ref_id TEXT, from_task_id TEXT, wakes_wait INTEGER NOT NULL DEFAULT 1,
        delivered_batch_id TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_bridge_cursors (
        caller TEXT NOT NULL, task_id TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, PRIMARY KEY(caller, task_id)
      );
      CREATE TABLE plexus_bridge_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, caller TEXT NOT NULL,
        task_id TEXT NOT NULL, via TEXT NOT NULL, event_seqs_json TEXT NOT NULL,
        result_turns_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_groups (
        group_id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, board_id TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1,
        channels_json TEXT NOT NULL DEFAULT '[]', loop_guard_json TEXT NOT NULL DEFAULT '{}',
        cooldown_until INTEGER, metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE plexus_group_members (
        group_id TEXT NOT NULL, alias TEXT NOT NULL, harness_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL, title TEXT, cwd TEXT, role TEXT, project_id TEXT,
        channels_json TEXT NOT NULL DEFAULT '["main"]', state TEXT NOT NULL DEFAULT 'waiting',
        last_read_seq INTEGER NOT NULL DEFAULT 0, last_post_seq INTEGER NOT NULL DEFAULT 0,
        joined_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, alias), UNIQUE(group_id, harness_id, native_session_id)
      );
      CREATE TABLE plexus_group_messages (
        group_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL DEFAULT 'main', from_kind TEXT NOT NULL, from_id TEXT NOT NULL,
        from_alias TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]',
        mention_all INTEGER NOT NULL DEFAULT 0, channel_mentions_json TEXT NOT NULL DEFAULT '[]',
        body TEXT NOT NULL, reply_to_seq INTEGER, metadata_json TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, seq)
      );
    `);

    const modelJson = JSON.stringify({ harnessId: "mock-r2mig", providerId: "mock-r2mig", modelId: "m1" });
    raw.prepare(
      `INSERT INTO plexus_sessions VALUES
       ('sess_r_parent','mock-r2mig','L1','bridge','bridge:bt_r_parent','ReadParent','nat_rp',?,'idle',NULL,?,'{"bridgePermissionPolicy":"read-only"}',1000,1000),
       ('sess_w_child','mock-r2mig','L1','bridge','bridge:bt_w_child','WorkChild','nat_wc',?,'idle',NULL,?,'{"bridgePermissionPolicy":"auto-edit"}',1001,1001),
       ('sess_ask_p','mock-r2mig','L1','bridge','bridge:bt_ask_p','AskP','nat_ap',?,'idle',NULL,?,'{"bridgePermissionPolicy":"ask"}',1002,1002),
       ('sess_full_c','mock-r2mig','L1','bridge','bridge:bt_full_c','FullC','nat_fc',?,'idle',NULL,?,'{"bridgePermissionPolicy":"full-auto"}',1003,1003),
       ('sess_leaf_gc','mock-r2mig','L1','bridge','bridge:bt_leaf_gc','LeafGC','nat_lg',?,'idle',NULL,?,'{"bridgePermissionPolicy":"ask"}',1004,1004),
       ('sess_wait_old','mock-r2mig','L1','bridge','bridge:bt_wait_old','WaitOld',NULL,?,'waiting',NULL,?,'{"bridgePermissionPolicy":"ask"}',1000,1000),
       ('sess_idle_new','mock-r2mig','L1','bridge','bridge:bt_idle_new','IdleNew',NULL,?,'idle',NULL,?,'{"bridgePermissionPolicy":"ask"}',1005,9000)`,
    ).run(modelJson, dir, modelJson, dir, modelJson, dir, modelJson, dir, modelJson, dir, modelJson, dir, modelJson, dir);

    // G2-R2-02:
    //  - read parent (`bt_r_parent`) -> legacy work/auto-edit child (`bt_w_child`): MUST clamp BOTH policy='read-only' AND tier='read'!
    //  - ask parent (`bt_ask_p`, caller kettu:lead-k) -> legacy full child (`bt_full_c`) -> leaf (`bt_leaf_gc`):
    //    `bt_full_c` MUST clamp to policy='ask', tier='work', so it is NOT treated as an approver for `bt_leaf_gc`!
    // G2-R2-04:
    //  - older `waiting` task (`bt_wait_old` under `agy:s_wait`) vs newer `idle` task (`bt_idle_new` under `antigravity:s_wait`):
    //    `bt_wait_old` MUST retain `'qa'`!
    raw.prepare(
      `INSERT INTO plexus_bridge_tasks (task_id, session_id, name, caller, parent_task_id, depth, harness_id, tier, cwd, status, turns_completed, created_at, updated_at) VALUES
       ('bt_r_parent','sess_r_parent','read-p','user',NULL,0,'mock-r2mig','read',?,'idle',1,1000,1000),
       ('bt_w_child','sess_w_child','work-c','task:bt_r_parent','bt_r_parent',1,'mock-r2mig','work',?,'idle',1,1001,1001),
       ('bt_ask_p','sess_ask_p','ask-p','kettu:lead-k',NULL,0,'mock-r2mig','work',?,'idle',1,1002,1002),
       ('bt_full_c','sess_full_c','full-c','task:bt_ask_p','bt_ask_p',1,'mock-r2mig','full',?,'idle',1,1003,1003),
       ('bt_leaf_gc','sess_leaf_gc','leaf-gc','task:bt_full_c','bt_full_c',2,'mock-r2mig','work',?,'idle',1,1004,1004),
       ('bt_wait_old','sess_wait_old','qa','agy:s_wait',NULL,0,'mock-r2mig','work',?,'waiting',1,1000,1000),
       ('bt_idle_new','sess_idle_new','qa','antigravity:s_wait',NULL,0,'mock-r2mig','work',?,'idle',1,1005,9000)`,
    ).run(dir, dir, dir, dir, dir, dir, dir);
    raw.close();

    const resumedPolicies: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }> = [];
    const liveSessions = new Map<string, SessionRecord>();
    const mockAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-r2mig",
        tier: "L1",
        displayName: "mock-r2mig",
        supportsStreaming: false,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: false,
        supportsToolEvents: false,
        supportsPermissions: true,
        supportsUserInput: false,
        supportsModelCatalog: false,
        available: true,
      }),
      runtime: {
        harnessId: "mock-r2mig",
        tier: "L1",
        isAvailable: async () => true,
        spawnSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "mock-r2mig",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `nat_new_${input.sessionId}`,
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
          resumedPolicies.push({ sessionId: input.sessionId, permissionPolicy: input.permissionPolicy });
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "mock-r2mig",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId: "mock-r2mig", providerId: "mock-r2mig", modelId: "m1" },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveSessions.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async () => ({ status: "completed", text: "ok-clamped" }),
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    };

    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    daemon.registerAdapter(mockAdapter, "mock-r2mig");
    await daemon.start();
    try {
      // G2-R2-02: Both SQLite columns `permission_policy` AND `tier` aligned on upgrade!
      const rawWChild = daemon.db
        .prepare(`SELECT tier, permission_policy FROM plexus_bridge_tasks WHERE task_id = 'bt_w_child'`)
        .get() as { tier: string; permission_policy: string };
      expect(rawWChild).toEqual({ tier: "read", permission_policy: "read-only" });

      const rawFullC = daemon.db
        .prepare(`SELECT tier, permission_policy FROM plexus_bridge_tasks WHERE task_id = 'bt_full_c'`)
        .get() as { tier: string; permission_policy: string };
      expect(rawFullC).toEqual({ tier: "work", permission_policy: "ask" });

      // Actual runtime resume on `bt_w_child` MUST receive `"read-only"` (NEVER `"auto-edit"`!)
      await daemon.bridge.send("bt_w_child", { caller: "user", prompt: "verify clamped read-only" });
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && daemon.bridge.resolveTask("bt_w_child")?.status === "running") {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(resumedPolicies.some((r) => r.sessionId === "sess_w_child" && r.permissionPolicy === "read-only")).toBe(true);
      expect(resumedPolicies.some((r) => r.sessionId === "sess_w_child" && r.permissionPolicy === "auto-edit")).toBe(false);

      // Approver for `bt_leaf_gc` MUST skip clamped `bt_full_c` and resolve to `kettu:lead-k`!
      const ac = new AbortController();
      const permP = daemon.bridge.routePermissionRequest(
        "bt_leaf_gc",
        {
          sessionId: "sess_leaf_gc",
          title: "Clamped ancestor check",
          options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
        },
        ac.signal,
      );
      const raisedInt = daemon.interactions.list({ scope: "bridge:bt_leaf_gc", statuses: ["pending"] })[0]!;
      expect(raisedInt.responderId).toBe("kettu:lead-k");
      expect(raisedInt.ownerHost).toBe("kettu");
      expect(raisedInt.parentSessionId).toBe("lead-k");
      ac.abort();
      await permP;

      // G2-R2-04: Older `waiting` task beats newer `idle` task and retains `'qa'`!
      const waitOld = daemon.bridge.resolveTask("bt_wait_old")!;
      const idleNew = daemon.bridge.resolveTask("bt_idle_new")!;
      expect(waitOld.name).toBe("qa");
      expect(idleNew.name).not.toBe("qa");
      expect(idleNew.name).toMatch(/^qa-/);
    } finally {
      await daemon.stop();
    }
  });
});
