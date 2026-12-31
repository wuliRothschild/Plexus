import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { HarnessAdapter, SessionRecord, TurnOutcome } from "@plexus/protocol";
import {
  ClaudeStreamJsonHarnessAdapter,
  ModelGateway,
  PlexusDaemon,
  ProviderRegistryStore,
  resolvePlexusPaths,
  RuntimeProcessSupervisor,
  SessionRuntimeCoordinator,
  type SupervisedChildState,
} from "../src/index.js";

function makeFakeChild(exited = false): {
  child: ChildProcessWithoutNullStreams;
  markExited: () => void;
  emitter: EventEmitter;
} {
  const emitter = new EventEmitter();
  const fake = Object.assign(emitter, {
    exitCode: exited ? 0 : null,
    signalCode: null,
    killed: exited,
  });
  return {
    child: fake as unknown as ChildProcessWithoutNullStreams,
    emitter,
    markExited: () => {
      fake.exitCode = 0;
      emitter.emit("close", 0, null);
    },
  };
}

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeDriverState extends SupervisedChildState {
  readonly id: string;
  closed: boolean;
}

function makeStubAdapter(
  harnessId: string,
  overrides: {
    statelessRuntime?: boolean;
    getSessionStatus?: (sessionId: string) => Promise<SessionRecord | undefined>;
    sendTurn?: () => Promise<TurnOutcome>;
    cancelSession?: (sessionId: string) => Promise<void>;
    terminateSession?: ((sessionId: string) => Promise<void>) | null;
    dispose?: () => Promise<void> | void;
  } = {},
): HarnessAdapter {
  const runtime: HarnessAdapter["runtime"] = {
    harnessId,
    tier: "L1",
    isAvailable: async () => true,
    ownsModel: () => true,
    listModels: async () => [],
    spawnSession: async (input) => ({
      sessionId: input.sessionId,
      harnessId,
      runtimeTier: "L1",
      modelTarget: { harnessId, providerId: harnessId, modelId: "default" },
      cwd: input.cwd,
      workspaceMode: "inherit",
      status: "idle",
      createdAt: 1,
      updatedAt: 1,
    }),
    sendTurn: async () =>
      overrides.sendTurn ? overrides.sendTurn() : { status: "completed", text: "ok" },
    cancelSession: async (sessionId) => {
      if (overrides.cancelSession) await overrides.cancelSession(sessionId);
    },
    getSessionStatus: async (sessionId) =>
      overrides.getSessionStatus ? overrides.getSessionStatus(sessionId) : undefined,
    ...(overrides.terminateSession === null
      ? {}
      : {
          terminateSession: async (sessionId: string) => {
            if (overrides.terminateSession) await overrides.terminateSession(sessionId);
          },
        }),
  };
  return {
    capabilities: async () => ({
      harnessId,
      displayName: harnessId,
      tiers: ["L1"],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      supportsResume: false,
      supportsFork: false,
      supportsSteer: false,
      supportsInteractivePermissions: false,
      ...(overrides.statelessRuntime ? { statelessRuntime: true } : {}),
    }),
    runtime,
    ...(overrides.dispose ? { dispose: overrides.dispose } : {}),
  };
}

describe("RuntimeProcessSupervisor", () => {
  it("deduplicates concurrent closeState calls single-flight and resolves awaitClosingSessions after exit", async () => {
    const supervisor = new RuntimeProcessSupervisor<FakeDriverState>();
    const { child, markExited } = makeFakeChild(false);
    const state: FakeDriverState = {
      id: "s1",
      record: { sessionId: "sess_1" },
      child,
      closed: false,
    };
    const gate = makeDeferred<void>();
    const closeSpy = vi.fn(async () => {
      await gate.promise;
      markExited();
      state.closed = true;
    });

    const p1 = supervisor.closeState(state, closeSpy);
    const p2 = supervisor.closeState(state, closeSpy);
    expect(p1).toBe(p2);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    let settledWaiter = false;
    const waiter = supervisor.awaitClosingSessions("sess_1").then(() => {
      settledWaiter = true;
    });
    await Promise.resolve();
    expect(settledWaiter).toBe(false);

    gate.resolve();
    await Promise.all([p1, p2, waiter]);
    expect(settledWaiter).toBe(true);
    expect(supervisor.getUnconfirmedExitStates("sess_1")).toHaveLength(0);
  });

  it("retains unconfirmed-exit state when teardown rejects before process exits and retries via closeSessionTargets", async () => {
    const supervisor = new RuntimeProcessSupervisor<FakeDriverState>();
    const { child, markExited } = makeFakeChild(false);
    const state: FakeDriverState = {
      id: "s2",
      record: { sessionId: "sess_2" },
      child,
      closed: false,
    };

    await expect(
      supervisor.closeState(state, async () => {
        throw new Error("process exit timeout");
      }),
    ).rejects.toThrow("process exit timeout");

    // closingPromise clears on failure so retry can execute while unconfirmed state remains tracked.
    expect(state.closingPromise).toBeUndefined();
    expect(supervisor.getUnconfirmedExitStates("sess_2")).toEqual([state]);

    const retrySpy = vi.fn(async (s: FakeDriverState) => {
      await supervisor.closeState(s, async () => {
        markExited();
        s.closed = true;
      });
    });
    await supervisor.closeSessionTargets("sess_2", [], retrySpy);
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(supervisor.getUnconfirmedExitStates("sess_2")).toHaveLength(0);
  });

  it("auto-clears tracked unconfirmed-exit state when the child emits close asynchronously", async () => {
    const supervisor = new RuntimeProcessSupervisor<FakeDriverState>();
    const { child, markExited } = makeFakeChild(false);
    const state: FakeDriverState = {
      id: "s3",
      record: { sessionId: "sess_3" },
      child,
      closed: false,
    };

    await expect(
      supervisor.closeState(state, async () => {
        throw new Error("initial timeout");
      }),
    ).rejects.toThrow("initial timeout");
    expect(supervisor.getUnconfirmedExitStates("sess_3")).toEqual([state]);

    markExited();
    expect(supervisor.getUnconfirmedExitStates("sess_3")).toHaveLength(0);
  });

  it("collects active, pending-spawn, and unconfirmed-exit targets in disposeAll without duplicating close", async () => {
    const supervisor = new RuntimeProcessSupervisor<FakeDriverState>();
    const activeChild = makeFakeChild(false);
    const pendingChild = makeFakeChild(false);
    const activeState: FakeDriverState = {
      id: "active",
      record: { sessionId: "sess_a" },
      child: activeChild.child,
      closed: false,
    };
    const pendingState: FakeDriverState = {
      id: "pending",
      record: { sessionId: "sess_b" },
      child: pendingChild.child,
      closed: false,
    };
    supervisor.trackPendingSpawn("sess_b", pendingState);

    const closedIds: string[] = [];
    await supervisor.disposeAll([activeState, pendingState], async (s) => {
      await supervisor.closeState(s, async () => {
        closedIds.push(s.id);
        if (s.id === "active") activeChild.markExited();
        else pendingChild.markExited();
        s.closed = true;
      });
    });

    expect(closedIds.sort()).toEqual(["active", "pending"]);
    expect([...supervisor.entriesPendingSpawns()]).toHaveLength(0);
    expect(supervisor.getUnconfirmedExitStates("sess_a")).toHaveLength(0);
    expect(supervisor.getUnconfirmedExitStates("sess_b")).toHaveLength(0);
  });
});

describe("SessionRuntimeCoordinator", () => {
  function makeCoordinator() {
    const sessionsMap = new Map<string, SessionRecord>();
    const cancelledInteractions: string[] = [];
    const coordinator = new SessionRuntimeCoordinator({
      isDbOpen: () => true,
      sessions: {
        get: (id) => sessionsMap.get(id),
        bindNativeSessionId: (id, nativeId) => {
          const cur = sessionsMap.get(id);
          if (cur) sessionsMap.set(id, { ...cur, nativeSessionId: nativeId });
        },
      },
      interactions: {
        cancelBySession: (id) => {
          cancelledInteractions.push(id);
          return 0;
        },
      },
      isGroupMirrorRemovedOrRemoving: () => false,
      validateMirrorNativeSessionId: () => true,
    });
    return { coordinator, sessionsMap, cancelledInteractions };
  }

  it("probeLiveRuntimeAfterRetirement loops when a retirement opens mid-probe and returns authoritative result", async () => {
    const { coordinator } = makeCoordinator();
    const retirementGate = makeDeferred<void>();
    let releaseRetirement: (() => void) | undefined;
    let statusCalls = 0;

    const adapter = coordinator.registerAdapter(
      makeStubAdapter("codex", {
        getSessionStatus: async (sid) => {
          statusCalls += 1;
          if (statusCalls === 1) {
            releaseRetirement = coordinator.beginSessionRetirement(sid);
            void retirementGate.promise.then(() => releaseRetirement?.());
            return {
              sessionId: sid,
              harnessId: "codex",
              cwd: "/repo",
              status: "idle",
              createdAt: 1,
              updatedAt: 1,
            };
          }
          return undefined;
        },
      }),
      "codex",
    );

    const phases: string[] = [];
    const probePromise = coordinator.probeLiveRuntimeAfterRetirement("sess_probe", adapter, (phase) => {
      phases.push(phase);
      return { pass: statusCalls };
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(statusCalls).toBe(1);
    expect(coordinator.hasInFlightSessionRetirement("sess_probe")).toBe(true);
    retirementGate.resolve();

    const result = await probePromise;
    expect(statusCalls).toBe(2);
    expect(result.liveStatus).toBeUndefined();
    expect(result.auth).toEqual({ pass: 2 });
    expect(phases).toEqual(["before_status", "after_status", "before_status", "after_status"]);
  });

  it("disposes each raw adapter exactly once across hot-replacement and shutdown while preserving pinned sessions", async () => {
    const { coordinator } = makeCoordinator();
    const disposeA = vi.fn(async () => {});
    const disposeB = vi.fn(async () => {});
    const rawA = makeStubAdapter("codex", { dispose: disposeA });
    const rawB = makeStubAdapter("codex", { dispose: disposeB });

    const wrappedA = coordinator.registerAdapter(rawA, "codex");
    coordinator.pinSessionAdapter("sess_pinned", wrappedA, "rt_a");

    coordinator.registerAdapter(rawB, "codex");
    expect(disposeA).toHaveBeenCalledTimes(0);

    coordinator.unpinSessionAdapter("sess_pinned", wrappedA, "rt_a");
    await Promise.resolve();
    expect(disposeA).toHaveBeenCalledTimes(1);

    await coordinator.disposeAllAdapters();
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).toHaveBeenCalledTimes(1);
  });

  it("isolates owner-bound taints across adapter replacement and reports confirmedExited fail-closed", async () => {
    const { coordinator } = makeCoordinator();
    const untearableA = makeStubAdapter("custom", {
      terminateSession: null,
      sendTurn: async () => ({
        status: "failed",
        text: "",
        error: "401 unauthorized",
        errorClass: "auth",
      }),
    });
    const wrappedA = coordinator.registerAdapter(untearableA, "custom");
    await wrappedA.runtime.spawnSession({ sessionId: "sess_taint", cwd: "/repo" });

    const outcome = await wrappedA.runtime.sendTurn({ sessionId: "sess_taint", prompt: "hi" });
    expect(outcome.status).toBe("failed");

    const replacementB = makeStubAdapter("custom", { terminateSession: async () => {} });
    coordinator.registerAdapter(replacementB, "custom");

    const retired = await coordinator.retireSessionRuntimeForDeletion("sess_taint", "custom");
    expect(retired.confirmedExited).toBe(false);
  });

  it("retains native writer teardown leases fail-closed when ownership is removed without confirmed exit", () => {
    const { coordinator } = makeCoordinator();

    const lease1 = coordinator.beginNativeWriterTeardownLeases("delete", "sess_1", [
      { harnessId: "codex", nativeSessionId: "native_1" },
    ]);
    expect(coordinator.hasInFlightNativeWriter("codex", "native_1")).toBe(true);
    lease1.releaseIfSafe({ ownershipRemoved: false, confirmedExited: false });
    expect(coordinator.hasInFlightNativeWriter("codex", "native_1")).toBe(false);

    const lease2 = coordinator.beginNativeWriterTeardownLeases("delete", "sess_2", [
      { harnessId: "codex", nativeSessionId: "native_2" },
    ]);
    lease2.releaseIfSafe({ ownershipRemoved: true, confirmedExited: true });
    expect(coordinator.hasInFlightNativeWriter("codex", "native_2")).toBe(false);

    const lease3 = coordinator.beginNativeWriterTeardownLeases("delete", "sess_3", [
      { harnessId: "codex", nativeSessionId: "native_3" },
    ]);
    lease3.releaseIfSafe({ ownershipRemoved: true, confirmedExited: false });
    expect(coordinator.hasInFlightNativeWriter("codex", "native_3")).toBe(true);
  });

  it("prevents cancelled G1 from terminating or unpinning instance I after G2 explicitly claims I", async () => {
    const { coordinator } = makeCoordinator();
    const outerSpawnGate = makeDeferred<void>();
    const terminateSpy = vi.fn(async () => {});
    const cancelSpy = vi.fn(async () => {});
    let wrapped!: HarnessAdapter;
    const hooks = coordinator.createRuntimeLifecycleHooks(() => wrapped);

    const raw = makeStubAdapter("codex", {
      terminateSession: terminateSpy,
      cancelSession: cancelSpy,
      getSessionStatus: async (sid) => ({
        sessionId: sid,
        harnessId: "codex",
        cwd: "/repo",
        status: "idle",
        createdAt: 1,
        updatedAt: 1,
      }),
    });
    raw.runtime.spawnSession = async (input) => {
      const bound = hooks.onRuntimeInstanceBound?.(input.sessionId, "inst_I");
      expect(bound).toBe(true);
      await outerSpawnGate.promise;
      return {
        sessionId: input.sessionId,
        harnessId: "codex",
        cwd: input.cwd,
        status: "idle",
        createdAt: 1,
        updatedAt: 1,
      };
    };
    wrapped = coordinator.registerAdapter(raw, "codex");

    // G1 begins acquisition, binds instance I synchronously, and suspends its outer Promise.
    let g1Epoch = 0;
    const g1Owned = new Set<string>();
    const g1Promise = coordinator.withSessionAcquisitionScope(
      "sess_reuse",
      () => true,
      async (scope) => {
        g1Epoch = scope.acquireEpoch;
        try {
          return await wrapped.runtime.spawnSession({ sessionId: "sess_reuse", cwd: "/repo" });
        } finally {
          for (const id of scope.boundInstanceIds) g1Owned.add(id);
        }
      },
    );
    await Promise.resolve();
    expect(coordinator.getSessionRuntimeInstanceId("sess_reuse")).toBe("inst_I");
    expect(g1Owned.size).toBe(0);

    // Stop invalidates G1 while the adapter retains idle instance I.
    coordinator.invalidateSessionAcquisitions("sess_reuse");

    // G2 probes live runtime and explicitly claims instance I via advanceSessionAcquireEpoch.
    const probed = await coordinator.probeLiveRuntimeAfterRetirement("sess_reuse", wrapped, () => true);
    expect(probed.liveStatus?.status).toBe("idle");
    const g2Epoch = coordinator.advanceSessionAcquireEpoch("sess_reuse");
    expect(g2Epoch).toBeGreaterThan(g1Epoch);

    // G1's outer Promise now resolves and runs cancelled cleanup — MUST NOT touch G2's claimed I.
    outerSpawnGate.resolve();
    await expect(g1Promise).rejects.toMatchObject({ code: "runtime_instance_rejected" });
    expect(g1Owned.has("inst_I")).toBe(true);

    // Even an explicit caller-level retireSessionRuntimeIfInstanceOwned for G1 MUST NOT touch I.
    await coordinator.retireSessionRuntimeIfInstanceOwned("sess_reuse", wrapped, g1Owned, g1Epoch);

    expect(terminateSpy).toHaveBeenCalledTimes(0);
    expect(cancelSpy).toHaveBeenCalledTimes(0);
    expect(coordinator.getSessionRuntimeInstanceId("sess_reuse")).toBe("inst_I");
    expect(coordinator.getAdapterForSession("sess_reuse", "codex")).toBe(wrapped);
  });
});

describe("Standalone preparation cancellation & Claude unconfirmed abort exit", () => {
  it("aborts Standalone /turn suspended in isAvailable() upon /cancel with zero sendTurn calls", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "plexus-prep-cancel-"));
    const isolatedPaths = resolvePlexusPaths({
      plexusHome: tmpHome,
      env: {
        ...process.env,
        PLEXUS_HOME: tmpHome,
        PLEXUS_CONFIG_DIR: join(tmpHome, "config"),
      },
    });
    const resolvedTmpHome = resolve(tmpHome);
    expect(resolve(isolatedPaths.homeDir)).toBe(resolvedTmpHome);
    expect(resolve(isolatedPaths.dbPath)).toBe(join(resolvedTmpHome, "plexus.db"));
    expect(resolve(isolatedPaths.configDir)).toBe(join(resolvedTmpHome, "config"));
    const daemon = new PlexusDaemon({
      paths: isolatedPaths,
      port: 0,
      enableLock: false,
    });
    try {
      const started = await daemon.start();
      const availabilityEntered = makeDeferred<void>();
      const availabilityGate = makeDeferred<boolean>();
      const sendTurnSpy = vi.fn(async () => ({ status: "completed" as const, text: "unexpected" }));
      let blockAvailability = false;
      const adapter = makeStubAdapter("codex", { sendTurn: sendTurnSpy });
      adapter.runtime.isAvailable = async () => {
        if (blockAvailability) {
          blockAvailability = false;
          availabilityEntered.resolve();
          return availabilityGate.promise;
        }
        return true;
      };
      daemon.registerAdapter(adapter, "codex");

      const authHeaders = {
        Authorization: `Bearer ${started.token}`,
        "Content-Type": "application/json",
      };
      const createRes = await fetch(`${started.url}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          harnessId: "codex",
          cwd: tmpHome,
          title: "Prep cancel test",
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as { ok: boolean; session: { sessionId: string } };
      const sessionId = createdJson.session.sessionId;

      blockAvailability = true;
      const turnReqPromise = fetch(
        `${started.url}/api/sessions/${encodeURIComponent(sessionId)}/turn`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ prompt: "Do not dispatch after cancel" }),
        },
      );

      await availabilityEntered.promise;

      const cancelRes = await fetch(
        `${started.url}/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({}),
        },
      );
      expect(cancelRes.status).toBe(200);
      const cancelJson = (await cancelRes.json()) as { ok: boolean; session?: { status: string } };
      expect(cancelJson.ok).toBe(true);
      expect(cancelJson.session?.status).toBe("cancelled");

      availabilityGate.resolve(true);

      const turnRes = await turnReqPromise;
      expect(turnRes.status).toBe(409);
      const turnJson = (await turnRes.json()) as { ok: boolean; code?: string };
      expect(turnJson.code).toBe("turn_cancelled");
      expect(sendTurnSpy).toHaveBeenCalledTimes(0);
      expect(daemon.transcripts.list(sessionId)).toHaveLength(0);
      expect(daemon.sessions.get(sessionId)?.status).toBe("cancelled");
    } finally {
      await daemon.stop().catch(() => {});
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("observes Claude abort termination failure with zero unhandled rejections while retaining unconfirmed state", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "plexus-claude-abort-"));
    const providers = new ProviderRegistryStore(join(tmpHome, "providers.json"));
    const gateway = new ModelGateway({ providers });
    const adapter = new ClaudeStreamJsonHarnessAdapter({
      profile: {
        id: "claude",
        displayName: "Claude",
        transport: "claude-stream-json",
        command: "claude",
        args: [],
        enabled: true,
        defaultForExternalModels: false,
        permissionPolicy: "auto-edit",
      },
      providers,
      gateway,
      getGatewayBaseUrl: () => undefined,
      harnessStateDir: tmpHome,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const emitter = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const fakeChild = Object.assign(emitter, {
        pid: undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        killed: false,
        stdin,
        stdout,
        stderr,
        kill: () => false,
      }) as unknown as ChildProcessWithoutNullStreams;

      const sessionState = {
        record: {
          id: "sess_claude_unconfirmed",
          sessionId: "sess_claude_unconfirmed",
          harnessId: "claude",
          cwd: tmpHome,
          status: "idle" as const,
          createdAt: 1,
          updatedAt: 1,
        },
        runtimeInstanceId: "rt_claude_1",
        child: fakeChild,
        closed: false,
        boundNotified: true,
        closedNotified: false,
        suppressClosedHook: false,
        permissionPolicy: "auto-edit" as const,
        pendingControlAborts: new Map<string, AbortController>(),
      };

      const internal = adapter as unknown as {
        sessions: Map<string, typeof sessionState>;
        processSupervisor: RuntimeProcessSupervisor<typeof sessionState>;
      };
      internal.sessions.set("sess_claude_unconfirmed", sessionState);

      const ac = new AbortController();
      const turnPromise = adapter.runtime.sendTurn({
        sessionId: "sess_claude_unconfirmed",
        prompt: "Abort me",
        signal: ac.signal,
      });

      ac.abort("cancelled");
      const outcome = await turnPromise;
      expect(outcome.status).toBe("cancelled");

      // Wait past terminateIsolatedProcessTree's 1,500ms hard deadline.
      await new Promise((r) => setTimeout(r, 1_750));

      expect(unhandled).toHaveLength(0);
      expect(internal.processSupervisor.getUnconfirmedExitStates("sess_claude_unconfirmed")).toEqual([
        sessionState,
      ]);

      // Confirm process exit and verify tracked unconfirmed state clears cleanly.
      (fakeChild as unknown as { exitCode: number | null }).exitCode = 0;
      emitter.emit("close", 0, null);
      expect(internal.processSupervisor.getUnconfirmedExitStates("sess_claude_unconfirmed")).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await adapter.dispose().catch(() => {});
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
