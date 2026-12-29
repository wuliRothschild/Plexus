import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  ModelTarget,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
  StaticAdapterDescriptor,
  TurnOutcome,
} from "@plexus/protocol";
import { PlexusDaemon, resolvePlexusPaths, WorkflowRunService } from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createProbeSpyAdapter(opts: {
  harnessId: string;
  available: boolean;
  failSpawnWhenOffline?: boolean;
}) {
  let capabilitiesCalls = 0;
  let isAvailableCalls = 0;
  let spawnCalls = 0;
  let available = opts.available;
  const sessions = new Map<string, SessionRecord>();

  const ownsModel = (target: ModelTarget) =>
    target.harnessId === opts.harnessId || target.providerId === opts.harnessId;

  const descriptor: StaticAdapterDescriptor = {
    harnessId: opts.harnessId,
    displayName: `Spy ${opts.harnessId}`,
    enabled: true,
    ownedModelPrefixes: [opts.harnessId],
    ownsModel,
  };

  const adapter: HarnessAdapter = {
    staticDescriptor: () => descriptor,
    async capabilities(): Promise<AdapterCapabilities> {
      capabilitiesCalls += 1;
      return {
        harnessId: opts.harnessId,
        displayName: `Spy ${opts.harnessId}`,
        tiers: ["L1"],
        nativeRuntimeAvailable: available,
        nativeUiPushAvailable: true,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: [opts.harnessId],
      };
    },
    runtime: {
      harnessId: opts.harnessId,
      tier: "L1",
      isAvailable: async () => {
        isAvailableCalls += 1;
        return available;
      },
      ownsModel,
      spawnSession: async (input: SpawnSessionInput): Promise<SessionRecord> => {
        spawnCalls += 1;
        if (!available && opts.failSpawnWhenOffline) {
          throw new Error(`Harness "${opts.harnessId}" is offline at dispatch time`);
        }
        const now = Date.now();
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: opts.harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          nativeSessionId: `nat_${input.sessionId}`,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(input.sessionId, record);
        return record;
      },
      sendTurn: async (input: SendTurnInput, onEvent): Promise<TurnOutcome> => {
        const text = JSON.stringify({ from: opts.harnessId, ok: true });
        onEvent?.({ kind: "token", data: { text } });
        return {
          status: "completed",
          text,
          inputTokens: 5,
          outputTokens: 5,
          totalTokens: 10,
        };
      },
      cancelSession: async (sessionId: string) => {
        const s = sessions.get(sessionId);
        if (s) s.status = "cancelled";
      },
      terminateSession: async (sessionId: string) => {
        sessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId: string) => sessions.get(sessionId),
    },
  };

  return {
    adapter,
    setAvailable(next: boolean) {
      available = next;
    },
    resetCounts() {
      capabilitiesCalls = 0;
      isAvailableCalls = 0;
      spawnCalls = 0;
    },
    getCounts() {
      return { capabilitiesCalls, isAvailableCalls, spawnCalls };
    },
  };
}

describe("v0.1.6 Zero-Probe Resume/Amend Preflight Decoupling & Atomic Amend", () => {
  it("keeps strict online probe on fresh launch while making ZERO capabilities()/isAvailable() calls on resume & amend, allowing cached offline actors to replay cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-zero-probe-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());

    const spyA = createProbeSpyAdapter({
      harnessId: "spy-a",
      available: true,
      failSpawnWhenOffline: true,
    });
    const spyB = createProbeSpyAdapter({
      harnessId: "spy-b",
      available: false,
      failSpawnWhenOffline: true,
    });
    daemon.registerAdapter(spyA.adapter, "spy-a");
    daemon.registerAdapter(spyB.adapter, "spy-b");
    await daemon.start();
    const workflows = new WorkflowRunService(daemon);

    // 1. Fresh launch against offline spy-b MUST fail strict online check
    await expect(
      workflows.launch({
        name: "FreshOfflineFail",
        cwd: root,
        confirmed: true,
        scriptText: `const b = agent("B", { model: model("spy-b/m1") }); return await b.ask("go");`,
        subagentModel: "spy-b/m1",
      }),
    ).rejects.toThrow(/offline|unavailable/i);

    // 2. Launch a 2-phase workflow where actor A completes before hole, then turn spy-a OFFLINE
    spyB.setAvailable(true);
    const scriptV1 = `
      const a = agent("WorkerA", { model: model("spy-a/m1") });
      const r1 = await a.ask("step1");
      const gate = await hole<string>("continue-gate", "Continue?");
      const b = agent("WorkerB", { model: model("spy-b/m1") });
      const r2 = await b.ask("step2:" + gate);
      return { r1, r2 };
    `;
    const run1 = await workflows.launch({
      name: "ZeroProbeFlow",
      cwd: root,
      confirmed: true,
      scriptText: scriptV1,
      subagentModel: "spy-b/m1",
    });

    // Wait until hole is reached (WorkerA completed)
    const d1 = Date.now() + 5_000;
    let holeSiteId: string | undefined;
    while (Date.now() < d1) {
      const st = workflows.getLiveRunState(run1.runId);
      const h = st?.holes?.find((x) => x.state === "waiting");
      if (h) {
        holeSiteId = h.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(holeSiteId).toBeDefined();

    // Stop run1 cleanly, take spy-a OFFLINE, and reset probe counters!
    await workflows.stop(run1.runId, "user", "test");
    spyA.setAvailable(false);
    spyA.resetCounts();
    spyB.resetCounts();

    // 3. Resume MUST make ZERO calls to capabilities() or isAvailable() on either adapter!
    const resumed = await workflows.resume(run1.runId);
    expect(resumed.ok).toBe(true);
    expect(spyA.getCounts().capabilitiesCalls).toBe(0);
    expect(spyA.getCounts().isAvailableCalls).toBe(0);
    expect(spyB.getCounts().capabilitiesCalls).toBe(0);
    expect(spyB.getCounts().isAvailableCalls).toBe(0);

    // Fill hole -> WorkerA is 100% cached (zero spawns on offline spy-a!), WorkerB runs live on spy-b -> run completes!
    const dHole2 = Date.now() + 5_000;
    while (Date.now() < dHole2) {
      const st = workflows.getLiveRunState(run1.runId);
      if (st?.holes?.some((x) => x.state === "waiting")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await workflows.fillHole(run1.runId, holeSiteId!, 'return "go";');

    const dDone = Date.now() + 5_000;
    while (Date.now() < dDone && daemon.journal.getRun(run1.runId)?.status !== "completed") {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.journal.getRun(run1.runId)?.status).toBe("completed");
    expect(spyA.getCounts().spawnCalls).toBe(0);
    expect(spyA.getCounts().capabilitiesCalls).toBe(0);
    expect(spyA.getCounts().isAvailableCalls).toBe(0);

    // 4. Amend from completed run1 while spy-a is STILL offline:
    // - ZERO calls to capabilities()/isAvailable()
    // - Completed predecessor keeps status="completed" (NOT overwritten to "superseded") while setting supersededBy!
    spyA.resetCounts();
    spyB.resetCounts();
    const amended = await workflows.amend(
      run1.runId,
      `
        const a = agent("WorkerA", { model: model("spy-a/m1") });
        const r1 = await a.ask("step1");
        const b = agent("WorkerB", { model: model("spy-b/m1") });
        const r2 = await b.ask("step2-amended");
        return { r1, r2 };
      `,
    );
    expect(amended.runId).toBeTruthy();
    expect(spyA.getCounts().capabilitiesCalls).toBe(0);
    expect(spyA.getCounts().isAvailableCalls).toBe(0);
    expect(spyB.getCounts().capabilitiesCalls).toBe(0);
    expect(spyB.getCounts().isAvailableCalls).toBe(0);

    const dAmendDone = Date.now() + 5_000;
    while (
      Date.now() < dAmendDone &&
      daemon.journal.getRun(amended.runId)?.status !== "completed"
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.journal.getRun(amended.runId)?.status).toBe("completed");
    expect(spyA.getCounts().spawnCalls).toBe(0);
    const predAfter = daemon.journal.getRun(run1.runId)!;
    expect(predAfter.status).toBe("completed");
    expect(predAfter.supersededBy).toBe(amended.runId);
  });

  it("rolls back cleanly when onRunCreated fails in atomic amend/launch, leaving zero fake started events, zero activeRuns leaks, and preserving predecessor state", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-atomic-amend-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());

    const spy = createProbeSpyAdapter({ harnessId: "spy-atomic", available: true });
    daemon.registerAdapter(spy.adapter, "spy-atomic");
    await daemon.start();
    const workflows = new WorkflowRunService(daemon);

    const run1 = await workflows.launch({
      name: "AtomicPred",
      cwd: root,
      confirmed: true,
      scriptText: `const a = agent("A", { model: model("spy-atomic/m1") }); return await a.ask("init");`,
      subagentModel: "spy-atomic/m1",
    });
    const d1 = Date.now() + 5_000;
    while (Date.now() < d1 && daemon.journal.getRun(run1.runId)?.status !== "completed") {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.journal.getRun(run1.runId)?.status).toBe("completed");

    // Bad uncompilable amend -> rejects cleanly with zero side effects
    await expect(workflows.amend(run1.runId, `const broken = {{{ ;`)).rejects.toThrow(
      /compilation failed/i,
    );
    expect(daemon.journal.getRun(run1.runId)?.status).toBe("completed");
    expect(daemon.journal.getRun(run1.runId)?.supersededBy).toBeUndefined();
    expect(daemon.getActiveWorkCount()).toBe(0);

    // Force a failure at run creation (`journal.createRun`) during atomic amend ->
    // MUST reject cleanly, emit ZERO fake `started` events, leak ZERO activeRuns, and preserve predecessor untouched!
    const origCreateRun = daemon.journal.createRun.bind(daemon.journal);
    daemon.journal.createRun = () => {
      throw new Error("Simulated transactional createRun failure");
    };
    const beforeBusSeq = daemon.bus.latestSequence();
    try {
      await expect(
        workflows.amend(run1.runId, `return 42;`),
      ).rejects.toThrow(/Simulated transactional createRun failure/);
    } finally {
      daemon.journal.createRun = origCreateRun;
    }

    const afterEvents = daemon.bus.list({ afterSeq: beforeBusSeq, limit: 50 });
    expect(
      afterEvents.some(
        (e) =>
          e.type === "workflow.notification" &&
          (e.payload as { kind?: string }).kind === "started",
      ),
    ).toBe(false);
    expect(daemon.getActiveWorkCount()).toBe(0);
    expect(daemon.journal.getRun(run1.runId)?.status).toBe("completed");
    expect(daemon.journal.getRun(run1.runId)?.supersededBy).toBeUndefined();
  });
});
