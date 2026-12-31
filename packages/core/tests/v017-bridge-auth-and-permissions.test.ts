import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessProfileSchema, type HarnessAdapter, type PermissionPolicy, type SessionRecord } from "@plexus/protocol";
import { PlexusDaemon } from "../src/daemon/server.js";
import { resolvePlexusPaths } from "../src/config/paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createPolicyMockAdapter(opts: {
  harnessId: string;
  onIsAvailable?: () => Promise<void> | void;
  onTerminate?: (sessionId: string) => Promise<void> | void;
}): {
  adapter: HarnessAdapter;
  spawns: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }>;
  resumes: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }>;
  terminates: string[];
  sendTurns: Array<{ sessionId: string; prompt: string }>;
} {
  const spawns: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }> = [];
  const resumes: Array<{ sessionId: string; permissionPolicy?: PermissionPolicy }> = [];
  const terminates: string[] = [];
  const sendTurns: Array<{ sessionId: string; prompt: string }> = [];
  const sessions = new Map<string, SessionRecord>();

  const adapter: HarnessAdapter = {
    capabilities: async () => ({
      harnessId: opts.harnessId,
      tier: "L1",
      displayName: opts.harnessId,
      supportsStreaming: false,
      supportsResume: true,
      supportsFork: true,
      supportsSteer: false,
      supportsToolEvents: false,
      supportsPermissions: true,
      supportsUserInput: true,
      supportsModelCatalog: false,
      available: true,
    }),
    runtime: {
      harnessId: opts.harnessId,
      tier: "L1",
      isAvailable: async () => {
        if (opts.onIsAvailable) await opts.onIsAvailable();
        return true;
      },
      spawnSession: async (input) => {
        spawns.push({ sessionId: input.sessionId, permissionPolicy: input.permissionPolicy });
        const now = Date.now();
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          cwd: input.cwd,
          workspaceMode: "inherit",
          nativeSessionId: `nat_${input.sessionId}_${spawns.length}`,
          status: "idle",
          role: input.role,
          parentSessionId: input.parentSessionId,
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(input.sessionId, rec);
        return rec;
      },
      resumeSession: async (input) => {
        resumes.push({ sessionId: input.sessionId, permissionPolicy: input.permissionPolicy });
        const now = Date.now();
        const rec: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          cwd: input.cwd,
          workspaceMode: "inherit",
          nativeSessionId: input.nativeSessionId,
          status: "idle",
          role: input.role,
          parentSessionId: input.parentSessionId,
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(input.sessionId, rec);
        return rec;
      },
      sendTurn: async (input) => {
        sendTurns.push({ sessionId: input.sessionId, prompt: input.prompt });
        return {
          status: "completed",
          text: `ack:${input.prompt}`,
        };
      },
      cancelSession: async (sessionId) => {
        const cur = sessions.get(sessionId);
        if (cur) sessions.set(sessionId, { ...cur, status: "cancelled" });
      },
      terminateSession: async (sessionId) => {
        terminates.push(sessionId);
        if (opts.onTerminate) {
          await opts.onTerminate(sessionId);
        }
        sessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId) => sessions.get(sessionId),
    },
  };
  return { adapter, spawns, resumes, terminates, sendTurns };
}

async function waitForTaskStatus(
  daemon: PlexusDaemon,
  taskId: string,
  expected: string[],
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = daemon.db
      .prepare(`SELECT status FROM plexus_bridge_tasks WHERE task_id = ?`)
      .get(taskId) as { status: string } | undefined;
    if (row && expected.includes(row.status)) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for task ${taskId} to reach ${expected.join("|")}`);
}

describe("v0.1.7 Task 3.3: Global Bridge auth gateway, PermissionPolicy ceiling & shutdown admission", () => {
  it("blocks cross-tree same-cwd access across Bridge, Sessions, Interactions, Escalations, Messages (including body-only @mention), and Bus spoof", async () => {
    const root = makeTempDir("plexus-v017-auth-");
    const sharedCwd = makeTempDir("plexus-v017-shared-cwd-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    const mock = createPolicyMockAdapter({ harnessId: "mock-auth" });
    daemon.registerAdapter(mock.adapter, "mock-auth");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const masterHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Tree A: taskA + siblingA + childA (all sharing sharedCwd)
    const taskA = await daemon.bridge.spawn({
      harnessId: "mock-auth",
      caller: "kettu:lead-a",
      name: "worker-a",
      cwd: sharedCwd,
      tier: "work",
      prompt: "init A",
    });
    const siblingA = await daemon.bridge.spawn({
      harnessId: "mock-auth",
      caller: "kettu:lead-a",
      name: "sibling-a",
      cwd: sharedCwd,
      tier: "work",
      prompt: "init sibling A",
    });
    await waitForTaskStatus(daemon, taskA.taskId, ["idle"]);
    await waitForTaskStatus(daemon, siblingA.taskId, ["idle"]);

    const childA = await daemon.bridge.spawn({
      harnessId: "mock-auth",
      caller: `task:${taskA.taskId}`,
      name: "child-a",
      cwd: sharedCwd,
      tier: "read",
      prompt: "init child A",
    });
    await waitForTaskStatus(daemon, childA.taskId, ["idle"]);

    // Tree B: taskB on the EXACT SAME cwd
    const taskB = await daemon.bridge.spawn({
      harnessId: "mock-auth",
      caller: "kettu:lead-b",
      name: "secret-worker-b",
      cwd: sharedCwd,
      tier: "work",
      prompt: "init B with TOP_SECRET_B",
    });
    await waitForTaskStatus(daemon, taskB.taskId, ["idle"]);

    const tokA = daemon.issueSessionToken({
      sessionId: taskA.sessionId,
      scope: `bridge:${taskA.taskId}`,
    });
    const headersA = {
      Authorization: `Bearer ${tokA}`,
      "Content-Type": "application/json",
    };

    // 1. Bridge routes block cross-tree taskB by ID and by alias on same cwd, while allowing childA
    expect((await fetch(`${conn.url}/api/bridge/tasks/${taskB.taskId}`, { headers: headersA })).status).toBe(403);
    expect((await fetch(`${conn.url}/api/bridge/tasks/secret-worker-b`, { headers: headersA })).status).toBe(403);
    expect((await fetch(`${conn.url}/api/bridge/tasks/${taskB.taskId}/result`, { headers: headersA })).status).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/tasks/${taskB.taskId}/send`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ prompt: "hijack B" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/tasks/${taskB.taskId}/fork`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ prompt: "fork B" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/tasks/${taskB.taskId}/wake`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/tasks/${taskB.taskId}/cancel`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/tell`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ targetTask: taskB.taskId, message: "cross-tree note" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/gc`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);

    // Legitimate subtree access & sibling tell succeed
    expect((await fetch(`${conn.url}/api/bridge/tasks/${childA.taskId}`, { headers: headersA })).status).toBe(200);
    const listARes = await fetch(`${conn.url}/api/bridge/tasks`, { headers: headersA });
    expect(listARes.status).toBe(200);
    const listAJson = (await listARes.json()) as { tasks: Array<{ taskId: string }> };
    expect(listAJson.tasks.map((t) => t.taskId)).toEqual([childA.taskId]);

    const sibTellRes = await fetch(`${conn.url}/api/bridge/tell`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ targetTask: "sibling-a", message: "hello sibling" }),
    });
    expect(sibTellRes.status).toBe(200);
    await waitForTaskStatus(daemon, siblingA.taskId, ["idle"]);

    // 2. Sessions routes NEVER fall through to allowedCwd for foreign Bridge sessions!
    const sessListRes = await fetch(`${conn.url}/api/sessions`, { headers: headersA });
    expect(sessListRes.status).toBe(200);
    const sessListJson = (await sessListRes.json()) as { sessions: SessionRecord[] };
    const visibleSessIds = sessListJson.sessions.map((s) => s.sessionId);
    expect(visibleSessIds).toContain(taskA.sessionId);
    expect(visibleSessIds).toContain(childA.sessionId);
    expect(visibleSessIds).not.toContain(taskB.sessionId);

    expect(
      (await fetch(`${conn.url}/api/sessions/${taskB.sessionId}/transcript`, { headers: headersA })).status,
    ).toBe(403);

    // 3. Interactions & Escalations: block cross-tree read/respond/escalate/reply/dismiss & forged POST creation
    const escB = daemon.broker.raiseEscalation({
      scope: `bridge:${taskB.taskId}`,
      actorId: taskB.sessionId,
      actorName: "secret-worker-b",
      question: "SECRET_ESCALATION_B_PAYLOAD",
    });
    const askChildA = daemon.bridge.ask({
      caller: `task:${childA.taskId}`,
      question: "Child A question?",
    });
    const askSelfA = daemon.bridge.ask({
      caller: `task:${taskA.taskId}`,
      question: "Task A own question?",
    });

    const getIntA = (await (await fetch(`${conn.url}/api/interactions`, { headers: headersA })).json()) as {
      interactions: Array<{ interactionId: string }>;
    };
    expect(getIntA.interactions.map((i) => i.interactionId)).not.toContain(escB.qid);
    expect(getIntA.interactions.map((i) => i.interactionId)).toContain(askChildA.qid);

    const getEscA = (await (await fetch(`${conn.url}/api/escalations`, { headers: headersA })).json()) as {
      escalations: Array<{ qid: string }>;
    };
    expect(getEscA.escalations.map((e) => e.qid)).not.toContain(escB.qid);

    // Cross-tree respond/escalate/reply/dismiss all 403
    expect(
      (
        await fetch(`${conn.url}/api/interactions/${escB.qid}/respond`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ outcome: "answered", text: "hijack" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/interactions/${escB.qid}/escalate`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ reason: "hijack" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/escalations/${escB.qid}/reply`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ answer: "hijack" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/escalations/${escB.qid}/dismiss`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ reason: "hijack" }),
        })
      ).status,
    ).toBe(403);

    // Task A CANNOT answer its own question (must be answered by parent/user), CAN answer child A's question!
    expect(
      (
        await fetch(`${conn.url}/api/interactions/${askSelfA.qid}/respond`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ outcome: "answered", text: "self approve" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/questions/${askSelfA.qid}/reply`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ answer: "self approve" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/bridge/questions/${askChildA.qid}/reply`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ answer: "approved by parent A" }),
        })
      ).status,
    ).toBe(200);
    await waitForTaskStatus(daemon, childA.taskId, ["idle"]);

    // Forged POST /api/interactions and POST /api/escalations targeting foreign session/scope -> 403
    expect(
      (
        await fetch(`${conn.url}/api/interactions`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            scope: `bridge:${taskB.taskId}`,
            sourceKind: "broker_escalation",
            sessionId: taskB.sessionId,
            title: "spoof",
            prompt: "spoof",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/escalations`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            scope: `bridge:${taskB.taskId}`,
            actorId: taskB.sessionId,
            question: "spoof esc",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${conn.url}/api/escalations`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            actorId: taskA.sessionId,
            parentSessionId: "kettu:lead-b",
            ownerHost: "kettu",
            question: "spoof parent",
          }),
        })
      ).status,
    ).toBe(403);

    // 4. Messages: body-only @mention targeting foreign Bridge task/session/alias -> 403 with ZERO DB/bus writes!
    const msgCountBefore = (
      daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_messages`).get() as { c: number }
    ).c;
    const busSeqBefore = daemon.bus.latestSequence();

    for (const bodyText of [
      `ping @${taskB.taskId} leak`,
      `ping @${taskB.sessionId} leak`,
      `ping @secret-worker-b leak`,
    ]) {
      const res = await fetch(`${conn.url}/api/messages`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          scope: "shared-room",
          kind: "peer_send",
          fromSessionId: taskA.sessionId,
          body: bodyText,
        }),
      });
      expect(res.status).toBe(403);
    }
    // Sender impersonation also 403
    expect(
      (
        await fetch(`${conn.url}/api/messages`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            scope: "shared-room",
            kind: "peer_send",
            fromSessionId: taskB.sessionId,
            body: "impersonated",
          }),
        })
      ).status,
    ).toBe(403);

    const msgCountAfter = (
      daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_messages`).get() as { c: number }
    ).c;
    expect(msgCountAfter).toBe(msgCountBefore);
    expect(daemon.bus.latestSequence()).toBe(busSeqBefore);

    // Legitimate sibling POST /api/messages succeeds
    const okMsgRes = await fetch(`${conn.url}/api/messages`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        scope: "shared-room",
        kind: "peer_send",
        fromSessionId: taskA.sessionId,
        body: `hello @${siblingA.sessionId}`,
      }),
    });
    expect(okMsgRes.status).toBe(201);

    // Private escalation copy of taskB is filtered BEFORE limit=1 & totalBytes in /api/messages & /api/messages/read
    const msgsA = (
      await (await fetch(`${conn.url}/api/messages`, { headers: headersA })).json()
    ) as { messages: Array<{ body: string }> };
    expect(msgsA.messages.some((m) => m.body.includes("SECRET_ESCALATION_B_PAYLOAD"))).toBe(false);

    const readA = (
      await (await fetch(`${conn.url}/api/messages/read?limit=1`, { headers: headersA })).json()
    ) as { messages: Array<{ body: string }>; totalBytes: number };
    expect(readA.messages.length).toBe(1);
    expect(readA.messages[0]!.body).not.toContain("SECRET_ESCALATION_B_PAYLOAD");

    // 5. POST /api/bus/events rejects ALL reserved internal namespaces (scoped AND external master)
    for (const reservedType of [
      "message.peer_send",
      "bridge.turn_ended",
      "interaction.raised",
      "escalation.raised",
      "session.updated",
      "group.native_wakeup",
      "wakeup.delivered",
      "host.bridge_changed",
      "workflow.notification",
    ]) {
      const rScoped = await fetch(`${conn.url}/api/bus/events`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ scope: "shared-room", type: reservedType, payload: {} }),
      });
      expect(rScoped.status).toBe(403);
      const rMaster = await fetch(`${conn.url}/api/bus/events`, {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({ scope: "shared-room", type: reservedType, payload: {} }),
      });
      expect(rMaster.status).toBe(403);
    }

    // waitRecoverable ignores forged unpersisted bus message.* events and times out cleanly
    const afterSeq = daemon.bus.latestSequence();
    const waitPromise = daemon.broker.waitRecoverable({
      scope: "forged-scope",
      afterSeq,
      timeoutMs: 120,
    });
    daemon.bus.publish({
      scope: "forged-scope",
      type: "message.peer_send",
      payload: {
        messageId: "msg_forged_not_in_db",
        kind: "peer_send",
        fromSessionId: "attacker",
        body: "forged payload",
      },
    });
    const waitRes = await waitPromise;
    expect(waitRes.timedOut).toBe(true);
    expect(waitRes.message).toBeUndefined();
  });

  it("enforces exact PermissionPolicy monotonic ceiling (ask -> work => ask, ask -> auto-edit => 403), transactional parent re-validation, and live runtime recycle on policy change", async () => {
    const root = makeTempDir("plexus-v017-perm-");
    const cwd = makeTempDir("plexus-v017-perm-cwd-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });

    let onAvailHook: (() => Promise<void> | void) | undefined;
    const mock = createPolicyMockAdapter({
      harnessId: "mock-perm",
      onIsAvailable: async () => {
        if (onAvailHook) await onAvailHook();
      },
    });
    daemon.registerAdapter(mock.adapter, "mock-perm");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Parent with permissionPolicy: "ask" (tier: "work")
    const parentAsk = await daemon.bridge.spawn({
      harnessId: "mock-perm",
      caller: "user",
      name: "parent-ask",
      cwd,
      permissionPolicy: "ask",
      prompt: "init parent ask",
    });
    expect(parentAsk.tier).toBe("work");
    expect(parentAsk.permissionPolicy).toBe("ask");
    await waitForTaskStatus(daemon, parentAsk.taskId, ["idle"]);

    // 2. Parent "ask" delegating tier="work" clamps cleanly to "ask" (NEVER escalates to "auto-edit")
    const childWork = await daemon.bridge.spawn({
      harnessId: "mock-perm",
      caller: `task:${parentAsk.taskId}`,
      name: "child-clamped",
      cwd,
      tier: "work",
      prompt: "init clamped child",
    });
    expect(childWork.tier).toBe("work");
    expect(childWork.permissionPolicy).toBe("ask");
    expect(mock.spawns.find((s) => s.sessionId === childWork.sessionId)?.permissionPolicy).toBe("ask");
    await waitForTaskStatus(daemon, childWork.taskId, ["idle"]);

    // 3. Parent "ask" requesting explicit "auto-edit" or "full-auto" -> 403!
    await expect(
      daemon.bridge.spawn({
        harnessId: "mock-perm",
        caller: `task:${parentAsk.taskId}`,
        cwd,
        permissionPolicy: "auto-edit",
        prompt: "escalate auto-edit",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      daemon.bridge.spawn({
        harnessId: "mock-perm",
        caller: `task:${parentAsk.taskId}`,
        cwd,
        permissionPolicy: "full-auto",
        prompt: "escalate full-auto",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Fork escalation from "ask" parent -> 403!
    await expect(
      daemon.bridge.fork(childWork.taskId, {
        caller: `task:${parentAsk.taskId}`,
        permissionPolicy: "auto-edit",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Send escalation on childWork from "ask" parent -> 403!
    await expect(
      daemon.bridge.send(childWork.taskId, {
        caller: `task:${parentAsk.taskId}`,
        permissionPolicy: "auto-edit",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 4. Live runtime recycle & execution_gen bump on idle policy change + child floor protection
    const topAuto = await daemon.bridge.spawn({
      harnessId: "mock-perm",
      caller: "user",
      name: "top-auto",
      cwd,
      permissionPolicy: "auto-edit",
      prompt: "init top",
    });
    await waitForTaskStatus(daemon, topAuto.taskId, ["idle"]);
    const genBefore = topAuto.executionGen ?? 1;

    const childAuto = await daemon.bridge.spawn({
      harnessId: "mock-perm",
      caller: `task:${topAuto.taskId}`,
      name: "child-auto",
      cwd,
      permissionPolicy: "auto-edit",
      prompt: "init child auto",
    });
    await waitForTaskStatus(daemon, childAuto.taskId, ["idle"]);

    // Cannot lower topAuto below childAuto ("auto-edit" -> "ask") -> 409!
    await expect(
      daemon.bridge.send(topAuto.taskId, {
        caller: "user",
        permissionPolicy: "ask",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Lowering leaf childAuto ("auto-edit" -> "ask") bumps execution_gen, recycles live runtime, and re-resumes with "ask"!
    const terminatesBefore = mock.terminates.length;
    const lowered = await daemon.bridge.send(childAuto.taskId, {
      caller: "user",
      permissionPolicy: "ask",
    });
    expect(lowered.delivery).toBe("tier_updated");
    expect(lowered.task.permissionPolicy).toBe("ask");
    expect((lowered.task.executionGen ?? 1)).toBeGreaterThan(childAuto.executionGen ?? 1);
    expect(mock.terminates.length).toBeGreaterThan(terminatesBefore);
    expect(mock.terminates).toContain(childAuto.sessionId);

    // Next turn on childAuto re-acquires runtime with the new "ask" permissionPolicy!
    const resumed = await daemon.bridge.send(childAuto.taskId, {
      caller: "user",
      prompt: "run under ask",
    });
    expect(resumed.delivery).toBe("resumed");
    await waitForTaskStatus(daemon, childAuto.taskId, ["idle"]);
    expect(mock.resumes.some((r) => r.sessionId === childAuto.sessionId && r.permissionPolicy === "ask")).toBe(true);

    // 5. Transactional parent re-validation: concurrent parent execution_gen bump during spawn aborts cleanly!
    const tasksCountBefore = (
      daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_tasks`).get() as { c: number }
    ).c;
    onAvailHook = () => {
      onAvailHook = undefined;
      daemon.db.run(
        `UPDATE plexus_bridge_tasks SET execution_gen = COALESCE(execution_gen, 1) + 1 WHERE task_id = ?`,
        topAuto.taskId,
      );
    };
    await expect(
      daemon.bridge.spawn({
        harnessId: "mock-perm",
        caller: `task:${topAuto.taskId}`,
        cwd,
        tier: "read",
        prompt: "race parent gen",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_bridge_tasks`).get() as { c: number }).c,
    ).toBe(tasksCountBefore);
    expect(genBefore).toBeGreaterThanOrEqual(1);
    expect(conn.port).toBeGreaterThan(0);
  });

  it("enforces shutdown admission (beginPendingWork before readJsonBody and 503 on attach/switch-agent after shutdownScheduled)", async () => {
    const root = makeTempDir("plexus-v017-shut-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    const mock = createPolicyMockAdapter({ harnessId: "mock-shut" });
    daemon.registerAdapter(mock.adapter, "mock-shut");
    // Prevent shutdown handler from closing the daemon while we assert 503 rejection paths
    daemon.setShutdownHandler(() => {});
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. beginPendingWork synchronously blocks POST /api/shutdown?ifIdle=1 with 409
    const release = daemon.beginPendingWork();
    const blockedShutdown = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(blockedShutdown.status).toBe(409);
    release();

    // 2. Accept idle shutdown -> sets shutdownScheduled = true
    const okShutdown = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(okShutdown.status).toBe(200);

    // 3. New work-creating Bridge routes (including /attach and /switch-agent) MUST return 503 daemon_shutting_down
    for (const path of [
      "/api/bridge/spawn",
      "/api/bridge/run",
      "/api/bridge/attach",
      "/api/bridge/tasks/bt_any/send",
      "/api/bridge/tasks/bt_any/fork",
      "/api/bridge/tasks/bt_any/wake",
      "/api/bridge/tasks/bt_any/switch-agent",
    ]) {
      const res = await fetch(`${conn.url}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(503);
      const json = (await res.json()) as { code?: string };
      expect(json.code).toBe("daemon_shutting_down");
    }
  });

  it("closes G2-02 and G2-03: blocks non-designated intermediate 'ask' parent M on BOTH Bridge approve and generic /api/interactions/:id/respond, and fails closed when permission downgrade terminateSession rejects", async () => {
    const root = makeTempDir("plexus-v017-g2-auth-");
    const cwd = makeTempDir("plexus-v017-g2-auth-cwd-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });

    let failTerminate = false;
    const mock = createPolicyMockAdapter({
      harnessId: "mock-g2-auth",
      onTerminate: async () => {
        if (failTerminate) {
          throw new Error("process stuck: cannot terminate elevated runtime");
        }
      },
    });
    daemon.registerAdapter(mock.adapter, "mock-g2-auth");
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. G2-02: 3-level hierarchy F (full-auto) -> M (ask) -> L (ask)
    const taskF = await daemon.bridge.spawn({
      harnessId: "mock-g2-auth",
      caller: "user",
      name: "grandparent-full",
      cwd,
      permissionPolicy: "full-auto",
      prompt: "init F",
    });
    await waitForTaskStatus(daemon, taskF.taskId, ["idle"]);

    const taskM = await daemon.bridge.spawn({
      harnessId: "mock-g2-auth",
      caller: `task:${taskF.taskId}`,
      name: "mid-ask",
      cwd,
      permissionPolicy: "ask",
      prompt: "init M",
    });
    await waitForTaskStatus(daemon, taskM.taskId, ["idle"]);

    const taskL = await daemon.bridge.spawn({
      harnessId: "mock-g2-auth",
      caller: `task:${taskM.taskId}`,
      name: "leaf-ask",
      cwd,
      permissionPolicy: "ask",
      prompt: "init L",
    });
    await waitForTaskStatus(daemon, taskL.taskId, ["idle"]);

    const tokenF = daemon.issueSessionToken({ sessionId: taskF.sessionId });
    const tokenM = daemon.issueSessionToken({ sessionId: taskM.sessionId });
    const headersF = { Authorization: `Bearer ${tokenF}`, "Content-Type": "application/json" };
    const headersM = { Authorization: `Bearer ${tokenM}`, "Content-Type": "application/json" };
    const masterHeaders = { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" };

    // Raise real native acp_permission on L
    const ac1 = new AbortController();
    let settled1 = false;
    const permPromise1 = daemon.bridge
      .routePermissionRequest(
        taskL.taskId,
        {
          sessionId: taskL.sessionId,
          title: "Run shell rm command",
          toolCall: { tool: "shell", cmd: "echo danger" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        },
        ac1.signal,
      )
      .then((decision) => {
        settled1 = true;
        return decision;
      });

    const pendingInt1 = daemon.interactions
      .list({ scope: `bridge:${taskL.taskId}`, sourceKind: "acp_permission", statuses: ["pending"] })[0]!;
    expect(pendingInt1).toBeDefined();
    expect(pendingInt1.responderId).toBe(`task:${taskF.taskId}`);

    // M (ask intermediate parent) MUST be rejected 403 on BOTH dedicated Bridge approve AND generic /api/interactions/:id/respond!
    const mBridgeApprove = await fetch(
      `${conn.url}/api/bridge/approvals/${encodeURIComponent(pendingInt1.interactionId)}/approve`,
      { method: "POST", headers: headersM, body: JSON.stringify({}) },
    );
    expect(mBridgeApprove.status).toBe(403);

    const mGenericRespond = await fetch(
      `${conn.url}/api/interactions/${encodeURIComponent(pendingInt1.interactionId)}/respond`,
      {
        method: "POST",
        headers: headersM,
        body: JSON.stringify({ outcome: "selected", optionId: "allow_once", value: "allow_once" }),
      },
    );
    expect(mGenericRespond.status).toBe(403);

    // G2-R2-01: Third decision path — Bridge question-reply route MUST ALSO reject M (403) AND
    // reject non-question `acp_permission` even from F (400), leaving interaction pending,
    // native permission unresolved, and ZERO follow-up turn enqueued on L!
    const lTurnsBeforeReply = mock.sendTurns.filter((s) => s.sessionId === taskL.sessionId).length;
    const mQuestionReply = await fetch(
      `${conn.url}/api/bridge/questions/${encodeURIComponent(pendingInt1.interactionId)}/reply`,
      {
        method: "POST",
        headers: headersM,
        body: JSON.stringify({ answer: "allow_once" }),
      },
    );
    expect(mQuestionReply.status).toBe(403);

    const fQuestionReplyOnPerm = await fetch(
      `${conn.url}/api/bridge/questions/${encodeURIComponent(pendingInt1.interactionId)}/reply`,
      {
        method: "POST",
        headers: headersF,
        body: JSON.stringify({ answer: "allow_once" }),
      },
    );
    expect(fQuestionReplyOnPerm.status).toBe(400);

    // G2-R3-N01 reciprocal check: Bridge approval endpoint MUST strictly reject a `user_input` question (400 invalid_approval_interaction)!
    const qIntRecip = daemon.interactions.raise({
      scope: `bridge:${taskL.taskId}`,
      sourceKind: "user_input",
      sessionId: taskL.sessionId,
      responderId: `task:${taskF.taskId}`,
      parentSessionId: taskF.sessionId,
      title: "Reciprocal question kind check",
      prompt: "Which option?",
    }).record;
    const approveOnQuestionRes = await fetch(
      `${conn.url}/api/bridge/approvals/${encodeURIComponent(qIntRecip.interactionId)}/approve`,
      {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(approveOnQuestionRes.status).toBe(400);
    expect(((await approveOnQuestionRes.json()) as { code?: string }).code).toBe(
      "invalid_approval_interaction",
    );
    daemon.interactions.cancel(qIntRecip.interactionId, "cleanup_reciprocal_test");

    // Interaction MUST remain pending, native permission unresolved, and ZERO follow-up turn sent to L!
    await new Promise((r) => setTimeout(r, 40));
    expect(daemon.interactions.get(pendingInt1.interactionId)?.status).toBe("pending");
    expect(settled1).toBe(false);
    expect(mock.sendTurns.filter((s) => s.sessionId === taskL.sessionId).length).toBe(lTurnsBeforeReply);

    // Designated approver F (full grandparent) succeeds via generic Interaction API and settles native permission!
    const fGenericRespond = await fetch(
      `${conn.url}/api/interactions/${encodeURIComponent(pendingInt1.interactionId)}/respond`,
      {
        method: "POST",
        headers: headersF,
        body: JSON.stringify({ outcome: "selected", optionId: "allow_once", value: "allow_once" }),
      },
    );
    expect(fGenericRespond.status).toBe(200);
    const decision1 = await permPromise1;
    expect(decision1).toEqual({ outcome: "selected", optionId: "allow_once" });

    // Trusted human/UI path (master token) still works cleanly!
    const ac2 = new AbortController();
    const permPromise2 = daemon.bridge.routePermissionRequest(
      taskL.taskId,
      {
        sessionId: taskL.sessionId,
        title: "Human UI approval check",
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      },
      ac2.signal,
    );
    const pendingInt2 = daemon.interactions
      .list({ scope: `bridge:${taskL.taskId}`, sourceKind: "acp_permission", statuses: ["pending"] })[0]!;
    const humanRespond = await fetch(
      `${conn.url}/api/interactions/${encodeURIComponent(pendingInt2.interactionId)}/respond`,
      {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({ outcome: "selected", optionId: "allow_once", value: "allow_once" }),
      },
    );
    expect(humanRespond.status).toBe(200);
    expect(await permPromise2).toEqual({ outcome: "selected", optionId: "allow_once" });

    // 2. G2-03: Failed runtime retirement during permission downgrade fails closed & blocks reuse of old elevated runtime!
    const elevated = await daemon.bridge.spawn({
      harnessId: "mock-g2-auth",
      caller: "user",
      name: "elevated-worker",
      cwd,
      permissionPolicy: "full-auto",
      prompt: "init elevated",
    });
    await waitForTaskStatus(daemon, elevated.taskId, ["idle"]);
    const sendCountBefore = mock.sendTurns.filter((s) => s.sessionId === elevated.sessionId).length;

    failTerminate = true;
    await expect(
      daemon.bridge.send(elevated.taskId, {
        caller: "user",
        permissionPolicy: "ask",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Subsequent send MUST stay fail-closed (blocked by runtime taint) and MUST NOT execute on old elevated runtime!
    await expect(
      daemon.bridge.send(elevated.taskId, {
        caller: "user",
        prompt: "attempt execution under stale elevated runtime",
      }),
    ).rejects.toThrow(/failed to terminate runtime|cannot safely retire|cannot rebuild|tainted/i);
    expect(mock.sendTurns.filter((s) => s.sessionId === elevated.sessionId).length).toBe(sendCountBefore);

    // 3. G2-R2-03: `switch_agent` downgrading `full-auto` -> `ask` with immediate prompt on a stateful
    // adapter whose `terminateSession` rejects MUST ALSO fail closed with 409, NEVER commit lower policy,
    // NEVER execute under old elevated runtime, and taint subsequent turns!
    failTerminate = false;
    const swElevated = await daemon.bridge.spawn({
      harnessId: "mock-g2-auth",
      caller: "user",
      name: "switch-elevated-worker",
      cwd,
      permissionPolicy: "full-auto",
      prompt: "init switch elevated",
    });
    await waitForTaskStatus(daemon, swElevated.taskId, ["idle"]);
    const swTurnsBefore = mock.sendTurns.filter((s) => s.sessionId === swElevated.sessionId).length;

    failTerminate = true;
    await expect(
      daemon.bridge.switchAgent(swElevated.taskId, {
        caller: "user",
        harnessId: "mock-g2-auth",
        permissionPolicy: "ask",
        prompt: "must not run under elevated full-auto handle",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(mock.sendTurns.filter((s) => s.sessionId === swElevated.sessionId).length).toBe(swTurnsBefore);
    expect(daemon.bridge.resolveTask(swElevated.taskId)?.permissionPolicy).toBe("full-auto");
    await expect(
      daemon.bridge.send(swElevated.taskId, {
        caller: "user",
        prompt: "must remain blocked by taint after failed switch_agent retirement",
      }),
    ).rejects.toThrow(/failed to terminate runtime|cannot safely retire|tainted/i);
    expect(mock.sendTurns.filter((s) => s.sessionId === swElevated.sessionId).length).toBe(swTurnsBefore);
  });

  it("closes G2-R3-01, G2-R3-02, G2-R3-03, and G2-R3-04: enforces transactional permission ceiling across concurrent switch/spawn, preserves Standalone policy & blocks unverified attached_plexus handles, fences scoped fork ownership, and isolates detached historical rows", async () => {
    const root = makeTempDir("plexus-v017-g2r3-sec-");
    const cwd = join(root, "ws");
    mkdirSync(cwd, { recursive: true });

    let holdTerminateSid: string | undefined;
    let termEntered!: () => void;
    let termEnteredP = new Promise<void>((r) => {
      termEntered = r;
    });
    let releaseTerm!: () => void;
    let termGate = new Promise<void>((r) => {
      releaseTerm = r;
    });
    const resetTermGate = () => {
      termEnteredP = new Promise<void>((r) => {
        termEntered = r;
      });
      termGate = new Promise<void>((r) => {
        releaseTerm = r;
      });
    };

    const recordedSpawnPolicies: Array<{ sessionId: string; policy?: PermissionPolicy }> = [];
    const recordedResumePolicies: Array<{ sessionId: string; policy?: PermissionPolicy }> = [];
    const terminatedSids: string[] = [];
    const liveSessions = new Map<string, SessionRecord>();
    let natSeq = 0;

    const makePolicyAdapter = (harnessId: string): HarnessAdapter => ({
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
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === harnessId || t.providerId === harnessId,
        spawnSession: async (input) => {
          recordedSpawnPolicies.push({
            sessionId: input.sessionId,
            policy: input.permissionPolicy,
          });
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `nat_r3_${++natSeq}`,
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
          recordedResumePolicies.push({
            sessionId: input.sessionId,
            policy: input.permissionPolicy,
          });
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? {
              harnessId,
              providerId: harnessId,
              modelId: "default",
            },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveSessions.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input) => ({ status: "completed", text: `ok:${input.prompt}` }),
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          terminatedSids.push(sid);
          if (holdTerminateSid === sid) {
            holdTerminateSid = undefined;
            termEntered();
            await termGate;
          }
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      inheritHostPermissions: false,
    });
    cleanups.push(() => daemon.stop());
    daemon.harnesses.upsert(
      HarnessProfileSchema.parse({
        id: "mock-r3-sec",
        displayName: "mock-r3-sec",
        permissionPolicy: "full-auto",
      }),
    );
    daemon.harnesses.upsert(
      HarnessProfileSchema.parse({
        id: "mock-r3-ask",
        displayName: "mock-r3-ask",
        permissionPolicy: "ask",
      }),
    );
    daemon.registerAdapter(makePolicyAdapter("mock-r3-sec"), "mock-r3-sec");
    daemon.registerAdapter(makePolicyAdapter("mock-r3-ask"), "mock-r3-ask");
    const conn = await daemon.start();
    const masterHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // ---- Group 1 (G2-R3-01): Concurrent parent downgrade vs child upgrade + inverse child spawn ----
    const parentP = await daemon.bridge.spawn({
      harnessId: "mock-r3-sec",
      caller: "user",
      name: "r3-parent-p",
      cwd,
      permissionPolicy: "full-auto",
      prompt: "init P",
    });
    await waitForTaskStatus(daemon, parentP.taskId, ["idle"]);
    const childC = await daemon.bridge.spawn({
      harnessId: "mock-r3-sec",
      caller: `task:${parentP.taskId}`,
      name: "r3-child-c",
      cwd,
      permissionPolicy: "ask",
      prompt: "init C",
      report: false,
    });
    await waitForTaskStatus(daemon, childC.taskId, ["idle"]);
    await waitForTaskStatus(daemon, parentP.taskId, ["idle"]);

    // Hold C's runtime retirement while upgrading C -> full-auto, then downgrade P -> ask!
    resetTermGate();
    cleanups.push(() => releaseTerm());
    holdTerminateSid = childC.sessionId;
    const upgradeCP = daemon.bridge.switchAgent(childC.taskId, {
      caller: "user",
      harnessId: "mock-r3-sec",
      permissionPolicy: "full-auto",
    });
    await termEnteredP;
    await daemon.bridge.send(parentP.taskId, { caller: "user", permissionPolicy: "ask" });
    releaseTerm();
    await expect(upgradeCP).rejects.toMatchObject({ status: 403 });
    expect(daemon.bridge.resolveTask(parentP.taskId)?.permissionPolicy).toBe("ask");
    expect(daemon.bridge.resolveTask(childC.taskId)?.permissionPolicy).toBe("ask");

    // Inverse race: restore P -> full-auto, hold P downgrade (full-auto -> ask) in switchAgent
    // retirement while spawning a full-auto child C2 -> P downgrade MUST reject 409!
    await daemon.bridge.send(parentP.taskId, { caller: "user", permissionPolicy: "full-auto", prompt: "warm P" });
    await waitForTaskStatus(daemon, parentP.taskId, ["idle"]);
    resetTermGate();
    cleanups.push(() => releaseTerm());
    holdTerminateSid = parentP.sessionId;
    const downgradePP = daemon.bridge.switchAgent(parentP.taskId, {
      caller: "user",
      harnessId: "mock-r3-sec",
      permissionPolicy: "ask",
    });
    await termEnteredP;
    const childC2 = await daemon.bridge.spawn({
      harnessId: "mock-r3-sec",
      caller: `task:${parentP.taskId}`,
      name: "r3-child-c2",
      cwd,
      permissionPolicy: "full-auto",
      prompt: "init C2",
      report: false,
    });
    await waitForTaskStatus(daemon, childC2.taskId, ["idle"]);
    releaseTerm();
    await expect(downgradePP).rejects.toMatchObject({ status: 409 });
    expect(daemon.bridge.resolveTask(parentP.taskId)?.permissionPolicy).toBe("full-auto");
    expect(daemon.bridge.resolveTask(childC2.taskId)?.permissionPolicy).toBe("full-auto");

    // ---- Group 2 (G2-R3-02 & G2-R3-04): Standalone effective policy preservation, unverified handle retirement & detached isolation ----
    // 2a. Standalone session created & run under inherited `full-auto` preserves `full-auto` on attach
    daemon.bridges.register({
      bridgeId: "br-kettu-r3-pol",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:49911/wakeup",
      callbackToken: "tok-r3-pol-secret-0123456789",
      sessions: [
        {
          hostKind: "kettu",
          sessionId: "lead-full-auto",
          cwd,
          permissionPolicy: "full-auto",
          updatedAt: Date.now(),
        },
      ],
    });
    const createFullRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r3-sec", cwd, role: "standalone-full" }),
    });
    expect(createFullRes.status).toBe(201);
    const fullSid = ((await createFullRes.json()) as { session: SessionRecord }).session.sessionId;
    const fullTurnRes = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(fullSid)}/turn`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ prompt: "warm standalone full" }),
    });
    expect(fullTurnRes.status).toBe(200);
    expect(recordedSpawnPolicies.find((x) => x.sessionId === fullSid)?.policy).toBe("full-auto");
    const attFull = await daemon.bridge.attach({ sessionId: fullSid, caller: "kettu:leadA" });
    expect(attFull.task.permissionPolicy).toBe("full-auto");
    expect(attFull.task.tier).toBe("full");

    // Unverified live runtime handle (no recorded policy on current instance) MUST be retired before Bridge reuse!
    const unverifiedSid = "sess_unverified_standalone";
    const wrappedAdp = daemon.getAdapter("mock-r3-sec")!;
    await wrappedAdp.runtime.spawnSession({
      sessionId: unverifiedSid,
      cwd,
      modelTarget: { harnessId: "mock-r3-sec", providerId: "mock-r3-sec", modelId: "default" },
      permissionPolicy: "full-auto",
    });
    daemon.sessions.upsert(
      {
        sessionId: unverifiedSid,
        nativeSessionId: liveSessions.get(unverifiedSid)!.nativeSessionId,
        harnessId: "mock-r3-sec",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-r3-sec", providerId: "mock-r3-sec", modelId: "default" },
        cwd,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${unverifiedSid}`, metadata: { effectivePermissionPolicy: "ask" } },
    );
    const attUnv = await daemon.bridge.attach({ sessionId: unverifiedSid, caller: "user" });
    expect(attUnv.task.permissionPolicy).toBe("ask");
    const termsBeforeUnv = terminatedSids.filter((s) => s === unverifiedSid).length;
    await daemon.bridge.send(attUnv.task.taskId, { caller: "user", prompt: "must retire unverified" });
    await waitForTaskStatus(daemon, attUnv.task.taskId, ["idle"]);
    expect(terminatedSids.filter((s) => s === unverifiedSid).length).toBeGreaterThan(termsBeforeUnv);
    expect(recordedResumePolicies.filter((x) => x.sessionId === unverifiedSid).at(-1)?.policy).toBe("ask");

    // 2b. Standalone `ask` session -> attach -> cold resume strictly uses `ask` (never widens to `auto-edit`)
    const createAskRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r3-ask", cwd, role: "standalone-ask" }),
    });
    const askSid = ((await createAskRes.json()) as { session: SessionRecord }).session.sessionId;
    await fetch(`${conn.url}/api/sessions/${encodeURIComponent(askSid)}/turn`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ prompt: "warm standalone ask" }),
    });
    expect(recordedSpawnPolicies.find((x) => x.sessionId === askSid)?.policy).toBe("ask");
    const attAsk = await daemon.bridge.attach({ sessionId: askSid, caller: "kettu:leadA" });
    expect(attAsk.task.permissionPolicy).toBe("ask");
    // Simulate cold restart (no live runtime in adapter) -> resumeSession MUST receive `"ask"`!
    liveSessions.delete(askSid);
    daemon.unpinSessionAdapter(askSid);
    await daemon.bridge.send(attAsk.task.taskId, { caller: "kettu:leadA", prompt: "cold resume ask" });
    await waitForTaskStatus(daemon, attAsk.task.taskId, ["idle"]);
    expect(recordedResumePolicies.filter((x) => x.sessionId === askSid).at(-1)?.policy).toBe("ask");

    // 2c. G2-R3-04: Detach `attFull` (leadA) back to Standalone -> scoped interaction & escalation
    // MUST NOT resolve historical detached task or route back to leadA; reattach to leadB routes ONLY to leadB!
    await daemon.bridge.detach(attFull.task.taskId, { caller: "kettu:leadA" });
    expect(daemon.bridge.getTaskRowBySessionId(fullSid)).toBeUndefined();
    const scopedDetTok = daemon.issueSessionToken({ sessionId: fullSid, scope: `session:${fullSid}` });
    const scopedDetHeaders = {
      Authorization: `Bearer ${scopedDetTok}`,
      "Content-Type": "application/json",
    };
    const intAfterDetRes = await fetch(`${conn.url}/api/interactions`, {
      method: "POST",
      headers: scopedDetHeaders,
      body: JSON.stringify({ sourceKind: "user_input", title: "Post-detach Q", prompt: "Hello?" }),
    });
    expect(intAfterDetRes.status).toBe(201);
    const intAfterDet = ((await intAfterDetRes.json()) as {
      interaction: { scope: string; ownerHost?: string; parentSessionId?: string };
    }).interaction;
    expect(intAfterDet.scope).toBe(`session:${fullSid}`);
    expect(intAfterDet.ownerHost).toBeUndefined();
    expect(intAfterDet.parentSessionId).toBeUndefined();

    const escAfterDetRes = await fetch(`${conn.url}/api/escalations`, {
      method: "POST",
      headers: scopedDetHeaders,
      body: JSON.stringify({ actorId: fullSid, question: "Post-detach escalation?" }),
    });
    expect(escAfterDetRes.status).toBe(201);
    const escAfterDetBody = (await escAfterDetRes.json()) as { qid: string };
    const escAfterDet = daemon.interactions.get(escAfterDetBody.qid)!;
    expect(escAfterDet).toBeDefined();
    expect(escAfterDet.scope).toBe(`session:${fullSid}`);
    expect(escAfterDet.ownerHost).toBeUndefined();
    expect(escAfterDet.parentSessionId).toBeUndefined();

    // Reattach `fullSid` to leadB -> authoritative lookup resolves ONLY leadB (never detached leadA)!
    const attLeadB = await daemon.bridge.attach({ sessionId: fullSid, caller: "kettu:leadB" });
    const intAfterReattRes = await fetch(`${conn.url}/api/interactions`, {
      method: "POST",
      headers: scopedDetHeaders,
      body: JSON.stringify({ sourceKind: "user_input", title: "LeadB Q", prompt: "For B?" }),
    });
    expect(intAfterReattRes.status).toBe(201);
    const intAfterReatt = ((await intAfterReattRes.json()) as {
      interaction: { scope: string; ownerHost?: string; parentSessionId?: string };
    }).interaction;
    expect(intAfterReatt.scope).toBe(`bridge:${attLeadB.task.taskId}`);
    expect(intAfterReatt.ownerHost).toBe("kettu");
    expect(intAfterReatt.parentSessionId).toBe("leadB");

    // ---- Group 3 (G2-R3-03): Scoped fork rejects foreign owner overrides & dispatcher blocks nested external wakeups ----
    const tokParentP = daemon.issueSessionToken({
      sessionId: parentP.sessionId,
      scope: `bridge:${parentP.taskId}`,
    });
    const headersParentP = {
      Authorization: `Bearer ${tokParentP}`,
      "Content-Type": "application/json",
      "X-Plexus-Caller": `task:${parentP.taskId}`,
    };
    const outboxBeforeFork = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_session_id = 'foreign-victim'`)
        .get() as { c: number }
    ).c;
    const badForkRes = await fetch(
      `${conn.url}/api/bridge/tasks/${encodeURIComponent(childC2.taskId)}/fork`,
      {
        method: "POST",
        headers: headersParentP,
        body: JSON.stringify({
          prompt: "spoofed foreign wake",
          ownerHost: "kettu",
          ownerSessionId: "foreign-victim",
        }),
      },
    );
    expect(badForkRes.status).toBe(403);

    // Legitimate scoped fork by childC2 of itself -> derives parentTaskId=childC2, depth=childC2.depth+1, ZERO external owner!
    const tokC2 = daemon.issueSessionToken({
      sessionId: childC2.sessionId,
      scope: `bridge:${childC2.taskId}`,
    });
    const headersC2 = {
      Authorization: `Bearer ${tokC2}`,
      "Content-Type": "application/json",
      "X-Plexus-Caller": `task:${childC2.taskId}`,
    };
    const okForkRes = await fetch(
      `${conn.url}/api/bridge/tasks/${encodeURIComponent(childC2.taskId)}/fork`,
      {
        method: "POST",
        headers: headersC2,
        body: JSON.stringify({ prompt: "legit nested fork" }),
      },
    );
    expect(okForkRes.status).toBe(201);
    const forkedTask = ((await okForkRes.json()) as { task: { taskId: string; parentTaskId?: string; depth: number; caller: string; ownerHost?: string; ownerSessionId?: string } }).task;
    expect(forkedTask.parentTaskId).toBe(childC2.taskId);
    expect(forkedTask.depth).toBe(childC2.depth + 1);
    expect(forkedTask.caller).toBe(`task:${childC2.taskId}`);
    expect(forkedTask.ownerHost).toBeUndefined();
    expect(forkedTask.ownerSessionId).toBeUndefined();
    await waitForTaskStatus(daemon, forkedTask.taskId, ["idle"]);

    // Even if a bus envelope for the nested fork carries spoofed ownerHost/ownerSessionId,
    // HostWakeupDispatcher MUST verify SQLite task lineage and enqueue ZERO foreign Outbox rows!
    const nestedEv = daemon.db
      .prepare(`SELECT seq FROM plexus_bridge_events WHERE task_id = ? AND kind = 'turn_ended' ORDER BY seq DESC LIMIT 1`)
      .get(forkedTask.taskId) as { seq: number };
    daemon.bus.publish({
      scope: `bridge:${forkedTask.taskId}`,
      type: "bridge.turn_ended",
      senderId: forkedTask.taskId,
      payload: {
        taskId: forkedTask.taskId,
        bridgeEventSeq: nestedEv.seq,
        ownerHost: "kettu",
        ownerSessionId: "foreign-victim",
        reportOnTurnEnd: true,
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    const outboxAfterFork = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_session_id = 'foreign-victim'`)
        .get() as { c: number }
    ).c;
    expect(outboxAfterFork).toBe(outboxBeforeFork);
  }, 15_000);

  it("closes G2-R4-01 and G2-R4-02 (R4-T01, R4-T02): restored Standalone policy continuity, transient recovery policy, serialized attach vs acquisition, and detached parent descendant fencing", async () => {
    const root = makeTempDir("plexus-v017-g2r4-auth-");
    const cwd = join(root, "workspace");
    mkdirSync(cwd, { recursive: true });

    const recordedSpawns: Array<{ sessionId: string; policy?: PermissionPolicy }> = [];
    const recordedResumes: Array<{ sessionId: string; policy?: PermissionPolicy }> = [];
    const terminatedSids: string[] = [];
    const liveSessions = new Map<string, SessionRecord>();
    let natSeq = 0;

    let holdSpawnSid: string | undefined;
    let spawnEntered!: () => void;
    const spawnEnteredP = new Promise<void>((r) => {
      spawnEntered = r;
    });
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((r) => {
      releaseSpawn = r;
    });
    let transientOnceSid: string | undefined;

    const makeR4Adapter = (harnessId: string): HarnessAdapter => ({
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
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === harnessId || t.providerId === harnessId,
        spawnSession: async (input) => {
          recordedSpawns.push({ sessionId: input.sessionId, policy: input.permissionPolicy });
          if (holdSpawnSid === input.sessionId) {
            holdSpawnSid = undefined;
            spawnEntered();
            await spawnGate;
          }
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `nat_r4_${++natSeq}`,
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
          recordedResumes.push({ sessionId: input.sessionId, policy: input.permissionPolicy });
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? {
              harnessId,
              providerId: harnessId,
              modelId: "default",
            },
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
          if (transientOnceSid === input.sessionId) {
            transientOnceSid = undefined;
            onEvent?.({ kind: "tool_start", data: { toolCallId: "tc_r4", toolName: "read_file" } });
            return {
              status: "failed",
              text: "",
              error: "502 Bad Gateway",
              errorClass: "transient",
            };
          }
          return { status: "completed", text: `ok:${input.prompt}` };
        },
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          terminatedSids.push(sid);
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      inheritHostPermissions: false,
    });
    cleanups.push(() => daemon.stop());
    daemon.harnesses.upsert(
      HarnessProfileSchema.parse({
        id: "mock-r4-ask",
        displayName: "mock-r4-ask",
        permissionPolicy: "ask",
      }),
    );
    daemon.harnesses.upsert(
      HarnessProfileSchema.parse({
        id: "mock-r4-sec",
        displayName: "mock-r4-sec",
        permissionPolicy: "full-auto",
      }),
    );
    daemon.registerAdapter(makeR4Adapter("mock-r4-ask"), "mock-r4-ask");
    daemon.registerAdapter(makeR4Adapter("mock-r4-sec"), "mock-r4-sec");
    const conn = await daemon.start();
    const masterHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // ---- R4-T01a: Standalone ask -> attach -> elevated full-auto Bridge turn -> detach -> normal Standalone /turn ----
    const createAskRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r4-ask", cwd, role: "r4-ask-elevate" }),
    });
    expect(createAskRes.status).toBe(201);
    const askSid = ((await createAskRes.json()) as { session: SessionRecord }).session.sessionId;
    const warmAskRes = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(askSid)}/turn`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ prompt: "warm ask" }),
    });
    expect(warmAskRes.status).toBe(200);
    expect(recordedSpawns.find((x) => x.sessionId === askSid)?.policy).toBe("ask");

    const attAsk = await daemon.bridge.attach({ sessionId: askSid, caller: "user" });
    expect(attAsk.task.permissionPolicy).toBe("ask");
    const termsBeforeElevate = terminatedSids.filter((s) => s === askSid).length;
    await daemon.bridge.send(attAsk.task.taskId, {
      caller: "user",
      prompt: "elevate full-auto",
      permissionPolicy: "full-auto",
    });
    await waitForTaskStatus(daemon, attAsk.task.taskId, ["idle"]);
    expect(terminatedSids.filter((s) => s === askSid).length).toBeGreaterThan(termsBeforeElevate);
    expect(recordedResumes.filter((x) => x.sessionId === askSid).at(-1)?.policy).toBe("full-auto");

    const termsBeforeDetach = terminatedSids.filter((s) => s === askSid).length;
    await daemon.bridge.detach(attAsk.task.taskId, { caller: "user" });
    expect(daemon.sessions.getWithMetadata(askSid)?.metadata.effectivePermissionPolicy).toBe("ask");
    // Detach retired the elevated full-auto live process!
    expect(terminatedSids.filter((s) => s === askSid).length).toBeGreaterThan(termsBeforeDetach);

    // Subsequent Standalone /turn MUST execute strictly under restored `ask` policy!
    const postDetachTurn = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(askSid)}/turn`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ prompt: "after detach normal turn" }),
    });
    expect(postDetachTurn.status).toBe(200);
    expect(recordedResumes.filter((x) => x.sessionId === askSid).at(-1)?.policy).toBe("ask");

    // ---- R4-T01b: Standalone `ask` mid-turn transient recovery under more permissive host policy ----
    const origInherited = daemon.getInheritedHostPermissionPolicy.bind(daemon);
    daemon.getInheritedHostPermissionPolicy = () => "full-auto";
    try {
      const resumesBeforeRec = recordedResumes.filter((x) => x.sessionId === askSid).length;
      transientOnceSid = askSid;
      const recTurnRes = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(askSid)}/turn`, {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({ prompt: "trigger transient recovery" }),
      });
      expect(recTurnRes.status).toBe(200);
      const afterResumes = recordedResumes.filter((x) => x.sessionId === askSid);
      expect(afterResumes.length).toBeGreaterThan(resumesBeforeRec);
      expect(afterResumes.at(-1)?.policy).toBe("ask");
    } finally {
      daemon.getInheritedHostPermissionPolicy = origInherited;
    }

    // ---- R4-T02a: Hold Standalone spawnSession() across concurrent attach() + queued Standalone /turn ----
    const createRaceRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r4-sec", cwd, role: "r4-race-attach" }),
    });
    const raceSid = ((await createRaceRes.json()) as { session: SessionRecord }).session.sessionId;
    holdSpawnSid = raceSid;
    const firstTurnP = fetch(`${conn.url}/api/sessions/${encodeURIComponent(raceSid)}/turn`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ prompt: "initial standalone spawn" }),
    });
    await spawnEnteredP;
    const attachRaceP = daemon.bridge.attach({ sessionId: raceSid, caller: "kettu:lead-r4" });
    // Queue another Standalone /turn strictly after attach() starts waiting on the lane
    await new Promise((r) => setTimeout(r, 25));
    const postAttachTurnP = fetch(`${conn.url}/api/sessions/${encodeURIComponent(raceSid)}/turn`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ prompt: "stale standalone after attach" }),
    });
    await new Promise((r) => setTimeout(r, 25));
    releaseSpawn();
    const firstTurnRes = await firstTurnP;
    expect(firstTurnRes.status).toBe(200);
    const attachedRace = await attachRaceP;
    const postAttachRes = await postAttachTurnP;
    expect(postAttachRes.status).toBe(409);
    const postAttachBody = (await postAttachRes.json()) as { code?: string };
    expect(postAttachBody.code).toBe("session_ownership_changed");

    // Ownership MUST be completely consistent (mode="bridge", matching bridgeTaskId, live task row)!
    const raceMeta = daemon.sessions.getWithMetadata(raceSid)!;
    expect(raceMeta.mode).toBe("bridge");
    expect(raceMeta.metadata.bridgeTaskId).toBe(attachedRace.task.taskId);
    expect(daemon.bridge.getTaskRowBySessionId(raceSid)?.task_id).toBe(attachedRace.task.taskId);

    // Foreign same-cwd scoped caller MUST still get 403 (zero same-cwd fallback)!
    const foreignCreateRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r4-sec", cwd, role: "foreign-same-cwd" }),
    });
    const foreignSid = ((await foreignCreateRes.json()) as { session: SessionRecord }).session.sessionId;
    const foreignTok = daemon.issueSessionToken({ sessionId: foreignSid, scope: `session:${foreignSid}` });
    const foreignMsgRes = await fetch(`${conn.url}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "shared-room",
        kind: "peer_send",
        fromSessionId: foreignSid,
        body: `unauthorized same-cwd probe @${raceSid}`,
      }),
    });
    expect(foreignMsgRes.status).toBe(403);

    // ---- R4-T02b: Detach parent P (kettu:A) with live ask child C -> reattach P to kettu:B -> C fenced & approval never reaches A or dead task:P ----
    const parentOrigRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r4-sec", cwd, role: "r4-parent-detach" }),
    });
    const parentOrigSid = ((await parentOrigRes.json()) as { session: SessionRecord }).session.sessionId;
    const attP = (await daemon.bridge.attach({ sessionId: parentOrigSid, caller: "kettu:leadA" })).task;
    const childC = await daemon.bridge.spawn({
      harnessId: "mock-r4-ask",
      caller: `task:${attP.taskId}`,
      name: "r4-child-c",
      cwd,
      permissionPolicy: "ask",
      prompt: "init child C",
    });
    await waitForTaskStatus(daemon, childC.taskId, ["idle"]);

    const outboxABefore = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'leadA'`)
        .get() as { c: number }
    ).c;

    await daemon.bridge.detach(attP.taskId, { caller: "kettu:leadA" });
    expect(daemon.bridge.resolveTask(childC.taskId)?.status).toBe("cancelled");

    // Reattach P's original session to kettu:B
    await daemon.bridge.attach({ sessionId: parentOrigSid, caller: "kettu:leadB" });

    // Even if child C raises a permission request after parent detach, it MUST fall back to `"user"`,
    // NEVER to former owner `kettu:leadA` or dead `task:P`!
    const acC = new AbortController();
    const permCP = daemon.bridge.routePermissionRequest(
      childC.taskId,
      {
        sessionId: childC.sessionId,
        title: "Post-detach child approval",
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      acC.signal,
    );
    await new Promise((r) => setTimeout(r, 40));
    const raisedC = daemon.interactions.list({ scope: `bridge:${childC.taskId}`, statuses: ["pending"] })[0]!;
    expect(raisedC.responderId).toBe("user");
    expect(raisedC.ownerHost).toBeUndefined();
    expect(raisedC.parentSessionId).toBeUndefined();
    const outboxAAfter = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'leadA'`)
        .get() as { c: number }
    ).c;
    expect(outboxAAfter).toBe(outboxABefore);
    acC.abort();
    await permCP;
  }, 15_000);

  it("closes G2-R5-01 and G2-R5-02 (R5-T01, R5-T02): reauthorizes held /duplicate, /wake, and /switch-model across foreign attach, and never routes post-detach approvals to cancelled intermediate full-auto ancestors", async () => {
    const root = makeTempDir("plexus-v017-g2r5-auth-");
    const cwd = join(root, "workspace");
    mkdirSync(cwd, { recursive: true });

    const cancelCalls: string[] = [];
    const sendTurnCalls: Array<{ sessionId: string; prompt: string }> = [];
    const liveSessions = new Map<string, SessionRecord>();
    let natSeq = 0;

    const makeR5Adapter = (harnessId: string): HarnessAdapter => ({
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
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === harnessId || t.providerId === harnessId,
        spawnSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `nat_r5_${++natSeq}`,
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
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? { harnessId, providerId: harnessId, modelId: "m1" },
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveSessions.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async (input) => {
          sendTurnCalls.push({ sessionId: input.sessionId, prompt: input.prompt });
          return { status: "completed", text: `ok:${input.prompt}` };
        },
        cancelSession: async (sid) => {
          cancelCalls.push(sid);
        },
        terminateSession: async (sid) => {
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
      inheritHostPermissions: false,
    });
    cleanups.push(() => daemon.stop());
    daemon.harnesses.upsert(HarnessProfileSchema.parse({ id: "mock-r5-full", displayName: "mock-r5-full", permissionPolicy: "full-auto" }));
    daemon.harnesses.upsert(HarnessProfileSchema.parse({ id: "mock-r5-ask", displayName: "mock-r5-ask", permissionPolicy: "ask" }));
    daemon.registerAdapter(makeR5Adapter("mock-r5-full"), "mock-r5-full");
    daemon.registerAdapter(makeR5Adapter("mock-r5-ask"), "mock-r5-ask");
    const conn = await daemon.start();
    const masterHeaders = { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" };
    const baseUrl = new URL(conn.url);

    const openDelayedJsonPost = (
      path: string,
      headers: Record<string, string>,
      bodyObj: Record<string, unknown>,
    ): {
      release: () => void;
      response: Promise<{ status: number; body: string }>;
    } => {
      const payload = JSON.stringify(bodyObj);
      const req = http.request({
        hostname: baseUrl.hostname,
        port: Number(baseUrl.port),
        path,
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      });
      req.write(payload.slice(0, 1));
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        req.on("response", (res) => {
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            buf += c;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: buf }));
        });
        req.on("error", reject);
      });
      return {
        release: () => {
          req.end(payload.slice(1));
        },
        response,
      };
    };

    // Helper: create a Standalone session + unrelated same-cwd scoped caller X
    const mkForeignCaller = async () => {
      const r = await fetch(`${conn.url}/api/sessions`, {
        method: "POST",
        headers: masterHeaders,
        body: JSON.stringify({ harnessId: "mock-r5-full", cwd, role: "foreign-x" }),
      });
      const sid = ((await r.json()) as { session: SessionRecord }).session.sessionId;
      return daemon.issueSessionToken({ sessionId: sid, scope: `session:${sid}` });
    };
    const tokX = await mkForeignCaller();
    const xHeaders = { Authorization: `Bearer ${tokX}` };

    // ---- R5-T01a: Held /duplicate across foreign attach rejects 403 & copies ZERO transcripts ----
    const sDupRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r5-full", cwd, role: "dup-target" }),
    });
    const sDup = ((await sDupRes.json()) as { session: SessionRecord }).session.sessionId;
    const dupReq = openDelayedJsonPost(
      `/api/sessions/${encodeURIComponent(sDup)}/duplicate`,
      xHeaders,
      { title: "Leaked Copy", includeTranscript: true },
    );
    await new Promise((r) => setTimeout(r, 30));
    const attDup = (await daemon.bridge.attach({ sessionId: sDup, caller: "kettu:victim-dup" })).task;
    await daemon.bridge.send(attDup.taskId, { caller: "kettu:victim-dup", prompt: "PRIVATE_BRIDGE_SECRET" });
    await waitForTaskStatus(daemon, attDup.taskId, ["idle"]);
    dupReq.release();
    const dupResp = await dupReq.response;
    expect(dupResp.status).toBe(403);
    expect(daemon.sessions.list().some((s) => s.role === "Leaked Copy")).toBe(false);

    // ---- R5-T01b: Held /wake across foreign attach rejects 403 & NEVER invokes direct wakeSessionInLane ----
    const sWakeRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r5-full", cwd, role: "wake-target" }),
    });
    const sWake = ((await sWakeRes.json()) as { session: SessionRecord }).session.sessionId;
    const sendsBeforeWake = sendTurnCalls.filter((t) => t.sessionId === sWake).length;
    const wakeReq = openDelayedJsonPost(
      `/api/sessions/${encodeURIComponent(sWake)}/wake`,
      xHeaders,
      { prompt: "UNAUTHORIZED_WAKE_PROBE" },
    );
    await new Promise((r) => setTimeout(r, 30));
    await daemon.bridge.attach({ sessionId: sWake, caller: "kettu:victim-wake" });
    wakeReq.release();
    const wakeResp = await wakeReq.response;
    expect(wakeResp.status).toBe(403);
    expect(sendTurnCalls.filter((t) => t.sessionId === sWake).length).toBe(sendsBeforeWake);

    // ---- R5-T01c: Held ordinary /switch-model (resolveTargetModel) across attach rejects 409 with zero cancel/mutation ----
    const sSwRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r5-full", cwd, model: "mock-r5-full/m1", role: "sw-target" }),
    });
    const sSw = ((await sSwRes.json()) as { session: SessionRecord }).session.sessionId;
    const origModelId = daemon.sessions.get(sSw)!.modelTarget.modelId;
    const origResolve = daemon.modelSwitch.resolveTargetModel.bind(daemon.modelSwitch);
    let swResolveEntered!: () => void;
    const swResolveEnteredP = new Promise<void>((r) => {
      swResolveEntered = r;
    });
    let releaseSwResolve!: () => void;
    const swResolveGate = new Promise<void>((r) => {
      releaseSwResolve = r;
    });
    daemon.modelSwitch.resolveTargetModel = async (target: string) => {
      swResolveEntered();
      await swResolveGate;
      return origResolve(target);
    };
    const cancelsBeforeSw = cancelCalls.filter((s) => s === sSw).length;
    const swP = daemon.modelSwitch.switchSessionModel({
      sessionId: sSw,
      targetModel: "mock-r5-ask/m2",
    });
    await swResolveEnteredP;
    await daemon.bridge.attach({ sessionId: sSw, caller: "kettu:victim-sw" });
    releaseSwResolve();
    daemon.modelSwitch.resolveTargetModel = origResolve;
    await expect(swP).rejects.toMatchObject({ status: 409, code: "session_ownership_changed" });
    expect(cancelCalls.filter((s) => s === sSw).length).toBe(cancelsBeforeSw);
    expect(daemon.sessions.get(sSw)!.modelTarget.modelId).toBe(origModelId);

    // ---- R5-T02: Root P (full-auto) -> intermediate M (full-auto) -> grandchild C (ask); detach P -> C approval & generic interaction MUST route to "user" (NEVER cancelled M or leadA) ----
    const rootPRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r5-full", cwd, role: "r5-root-p" }),
    });
    const rootPSid = ((await rootPRes.json()) as { session: SessionRecord }).session.sessionId;
    const attP = (await daemon.bridge.attach({ sessionId: rootPSid, caller: "kettu:leadA" })).task;
    const interM = await daemon.bridge.spawn({
      harnessId: "mock-r5-full",
      caller: `task:${attP.taskId}`,
      name: "r5-inter-m",
      cwd,
      permissionPolicy: "full-auto",
      prompt: "init M",
    });
    await waitForTaskStatus(daemon, interM.taskId, ["idle"]);
    const grandC = await daemon.bridge.spawn({
      harnessId: "mock-r5-ask",
      caller: `task:${interM.taskId}`,
      name: "r5-grand-c",
      cwd,
      permissionPolicy: "ask",
      prompt: "init C",
    });
    await waitForTaskStatus(daemon, grandC.taskId, ["idle"]);

    const outboxABefore = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'leadA'`)
        .get() as { c: number }
    ).c;

    await daemon.bridge.detach(attP.taskId, { caller: "kettu:leadA" });
    expect(daemon.bridge.resolveTask(interM.taskId)?.status).toBe("cancelled");
    expect(daemon.bridge.resolveTask(grandC.taskId)?.status).toBe("cancelled");

    const acGC = new AbortController();
    const permGCP = daemon.bridge.routePermissionRequest(
      grandC.taskId,
      {
        sessionId: grandC.sessionId,
        title: "Grandchild post-detach approval",
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      acGC.signal,
    );
    await new Promise((r) => setTimeout(r, 40));
    const raisedGC = daemon.interactions.list({ scope: `bridge:${grandC.taskId}`, statuses: ["pending"] })[0]!;
    expect(raisedGC.responderId).toBe("user");
    expect(raisedGC.responderId).not.toBe(`task:${interM.taskId}`);
    expect(raisedGC.ownerHost).toBeUndefined();
    expect(raisedGC.parentSessionId).toBeUndefined();

    const cTok = daemon.issueSessionToken({ sessionId: grandC.sessionId, scope: `bridge:${grandC.taskId}` });
    const genGCRes = await fetch(`${conn.url}/api/interactions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cTok}`, "Content-Type": "application/json", "X-Plexus-Caller": `task:${grandC.taskId}` },
      body: JSON.stringify({ sourceKind: "user_input", title: "Grandchild Q", prompt: "Anyone?" }),
    });
    expect(genGCRes.status).toBe(201);
    const genGC = ((await genGCRes.json()) as { interaction: { responderId?: string; ownerHost?: string; parentSessionId?: string } }).interaction;
    expect(genGC.responderId).toBe("user");
    expect(genGC.ownerHost).toBeUndefined();
    expect(genGC.parentSessionId).toBeUndefined();

    const outboxAAfter = (
      daemon.db
        .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE owner_host = 'kettu' AND owner_session_id = 'leadA'`)
        .get() as { c: number }
    ).c;
    expect(outboxAAfter).toBe(outboxABefore);
    acGC.abort();
    await permGCP;
  }, 20_000);

  it("closes G2-R6-01 (R6-T01): delayed master raw session upsert across Bridge attach rejects 409 and inconsistent metadata fails closed against same-CWD scoped callers", async () => {
    const root = makeTempDir("plexus-v017-g2r6-auth-");
    const cwd = join(root, "workspace");
    mkdirSync(cwd, { recursive: true });
    const liveSessions = new Map<string, SessionRecord>();
    const adapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-r6",
        displayName: "mock-r6",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["mock-r6"],
      }),
      staticDescriptor: () => ({
        harnessId: "mock-r6",
        displayName: "mock-r6",
        enabled: true,
        ownedModelPrefixes: ["mock-r6"],
        ownsModel: (t) => t.harnessId === "mock-r6" || t.providerId === "mock-r6",
      }),
      runtime: {
        harnessId: "mock-r6",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "mock-r6" || t.providerId === "mock-r6",
        spawnSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            nativeSessionId: `nat_r6_${input.sessionId}`,
            harnessId: "mock-r6",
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
        sendTurn: async (input) => ({ status: "completed", text: `ok:${input.prompt}` }),
        cancelSession: async () => {},
        terminateSession: async (sid) => {
          liveSessions.delete(sid);
        },
        getSessionStatus: async (sid) => liveSessions.get(sid),
      },
    };
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: join(root, ".plexus") }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    daemon.harnesses.upsert(HarnessProfileSchema.parse({ id: "mock-r6", displayName: "mock-r6", permissionPolicy: "full-auto" }));
    daemon.registerAdapter(adapter, "mock-r6");
    const conn = await daemon.start();
    const masterHeaders = { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" };
    const baseUrl = new URL(conn.url);

    const createRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r6", cwd, role: "raw-upsert-target" }),
    });
    const targetSession = ((await createRes.json()) as { session: SessionRecord }).session;
    const foreignRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ harnessId: "mock-r6", cwd, role: "foreign-same-cwd" }),
    });
    const foreignSid = ((await foreignRes.json()) as { session: SessionRecord }).session.sessionId;
    const foreignTok = daemon.issueSessionToken({ sessionId: foreignSid, scope: `session:${foreignSid}` });

    // Hold a raw master POST /api/sessions `{ session: targetSession }` body across Bridge attach!
    const payload = JSON.stringify({ session: targetSession, mode: "session", scopeId: `session:${targetSession.sessionId}` });
    const req = http.request({
      hostname: baseUrl.hostname,
      port: Number(baseUrl.port),
      path: "/api/sessions",
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
    });
    req.write(payload.slice(0, 1));
    const respP = new Promise<{ status: number; body: string }>((resolve, reject) => {
      req.on("response", (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          buf += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: buf }));
      });
      req.on("error", reject);
    });
    await new Promise((r) => setTimeout(r, 25));

    const att = (await daemon.bridge.attach({ sessionId: targetSession.sessionId, caller: "kettu:victim-r6" })).task;
    await daemon.bridge.send(att.taskId, { caller: "kettu:victim-r6", prompt: "TOP_SECRET_R6_BRIDGE_TEXT" });
    await waitForTaskStatus(daemon, att.taskId, ["idle"]);

    req.end(payload.slice(1));
    const upsertResp = await respP;
    expect(upsertResp.status).toBe(409);
    expect(JSON.parse(upsertResp.body)).toMatchObject({ code: "session_ownership_changed" });
    expect(daemon.sessions.getWithMetadata(targetSession.sessionId)?.mode).toBe("bridge");
    expect(daemon.sessions.getWithMetadata(targetSession.sessionId)?.metadata.bridgeTaskId).toBe(att.taskId);

    const read1 = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(targetSession.sessionId)}/transcript`, {
      headers: { Authorization: `Bearer ${foreignTok}` },
    });
    expect(read1.status).toBe(403);

    // Even if `plexus_sessions` metadata were corrupted out-of-band to drop `mode='bridge'` while
    // `plexus_bridge_tasks` retains a non-detached owner, authorization MUST still fail closed (403)!
    daemon.db.run(
      `UPDATE plexus_sessions SET mode = 'session', scope_id = ?, metadata_json = '{}' WHERE session_id = ?`,
      `session:${targetSession.sessionId}`,
      targetSession.sessionId,
    );
    const read2 = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(targetSession.sessionId)}/transcript`, {
      headers: { Authorization: `Bearer ${foreignTok}` },
    });
    expect(read2.status).toBe(403);

    // ---- R7-T01: Inconsistent Bridge ownership also blocks message reads, waits, sends & impersonation ----
    const secretMsg = daemon.broker.send({
      scope: "shared-room",
      kind: "peer_send",
      fromSessionId: targetSession.sessionId,
      toSessionId: targetSession.sessionId,
      body: "SECRET_INCONSISTENT_PEER_MSG",
    });
    const listRes = await fetch(`${conn.url}/api/messages?scope=shared-room`, {
      headers: { Authorization: `Bearer ${foreignTok}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { messages: Array<{ id: string; body: string }> };
    expect(listJson.messages.some((m) => m.id === secretMsg.id || m.body.includes("SECRET_INCONSISTENT_PEER_MSG"))).toBe(false);

    const waitRes = await fetch(`${conn.url}/api/messages/wait`, {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "shared-room", timeoutMs: 80, limit: 10 }),
    });
    expect(waitRes.status).toBe(200);
    const waitJson = (await waitRes.json()) as { timedOut?: boolean; message?: { id: string } };
    // G2-R8-N01: Assert the real WaitRecoverableResult shape (singular `message` + `timedOut`).
    expect(waitJson.timedOut).toBe(true);
    expect(waitJson.message).toBeUndefined();

    // ---- R8-T01: Readable enclosing `bridge:A` / `session:A` scope cannot bypass inconsistent participant ownership ----
    const taskA = await daemon.bridge.spawn({ harnessId: "mock-r6", caller: "kettu:caller-a", name: "r8t01-a", cwd, prompt: "hi" });
    await waitForTaskStatus(daemon, taskA.taskId, ["idle"]);
    const tokA = daemon.issueSessionToken({ sessionId: taskA.sessionId, scope: `bridge:${taskA.taskId}` });
    const scopedBridgeMsg = daemon.broker.send({
      scope: `bridge:${taskA.taskId}`,
      kind: "peer_send",
      fromSessionId: taskA.sessionId,
      toSessionId: targetSession.sessionId,
      body: "LEAK_VIA_READABLE_BRIDGE_SCOPE",
    });
    const scopedSessMsg = daemon.broker.send({
      scope: `session:${taskA.sessionId}`,
      kind: "peer_send",
      fromSessionId: taskA.sessionId,
      mentions: [targetSession.sessionId],
      body: `mention @${targetSession.sessionId}`,
    });
    const listARes = await fetch(`${conn.url}/api/messages?scope=${encodeURIComponent(`bridge:${taskA.taskId}`)}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    });
    expect(listARes.status).toBe(200);
    const listAJson = (await listARes.json()) as { messages: Array<{ id: string }> };
    expect(listAJson.messages.some((m) => m.id === scopedBridgeMsg.id)).toBe(false);
    const listASessRes = await fetch(`${conn.url}/api/messages?scope=${encodeURIComponent(`session:${taskA.sessionId}`)}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    });
    expect(listASessRes.status).toBe(200);
    const listASessJson = (await listASessRes.json()) as { messages: Array<{ id: string }> };
    expect(listASessJson.messages.some((m) => m.id === scopedSessMsg.id)).toBe(false);
    const waitARes = await fetch(`${conn.url}/api/messages/wait`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokA}`, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: `bridge:${taskA.taskId}`, timeoutMs: 80 }),
    });
    const waitAJson = (await waitARes.json()) as { timedOut?: boolean; message?: { id: string } };
    expect(waitAJson.timedOut).toBe(true);
    expect(waitAJson.message).toBeUndefined();
    // Real HTTP /api/bus/events inside `bridge:<taskA>` MUST also suppress persisted message.* with inconsistent participant!
    const busRes = await fetch(`${conn.url}/api/bus/events?scope=${encodeURIComponent(`bridge:${taskA.taskId}`)}`, {
      headers: { Authorization: `Bearer ${tokA}` },
    });
    expect(busRes.status).toBe(200);
    const busJson = (await busRes.json()) as { events: Array<{ type: string; payload?: { messageId?: string } }> };
    expect(busJson.events.some((e) => e.type.startsWith("message.") && e.payload?.messageId === scopedBridgeMsg.id)).toBe(false);

    // ---- R9-T01: Readable `qid` CANNOT bypass unauthorized `bridge:B` scope or inconsistent participant S ----
    const taskP = await daemon.bridge.spawn({ harnessId: "mock-r6", caller: "kettu:caller-p", name: "r9t01-p", cwd, prompt: "initP" });
    await waitForTaskStatus(daemon, taskP.taskId, ["idle"]);
    const branchA = await daemon.bridge.spawn({ harnessId: "mock-r6", caller: `task:${taskP.taskId}`, name: "r9t01-a", cwd, prompt: "initA" });
    const branchB = await daemon.bridge.spawn({ harnessId: "mock-r6", caller: `task:${taskP.taskId}`, name: "r9t01-b", cwd, prompt: "initB" });
    await waitForTaskStatus(daemon, branchA.taskId, ["idle"]);
    await waitForTaskStatus(daemon, branchB.taskId, ["idle"]);
    const tokBranchA = daemon.issueSessionToken({ sessionId: branchA.sessionId, scope: `bridge:${branchA.taskId}` });
    const qBranchA = daemon.bridge.ask({ caller: `task:${branchA.taskId}`, question: "LEGIT_Q_A" });
    const mixedCrossBranchMsg = daemon.broker.send({
      scope: `bridge:${branchB.taskId}`,
      kind: "peer_send",
      fromSessionId: taskP.sessionId,
      toSessionId: branchB.sessionId,
      qid: qBranchA.qid,
      body: "SECRET_B_WITH_READABLE_Q_A",
    });
    const mixedInconsistentMsg = daemon.broker.send({
      scope: `bridge:${branchA.taskId}`,
      kind: "peer_send",
      fromSessionId: branchA.sessionId,
      toSessionId: targetSession.sessionId,
      qid: qBranchA.qid,
      body: "SECRET_INCONSISTENT_WITH_READABLE_Q_A",
    });
    const r9ListB = await fetch(`${conn.url}/api/messages?scope=${encodeURIComponent(`bridge:${branchB.taskId}`)}`, {
      headers: { Authorization: `Bearer ${tokBranchA}` },
    });
    const r9ListBJson = (await r9ListB.json()) as { messages: Array<{ id: string }> };
    expect(r9ListBJson.messages.some((m) => m.id === mixedCrossBranchMsg.id)).toBe(false);
    const r9ListA = await fetch(`${conn.url}/api/messages?scope=${encodeURIComponent(`bridge:${branchA.taskId}`)}`, {
      headers: { Authorization: `Bearer ${tokBranchA}` },
    });
    const r9ListAJson = (await r9ListA.json()) as { messages: Array<{ id: string }> };
    expect(r9ListAJson.messages.some((m) => m.id === mixedInconsistentMsg.id)).toBe(false);
    const r9BusA = await fetch(`${conn.url}/api/bus/events?scope=${encodeURIComponent(`bridge:${branchA.taskId}`)}`, {
      headers: { Authorization: `Bearer ${tokBranchA}` },
    });
    const r9BusAJson = (await r9BusA.json()) as { events: Array<{ type: string; payload?: { messageId?: string } }> };
    expect(r9BusAJson.events.some((e) => e.type.startsWith("message.") && e.payload?.messageId === mixedInconsistentMsg.id)).toBe(false);
    // Legitimate parent reply to branchA's own question in `bridge:branchA` remains visible to branchA!
    daemon.broker.send({
      scope: `bridge:${branchA.taskId}`,
      kind: "reply",
      fromSessionId: `task:${taskP.taskId}`,
      toSessionId: branchA.sessionId,
      qid: qBranchA.qid,
      body: "LEGIT_PARENT_REPLY_A",
    });
    const r9LegitA = await fetch(`${conn.url}/api/messages?scope=${encodeURIComponent(`bridge:${branchA.taskId}`)}`, {
      headers: { Authorization: `Bearer ${tokBranchA}` },
    });
    const r9LegitAJson = (await r9LegitA.json()) as { messages: Array<{ body: string }> };
    expect(r9LegitAJson.messages.some((m) => m.body.includes("LEGIT_PARENT_REPLY_A"))).toBe(true);

    const countBefore = (daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_messages`).get() as { c: number }).c;
    const directSend = await fetch(`${conn.url}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "shared-room",
        kind: "peer_send",
        fromSessionId: foreignSid,
        toSessionId: targetSession.sessionId,
        body: "PROBE_DIRECT",
      }),
    });
    expect(directSend.status).toBe(403);
    const mentionSend = await fetch(`${conn.url}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "shared-room",
        kind: "peer_send",
        fromSessionId: foreignSid,
        body: `ping @${targetSession.sessionId}`,
      }),
    });
    expect(mentionSend.status).toBe(403);
    const scopeSend = await fetch(`${conn.url}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: `session:${targetSession.sessionId}`,
        kind: "peer_send",
        fromSessionId: foreignSid,
        body: "PROBE_SCOPE",
      }),
    });
    expect(scopeSend.status).toBe(403);
    const spoofFrom = await fetch(`${conn.url}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "shared-room",
        kind: "peer_send",
        fromSessionId: targetSession.sessionId,
        body: "PROBE_SPOOF",
      }),
    });
    expect(spoofFrom.status).toBe(403);
    const countAfter = (daemon.db.prepare(`SELECT COUNT(*) AS c FROM plexus_messages`).get() as { c: number }).c;
    expect(countAfter).toBe(countBefore);
  }, 15_000);
});
