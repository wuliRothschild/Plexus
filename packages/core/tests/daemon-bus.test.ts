import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { DaemonAlreadyRunningError, PlexusDaemon } from "../src/daemon/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

function createTestDaemon(port = 0, subDirName = "daemon-1"): PlexusDaemon {
  const dir = mkdtempSync(join(tmpdir(), "plexus-daemon-test-"));
  tempDirs.push(dir);
  const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: join(dir, subDirName) } });
  const daemon = new PlexusDaemon({ paths, port, enableLock: true });
  daemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PlexusDaemon, EventBus & MessageBroker", () => {
  it("binds strictly to loopback and enforces per-install bearer auth", async () => {
    expect(() => new PlexusDaemon({ host: "0.0.0.0" })).toThrow(/loopback/);

    const daemon = createTestDaemon();
    const info = await daemon.start();
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const unauth = await fetch(`${info.url}/api/health`);
    expect(unauth.status).toBe(401);

    const wrong = await fetch(`${info.url}/api/health`, {
      headers: { Authorization: "Bearer invalid-token" },
    });
    expect(wrong.status).toBe(401);

    const ok = await fetch(`${info.url}/api/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { ok: boolean; port: number };
    expect(body.ok).toBe(true);
    expect(body.port).toBe(info.port);
  });

  it("enforces single-instance lockfile while recovering stale dead-PID locks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-lock-test-"));
    tempDirs.push(dir);
    const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: dir } });

    const first = new PlexusDaemon({ paths, port: 0, enableLock: true });
    daemons.push(first);
    await first.start();

    const second = new PlexusDaemon({ paths, port: 0, enableLock: true });
    await expect(second.start()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
    await second.db.close();

    await first.stop();
    // Write a stale lock claiming an unreachable PID.
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: 999_999_999, host: "127.0.0.1", port: 65000, version: "0.1.0", startedAt: 1 }),
      "utf8",
    );

    const third = new PlexusDaemon({ paths, port: 0, enableLock: true });
    daemons.push(third);
    const started = await third.start();
    expect(started.port).toBeGreaterThan(0);
  });

  it("pushes live events to WebSocket and SSE concurrently and replays cleanly with afterSeq", async () => {
    const daemon = createTestDaemon();
    const { url, wsUrl, token } = await daemon.start();

    const e1 = daemon.bus.publish({ scope: "run:1", type: "step", payload: { n: 1 } });
    const e2 = daemon.bus.publish({ scope: "run:1", type: "step", payload: { n: 2 } });

    const wsReceived: number[] = [];
    const ws = new WebSocket(`${wsUrl}?afterSeq=${e1.sequence}&token=${token}`);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { kind: string; event: { sequence: number } };
      wsReceived.push(msg.event.sequence);
    });
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", rejectOpen);
    });

    const sseCtrl = new AbortController();
    const sseResp = await fetch(`${url}/events?afterSeq=${e1.sequence}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: sseCtrl.signal,
    });
    expect(sseResp.status).toBe(200);
    const reader = sseResp.body!.getReader();
    const sseChunks: string[] = [];
    const readLoop = (async () => {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
        if (sseChunks.join("").includes(`"n":3`)) break;
      }
    })();

    const e3 = daemon.bus.publish({ scope: "run:1", type: "step", payload: { n: 3 } });
    await readLoop;
    sseCtrl.abort();

    // Wait briefly for WS delivery of e3 if not flushed yet.
    const deadline = Date.now() + 2000;
    while (!wsReceived.includes(e3.sequence) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    ws.close();

    expect(wsReceived).toEqual([e2.sequence, e3.sequence]);
    const sseText = sseChunks.join("");
    expect(sseText).toContain(`id: ${e2.sequence}`);
    expect(sseText).toContain(`id: ${e3.sequence}`);
    expect(sseText).not.toContain(`id: ${e1.sequence}`);
  });

  it("supports @mention routing, instant peer_send/peer_wait wakeup, and blocking escalate/reply", async () => {
    const daemon = createTestDaemon();
    const { url, token } = await daemon.start();

    // Peer wait resolves immediately upon @mention or direct peer_send.
    const waiter = daemon.broker.peerWait({
      scope: "swarm:b1",
      target: "reviewer",
      timeoutMs: 3000,
    });

    const sent = daemon.broker.send({
      scope: "swarm:b1",
      kind: "peer_send",
      fromSessionId: "ses_impl",
      fromName: "implementer",
      body: "Ready for inspection @reviewer and @tester",
    });
    expect(sent.mentions).toEqual(["reviewer", "tester"]);

    const woken = await waiter;
    expect(woken.id).toBe(sent.id);

    // Blocking escalate unblocks cleanly on HTTP reply.
    const esc = daemon.broker.raiseEscalation({
      scope: "run:r9",
      actorId: "actor#1@1",
      actorName: "architect",
      question: "Use PostgreSQL or SQLite WAL?",
      context: "Local daemon mode",
    });

    const escPromise = esc.waitForAnswer(3000);
    const pendingRes = await fetch(`${url}/api/escalations?status=pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const pendingData = (await pendingRes.json()) as { escalations: Array<{ qid: string }> };
    expect(pendingData.escalations.map((e) => e.qid)).toContain(esc.qid);

    const replyRes = await fetch(`${url}/api/escalations/${encodeURIComponent(esc.qid)}/reply`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ answer: "SQLite WAL", responderId: "user-ui" }),
    });
    expect(replyRes.status).toBe(200);
    await expect(escPromise).resolves.toBe("SQLite WAL");

    // Artifacts auto-increment version per artifactId.
    const v1 = daemon.broker.publishArtifact({
      scope: "run:r9",
      artifactId: "report",
      kind: "markdown",
      title: "Architecture",
    });
    const v2 = daemon.broker.publishArtifact({
      scope: "run:r9",
      artifactId: "report",
      kind: "markdown",
      title: "Architecture v2",
    });
    expect([v1.version, v2.version]).toEqual([1, 2]);
  });

  it("allows Tauri WebView CORS origins and lists registered runtime adapters at /api/adapters", async () => {
    const daemon = createTestDaemon();
    daemon.registerAdapter(
      {
        capabilities: async () => ({
          harnessId: "dsh",
          displayName: "DeepSeek Harness",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["deepseek/"],
        }),
        runtime: {
          harnessId: "dsh",
          tier: "L1",
          isAvailable: async () => true,
          ownsModel: () => true,
          spawnSession: async () => {
            throw new Error("unused");
          },
          sendTurn: async () => ({ status: "completed", text: "ok" }),
          cancelSession: async () => {},
          getSessionStatus: async () => undefined,
        },
      },
      "dsh",
    );

    const { url, token } = await daemon.start();
    const res = await fetch(`${url}/api/adapters`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "http://tauri.localhost",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://tauri.localhost");
    const body = (await res.json()) as { adapters: Array<{ harnessId: string }> };
    expect(body.adapters.map((a) => a.harnessId)).toEqual(["dsh"]);
  });
});
