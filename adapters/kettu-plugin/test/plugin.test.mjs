import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadPlugin } from "@kettuai/plugin-api/testing";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");

function makeSession(overrides = {}) {
  return {
    id: "kettu-sess-1",
    title: "Main Kettu Session",
    project: "/workspace/demo",
    projectPath: "/workspace/demo",
    projectKey: "proj_demo",
    projectName: "demo",
    agent: "codex",
    state: "ready",
    doing: null,
    parentId: null,
    createdAt: 1000,
    updatedAt: 2000,
    archived: false,
    origin: "user",
    model: "gpt-5",
    effort: "high",
    mode: "full-access",
    ...overrides,
  };
}

test("registers with local Plexus daemon preserving listener secret prefix and syncs all 6 origins", async () => {
  const daemonCalls = [];
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [
      makeSession({ id: "s-user", origin: "user", mode: "full-access" }),
      makeSession({ id: "s-sub", origin: "subagent", parentId: "s-user", mode: "accept-edits" }),
      makeSession({ id: "s-task", origin: "task", mode: "auto" }),
      makeSession({ id: "s-routine", origin: "routine", mode: "ask" }),
      makeSession({ id: "s-bot-main", origin: "bot_main", mode: "full-access" }),
      makeSession({ id: "s-bot-work", origin: "bot_work", mode: "read-only" }),
    ],
    fetch: async (req) => {
      daemonCalls.push(req);
      return { status: 200, body: { ok: true } };
    },
  });

  await plugin.advance(10);

  assert.equal(daemonCalls.length, 1);
  const regReq = daemonCalls[0];
  assert.equal(regReq.method, "POST");
  assert.equal(regReq.url, "http://127.0.0.1:41777/api/host/bridges/register");
  assert.equal(regReq.headers.authorization, "Bearer daemon-secret-tok");
  assert.equal(regReq.body.hostKind, "kettu");
  assert.equal(regReq.body.heartbeatIntervalMs, 300_000);
  assert.equal(regReq.body.leaseTtlMs, 720_000);
  assert.match(regReq.body.callbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/[x]{32}\/plexus\/wakeup$/);
  assert.ok(typeof regReq.body.callbackToken === "string" && regReq.body.callbackToken.length === 64);

  const sessions = regReq.body.sessions;
  assert.equal(sessions.length, 6);
  const byId = Object.fromEntries(sessions.map((s) => [s.sessionId, s]));
  assert.equal(byId["s-user"].permissionPolicy, "full-auto");
  assert.equal(byId["s-sub"].permissionPolicy, "auto-edit");
  assert.equal(byId["s-task"].permissionPolicy, "full-auto");
  assert.equal(byId["s-routine"].permissionPolicy, "ask");
  assert.equal(byId["s-bot-work"].permissionPolicy, "read-only");
  assert.equal(byId["s-user"].cwd, "/workspace/demo");
});

test("enforces Bearer auth on all 3 endpoints and delivers idempotent wakeups via sessions.send({ id, text })", async () => {
  let callbackToken = "";
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [
      makeSession({ id: "kettu-live", title: "Live Lead", mode: "full-access" }),
      makeSession({ id: "kettu-archived", title: "Old Lead", archived: true }),
    ],
    fetch: async (req) => {
      if (req.url.endsWith("/register")) {
        callbackToken = req.body.callbackToken;
      }
      return { status: 200, body: { ok: true } };
    },
  });

  await plugin.advance(10);
  assert.ok(callbackToken.length >= 32);

  // 1. Unauthorized requests must fail with 401 on all 3 endpoints.
  for (const [method, endpoint] of [
    ["GET", "/plexus/health"],
    ["POST", "/plexus/wakeup"],
    ["POST", "/plexus/resolve-sessions"],
  ]) {
    const res = await plugin.request("plexus-wakeup", {
      method,
      path: endpoint,
      headers: { authorization: "Bearer wrong-token" },
      body: {},
    });
    assert.equal(res.status, 401, `${method} ${endpoint} should reject bad token`);
  }

  // 2. Authorized /plexus/health succeeds with JSON string body.
  const healthRes = await plugin.request("plexus-wakeup", {
    method: "GET",
    path: "/plexus/health",
    headers: { authorization: `Bearer ${callbackToken}` },
  });
  assert.equal(healthRes.status, 200);
  const health = JSON.parse(healthRes.body);
  assert.equal(health.ok, true);
  assert.equal(health.hostKind, "kettu");
  assert.equal(health.registered, true);

  // 3. Authorized /plexus/wakeup refuses non-kettu ownerHost with 400.
  const wrongHostRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-wrong-host",
      ownerHost: "antigravity",
      sessionId: "kettu-live",
      message: "hello",
    },
  });
  assert.equal(wrongHostRes.status, 400);

  // 4. Authorized /plexus/wakeup delivers once via sessions.send({ id, text }) and deduplicates replay.
  const wakePayload = {
    wakeId: "wake-1",
    eventSeq: 42,
    eventType: "workflow.hole_reached",
    ownerHost: "kettu",
    sessionId: "kettu-live",
    message: "<workflow-hole>fill me</workflow-hole>",
  };
  const firstRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: wakePayload,
  });
  assert.equal(firstRes.status, 200);
  assert.equal(JSON.parse(firstRes.body).ok, true);
  assert.equal(plugin.sessionActions.length, 1);
  assert.deepEqual(plugin.sessionActions[0], {
    call: "sessions.send",
    options: { id: "kettu-live", text: "<workflow-hole>fill me</workflow-hole>" },
  });

  const replayRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: wakePayload,
  });
  assert.equal(replayRes.status, 200);
  assert.equal(JSON.parse(replayRes.body).deduplicated, true);
  assert.equal(plugin.sessionActions.length, 1, "duplicate wakeId must not resend message");

  // 5. Archived session returns 410 session_not_found.
  const archivedRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-archived",
      ownerHost: "kettu",
      sessionId: "kettu-archived",
      message: "ping",
    },
  });
  assert.equal(archivedRes.status, 410);
  assert.equal(JSON.parse(archivedRes.body).code, "session_not_found");

  // 6. Unknown session returns 410 session_not_found.
  const missingRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-missing",
      ownerHost: "kettu",
      sessionId: "kettu-does-not-exist",
      message: "ping",
    },
  });
  assert.equal(missingRes.status, 410);
  assert.equal(JSON.parse(missingRes.body).code, "session_not_found");

  // 7. /plexus/resolve-sessions resolves exact sessions using positional sessions.get(id).
  const resolveRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/resolve-sessions",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: { sessionIds: ["kettu-live", "non-existent"] },
  });
  assert.equal(resolveRes.status, 200);
  const resolved = JSON.parse(resolveRes.body);
  assert.equal(resolved.sessions.length, 1);
  assert.equal(resolved.sessions[0].sessionId, "kettu-live");
  assert.equal(resolved.sessions[0].permissionPolicy, "full-auto");
});

test("transient sessions.send error returns 503 (never guesses 410) and preserves retryability", async () => {
  let callbackToken = "";
  let failOnce = true;
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [makeSession({ id: "kettu-live" })],
    sessionsSend: async (opts) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("Temporary IPC congestion");
      }
      return { id: opts.id, delivered: "sent" };
    },
    fetch: async (req) => {
      if (req.url.endsWith("/register")) callbackToken = req.body.callbackToken;
      return { status: 200, body: { ok: true } };
    },
  });

  await plugin.advance(10);

  const first = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-transient",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "retry me",
    },
  });
  assert.equal(first.status, 503);

  const second = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-transient",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "retry me",
    },
  });
  assert.equal(second.status, 200);
  assert.equal(JSON.parse(second.body).delivered, "sent");
});

test("heartbeat 404 after daemon restart self-heals by re-registering cleanly", async () => {
  const urls = [];
  let heartbeatCount = 0;
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [makeSession({ id: "kettu-live" })],
    fetch: async (req) => {
      urls.push(req.url);
      if (req.url.includes("/heartbeat")) {
        heartbeatCount += 1;
        if (heartbeatCount === 1) return { status: 404, body: { error: "not registered" } };
      }
      return { status: 200, body: { ok: true } };
    },
  });

  await plugin.advance(10);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith("/register"));

  await plugin.emit("background.wake", { name: "default", due: Date.now(), missed: 0 });
  assert.equal(urls.length, 3);
  assert.ok(urls[1].includes("/heartbeat"));
  assert.ok(urls[2].endsWith("/register"));

  const statusTool = await plugin.tool("status", {});
  assert.equal(statusTool.registered, true);
  assert.equal(statusTool.sessionCount, 1);

  const view = await plugin.hook("view.data", { view: "bridge-status", params: {}, locale: "zh-CN" });
  assert.equal(view.badges[0].tone, "success");
});

test("rejects oversized request bodies (>256 KiB) with 413 and enforces 512-entry FIFO wake ring", async () => {
  let callbackToken = "";
  const prefilledRing = Array.from({ length: 512 }, (_, i) => `old-wake-${i}`);
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    storage: { "plexus.wakeRing.v1": prefilledRing },
    sessions: [makeSession({ id: "kettu-live" })],
    fetch: async (req) => {
      if (req.url.endsWith("/register")) callbackToken = req.body.callbackToken;
      return { status: 200, body: { ok: true } };
    },
  });

  await plugin.advance(10);

  const oversized = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-huge",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "x".repeat(260 * 1024),
    },
  });
  assert.equal(oversized.status, 413);

  const okRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-513",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "fresh wake",
    },
  });
  assert.equal(okRes.status, 200);
  const storedRing = plugin.storage.get("plexus.wakeRing.v1");
  assert.equal(storedRing.length, 512);
  assert.equal(storedRing[0], "old-wake-1");
  assert.equal(storedRing[511], "wake-513");
});

test("closes Codex P0-7: concurrent identical wakeId sends strictly once and concurrent distinct wakeIds preserve both in FIFO ring", async () => {
  let callbackToken = "";
  let releaseSendA;
  let releaseSendB;
  const sendCalls = [];

  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [makeSession({ id: "kettu-live" })],
    sessionsSend: async (opts) => {
      sendCalls.push(opts.text);
      if (opts.text === "msg-A") {
        await new Promise((resolve) => {
          releaseSendA = resolve;
        });
      } else if (opts.text === "msg-B") {
        await new Promise((resolve) => {
          releaseSendB = resolve;
        });
      }
      return { id: opts.id, delivered: "sent" };
    },
    fetch: async (req) => {
      if (req.url.endsWith("/register")) callbackToken = req.body.callbackToken;
      return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
    },
  });

  await plugin.advance(10);

  // 1. Concurrent identical wakeId -> sessions.send MUST execute strictly once
  const pA1 = plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-concurrent-A",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "msg-A",
    },
  });
  const pA2 = plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-concurrent-A",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "msg-A",
    },
  });
  // 2. Concurrent distinct wakeId B overlapping with A -> BOTH A and B must persist in wake ring
  const pB = plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-concurrent-B",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "msg-B",
    },
  });

  const deadline = Date.now() + 2_000;
  while ((!releaseSendA || !releaseSendB) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(releaseSendA && releaseSendB, "both distinct wakes should enter sessions.send concurrently");
  assert.equal(sendCalls.filter((t) => t === "msg-A").length, 1);
  assert.equal(sendCalls.filter((t) => t === "msg-B").length, 1);

  releaseSendA();
  releaseSendB();
  const [resA1, resA2, resB] = await Promise.all([pA1, pA2, pB]);
  assert.equal(resA1.status, 200);
  assert.equal(resA2.status, 200);
  assert.equal(JSON.parse(resA2.body).deduplicated, true);
  assert.equal(resB.status, 200);

  const ring = plugin.storage.get("plexus.wakeRing.v1");
  assert.ok(ring.includes("wake-concurrent-A"), "wake-concurrent-A must not be overwritten");
  assert.ok(ring.includes("wake-concurrent-B"), "wake-concurrent-B must be preserved");

  // Replaying A must deduplicate without re-sending
  const replayA = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-concurrent-A",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "msg-A",
    },
  });
  assert.equal(replayA.status, 200);
  assert.equal(JSON.parse(replayA.body).deduplicated, true);
  assert.equal(sendCalls.filter((t) => t === "msg-A").length, 1);

  // Round-2 P0-7: If sessions.send succeeds and storage.set fails transiently, return 503 and
  // retry persistence ONLY on next call (NEVER re-calling sessions.send!).
  let failStorageOnce = true;
  const origStorageSet = plugin.storage.set.bind(plugin.storage);
  plugin.storage.set = (key, value) => {
    if (key === "plexus.wakeRing.v1" && failStorageOnce) {
      failStorageOnce = false;
      throw new Error("Simulated storage write failure");
    }
    return origStorageSet(key, value);
  };
  const persistFailRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-persist-fail",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "msg-persist-once",
    },
  });
  assert.equal(persistFailRes.status, 503);
  assert.equal(sendCalls.filter((t) => t === "msg-persist-once").length, 1);

  const persistRetryRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-persist-fail",
      ownerHost: "kettu",
      sessionId: "kettu-live",
      message: "msg-persist-once",
    },
  });
  assert.equal(persistRetryRes.status, 200);
  assert.equal(sendCalls.filter((t) => t === "msg-persist-once").length, 1);
  assert.ok(plugin.storage.get("plexus.wakeRing.v1").includes("wake-persist-fail"));
});

test("closes Codex P1-17/P1-18/P1-19: transport errors return 503 (never 410), server epoch sync avoids heartbeat loops, and 220 long-title sessions chunk under 256 KiB", async () => {
  let callbackToken = "";
  const daemonRequests = [];
  let serverEpoch = 0;

  const longCjkTitle = "深度多智能体协作会话标题测试_".repeat(25);
  const manySessions = Array.from({ length: 220 }, (_, i) =>
    makeSession({
      id: `kettu-bulk-${i}`,
      title: `${longCjkTitle}#${i}`,
      projectPath: `/workspace/very/long/project/directory/name/number_${i}/subpath/deep`,
      projectName: `long-project-name-${i}`,
    }),
  );

  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: manySessions,
    sessionsSend: async () => {
      throw new Error("Session transport endpoint not found");
    },
    fetch: async (req) => {
      const rawBytes = Buffer.byteLength(JSON.stringify(req.body ?? {}), "utf8");
      assert.ok(
        rawBytes <= 256 * 1024,
        `Outbound request to ${req.url} exceeded 256 KiB (${rawBytes} bytes)`,
      );
      daemonRequests.push(req);
      if (req.url.endsWith("/register")) {
        callbackToken = req.body.callbackToken;
        serverEpoch = Math.max(serverEpoch + 1, Number(req.body.epoch ?? 1));
        return { status: 200, body: { ok: true, bridge: { epoch: serverEpoch } } };
      }
      if (req.url.includes("/heartbeat") || req.url.includes("/sessions")) {
        if (Number(req.body.epoch ?? 0) < serverEpoch) {
          return { status: 404, body: { error: "stale epoch" } };
        }
        return { status: 200, body: { ok: true, bridge: { epoch: serverEpoch } } };
      }
      return { status: 200, body: { ok: true } };
    },
  });

  await plugin.advance(10);

  // P1-18: Manual re-sync bumps serverEpoch to 2; subsequent heartbeat MUST send epoch=2 without 404 re-register loop
  const syncRes = await plugin.tool("sync_sessions", {});
  assert.equal(syncRes.ok, true);
  assert.equal(serverEpoch, 2);

  const countBeforeHb = daemonRequests.length;
  await plugin.emit("background.wake", { name: "default", due: Date.now(), missed: 0 });
  const hbCalls = daemonRequests.slice(countBeforeHb);
  assert.ok(hbCalls.length >= 1);
  assert.ok(hbCalls[0].url.includes("/heartbeat"));
  assert.equal(hbCalls[0].body.epoch, 2);
  assert.equal(
    hbCalls.some((r) => r.url.endsWith("/register")),
    false,
    "heartbeat must not fall back to re-register when server epoch was synced",
  );

  // P1-19: Verify all 220 sessions (200 returned by sessions.list limit) fit cleanly under 256 KiB
  const allSyncedIds = new Set();
  for (const r of hbCalls) {
    if (Array.isArray(r.body?.sessions)) {
      for (const s of r.body.sessions) allSyncedIds.add(s.sessionId);
    }
  }
  assert.equal(allSyncedIds.size, 200);

  // P1-17: "Session transport endpoint not found" MUST return 503 (never 410)
  const transportErrRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-transport-err",
      ownerHost: "kettu",
      sessionId: "kettu-bulk-0",
      message: "hello",
    },
  });
  assert.equal(transportErrRes.status, 503);
  assert.equal(JSON.parse(transportErrRes.body).code, "session_send_failed");
});

test("closes Codex Round-2 P1-17 & P1-19: non-missing send errors return 503 and partial overflow chunk failure propagates cleanly", async () => {
  let callbackToken = "";
  const sendErrors = [
    "No session manager ready",
    "Session metadata not found",
    "Session cache missing",
  ];
  let errIdx = 0;
  let failChunkOnce = true;

  const longCjkTitle = "超长多会话分片测试标题内容_".repeat(10);
  const manySessions = Array.from({ length: 200 }, (_, i) =>
    makeSession({
      id: `kettu-chunk-${i}`,
      title: `${longCjkTitle}#${i}`,
      projectPath: `/workspace/very/long/project/directory/path/segment_${i}/nested/repo/dir/a/b/c/${"x".repeat(450)}`,
      projectName: `proj-${i}`,
    }),
  );

  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: manySessions,
    sessionsSend: async () => {
      throw new Error(sendErrors[errIdx++] ?? "Unknown transient error");
    },
    fetch: async (req) => {
      if (req.url.endsWith("/register")) {
        callbackToken = req.body.callbackToken;
        return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
      }
      if (req.url.includes("/sessions")) {
        if (failChunkOnce) {
          failChunkOnce = false;
          return { status: 503, body: { error: "chunk failed" } };
        }
        return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
      }
      return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
    },
  });

  await plugin.advance(10);

  // P1-19: Overflow chunk 503 MUST NOT report registered=true, sessionCount=200, lastError=null!
  const statusAfterPartialFail = await plugin.tool("status", {});
  assert.equal(statusAfterPartialFail.registered, false);
  assert.ok(statusAfterPartialFail.sessionCount < 200);
  assert.match(String(statusAfterPartialFail.lastError ?? ""), /503|chunk/i);

  // Self-healing debounced retry succeeds cleanly and restores registered=true + full 200 sessions
  await plugin.advance(500);
  const statusAfterHeal = await plugin.tool("status", {});
  assert.equal(statusAfterHeal.registered, true);
  assert.equal(statusAfterHeal.sessionCount, 200);
  assert.equal(statusAfterHeal.lastError, null);

  // P1-17: Existing session send errors ("No session manager ready", "Session metadata not found", "Session cache missing") -> ALL 503!
  for (let i = 0; i < sendErrors.length; i += 1) {
    const res = await plugin.request("plexus-wakeup", {
      method: "POST",
      path: "/plexus/wakeup",
      headers: { authorization: `Bearer ${callbackToken}` },
      body: {
        wakeId: `wake-non-missing-${i}`,
        ownerHost: "kettu",
        sessionId: "kettu-chunk-0",
        message: "ping",
      },
    });
    assert.equal(res.status, 503, `Expected 503 for "${sendErrors[i]}", got ${res.status}`);
  }
});

test("closes Codex Round-3 P0-1/P0-7/P1-17/P1-20: never evicts unpersisted wakeIds across 1025 failures, propagates 503 on /resolve-sessions errors, preserves permissionPolicy, and returns 410 for unknown-cache-001", async () => {
  let callbackToken = "";
  let failStorage = true;
  let transientLookupError = false;
  /** @type {Map<string, number>} */
  const sendsByWakeText = new Map();

  const roSession = makeSession({
    id: "kettu-ro-sess",
    title: "ReadOnly Lead",
    mode: "read-only",
    projectPath: "/repo/Case",
  });
  Object.defineProperty(roSession, "id", {
    enumerable: true,
    get() {
      if (transientLookupError) {
        throw new Error("Temporary IPC congestion");
      }
      return "kettu-ro-sess";
    },
  });

  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [roSession],
    sessionsSend: async ({ text }) => {
      sendsByWakeText.set(text, (sendsByWakeText.get(text) ?? 0) + 1);
      return { delivered: "sent" };
    },
    fetch: async (req) => {
      if (req.url.endsWith("/register")) {
        callbackToken = req.body.callbackToken;
      }
      return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
    },
  });

  const origStorageSet = plugin.storage.set.bind(plugin.storage);
  plugin.storage.set = (key, value) => {
    if (key === "plexus.wakeRing.v1" && failStorage) {
      throw new Error("Transient storage.set outage");
    }
    return origStorageSet(key, value);
  };

  await plugin.advance(10);

  // P0-7: Submit 1,025 distinct wakeIds while storage.set continuously fails -> ALL return 503,
  // and retrying wake-0 after storage recovers returns 200 WITHOUT calling sessions.send() a second time!
  for (let i = 0; i < 1025; i += 1) {
    const res = await plugin.request("plexus-wakeup", {
      method: "POST",
      path: "/plexus/wakeup",
      headers: { authorization: `Bearer ${callbackToken}` },
      body: {
        wakeId: `wake-persist-outage-${i}`,
        ownerHost: "kettu",
        sessionId: "kettu-ro-sess",
        message: `msg-${i}`,
      },
    });
    assert.equal(res.status, 503);
  }
  assert.equal(sendsByWakeText.get("msg-0"), 1);

  failStorage = false;
  const retryFirst = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-persist-outage-0",
      ownerHost: "kettu",
      sessionId: "kettu-ro-sess",
      message: "msg-0",
    },
  });
  assert.equal(retryFirst.status, 200);
  assert.equal(sendsByWakeText.get("msg-0"), 1);

  // P1-17: Session ID containing infrastructure word ("unknown-cache-001") MUST return 410 when missing
  const missingCacheIdRes = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-missing-cache-id",
      ownerHost: "kettu",
      sessionId: "unknown-cache-001",
      message: "hello",
    },
  });
  assert.equal(missingCacheIdRes.status, 410);
  assert.equal(JSON.parse(missingCacheIdRes.body).code, "session_not_found");

  // P0-1/P1-20: /resolve-sessions returns permissionPolicy cleanly and propagates 503 on transient SDK error
  const resolveOk = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/resolve-sessions",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: { sessionIds: ["kettu-ro-sess", "unknown-cache-001"] },
  });
  assert.equal(resolveOk.status, 200);
  const resolvedBody = JSON.parse(resolveOk.body);
  assert.equal(resolvedBody.sessions.length, 1);
  assert.equal(resolvedBody.sessions[0].permissionPolicy, "read-only");

  transientLookupError = true;
  const resolveTransient = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/resolve-sessions",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: { sessionIds: ["kettu-ro-sess"] },
  });
  assert.equal(resolveTransient.status, 503);
  assert.equal(JSON.parse(resolveTransient.body).code, "session_lookup_failed");
});

test("bundles Open Agent Plugins content layer (mcp.json + 5 Plexus skills) and enforces Kettu manifest invariants", async () => {
  // Verify Kettu official manifest invariants (tool name <= 24 chars, matching 1.1.0 mcp $schema, declarable events only, 256x256 icon)
  const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"));
  const kettuExt = manifest.extensions?.["sh.kettu"];
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json");
  assert.ok(Array.isArray(kettuExt?.tools) && kettuExt.tools.length === 2);
  for (const tool of kettuExt.tools) {
    assert.match(
      tool.name,
      /^[a-z][a-z0-9_]{0,23}$/,
      `tool.name "${tool.name}" must be <=24 lowercase/digit/underscore chars`,
    );
    assert.equal(tool.inputSchema, undefined, "parameterless tools omit inputSchema per Kettu spec");
  }
  const allowedDeclarableEvents = new Set([
    "session.created",
    "session.started",
    "session.renamed",
    "session.archived",
    "session.unarchived",
    "session.activityChanged",
    "session.toolFinished",
    "session.turnEnded",
    "session.needsUser",
    "session.pullRequestChanged",
    "task.stepStarted",
    "task.stepEnded",
    "autofix.changed",
  ]);
  for (const evt of kettuExt.events ?? []) {
    assert.ok(allowedDeclarableEvents.has(evt), `manifest events[] must not declare implicit event "${evt}"`);
  }
  assert.ok(manifest.description.length <= 60, "top-level en description must fit on one line");
  assert.ok(kettuExt.description.en.length <= 60, "sh.kettu en description must fit on one line");

  const iconPath = path.join(PLUGIN_DIR, "assets", "icon.png");
  assert.equal(existsSync(iconPath), true);
  const iconBuf = readFileSync(iconPath);
  assert.ok(iconBuf.length <= 512 * 1024);
  assert.equal(iconBuf.readUInt32BE(16), 256);
  assert.equal(iconBuf.readUInt32BE(20), 256);

  // Verify Open Agent Plugins content layer: mcp.json ($schema matching plugin.json) + all 5 canonical skills
  const mcpPath = path.join(PLUGIN_DIR, "mcp.json");
  assert.equal(existsSync(mcpPath), true);
  const mcpJson = JSON.parse(readFileSync(mcpPath, "utf8"));
  assert.equal(mcpJson.$schema, "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json");
  assert.equal(mcpJson.mcpServers?.plexus?.type, "stdio");
  assert.equal(mcpJson.mcpServers?.plexus?.env?.PLEXUS_HOST, "kettu");
  assert.equal(mcpJson.mcpServers?.plexus?.env?.KETTU_MCP_SESSION, "1");
  assert.equal(mcpJson.mcpServers?.plexus?.env?.NODE_USE_ENV_PROXY, "0");
  for (const skill of [
    "plexus-bridge",
    "plexus-dynamic-workflow",
    "plexus-group",
    "plexus-kanban-swarm",
    "plexus-teamwork",
  ]) {
    assert.equal(existsSync(path.join(PLUGIN_DIR, "skills", skill, "SKILL.md")), true);
  }

  let syncCalls = 0;
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [makeSession({ id: "kettu-turn-end" })],
    fetch: async (req) => {
      if (
        req.url.includes("/heartbeat") ||
        req.url.includes("/sessions") ||
        req.url.endsWith("/register")
      ) {
        syncCalls += 1;
      }
      return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
    },
  });
  await plugin.advance(10);
  const before = syncCalls;
  await plugin.emit("session.turnEnded", { id: "kettu-turn-end" });
  await plugin.advance(500);
  assert.ok(syncCalls > before, "session.turnEnded must schedule a session catalog sync");
});

test("closes P2-02 & G2-R2-N01: per-project × 6-origin sweep independently recovers sessions excluded by the global 200-item limit", async () => {
  const syncedSessionIds = new Set();
  const alphaUsers = Array.from({ length: 205 }, (_, i) =>
    makeSession({
      id: `alpha-user-${i}`,
      projectKey: "proj-alpha",
      origin: "user",
      updatedAt: 10_000 + i,
    }),
  );
  const alphaBots = Array.from({ length: 205 }, (_, i) =>
    makeSession({
      id: `alpha-bot-${i}`,
      projectKey: "proj-alpha",
      origin: "bot_main",
      updatedAt: 10_000 + i,
    }),
  );
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    workspace: {
      projects: [
        {
          projectKey: "proj-alpha",
          projectName: "Alpha",
          projectPath: "C:\\Work\\Alpha",
          archived: false,
          pinned: false,
          missing: false,
          lastActivityAt: 10_000,
        },
        {
          projectKey: "proj-beta",
          projectName: "Beta",
          projectPath: "C:\\Work\\Beta",
          archived: false,
          pinned: false,
          missing: false,
          lastActivityAt: 500,
        },
      ],
    },
    // Place proj-beta's `user` and `bot_main` sessions strictly AFTER 205 proj-alpha sessions of
    // the SAME origin so global per-origin `limit: 200` queries CANNOT return them; ONLY the
    // per-project × 6-origin sweep can recover both!
    sessions: [
      ...alphaUsers,
      makeSession({ id: "beta-user-beyond-200", projectKey: "proj-beta", origin: "user", updatedAt: 500 }),
      ...alphaBots,
      makeSession({ id: "beta-bot-beyond-200", projectKey: "proj-beta", origin: "bot_main", updatedAt: 500 }),
    ],
    fetch: async (req) => {
      if (req.url.endsWith("/register") || req.url.endsWith("/sessions")) {
        for (const s of req.body.sessions ?? []) {
          if (s?.sessionId) syncedSessionIds.add(s.sessionId);
        }
      }
      return { status: 200, body: { ok: true, bridge: { epoch: 1 } } };
    },
  });
  await plugin.advance(10);
  assert.ok(
    syncedSessionIds.has("beta-user-beyond-200"),
    "proj-beta user session past global index 200 must be recovered by per-project sweep",
  );
  assert.ok(
    syncedSessionIds.has("beta-bot-beyond-200"),
    "proj-beta bot_main session past global index 200 must be recovered by per-project × origin sweep",
  );
});

test("v0.1.7 Task 2.4: declares transport caps, enforces 413, preserves delivered mode on replay, pushes lifecycle/turnEnded events, lease-only heartbeat, and resolves queue + SessionBackground runtimeState", async () => {
  let callbackToken = "";
  const requests = [];
  const plugin = loadPlugin(PLUGIN_DIR, {
    settings: { daemonUrl: "http://127.0.0.1:41777", notifyOnFailure: false },
    secrets: { daemonToken: "daemon-secret-tok" },
    sessions: [
      makeSession({
        id: "s-idle-sched",
        state: "ready",
        doing: null,
        turnStartedAt: null,
        waiting: 0,
        background: {
          commands: 0,
          subagents: 0,
          monitors: 0,
          workflows: 0,
          scheduled: 2,
          other: false,
          reportsBack: false,
        },
        lastTurn: { outcome: "end_turn", endedAt: 1700001111, durationMs: 4200, changedFiles: 1 },
      }),
      makeSession({
        id: "s-busy-reportback",
        state: "ready",
        doing: null,
        turnStartedAt: null,
        waiting: 0,
        background: {
          commands: 0,
          subagents: 1,
          monitors: 0,
          workflows: 0,
          scheduled: 0,
          other: false,
          reportsBack: true,
        },
      }),
      makeSession({
        id: "s-auth-unknown",
        state: "auth_required",
        doing: null,
        turnStartedAt: null,
        waiting: 0,
        background: null,
      }),
    ],
    sessionQueues: {
      "s-idle-sched": [
        { id: "q1", at: 1700002222, from: "plugin", own: true, text: "queued msg" },
      ],
    },
    sessionsSend: async ({ id }) => ({ id, delivered: "queued" }),
    fetch: async (req) => {
      requests.push(req);
      if (req.url.endsWith("/register")) {
        callbackToken = req.body.callbackToken;
        return { status: 200, body: { ok: true, catalogVersion: 3, bridge: { epoch: 1, catalogVersion: 3 } } };
      }
      return { status: 200, body: { ok: true, catalogVersion: 4, bridge: { epoch: 1, catalogVersion: 4 } } };
    },
  });

  await plugin.advance(10);

  // 1. Capabilities declare exact physical limits
  const regReq = requests.find((r) => r.url.endsWith("/register"));
  assert.equal(regReq.body.capabilities.maxMessageChars, 100_000);
  assert.equal(regReq.body.capabilities.maxBodyBytes, 262_144);

  // 2. Deterministic 413 on >100,000 char message
  const tooLong = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-100001",
      ownerHost: "kettu",
      sessionId: "s-idle-sched",
      message: "a".repeat(100_001),
    },
  });
  assert.equal(tooLong.status, 413);
  assert.equal(JSON.parse(tooLong.body).code, "payload_too_large");

  // 3. wakeId replay retains original `delivered: "queued"` mode
  const w1 = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-queued-mode",
      ownerHost: "kettu",
      sessionId: "s-idle-sched",
      message: "hello queued",
    },
  });
  assert.equal(w1.status, 200);
  assert.equal(JSON.parse(w1.body).delivered, "queued");
  const w1Replay = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-queued-mode",
      ownerHost: "kettu",
      sessionId: "s-idle-sched",
      message: "hello queued",
    },
  });
  assert.equal(w1Replay.status, 200);
  assert.equal(JSON.parse(w1Replay.body).deduplicated, true);
  assert.equal(JSON.parse(w1Replay.body).delivered, "queued");

  // 4. 410 includes monotonic sourceSeq
  const miss410 = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/wakeup",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: {
      wakeId: "wake-410-seq",
      ownerHost: "kettu",
      sessionId: "non-existent-sid",
      message: "ping",
    },
  });
  assert.equal(miss410.status, 410);
  assert.ok(typeof JSON.parse(miss410.body).sourceSeq === "number");

  // 5. /plexus/resolve-sessions derives runtimeState per SessionBackground + queue metadata
  const resLive = await plugin.request("plexus-wakeup", {
    method: "POST",
    path: "/plexus/resolve-sessions",
    headers: { authorization: `Bearer ${callbackToken}` },
    body: { sessionIds: ["s-idle-sched", "s-busy-reportback", "s-auth-unknown"] },
  });
  assert.equal(resLive.status, 200);
  const liveById = Object.fromEntries(JSON.parse(resLive.body).sessions.map((s) => [s.sessionId, s]));
  assert.equal(liveById["s-idle-sched"].runtimeState, "idle");
  assert.equal(liveById["s-idle-sched"].lastTurnOutcome, "end_turn");
  assert.equal(liveById["s-idle-sched"].lastTurnEndedAt, 1700001111);
  assert.equal(liveById["s-idle-sched"].queueState, "has_items");
  assert.equal(liveById["s-idle-sched"].ownQueuedCount, 1);
  assert.equal(liveById["s-idle-sched"].ownQueuedOldestAt, 1700002222);
  assert.equal(liveById["s-busy-reportback"].runtimeState, "busy");
  assert.equal(liveById["s-busy-reportback"].queueState, "empty");
  assert.equal(liveById["s-auth-unknown"].runtimeState, "unknown");

  // 6. Lease-only heartbeat + staged `/sessions` sync
  const countBefore = requests.length;
  await plugin.emit("background.wake", { name: "default", due: Date.now(), missed: 0 });
  const afterWake = requests.slice(countBefore);
  const hb = afterWake.find((r) => r.url.includes("/heartbeat"));
  assert.ok(hb, "heartbeat must be sent");
  assert.equal(hb.body.sessions, undefined, "heartbeat must be lease-only (no sessions)");
  const staged = afterWake.find((r) => r.url.includes("/sessions"));
  assert.ok(staged, "staged /sessions batch must follow");
  assert.equal(staged.body.updateKind, "catalog_batch");
  assert.equal(staged.body.final, true);
  assert.ok(typeof staged.body.syncBatchId === "string");
  assert.ok(typeof staged.body.baseCatalogVersion === "number");
  assert.ok(typeof staged.body.sourceSeq === "number");

  // 7. Immediate lifecycle_event push on archived & unarchived + turnEnded push to /events
  const countBeforeEvt = requests.length;
  await plugin.emit("session.archived", { session: makeSession({ id: "s-idle-sched", archived: true }) });
  await plugin.emit("session.unarchived", { session: makeSession({ id: "s-idle-sched", archived: false }) });
  await plugin.emit("session.turnEnded", {
    session: makeSession({
      id: "s-idle-sched",
      lastTurn: { outcome: "end_turn", endedAt: 1700009999, durationMs: 1200, changedFiles: 0 },
    }),
    outcome: "end_turn",
    durationMs: 1200,
  });
  await plugin.advance(10);
  const evtReqs = requests.slice(countBeforeEvt);
  const archPush = evtReqs.find(
    (r) => r.url.includes("/sessions") && r.body.updateKind === "lifecycle_event" && r.body.sessions?.[0]?.archived === true,
  );
  const unarchPush = evtReqs.find(
    (r) => r.url.includes("/sessions") && r.body.updateKind === "lifecycle_event" && r.body.sessions?.[0]?.archived === false,
  );
  const turnEndPush = evtReqs.find((r) => r.url.includes("/events"));
  assert.ok(archPush && typeof archPush.body.sourceSeq === "number");
  assert.ok(unarchPush && unarchPush.body.sourceSeq > archPush.body.sourceSeq);
  assert.ok(turnEndPush);
  assert.equal(turnEndPush.body.type, "session.turnEnded");
  assert.equal(turnEndPush.body.hostSessionId, "s-idle-sched");
  assert.equal(turnEndPush.body.outcome, "end_turn");
  assert.equal(turnEndPush.body.endedAt, 1700009999);
});
