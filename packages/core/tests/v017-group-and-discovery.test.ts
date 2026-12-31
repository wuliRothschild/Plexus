import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessAdapter, SessionRecord } from "@plexus/protocol";
import {
  GroupService,
  KanbanService,
  PlexusDaemon,
  resolvePlexusPaths,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function setupGroupDaemon() {
  const homeDir = mkdtempSync(join(tmpdir(), "plexus-v017-grp-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "plexus-v017-grp-repo-"));
  cleanups.push(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  const daemon = new PlexusDaemon({
    paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
    port: 0,
    enableLock: false,
  });
  const kanban = new KanbanService(daemon);
  const groups = new GroupService(daemon, kanban);
  kanban.registerRoutes(daemon);
  groups.registerRoutes(daemon);
  const conn = await daemon.start();
  cleanups.push(async () => {
    await groups.dispose();
    await daemon.stop();
  });
  return { daemon, kanban, groups, conn, repoDir };
}

describe("v0.1.7 Task 2.3: Group immutable mirrorSessionId, lifecycle fencing, 409/422 guards & discovery", () => {
  it("keeps Unicode aliases 甲 and 乙 on distinct collision-free mirrorSessionIds and enforces 409 on standalone DELETE/PATCH/switch-model/raw-POST", async () => {
    const { daemon, groups, conn, repoDir } = await setupGroupDaemon();
    const grp = groups.createGroup({
      name: "中文别名测试群",
      cwd: repoDir,
      members: [
        { harnessId: "codex", nativeSessionId: "native-jia-1", alias: "甲" },
        { harnessId: "codex", nativeSessionId: "native-yi-2", alias: "乙" },
      ],
    });
    const mJia = grp.members.find((m) => m.alias === "甲")!;
    const mYi = grp.members.find((m) => m.alias === "乙")!;
    expect(mJia.memberInstanceId).not.toBe(mYi.memberInstanceId);
    expect(mJia.mirrorSessionId).not.toBe(mYi.mirrorSessionId);
    expect(daemon.sessions.get(mJia.mirrorSessionId)?.nativeSessionId).toBe("native-jia-1");
    expect(daemon.sessions.get(mYi.mirrorSessionId)?.nativeSessionId).toBe("native-yi-2");

    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Standalone DELETE, PATCH, switch-model, and raw POST upsert MUST all reject live Group mirror with 409!
    const delRes = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(mJia.mirrorSessionId)}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(409);
    expect(((await delRes.json()) as { code?: string }).code).toBe("group_member_managed_session");

    const patchRes = await fetch(`${conn.url}/api/sessions/${encodeURIComponent(mJia.mirrorSessionId)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "Hijacked" }),
    });
    expect(patchRes.status).toBe(409);
    expect(((await patchRes.json()) as { code?: string }).code).toBe("group_member_managed_session");

    const switchRes = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(mJia.mirrorSessionId)}/switch-model`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ target: "codex:codex/default" }),
      },
    );
    expect(switchRes.status).toBe(409);
    expect(((await switchRes.json()) as { code?: string }).code).toBe("group_member_managed_session");

    // Defense-in-depth direct ModelSwitchService.switchSessionModel() MUST also reject with 409!
    await expect(
      daemon.modelSwitch.switchSessionModel({
        sessionId: mJia.mirrorSessionId,
        targetModel: "codex:codex/default",
      }),
    ).rejects.toMatchObject({ status: 409, code: "group_member_managed_session" });

    const rawPostRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: {
          ...daemon.sessions.get(mJia.mirrorSessionId)!,
          nativeSessionId: "hijacked-native",
        },
        mode: "session",
      }),
    });
    expect(rawPostRes.status).toBe(409);
    expect(((await rawPostRes.json()) as { code?: string }).code).toBe("group_member_managed_session");

    // Native identity stays 100% intact!
    expect(daemon.sessions.get(mJia.mirrorSessionId)?.nativeSessionId).toBe("native-jia-1");
  });

  it("serializes rename-during-turn deliveries with maxConcurrentSendTurn === 1 and returns 422 with zero spawnSession on adapters lacking resumeSession", async () => {
    const { daemon, groups, conn, repoDir } = await setupGroupDaemon();

    let concurrent = 0;
    let maxConcurrent = 0;
    let sendCount = 0;
    const liveMap = new Map<string, SessionRecord>();
    const serialAdapter: HarnessAdapter = {
      capabilities: {
        harnessId: "dsh",
        displayName: "dsh",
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
      },
      runtime: {
        isAvailable: async () => true,
        spawnSession: async () => {
          throw new Error("spawnSession must never be called for Group mirror");
        },
        resumeSession: async (input) => {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId: "dsh",
            runtimeTier: "L1",
            modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          liveMap.set(input.sessionId, rec);
          return rec;
        },
        sendTurn: async () => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          sendCount += 1;
          await new Promise((r) => setTimeout(r, 80));
          concurrent -= 1;
          return { status: "completed", text: `ok-${sendCount}` };
        },
        cancelSession: async (sid) => {
          liveMap.delete(sid);
        },
        getSessionStatus: async (sid) => liveMap.get(sid),
      },
    };
    daemon.registerAdapter(serialAdapter, "dsh");

    let noResumeSpawnCalls = 0;
    const noResumeAdapter: HarnessAdapter = {
      capabilities: {
        harnessId: "nores",
        displayName: "nores",
        tier: "L1",
        supportsSpawn: true,
        supportsResume: false,
        supportsCancel: true,
        supportsSteer: false,
        supportsStreaming: false,
        supportsModelOverride: false,
        supportsMcp: false,
        supportsNativeDeepLink: false,
        supportsNativeSessionOpen: false,
      },
      runtime: {
        isAvailable: async () => true,
        spawnSession: async () => {
          noResumeSpawnCalls += 1;
          throw new Error("MUST NOT BE CALLED");
        },
        sendTurn: async () => ({ status: "completed", text: "nope" }),
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(noResumeAdapter, "nores");

    const grp = groups.createGroup({
      name: "Serial Group",
      cwd: repoDir,
      members: [
        { harnessId: "dsh", nativeSessionId: "dsh-n1", alias: "alpha" },
        { harnessId: "nores", nativeSessionId: "nores-n1", alias: "beta" },
      ],
    });
    const mAlpha = grp.members.find((m) => m.alias === "alpha")!;
    const mBeta = grp.members.find((m) => m.alias === "beta")!;

    // Trigger turn 1 on @alpha, immediately rename to @alpha2 while turn 1 runs, then trigger turn 2 on @alpha2!
    groups.postMessage(grp.id, { fromKind: "user", body: "@alpha first turn" });
    await new Promise((r) => setTimeout(r, 15));
    groups.renameMember(grp.id, "alpha", { alias: "alpha2" });
    groups.postMessage(grp.id, { fromKind: "user", body: "@alpha2 second turn" });

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && sendCount < 2) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sendCount).toBe(2);
    expect(maxConcurrent).toBe(1);
    expect(daemon.sessions.get(mAlpha.mirrorSessionId)?.nativeSessionId).toBe("dsh-n1");

    // Direct mirror `/turn` against an adapter lacking `resumeSession` MUST return 422 with ZERO spawnSession calls!
    const turn422 = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(mBeta.mirrorSessionId)}/turn`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "direct turn" }),
      },
    );
    expect(turn422.status).toBe(422);
    expect(((await turn422.json()) as { code?: string }).code).toBe("group_native_resume_unsupported");
    expect(noResumeSpawnCalls).toBe(0);
    const betaMeta = daemon.sessions.getWithMetadata(mBeta.mirrorSessionId)!;
    expect(betaMeta.metadata.plexusOwnedNativeSession).toBe(false);
    expect(betaMeta.session.nativeSessionId).toBe("nores-n1");
  });

  it("blocks direct mirror /turn at resumeSession, queued turn B during slow cancelSession, and /wake during removeMember with zero resurrection or sendTurn", async () => {
    const { daemon, groups, conn, repoDir } = await setupGroupDaemon();

    let releaseResume!: () => void;
    const resumeEntered = new Promise<void>((r) => {
      releaseResume = r;
    });
    let resolveResumeBlock!: () => void;
    const resumeGate = new Promise<void>((r) => {
      resolveResumeBlock = r;
    });

    let releaseWakeStatus!: () => void;
    const wakeStatusEntered = new Promise<void>((r) => {
      releaseWakeStatus = r;
    });
    let resolveWakeStatusGate!: () => void;
    const wakeStatusGate = new Promise<void>((r) => {
      resolveWakeStatusGate = r;
    });

    const sendTurns: string[] = [];
    const adapter: HarnessAdapter = {
      capabilities: {
        harnessId: "dsh",
        displayName: "dsh",
        tier: "L1",
        supportsSpawn: true,
        supportsResume: true,
        supportsCancel: true,
        supportsSteer: true,
        supportsStreaming: false,
        supportsModelOverride: false,
        supportsMcp: false,
        supportsNativeDeepLink: false,
        supportsNativeSessionOpen: false,
      },
      runtime: {
        isAvailable: async () => true,
        spawnSession: async () => {
          throw new Error("no spawn");
        },
        resumeSession: async (input) => {
          releaseResume();
          await resumeGate;
          return {
            sessionId: input.sessionId,
            harnessId: "dsh",
            runtimeTier: "L1",
            modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        sendTurn: async (input) => {
          sendTurns.push(input.prompt);
          return { status: "completed", text: "ok" };
        },
        steerTurn: async () => {
          sendTurns.push("STEERED");
          return true;
        },
        cancelSession: async () => {
          await new Promise((r) => setTimeout(r, 250));
        },
        getSessionStatus: async (sid) => {
          if (sid.includes("_wake_")) {
            releaseWakeStatus();
            await wakeStatusGate;
          }
          return undefined;
        },
      },
    };
    daemon.registerAdapter(adapter, "dsh");

    const grp = groups.createGroup({
      name: "Fence Room",
      cwd: repoDir,
      members: [
        { harnessId: "dsh", nativeSessionId: "n-fence-1", alias: "f1" },
        { harnessId: "dsh", nativeSessionId: "n-fence-2", alias: "f2" },
      ],
    });
    const m1 = grp.members.find((m) => m.alias === "f1")!;
    const m2 = grp.members.find((m) => m.alias === "f2")!;

    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Start direct `/turn` -> blocks inside `resumeSession()`
    const directTurnPromise = fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(m1.mirrorSessionId)}/turn`,
      { method: "POST", headers, body: JSON.stringify({ prompt: "turn-A" }) },
    );
    await resumeEntered;

    // Trigger `removeMember()` while `/turn` is inside `resumeSession()` AND fire queued turn B during slow `cancelSession()`!
    const removePromise = groups.removeMember(grp.id, "f1");
    const queuedTurnBPromise = fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(m1.mirrorSessionId)}/turn`,
      { method: "POST", headers, body: JSON.stringify({ prompt: "turn-B" }) },
    );

    resolveResumeBlock();
    const [directRes, turnBRes] = await Promise.all([
      directTurnPromise,
      queuedTurnBPromise,
      removePromise,
    ]);
    expect(directRes.status).toBe(409);
    expect([404, 409]).toContain(turnBRes.status);
    // ZERO mirror resurrection, ZERO transcripts, ZERO sendTurn, ZERO pin!
    expect(daemon.sessions.get(m1.mirrorSessionId)).toBeUndefined();
    expect(daemon.transcripts.list(m1.mirrorSessionId)).toHaveLength(0);
    expect(sendTurns).toHaveLength(0);

    // Also verify `/wake` blocked at `getSessionStatus()` during `removeMember()` aborts with 409 & zero side effects!
    // Use custom getSessionStatus trigger for m2
    let m2StatusEntered!: () => void;
    const m2StatusWait = new Promise<void>((r) => {
      m2StatusEntered = r;
    });
    let m2StatusRelease!: () => void;
    const m2StatusGate = new Promise<void>((r) => {
      m2StatusRelease = r;
    });
    const origGetStatus = adapter.runtime.getSessionStatus.bind(adapter.runtime);
    adapter.runtime.getSessionStatus = async (sid) => {
      if (sid === m2.mirrorSessionId) {
        m2StatusEntered();
        await m2StatusGate;
        return {
          sessionId: sid,
          harnessId: "dsh",
          runtimeTier: "L1",
          modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
          nativeSessionId: "n-fence-2",
          cwd: repoDir,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      }
      return origGetStatus(sid);
    };

    const wakePromise = fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(m2.mirrorSessionId)}/wake`,
      { method: "POST", headers, body: JSON.stringify({ prompt: "wake-blocked" }) },
    );
    await m2StatusWait;
    const removeM2 = groups.removeMember(grp.id, "f2");
    m2StatusRelease();
    const [wakeRes] = await Promise.all([wakePromise, removeM2]);
    expect(wakeRes.status).toBe(409);
    expect(daemon.sessions.get(m2.mirrorSessionId)).toBeUndefined();
    expect(daemon.transcripts.list(m2.mirrorSessionId)).toHaveLength(0);
    expect(sendTurns).toHaveLength(0);
  });

  it("supports character-offset pagination on 200k-char CJK group messages and guards /api/host/bridges/:id/events", async () => {
    const { daemon, groups, conn, repoDir } = await setupGroupDaemon();
    const grp = groups.createGroup({
      name: "Huge Msg Room",
      cwd: repoDir,
      members: [{ harnessId: "kettu", nativeSessionId: "ks-1", alias: "k1" }],
    });
    const huge = "汉".repeat(200_000);
    const posted = groups.postMessage(grp.id, { fromKind: "user", body: huge });

    const headers = { Authorization: `Bearer ${conn.token}` };
    const page1Res = await fetch(
      `${conn.url}/api/groups/${encodeURIComponent(grp.id)}?seq=${posted.message.seq}&bodyOffset=0&bodyLimit=60000`,
      { headers },
    );
    expect(page1Res.status).toBe(200);
    const p1 = (await page1Res.json()) as {
      body: string;
      bodyOffset: number;
      bodyTotalChars: number;
      bodyHasMore: boolean;
      nextBodyOffset: number | null;
    };
    expect(p1.body.length).toBe(60_000);
    expect(p1.bodyTotalChars).toBe(200_000);
    expect(p1.bodyHasMore).toBe(true);
    expect(p1.nextBodyOffset).toBe(60_000);

    // Reconstruct full 200k message losslessly across pages
    let acc = p1.body;
    let offset = p1.nextBodyOffset;
    while (offset !== null) {
      const r = await fetch(
        `${conn.url}/api/groups/${encodeURIComponent(grp.id)}?seq=${posted.message.seq}&bodyOffset=${offset}&bodyLimit=60000`,
        { headers },
      );
      const p = (await r.json()) as typeof p1;
      acc += p.body;
      offset = p.nextBodyOffset;
    }
    expect(acc).toBe(huge);

    // Verify `/api/host/bridges/:id/events` rejects scoped child tokens (403) and stale epoch (409)
    const reg = await daemon.bridges.register({
      bridgeId: "kettu-ev-1",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:41022/plexus/wakeup",
      callbackToken: "tok-secret-bridge-ev-1234",
      sessions: [{ sessionId: "ks-1", hostKind: "kettu", cwd: repoDir, updatedAt: Date.now() }],
    });
    const scopedTok = daemon.issueSessionToken({ sessionId: "child-1" });
    const scopedRes = await fetch(`${conn.url}/api/host/bridges/kettu-ev-1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${scopedTok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        eventId: "ev-1",
        epoch: reg.bridge.epoch,
        hostKind: "kettu",
        hostSessionId: "ks-1",
        type: "session.turnEnded",
      }),
    });
    expect(scopedRes.status).toBe(403);

    const staleEpochRes = await fetch(`${conn.url}/api/host/bridges/kettu-ev-1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        eventId: "ev-2",
        epoch: reg.bridge.epoch + 99,
        hostKind: "kettu",
        hostSessionId: "ks-1",
        type: "session.turnEnded",
      }),
    });
    expect(staleEpochRes.status).toBe(409);

    const okEvRes = await fetch(`${conn.url}/api/host/bridges/kettu-ev-1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        eventId: "ev-3",
        epoch: reg.bridge.epoch,
        hostKind: "kettu",
        hostSessionId: "ks-1",
        type: "session.turnEnded",
        outcome: "end_turn",
        endedAt: Date.now(),
      }),
    });
    expect(okEvRes.status).toBe(200);
  });

  it("handles waitMessages rename+reuse, isAvailable remove+rejoin, async removeMember CAS, and originScope=native + preview confirmation", async () => {
    const { daemon, groups, conn, repoDir } = await setupGroupDaemon();

    const grp = groups.createGroup({
      name: "Race & Discovery Room",
      cwd: repoDir,
      members: [{ harnessId: "dsh", nativeSessionId: "dsh-orig", alias: "alpha" }],
    });
    const orig = grp.members[0]!;

    // 1. waitMessages rename + alias reuse: waiter stays bound to orig memberInstanceId!
    const headBefore = groups.getGroup(grp.id)!.nextSeq - 1;
    const waitP = groups.waitMessages(grp.id, {
      alias: "alpha",
      sinceSeq: headBefore,
      mentionsOnly: true,
      timeoutMs: 3000,
    });
    groups.renameMember(grp.id, "alpha", { alias: "alpha-renamed" });
    groups.addMember(grp.id, { harnessId: "dsh", nativeSessionId: "dsh-new", alias: "alpha" });
    const msgAfter = groups.postMessage(grp.id, { fromKind: "user", body: "@alpha-renamed wake up" });
    const waited = await waitP;
    expect(waited.timedOut).toBe(false);
    expect(waited.cursorSeq).toBe(msgAfter.message.seq);

    const gNow = groups.getGroup(grp.id)!;
    const renamedMember = gNow.members.find((m) => m.memberInstanceId === orig.memberInstanceId)!;
    const reusedMember = gNow.members.find((m) => m.alias === "alpha")!;
    expect(renamedMember.lastReadSeq).toBe(msgAfter.message.seq);
    expect(reusedMember.lastReadSeq).toBeLessThan(msgAfter.message.seq);

    // 2. GET /api/host/sessions?originScope=native excludes standalone plexus sessions
    const now = Date.now();
    daemon.sessions.upsert(
      {
        sessionId: "sess_standalone_check",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "default" },
        cwd: repoDir,
        workspaceMode: "inherit",
        status: "idle",
        role: "Local Standalone",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "session:sess_standalone_check" },
    );
    await daemon.bridges.register({
      bridgeId: "kettu-disc-1",
      hostKind: "kettu",
      callbackUrl: "http://127.0.0.1:41033/plexus/wakeup",
      callbackToken: "tok-kettu-disc-1234567890",
      sessions: [{ sessionId: "kettu-user-1", hostKind: "kettu", title: "Kettu Native", origin: "user", updatedAt: now }],
    });

    const headers = { Authorization: `Bearer ${conn.token}` };
    const allRes = await fetch(`${conn.url}/api/host/sessions?originScope=all&includeNative=0`, { headers });
    const allData = (await allRes.json()) as { sessions: Array<{ hostKind: string; sessionId: string }> };
    expect(allData.sessions.some((s) => s.hostKind === "plexus" && s.sessionId === "sess_standalone_check")).toBe(true);
    expect(allData.sessions.some((s) => s.hostKind === "kettu" && s.sessionId === "kettu-user-1")).toBe(true);

    const nativeRes = await fetch(`${conn.url}/api/host/sessions?originScope=native&includeNative=0`, { headers });
    const nativeData = (await nativeRes.json()) as { sessions: Array<{ hostKind: string; sessionId: string }> };
    expect(nativeData.sessions.some((s) => s.hostKind === "plexus")).toBe(false);
    expect(nativeData.sessions.some((s) => s.hostKind === "kettu" && s.sessionId === "kettu-user-1")).toBe(true);

    // 3. Preview endpoint confirms online bridge reachability
    const prevRes = await fetch(
      `${conn.url}/api/host/sessions/preview?hostKind=kettu&sessionId=kettu-user-1`,
      { headers },
    );
    expect(prevRes.status).toBe(200);
    const prevData = (await prevRes.json()) as { reachability?: string; bridgeOnline?: boolean };
    expect(prevData.reachability).toBe("bridge_confirmed");
    expect(prevData.bridgeOnline).toBe(true);
  });

  it("closes G2-07 and G2-10: rejects foreign-bridge and mid-body stale-epoch events on /api/host/bridges/:id/events, and keeps Group mirror + member pinned to N1 when resumeSession fires early onNativeSessionIdBound(N2)", async () => {
    const { daemon, groups, conn, repoDir } = await setupGroupDaemon();
    const now = Date.now();

    // 1. G2-07: Foreign bridge rejection (403) & mid-body epoch rotation rejection (409)
    // Run a tiny loopback HTTP server so HostBridgeRegistry's live health probe keeps BOTH bridges alive!
    const aliveHealthServer = http.createServer((req, res) => {
      if (req.url?.endsWith("/health")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessions: [] }));
    });
    await new Promise<void>((resolve) => aliveHealthServer.listen(0, "127.0.0.1", () => resolve()));
    const healthPort = (aliveHealthServer.address() as { port: number }).port;
    cleanups.push(
      () => new Promise<void>((resolve) => aliveHealthServer.close(() => resolve())),
    );

    const regOwner = await daemon.bridges.register({
      bridgeId: "kettu-owner-g207",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${healthPort}/owner/wakeup`,
      callbackToken: "tok-owner-g207-secret-1234",
      sessions: [{ sessionId: "ks-owned-1", hostKind: "kettu", cwd: repoDir, updatedAt: now }],
    });
    const regForeign = await daemon.bridges.register({
      bridgeId: "kettu-foreign-g207",
      hostKind: "kettu",
      callbackUrl: `http://127.0.0.1:${healthPort}/foreign/wakeup`,
      callbackToken: "tok-foreign-g207-secret-1234",
      sessions: [{ sessionId: "ks-other-99", hostKind: "kettu", cwd: repoDir, updatedAt: now }],
    });

    const foreignRes = await fetch(`${conn.url}/api/host/bridges/kettu-foreign-g207/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        eventId: "ev-foreign-1",
        epoch: regForeign.bridge.epoch,
        hostKind: "kettu",
        hostSessionId: "ks-owned-1",
        type: "session.turnEnded",
        outcome: "end_turn",
        endedAt: Date.now(),
      }),
    });
    expect(foreignRes.status).toBe(403);
    expect(((await foreignRes.json()) as { code?: string }).code).toBe("foreign_bridge_session");

    // Mid-body epoch replacement: open HTTP request with old epoch, send first chunk, rotate epoch on daemon, then finish body!
    const oldEpoch = regOwner.bridge.epoch;
    const payloadStr = JSON.stringify({
      eventId: "ev-midbody-1",
      epoch: oldEpoch,
      hostKind: "kettu",
      hostSessionId: "ks-owned-1",
      type: "session.turnEnded",
      outcome: "end_turn",
      endedAt: Date.now(),
    });
    const splitAt = Math.floor(payloadStr.length / 2);
    const midBodyResult = await new Promise<{ status: number; body: Record<string, unknown> }>(
      (resolve, reject) => {
        const u = new URL(`${conn.url}/api/host/bridges/kettu-owner-g207/events`);
        const req = http.request(
          {
            hostname: u.hostname,
            port: Number(u.port),
            path: u.pathname,
            method: "POST",
            headers: {
              Authorization: `Bearer ${conn.token}`,
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payloadStr, "utf8"),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(Buffer.from(c)));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
              });
            });
          },
        );
        req.on("error", reject);
        req.write(payloadStr.slice(0, splitAt));
        setTimeout(async () => {
          try {
            // Replace bridge registration mid-body -> bumps epoch while request is still streaming!
            await daemon.bridges.register({
              bridgeId: "kettu-owner-g207",
              hostKind: "kettu",
              callbackUrl: `http://127.0.0.1:${healthPort}/owner/wakeup`,
              callbackToken: "tok-owner-g207-secret-1234",
              sessions: [{ sessionId: "ks-owned-1", hostKind: "kettu", cwd: repoDir, updatedAt: Date.now() }],
            });
            req.end(payloadStr.slice(splitAt));
          } catch (e) {
            reject(e);
          }
        }, 40);
      },
    );
    expect(midBodyResult.status).toBe(409);
    expect(midBodyResult.body.code).toBe("stale_bridge_epoch");

    // 2. G2-10: Driver calling onNativeSessionIdBound(mirrorId, "N2_UNEXPECTED") BEFORE resumeSession returns
    // MUST NOT overwrite plexus_sessions.native_session_id or plexus_group_members.native_session_id!
    const hooks = daemon.createRuntimeLifecycleHooks(() => daemon.getAdapter("codex-g210"));
    let sendTurnCount = 0;
    const mismatchAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "codex-g210",
        tier: "L1",
        displayName: "Codex G210",
        supportsStreaming: false,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: false,
        supportsToolEvents: false,
        supportsPermissions: false,
        supportsUserInput: false,
        supportsModelCatalog: false,
        available: true,
      }),
      runtime: {
        harnessId: "codex-g210",
        tier: "L1",
        isAvailable: async () => true,
        spawnSession: async () => {
          throw new Error("spawnSession must never run for Group native mirror");
        },
        resumeSession: async (input) => {
          const instId = `rt_g210_${Date.now()}`;
          hooks.onRuntimeInstanceBound?.(input.sessionId, instId);
          // Driver binds mismatched N2 BEFORE returning (mirrors CodexAppServerDriver behavior!)
          hooks.onNativeSessionIdBound?.(input.sessionId, "N2_UNEXPECTED", instId);
          return {
            sessionId: input.sessionId,
            harnessId: "codex-g210",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: "N2_UNEXPECTED",
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        sendTurn: async () => {
          sendTurnCount += 1;
          return { status: "completed", text: "must-not-run" };
        },
        cancelSession: async () => {},
        terminateSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(mismatchAdapter, "codex-g210");

    const grp = groups.createGroup({
      name: "Immutable Mirror Identity Room",
      cwd: repoDir,
      members: [{ harnessId: "codex-g210", nativeSessionId: "N1_AUTHORITATIVE", alias: "pinned" }],
    });
    const member = grp.members[0]!;
    expect(daemon.sessions.get(member.mirrorSessionId)?.nativeSessionId).toBe("N1_AUTHORITATIVE");

    const turnRes = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(member.mirrorSessionId)}/turn`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "trigger mismatched resume" }),
      },
    );
    expect(turnRes.status).toBe(409);
    expect(((await turnRes.json()) as { code?: string }).code).toBe("group_native_identity_mismatch");
    expect(sendTurnCount).toBe(0);
    // BOTH plexus_sessions and plexus_group_members MUST remain strictly pinned to N1_AUTHORITATIVE!
    expect(daemon.sessions.get(member.mirrorSessionId)?.nativeSessionId).toBe("N1_AUTHORITATIVE");
    const dbMember = daemon.db
      .prepare(`SELECT native_session_id FROM plexus_group_members WHERE group_id = ? AND member_instance_id = ?`)
      .get(grp.id, member.memberInstanceId) as { native_session_id: string };
    expect(dbMember.native_session_id).toBe("N1_AUTHORITATIVE");
  });
});
