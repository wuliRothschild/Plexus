import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyRuntimeError,
  extractStructuredJson,
  truncateUtf8Bytes,
  type HarnessAdapter,
} from "@plexus/protocol";
import {
  EventBus,
  HostPullBridge,
  ManualClock,
  OutboxStore,
  OutboxWorker,
  PlexusDaemon,
  PlexusDatabase,
  ResourcePoolRegistry,
  SessionLaneRegistry,
  collectAcpChangedPaths,
  confineWorkspacePath,
  evaluateEditPermission,
  resolvePlexusPaths,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("Clean-Core Kernel, Outbox, PathPolicy & Lifecycle Guarantees", () => {
  it("classifies runtime errors, extracts structured JSON, and truncates CJK text by UTF-8 bytes safely", () => {
    expect(classifyRuntimeError(new Error("HTTP 429 RESOURCE_EXHAUSTED quota Retry-After: 12s")).kind).toBe("usage_limit");
    expect(classifyRuntimeError(new Error("429 rate limit exceeded, Retry-After: 5s")).retryAfterMs).toBe(5_000);
    expect(classifyRuntimeError(new Error("401 Unauthorized invalid api key")).kind).toBe("auth");
    expect(classifyRuntimeError(new Error("503 overloaded, temporarily unavailable")).kind).toBe("transient");
    expect(classifyRuntimeError(new Error("cancelled"), true).kind).toBe("cancelled");

    expect(extractStructuredJson("```json\n{\"ok\":true,\"n\":2}\n```")).toEqual({ ok: true, n: 2 });

    const sample = "中文截断边界A🎉测试";
    const truncated = truncateUtf8Bytes(sample, 13);
    expect(Buffer.byteLength(truncated.text, "utf8")).toBeLessThanOrEqual(13);
    expect(truncated.returnedBytes).toBe(12);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toBe("中文截断");
  });

  it("serializes SessionLaneRegistry per key and isolates task errors", async () => {
    await using lanes = new SessionLaneRegistry();
    const order: string[] = [];

    const p1 = lanes.enqueue("s1", async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push("s1-1");
    });
    const p2 = lanes.enqueue("s1", async () => {
      order.push("s1-fail");
      throw new Error("boom");
    });
    const p3 = lanes.enqueue("s1", async () => {
      order.push("s1-3");
      return "recovered";
    });
    const pOther = lanes.enqueue("s2", async () => {
      order.push("s2-1");
    });

    await p1;
    await expect(p2).rejects.toThrow("boom");
    expect(await p3).toBe("recovered");
    await pOther;
    expect(order.indexOf("s1-1")).toBeLessThan(order.indexOf("s1-fail"));
    expect(order.indexOf("s1-fail")).toBeLessThan(order.indexOf("s1-3"));
  });

  it("enforces ResourcePoolRegistry limits and releases permits via await using on throws", async () => {
    await using pools = new ResourcePoolRegistry();
    let active = 0;
    let maxSeen = 0;

    await expect(
      pools.within("gemini", 1, async () => {
        expect(pools.activeCount("gemini")).toBe(1);
        throw new Error("pool task failed");
      }),
    ).rejects.toThrow("pool task failed");
    expect(pools.activeCount("gemini")).toBe(0);

    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        pools.within("gemini", 2, async () => {
          active += 1;
          maxSeen = Math.max(maxSeen, active);
          await new Promise((r) => setTimeout(r, 10 + (i % 2) * 5));
          active -= 1;
        }),
      ),
    );
    expect(maxSeen).toBe(2);
    expect(pools.activeCount("gemini")).toBe(0);
  });

  it("blocks symlink/junction workspace escapes and >256-path auto-edits fail-closed", () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-path-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const ws = join(root, "ws");
    const outside = join(root, "outside");
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "top-secret", "utf8");

    const linkPath = join(ws, "linked-out");
    symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

    expect(() => confineWorkspacePath(ws, join(linkPath, "secret.txt"))).toThrow(/resolves outside workspace root/i);
    expect(confineWorkspacePath(ws, "subdir/new-file.ts")).toContain("new-file.ts");

    expect(
      evaluateEditPermission({
        cwdRoot: ws,
        permissionCeiling: "workspace-write",
        toolCall: { kind: "edit", locations: [{ path: join(linkPath, "secret.txt") }] },
      }),
    ).toBe("deny");

    expect(
      evaluateEditPermission({
        cwdRoot: ws,
        permissionCeiling: "workspace-write",
        toolCall: { kind: "edit", rawInput: { filePath: "src/app.ts" } },
      }),
    ).toBe("allow");

    expect(
      evaluateEditPermission({
        cwdRoot: ws,
        permissionCeiling: "workspace-write",
        toolCall: { kind: "execute", rawInput: { command: "rm -rf ." } },
      }),
    ).toBe("ask");

    const manyPaths = Array.from({ length: 260 }, (_, i) => ({ path: `f-${i}.ts` }));
    expect(collectAcpChangedPaths({ locations: manyPaths }).status).toBe("unknown");
    expect(
      evaluateEditPermission({
        cwdRoot: ws,
        permissionCeiling: "workspace-write",
        toolCall: { kind: "edit", locations: manyPaths },
      }),
    ).toBe("ask");
  });

  it("suppresses post-commit bus callbacks on transaction or savepoint rollback", () => {
    const db = new PlexusDatabase({ dbPath: ":memory:" });
    cleanups.push(() => db.close());
    const bus = new EventBus(db);
    const seen: string[] = [];
    bus.subscribe((evt) => seen.push(evt.type));

    expect(() =>
      db.transaction(() => {
        bus.publish({ scope: "s:1", type: "uncommitted.event", payload: {} });
        throw new Error("rollback outer");
      }),
    ).toThrow("rollback outer");
    expect(seen).toHaveLength(0);
    expect(bus.list({ scope: "s:1" })).toHaveLength(0);

    db.transaction(() => {
      bus.publish({ scope: "s:1", type: "outer.kept", payload: {} });
      expect(() =>
        db.transaction(() => {
          bus.publish({ scope: "s:1", type: "inner.rolled_back", payload: {} });
          throw new Error("rollback inner");
        }),
      ).toThrow("rollback inner");
    });
    expect(seen).toEqual(["outer.kept"]);
    expect(bus.list({ scope: "s:1" }).map((e) => e.type)).toEqual(["outer.kept"]);
  });

  it("processes OutboxStore retries with ManualClock and dedupeKey idempotency", async () => {
    const db = new PlexusDatabase({ dbPath: ":memory:" });
    cleanups.push(() => db.close());
    const clock = new ManualClock(1_000);
    const outbox = new OutboxStore(db, clock);
    await using lanes = new SessionLaneRegistry();

    const first = outbox.enqueue({
      topic: "wake",
      laneKey: "session:lead",
      dedupeKey: "wake:child-1",
      payload: { msg: "hi" },
    });
    const dup = outbox.enqueue({
      topic: "wake",
      laneKey: "session:lead",
      dedupeKey: "wake:child-1",
      payload: { msg: "hi" },
    });
    expect(first.enqueued).toBe(true);
    expect(dup.enqueued).toBe(false);

    let attempts = 0;
    const worker = new OutboxWorker({
      store: outbox,
      lanes,
      clock,
      backoffMs: 500,
      handlers: new Map([
        [
          "wake",
          async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("transient failure");
          },
        ],
      ]),
    });

    expect(await worker.drainOnce()).toBe(1);
    expect(outbox.get(first.id)?.status).toBe("pending");
    expect(await worker.drainOnce()).toBe(0);

    clock.advance(500);
    expect(await worker.drainOnce()).toBe(1);
    expect(outbox.get(first.id)?.status).toBe("completed");
  });

  it("persists HostPullBridge jobs across restart and disposes old adapters on harness reload", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-persist-"));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: homeDir });

    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const db = daemon.db;
    const bus = daemon.bus;
    const bridgeA = new HostPullBridge(bus, db);
    const ac = new AbortController();
    const pendingOutcome = bridgeA.enqueueTurn({
      sessionId: "sess-persist",
      harnessId: "host-x",
      cwd: homeDir,
      prompt: "Run analysis",
      signal: ac.signal,
    });
    void pendingOutcome.catch(() => {});

    const bridgeB = new HostPullBridge(bus, db);
    const persistedJobs = bridgeB.listJobs({ harnessId: "host-x", status: "pending" });
    expect(persistedJobs).toHaveLength(1);
    const claimed = bridgeB.claimJob(persistedJobs[0]!.jobId, "worker-9");
    expect(claimed.status).toBe("claimed");
    bridgeB.completeJob(claimed.jobId, { text: "persisted-ok" });
    expect(bridgeB.getJob(claimed.jobId)?.status).toBe("completed");
    expect(bridgeB.getJob(claimed.jobId)?.text).toBe("persisted-ok");
    expect(bridgeA.getJob(claimed.jobId)?.status).toBe("completed");
    ac.abort();

    // Verify reload dispose()
    const disposedSpy = vi.fn(async () => {});
    const fakeAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "demo-h",
        displayName: "Demo",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["demo-h"],
      }),
      runtime: {
        harnessId: "demo-h",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: () => true,
        spawnSession: async () => {
          throw new Error("unused");
        },
        sendTurn: async () => ({ status: "completed", text: "" }),
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
      dispose: disposedSpy,
    };
    daemon.harnesses.upsert({
      id: "demo-h",
      displayName: "Demo",
      transport: "host-mcp-pull",
      command: "",
      args: [],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();
    // Replace stored adapter entry with spy under synced id and trigger reload
    daemon.registerAdapter(fakeAdapter, "demo-h");
    await daemon.syncConfiguredHarnesses();
    expect(disposedSpy).toHaveBeenCalledTimes(1);
  });
});
