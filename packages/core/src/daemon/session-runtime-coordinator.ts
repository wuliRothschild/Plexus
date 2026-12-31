import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  classifyRuntimeError,
  normalizeOwnerHostKind,
  normalizeTurnOutcome,
  type AdapterCapabilities,
  type HarnessAdapter,
  type HarnessId,
  type PermissionPolicy,
  type RuntimeError,
  type SessionRecord,
  type TurnOutcome,
} from "@plexus/protocol";
import type { InteractionStore } from "../bus/interactions.js";
import type { AcpDriverOptions } from "../runtime/acp-driver.js";
import { PRE_RPC_ACQUISITION_FENCED } from "../runtime/acp-driver.js";
import { requiresImmediateProcessTeardownAfterError } from "../runtime/turn-recovery.js";
import type { SessionRegistryStore } from "./session-store.js";

export interface SessionAcquisitionScope {
  sessionId: string;
  acquireEpoch: number;
  isStillAuthoritative: () => boolean;
  boundInstanceIds: Set<string>;
}

export type RuntimeLifecycleHooks = Pick<
  AcpDriverOptions,
  | "isAcquisitionAuthoritative"
  | "onRuntimeInstanceBound"
  | "onRuntimeInstanceReplaced"
  | "onNativeSessionIdBound"
  | "onSessionClosed"
>;

export interface SessionRuntimeCoordinatorDeps {
  isDbOpen: () => boolean;
  sessions: Pick<SessionRegistryStore, "get" | "bindNativeSessionId">;
  interactions: Pick<InteractionStore, "cancelBySession">;
  isGroupMirrorRemovedOrRemoving: (sessionId: string) => boolean;
  validateMirrorNativeSessionId: (sessionId: string, nativeSessionId: string) => boolean;
  onLogWarn?: (event: string, data: Record<string, unknown>) => void;
}

interface ActiveSessionAcquisition {
  id: string;
  sessionId: string;
  harnessId: string;
  nativeSessionId?: string;
  acquireEpoch: number;
  boundInstanceIds: Set<string>;
  fenced: boolean;
  cancelled: boolean;
  releaseNativeLease?: () => void;
}

interface TaintedRuntimeEntry {
  readonly adapterId: string;
  readonly adapter: HarnessAdapter;
  readonly adapterGeneration: number;
  readonly runtimeInstanceId?: string;
  readonly code: string;
  readonly message: string;
}

interface TurnInstanceTracker {
  adapter: HarnessAdapter;
  instanceId: string;
  turnSeq: number;
}

/**
 * Single authoritative owner of daemon runtime adapter registrations, session-to-runtime pinning,
 * generation-fenced acquisition and retirement barriers, native writer exclusivity leases,
 * fail-closed taint tracking, and exact-once adapter disposal.
 */
export class SessionRuntimeCoordinator {
  private readonly deps: SessionRuntimeCoordinatorDeps;

  private readonly adapters = new Map<HarnessId, HarnessAdapter>();
  private readonly builtinAdapters = new Map<HarnessId, HarnessAdapter>();
  private readonly syncedHarnessIds = new Set<string>();
  private readonly sessionAdapterPins = new Map<string, HarnessAdapter>();
  private readonly sessionRuntimeInstances = new Map<string, string>();
  private readonly sessionRuntimePolicies = new Map<string, PermissionPolicy>();
  private readonly instanceOwnerCheckByKey = new Map<string, () => boolean>();
  private readonly sessionAcquireEpoch = new Map<string, number>();
  private readonly sessionAcquireScope = new AsyncLocalStorage<SessionAcquisitionScope>();
  private readonly inFlightSessionAcquisitions = new Map<string, Set<ActiveSessionAcquisition>>();
  private readonly activeAcquisitionContext = new AsyncLocalStorage<ActiveSessionAcquisition>();
  private readonly lastHookBoundInstanceBySession = new Map<
    string,
    { adapter: HarnessAdapter; instanceId: string; seq: number }
  >();
  private runtimeBindSeq = 0;
  private readonly unterminatedTaintedSessions = new Map<
    string,
    Map<HarnessAdapter, TaintedRuntimeEntry>
  >();
  private readonly activeTurnInstanceTrackers = new Map<string, Set<TurnInstanceTracker>>();
  private readonly latestTurnSeqBySession = new Map<string, number>();
  private readonly turnInstanceCaptureScope = new AsyncLocalStorage<{ finalInstanceId?: string }>();
  private readonly inFlightAdapterOps = new Map<HarnessAdapter, number>();
  private readonly retiredAdapters = new Set<HarnessAdapter>();
  private readonly rawAdapterByWrapped = new WeakMap<HarnessAdapter, HarnessAdapter>();
  private readonly disposedRawAdapters = new WeakSet<HarnessAdapter>();
  private readonly adapterGenerations = new WeakMap<HarnessAdapter, number>();
  private adapterGenerationSeq = 0;
  private readonly inFlightSessionRetirements = new Map<string, Set<Promise<void>>>();
  private readonly inFlightNativeWriters = new Map<string, Map<string, number>>();
  private readonly sessionDeleteEpochs = new Map<string, number>();

  constructor(deps: SessionRuntimeCoordinatorDeps) {
    this.deps = deps;
  }

  /** Returns the monotonic deletion lifecycle epoch for `sessionId`. */
  getSessionDeleteEpoch(sessionId: string): number {
    return this.sessionDeleteEpochs.get(sessionId) ?? 0;
  }

  /** Bumps `sessionId`'s deletion lifecycle epoch immediately upon committed permanent delete. */
  bumpSessionDeleteEpoch(sessionId: string): number {
    const next = (this.sessionDeleteEpochs.get(sessionId) ?? 0) + 1;
    this.sessionDeleteEpochs.set(sessionId, next);
    return next;
  }

  private normalizeNativeWriterKey(harnessId: string, nativeSessionId: string): string {
    const normalized = normalizeOwnerHostKind(harnessId);
    const normHarness =
      normalized && normalized !== "unknown" ? normalized : harnessId.trim().toLowerCase();
    return `${normHarness}:${nativeSessionId.trim()}`;
  }

  acquireNativeWriterLease(
    harnessId: string,
    nativeSessionId: string,
    sessionId: string,
  ): () => void {
    const key = this.normalizeNativeWriterKey(harnessId, nativeSessionId);
    let holders = this.inFlightNativeWriters.get(key);
    if (!holders) {
      holders = new Map<string, number>();
      this.inFlightNativeWriters.set(key, holders);
    }
    holders.set(sessionId, (holders.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const curHolders = this.inFlightNativeWriters.get(key);
      if (!curHolders) return;
      const next = (curHolders.get(sessionId) ?? 0) - 1;
      if (next <= 0) curHolders.delete(sessionId);
      else curHolders.set(sessionId, next);
      if (curHolders.size === 0) this.inFlightNativeWriters.delete(key);
    };
  }

  hasInFlightNativeWriter(
    normHarness: string,
    nativeSessionId: string,
    excludeSessionId?: string,
  ): boolean {
    const key = `${normHarness}:${nativeSessionId.trim()}`;
    const holders = this.inFlightNativeWriters.get(key);
    if (!holders) return false;
    const curAcq = this.activeAcquisitionContext.getStore();
    const selfAcqHolder =
      curAcq && !curAcq.cancelled && excludeSessionId && curAcq.sessionId === excludeSessionId
        ? `acquire:${curAcq.sessionId}:${curAcq.id}`
        : undefined;
    for (const [sid, count] of holders.entries()) {
      if (
        count > 0 &&
        !(excludeSessionId && sid === excludeSessionId) &&
        !(selfAcqHolder && sid === selfAcqHolder)
      ) {
        return true;
      }
    }
    return false;
  }

  private beginAdapterOp(adapter: HarnessAdapter): void {
    this.inFlightAdapterOps.set(adapter, (this.inFlightAdapterOps.get(adapter) ?? 0) + 1);
  }

  private endAdapterOp(adapter: HarnessAdapter): void {
    const next = (this.inFlightAdapterOps.get(adapter) ?? 1) - 1;
    if (next <= 0) {
      this.inFlightAdapterOps.delete(adapter);
    } else {
      this.inFlightAdapterOps.set(adapter, next);
    }
    this.maybeDisposeRetiredAdapter(adapter);
  }

  private getRawAdapter(adapter: HarnessAdapter): HarnessAdapter {
    return this.rawAdapterByWrapped.get(adapter) ?? adapter;
  }

  private isRawAdapterActive(adapter: HarnessAdapter): boolean {
    const raw = this.getRawAdapter(adapter);
    for (const candidate of this.adapters.values()) {
      if (this.getRawAdapter(candidate) === raw) return true;
    }
    for (const candidate of this.builtinAdapters.values()) {
      if (this.getRawAdapter(candidate) === raw) return true;
    }
    return false;
  }

  private disposeAdapterOnce(adapter: HarnessAdapter): Promise<void> | undefined {
    const raw = this.getRawAdapter(adapter);
    if (this.disposedRawAdapters.has(raw)) return undefined;
    this.disposedRawAdapters.add(raw);
    if (!adapter.dispose) return undefined;
    return Promise.resolve(adapter.dispose()).catch(() => {});
  }

  private maybeDisposeRetiredAdapter(adapter: HarnessAdapter): void {
    if (!this.retiredAdapters.has(adapter)) return;
    if ((this.inFlightAdapterOps.get(adapter) ?? 0) > 0) return;
    if (this.hasTaintedSessionsForAdapter(adapter)) return;
    for (const candidate of this.sessionAdapterPins.values()) {
      if (candidate === adapter) return;
    }
    this.retiredAdapters.delete(adapter);
    if (this.isRawAdapterActive(adapter)) return;
    void this.disposeAdapterOnce(adapter);
  }

  private hasTaintedSessionsForAdapter(adapter: HarnessAdapter): boolean {
    for (const byAdapter of this.unterminatedTaintedSessions.values()) {
      if (byAdapter.has(adapter)) return true;
    }
    return false;
  }

  private async safeGetAdapterCapabilities(
    adapter: HarnessAdapter,
  ): Promise<{ ok: true; caps?: AdapterCapabilities } | { ok: false }> {
    if (typeof adapter.capabilities !== "function") {
      return { ok: true, caps: undefined };
    }
    try {
      const caps = await adapter.capabilities();
      return { ok: true, caps };
    } catch {
      return { ok: false };
    }
  }

  private getTaintedRuntimeError(
    sessionId: string,
    adapterId?: string,
  ): TaintedRuntimeEntry | undefined {
    const byAdapter = this.unterminatedTaintedSessions.get(sessionId);
    if (!byAdapter) return undefined;
    for (const entry of byAdapter.values()) {
      if (!adapterId || entry.adapterId === adapterId) {
        return entry;
      }
    }
    return undefined;
  }

  private markRuntimeTainted(
    sessionId: string,
    adapter: HarnessAdapter,
    adapterId: string,
    code: string,
    message: string,
    runtimeInstanceId?: string,
  ): void {
    let byAdapter = this.unterminatedTaintedSessions.get(sessionId);
    if (!byAdapter) {
      byAdapter = new Map();
      this.unterminatedTaintedSessions.set(sessionId, byAdapter);
    }
    byAdapter.set(adapter, {
      adapterId,
      adapter,
      adapterGeneration: this.adapterGenerations.get(adapter) ?? 0,
      ...(runtimeInstanceId ? { runtimeInstanceId } : {}),
      code,
      message,
    });
  }

  private clearRuntimeTainted(
    sessionId: string,
    adapter: HarnessAdapter,
    expectedInstanceId?: string,
  ): void {
    const byAdapter = this.unterminatedTaintedSessions.get(sessionId);
    if (!byAdapter) return;
    const entry = byAdapter.get(adapter);
    if (!entry) return;
    if (
      expectedInstanceId !== undefined &&
      entry.runtimeInstanceId &&
      entry.runtimeInstanceId !== expectedInstanceId
    ) {
      return;
    }
    byAdapter.delete(adapter);
    if (byAdapter.size === 0) {
      this.unterminatedTaintedSessions.delete(sessionId);
    }
    this.maybeDisposeRetiredAdapter(adapter);
  }

  /**
   * Fail-closed runtime retirement when a session's committed permission policy changes.
   * If a stateful live runtime cannot be conclusively terminated, marks the exact owning adapter
   * object tainted and throws HTTP 409 so neither it nor a same-named replacement can reuse the
   * old elevated process.
   */
  async retireSessionRuntimeForPolicyChange(sessionId: string, harnessId: HarnessId): Promise<void> {
    const adapter = this.getAdapterForSession(sessionId, harnessId);
    const priorTainted = [...(this.unterminatedTaintedSessions.get(sessionId)?.values() ?? [])];
    for (const entry of priorTainted) {
      if (entry.adapter === adapter) continue;
      if (typeof entry.adapter.runtime.terminateSession !== "function") {
        throw Object.assign(new Error(entry.message), {
          status: 409,
          code: "stale_permission_runtime_cannot_rebuild",
        });
      }
      try {
        await entry.adapter.runtime.terminateSession(sessionId);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const msg = `Failed to terminate tainted runtime for session "${sessionId}" on "${entry.adapterId}" after permission change: ${detail}`;
        this.markRuntimeTainted(
          sessionId,
          entry.adapter,
          entry.adapterId,
          "stale_permission_runtime_teardown_failed",
          msg,
          entry.runtimeInstanceId,
        );
        throw Object.assign(new Error(msg), {
          status: 409,
          code: "stale_permission_runtime_teardown_failed",
        });
      }
    }
    if (!adapter) {
      const remaining = this.unterminatedTaintedSessions.get(sessionId)?.values().next().value;
      if (remaining) {
        throw Object.assign(new Error(remaining.message), {
          status: 409,
          code: remaining.code,
        });
      }
      return;
    }
    const adapterId = adapter.runtime.harnessId;
    const capsProbe = await this.safeGetAdapterCapabilities(adapter);
    const isStateless = capsProbe.ok && capsProbe.caps?.statelessRuntime === true;
    const hasAnyTaint = Boolean(this.unterminatedTaintedSessions.get(sessionId)?.size);
    if (isStateless && !hasAnyTaint) {
      this.unpinSessionAdapter(sessionId, adapter);
      return;
    }

    const isPinned = this.sessionAdapterPins.get(sessionId) === adapter;
    const isTaintedOwner = Boolean(this.unterminatedTaintedSessions.get(sessionId)?.has(adapter));
    let hasLiveHandle = isPinned || isTaintedOwner;
    if (!hasLiveHandle && !isStateless) {
      try {
        const status = await adapter.runtime.getSessionStatus(sessionId);
        hasLiveHandle = Boolean(status && status.status !== "failed" && status.status !== "cancelled");
      } catch {
        hasLiveHandle = true;
      }
    }
    if (!hasLiveHandle) {
      const remaining = this.unterminatedTaintedSessions.get(sessionId)?.values().next().value;
      if (remaining) {
        throw Object.assign(new Error(remaining.message), {
          status: 409,
          code: remaining.code,
        });
      }
      return;
    }

    const expectedInstanceId = isPinned ? this.sessionRuntimeInstances.get(sessionId) : undefined;
    if (typeof adapter.runtime.terminateSession !== "function") {
      const msg = `Adapter "${adapterId}" does not implement terminateSession() and cannot safely retire elevated runtime for session "${sessionId}" after permission change`;
      this.markRuntimeTainted(
        sessionId,
        adapter,
        adapterId,
        "stale_permission_runtime_cannot_rebuild",
        msg,
        expectedInstanceId,
      );
      this.unpinSessionAdapter(sessionId, adapter, expectedInstanceId);
      throw Object.assign(new Error(msg), {
        status: 409,
        code: "stale_permission_runtime_cannot_rebuild",
      });
    }

    try {
      await adapter.runtime.terminateSession(sessionId);
      this.clearRuntimeTainted(sessionId, adapter, expectedInstanceId);
      this.unpinSessionAdapter(sessionId, adapter, expectedInstanceId);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const msg = `Failed to terminate runtime for session "${sessionId}" on "${adapterId}" after permission change: ${detail}`;
      this.markRuntimeTainted(
        sessionId,
        adapter,
        adapterId,
        "stale_permission_runtime_teardown_failed",
        msg,
        expectedInstanceId,
      );
      this.unpinSessionAdapter(sessionId, adapter, expectedInstanceId);
      throw Object.assign(new Error(msg), {
        status: 409,
        code: "stale_permission_runtime_teardown_failed",
      });
    }
    const remaining = this.unterminatedTaintedSessions.get(sessionId)?.values().next().value;
    if (remaining) {
      throw Object.assign(new Error(remaining.message), {
        status: 409,
        code: remaining.code,
      });
    }
  }

  /**
   * Probes an adapter's live runtime status for `sessionId` after all in-flight retirements
   * settle, re-checking if another retirement opens concurrently during the status call.
   */
  async probeLiveRuntimeAfterRetirement<TAuth>(
    sessionId: string,
    adapter: HarnessAdapter,
    assertAuthoritative: (phase: "before_status" | "after_status") => TAuth,
  ): Promise<{ liveStatus: SessionRecord | undefined; auth: TAuth }> {
    while (true) {
      await this.awaitSessionRetirement(sessionId);
      assertAuthoritative("before_status");
      const liveStatus = await adapter.runtime.getSessionStatus(sessionId);
      const auth = assertAuthoritative("after_status");
      if (this.hasInFlightSessionRetirement(sessionId)) {
        continue;
      }
      return { liveStatus, auth };
    }
  }

  /**
   * Executes an async runtime acquisition inside an immutable per-operation ownership scope so
   * adapter lifecycle callbacks and stale teardown strictly verify THIS operation's authority
   * and bound runtime instances.
   */
  async withSessionAcquisitionScope<T>(
    sessionId: string,
    isStillAuthoritative: () => boolean,
    fn: (scope: SessionAcquisitionScope) => Promise<T>,
  ): Promise<T> {
    await this.awaitSessionRetirement(sessionId);
    const acquireEpoch = (this.sessionAcquireEpoch.get(sessionId) ?? 0) + 1;
    this.sessionAcquireEpoch.set(sessionId, acquireEpoch);
    const scope: SessionAcquisitionScope = {
      sessionId,
      acquireEpoch,
      isStillAuthoritative,
      boundInstanceIds: new Set<string>(),
    };
    return this.sessionAcquireScope.run(scope, () => fn(scope));
  }

  /** Synchronously advances `sessionAcquireEpoch` when reusing an active handle after retirement check. */
  advanceSessionAcquireEpoch(sessionId: string, isStillAuthoritative?: () => boolean): number {
    const next = (this.sessionAcquireEpoch.get(sessionId) ?? 0) + 1;
    this.sessionAcquireEpoch.set(sessionId, next);
    const currentInst = this.sessionRuntimeInstances.get(sessionId);
    if (currentInst) {
      const key = `${sessionId}::${currentInst}`;
      if (isStillAuthoritative) {
        this.instanceOwnerCheckByKey.set(key, isStillAuthoritative);
      } else {
        this.instanceOwnerCheckByKey.delete(key);
      }
    }
    return next;
  }

  /** Returns whether `sessionId` currently has any active retirement barrier in flight. */
  hasInFlightSessionRetirement(sessionId: string): boolean {
    return Boolean(this.inFlightSessionRetirements.get(sessionId)?.size);
  }

  /** Returns the monotonic turn sequence counter for `sessionId`. */
  getLatestTurnSeq(sessionId: string): number {
    return this.latestTurnSeqBySession.get(sessionId) ?? 0;
  }

  /** Records the verified effective permission policy applied to the active runtime instance. */
  recordSessionRuntimePolicy(
    sessionId: string,
    policy: PermissionPolicy,
    instanceId?: string,
  ): void {
    const inst = instanceId ?? this.sessionRuntimeInstances.get(sessionId);
    if (!inst) return;
    this.sessionRuntimePolicies.set(`${sessionId}::${inst}`, policy);
  }

  /** Returns the recorded effective permission policy for the specified (or active) runtime instance. */
  getSessionRuntimePolicy(
    sessionId: string,
    instanceId?: string,
  ): PermissionPolicy | undefined {
    const inst = instanceId ?? this.sessionRuntimeInstances.get(sessionId);
    if (!inst) return undefined;
    return this.sessionRuntimePolicies.get(`${sessionId}::${inst}`);
  }

  /**
   * Single authoritative ownership predicate verifying whether an acquisition (identified by its
   * `acquireEpoch` and `ownedInstanceIds`) still owns `sessionId`'s current runtime handle.
   * Any newer acquisition OR explicit same-instance reuse advances `sessionAcquireEpoch`,
   * immediately revoking historical ownership so an older generation can never retire or unpin
   * a claimed instance.
   */
  private isAcquisitionStillCurrentOwner(
    sessionId: string,
    adapter: HarnessAdapter,
    ownedInstanceIds: ReadonlySet<string>,
    acquireEpoch?: number,
  ): { owned: boolean; hasOwnedPin: boolean; currentInst?: string } {
    if (acquireEpoch !== undefined && this.sessionAcquireEpoch.get(sessionId) !== acquireEpoch) {
      return { owned: false, hasOwnedPin: false };
    }
    const currentPin = this.sessionAdapterPins.get(sessionId);
    const currentInst = this.sessionRuntimeInstances.get(sessionId);
    const hasOwnedPin = Boolean(
      currentPin === adapter && currentInst !== undefined && ownedInstanceIds.has(currentInst),
    );
    const isSoleUnpinned = Boolean(!currentPin && !currentInst);
    return {
      owned: hasOwnedPin || isSoleUnpinned,
      hasOwnedPin,
      currentInst,
    };
  }

  /**
   * Retires a stale acquisition's runtime ONLY if NO newer acquisition or same-instance reuse
   * superseded its `acquireEpoch` AND it still owns either the currently pinned instance or the
   * sole unpinned session slot.
   */
  async retireSessionRuntimeIfInstanceOwned(
    sessionId: string,
    adapter: HarnessAdapter,
    ownedInstanceIds: ReadonlySet<string>,
    acquireEpoch?: number,
  ): Promise<void> {
    const ownership = this.isAcquisitionStillCurrentOwner(
      sessionId,
      adapter,
      ownedInstanceIds,
      acquireEpoch,
    );
    if (!ownership.owned) {
      return;
    }
    const endRetirement = this.beginSessionRetirement(sessionId);
    try {
      if (adapter.runtime.terminateSession) {
        await Promise.resolve(adapter.runtime.terminateSession(sessionId)).catch(() => {});
      } else {
        await adapter.runtime.cancelSession(sessionId).catch(() => {});
      }
      if (ownership.hasOwnedPin && ownership.currentInst) {
        this.unpinSessionAdapter(sessionId, adapter, ownership.currentInst);
      }
    } finally {
      endRetirement();
    }
  }

  /**
   * Invalidates currently in-flight turn trackers on `sessionId` so a delayed outcome from an
   * older stopped/detached/preempted execution can never tear down, taint, or unpin a newer
   * execution reusing the same runtime instance.
   */
  invalidateActiveTurnsForSession(sessionId: string): number {
    const next = (this.latestTurnSeqBySession.get(sessionId) ?? 0) + 1;
    this.latestTurnSeqBySession.set(sessionId, next);
    return next;
  }

  /**
   * Captures the authoritative final runtime instance that actually executed and completed a turn
   * inside `fn` (including transparent internal instance replacements).
   */
  async trackTurnRuntimeInstance<T>(
    fn: () => Promise<T>,
  ): Promise<{ value: T; finalInstanceId?: string }> {
    const store: { finalInstanceId?: string } = {};
    const value = await this.turnInstanceCaptureScope.run(store, fn);
    return store.finalInstanceId !== undefined
      ? { value, finalInstanceId: store.finalInstanceId }
      : { value };
  }

  /** Registers an active per-session retirement barrier so new acquisitions wait for in-flight teardown. */
  beginSessionRetirement(sessionId: string): () => void {
    let release!: () => void;
    const p = new Promise<void>((resolve) => {
      release = resolve;
    });
    let set = this.inFlightSessionRetirements.get(sessionId);
    if (!set) {
      set = new Set();
      this.inFlightSessionRetirements.set(sessionId, set);
    }
    set.add(p);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const cur = this.inFlightSessionRetirements.get(sessionId);
      if (cur) {
        cur.delete(p);
        if (cur.size === 0) this.inFlightSessionRetirements.delete(sessionId);
      }
      release();
    };
  }

  /** Awaits any currently in-flight retirement operation on `sessionId` before acquiring a replacement runtime. */
  async awaitSessionRetirement(sessionId: string): Promise<void> {
    while (true) {
      const set = this.inFlightSessionRetirements.get(sessionId);
      if (!set || set.size === 0) return;
      await Promise.all([...set]);
    }
  }

  /**
   * Cancels `sessionId` on `expectedAdapter` ONLY if BOTH the caller's live generation predicate
   * AND the live pinned runtime instance still match Phase 1.
   */
  async cancelSessionIfInstanceMatches(
    sessionId: string,
    expectedAdapter: HarnessAdapter,
    expectedInstanceId: string | undefined,
    shouldCancel?: () => boolean,
  ): Promise<void> {
    if (shouldCancel && !shouldCancel()) {
      return;
    }
    const currentPin = this.sessionAdapterPins.get(sessionId);
    const currentInst = this.sessionRuntimeInstances.get(sessionId);
    if (expectedInstanceId !== undefined) {
      if (currentPin !== expectedAdapter || currentInst !== expectedInstanceId) {
        return;
      }
    } else if (currentInst !== undefined || (currentPin && currentPin !== expectedAdapter)) {
      return;
    }
    const endRetirement = this.beginSessionRetirement(sessionId);
    try {
      await expectedAdapter.runtime.cancelSession(sessionId);
    } finally {
      endRetirement();
    }
  }

  /**
   * Synchronously acquires deduplicated native writer teardown leases before persisted ownership
   * is removed, retaining them fail-closed whenever ownership was removed without confirmed runtime exit.
   */
  beginNativeWriterTeardownLeases(
    reason: string,
    sessionId: string,
    targets: ReadonlyArray<{ harnessId: string; nativeSessionId: string }>,
  ): { releaseIfSafe: (opts: { ownershipRemoved: boolean; confirmedExited: boolean }) => void } {
    const uniqueTargets = new Map<string, { harnessId: string; nativeSessionId: string }>();
    for (const t of targets) {
      const nativeId = t.nativeSessionId?.trim();
      const harnessId = t.harnessId?.trim();
      if (!nativeId || !harnessId) continue;
      const key = this.normalizeNativeWriterKey(harnessId, nativeId);
      if (!uniqueTargets.has(key)) {
        uniqueTargets.set(key, { harnessId, nativeSessionId: nativeId });
      }
    }
    const holder = `teardown:${reason}:${sessionId}:${randomUUID()}`;
    const releases = [...uniqueTargets.values()].map((t) =>
      this.acquireNativeWriterLease(t.harnessId, t.nativeSessionId, holder),
    );
    let settled = false;
    return {
      releaseIfSafe: (opts) => {
        if (settled) return;
        if (!opts.ownershipRemoved || opts.confirmedExited) {
          settled = true;
          for (const rel of releases) rel();
        }
      },
    };
  }

  /**
   * Synchronously marks all in-flight runtime acquisitions for `sessionId` as invalidated so
   * pre-RPC fenced drivers abort before touching native threads or spawning replacement processes.
   * Preserves `sessionAcquireEpoch` so a sole cancelled acquisition with no successor can still
   * safely clean up its own orphaned handle.
   */
  invalidateSessionAcquisitions(sessionId: string): void {
    const active = this.inFlightSessionAcquisitions.get(sessionId);
    if (!active) return;
    for (const acq of active) {
      acq.cancelled = true;
    }
  }

  /**
   * Releases native writer leases held strictly by cancelled, pre-RPC-fenced acquisitions after
   * teardown confirms no active or pending handle remains for `sessionId`.
   */
  releaseFencedCancelledAcquisitionLeases(sessionId: string): void {
    const active = this.inFlightSessionAcquisitions.get(sessionId);
    if (!active) return;
    for (const acq of active) {
      if (acq.cancelled && acq.fenced && acq.releaseNativeLease) {
        const release = acq.releaseNativeLease;
        acq.releaseNativeLease = undefined;
        release();
      }
    }
  }

  /**
   * Fail-closed runtime retirement shared across permanent session deletion, attached-native
   * detach, Group member removal, and Group deletion.
   * Any remaining tainted entry proves exit was not conclusively confirmed.
   */
  async retireSessionRuntimeForDeletion(
    sessionId: string,
    harnessId: HarnessId,
    opts?: { skipCancel?: boolean; priorCancelFailed?: boolean; priorCancelAdapter?: HarnessAdapter },
  ): Promise<{ confirmedExited: boolean }> {
    this.invalidateSessionAcquisitions(sessionId);
    const currentAdapter = this.getAdapterForSession(sessionId, harnessId);
    const candidateAdapters = new Set<HarnessAdapter>();
    if (currentAdapter) {
      candidateAdapters.add(currentAdapter);
    }
    if (opts?.priorCancelAdapter) {
      candidateAdapters.add(opts.priorCancelAdapter);
    }
    const existingTaints = this.unterminatedTaintedSessions.get(sessionId);
    if (existingTaints) {
      for (const entry of existingTaints.values()) {
        candidateAdapters.add(entry.adapter);
      }
    }

    let priorCancelUnresolved = Boolean(opts?.priorCancelFailed);
    const priorCancelOwner = opts?.priorCancelAdapter ?? currentAdapter;
    let teardownFailed = false;
    if (candidateAdapters.size === 0) {
      await this.awaitSessionRetirement(sessionId);
      if (this.unterminatedTaintedSessions.get(sessionId)?.size || priorCancelUnresolved) {
        return { confirmedExited: false };
      }
      this.unpinSessionAdapter(sessionId);
      this.releaseFencedCancelledAcquisitionLeases(sessionId);
      return { confirmedExited: true };
    }

    for (const adapter of candidateAdapters) {
      const capsProbe = await this.safeGetAdapterCapabilities(adapter);
      const isStateless = capsProbe.ok && capsProbe.caps?.statelessRuntime === true;
      const wasPinned = this.sessionAdapterPins.get(sessionId) === adapter;
      const isTaintedOwner = Boolean(this.unterminatedTaintedSessions.get(sessionId)?.has(adapter));
      let hadLiveHandleBefore = wasPinned || isTaintedOwner;
      if (!hadLiveHandleBefore && !isStateless) {
        try {
          const preStatus = await adapter.runtime.getSessionStatus(sessionId);
          hadLiveHandleBefore = Boolean(
            preStatus && preStatus.status !== "failed" && preStatus.status !== "cancelled",
          );
        } catch {
          hadLiveHandleBefore = true;
        }
      }

      if (!(opts?.skipCancel && adapter === currentAdapter)) {
        try {
          await adapter.runtime.cancelSession(sessionId);
        } catch {
          teardownFailed = true;
        }
      }

      if (typeof adapter.runtime.terminateSession === "function") {
        try {
          await Promise.resolve(adapter.runtime.terminateSession(sessionId));
          if (priorCancelUnresolved && adapter === priorCancelOwner) {
            priorCancelUnresolved = false;
          }
        } catch {
          teardownFailed = true;
        }
      } else if (!isStateless) {
        let stillHasHandleAfter = hadLiveHandleBefore;
        if (!stillHasHandleAfter) {
          try {
            const postStatus = await adapter.runtime.getSessionStatus(sessionId);
            stillHasHandleAfter = Boolean(
              postStatus && postStatus.status !== "failed" && postStatus.status !== "cancelled",
            );
          } catch {
            stillHasHandleAfter = true;
          }
        }
        if (stillHasHandleAfter) {
          teardownFailed = true;
        }
      }

      this.unpinSessionAdapter(sessionId, adapter);
    }

    await this.awaitSessionRetirement(sessionId);
    if (priorCancelUnresolved || this.unterminatedTaintedSessions.get(sessionId)?.size) {
      teardownFailed = true;
    }
    const confirmedExited = !teardownFailed;
    if (confirmedExited) {
      this.releaseFencedCancelledAcquisitionLeases(sessionId);
    }
    return { confirmedExited };
  }

  /**
   * Creates the mutually exclusive, runtime-instance-fenced lifecycle hooks shared across
   * all built-in and configured transport drivers.
   */
  createRuntimeLifecycleHooks(
    resolveWrappedAdapter: () => HarnessAdapter | undefined,
  ): RuntimeLifecycleHooks {
    return {
      isAcquisitionAuthoritative: (sessionId) => {
        if (this.deps.isGroupMirrorRemovedOrRemoving(sessionId)) return false;
        const activeAcq = this.activeAcquisitionContext.getStore();
        if (activeAcq && activeAcq.sessionId === sessionId && activeAcq.cancelled) return false;
        const scope = this.sessionAcquireScope.getStore();
        if (scope && scope.sessionId === sessionId && !scope.isStillAuthoritative()) return false;
        return true;
      },
      onRuntimeInstanceBound: (sessionId, runtimeInstanceId) => {
        if (this.deps.isGroupMirrorRemovedOrRemoving(sessionId)) {
          return false;
        }
        const activeAcq = this.activeAcquisitionContext.getStore();
        if (activeAcq && activeAcq.sessionId === sessionId && activeAcq.cancelled) {
          return false;
        }
        const scope = this.sessionAcquireScope.getStore();
        if (scope && scope.sessionId === sessionId && !scope.isStillAuthoritative()) {
          return false;
        }
        const wrapped = resolveWrappedAdapter();
        if (wrapped) {
          const pinned = this.pinSessionAdapter(sessionId, wrapped, runtimeInstanceId);
          if (!pinned) return false;
          if (activeAcq && activeAcq.sessionId === sessionId) {
            activeAcq.boundInstanceIds.add(runtimeInstanceId);
          }
          if (scope && scope.sessionId === sessionId) {
            scope.boundInstanceIds.add(runtimeInstanceId);
            this.instanceOwnerCheckByKey.set(
              `${sessionId}::${runtimeInstanceId}`,
              scope.isStillAuthoritative,
            );
          } else {
            this.instanceOwnerCheckByKey.delete(`${sessionId}::${runtimeInstanceId}`);
          }
          this.lastHookBoundInstanceBySession.set(sessionId, {
            adapter: wrapped,
            instanceId: runtimeInstanceId,
            seq: ++this.runtimeBindSeq,
          });
        }
        return true;
      },
      onRuntimeInstanceReplaced: (sessionId, expectedPreviousInstanceId, nextInstanceId) => {
        const wrapped = resolveWrappedAdapter();
        if (!wrapped) return false;
        return this.replaceSessionRuntimeInstance(
          sessionId,
          wrapped,
          expectedPreviousInstanceId,
          nextInstanceId,
        );
      },
      onNativeSessionIdBound: (sessionId, nativeSessionId, runtimeInstanceId) => {
        const activeAcq = this.activeAcquisitionContext.getStore();
        if (activeAcq && activeAcq.sessionId === sessionId && activeAcq.cancelled) {
          return;
        }
        const scope = this.sessionAcquireScope.getStore();
        if (scope && scope.sessionId === sessionId && !scope.isStillAuthoritative()) {
          return;
        }
        if (runtimeInstanceId) {
          const ownerCheck = this.instanceOwnerCheckByKey.get(`${sessionId}::${runtimeInstanceId}`);
          if (ownerCheck && !ownerCheck()) {
            return;
          }
        }
        const wrapped = resolveWrappedAdapter();
        if (wrapped) {
          if (
            this.sessionAdapterPins.get(sessionId) !== wrapped ||
            this.sessionRuntimeInstances.get(sessionId) !== runtimeInstanceId
          ) {
            return;
          }
        }
        const trimmedNative = nativeSessionId.trim();
        if (!trimmedNative || !this.deps.isDbOpen()) return;
        if (!this.deps.sessions.get(sessionId)) return;
        if (!this.deps.validateMirrorNativeSessionId(sessionId, trimmedNative)) {
          return;
        }
        this.deps.sessions.bindNativeSessionId(sessionId, trimmedNative);
      },
      onSessionClosed: (sessionId, runtimeInstanceId) => {
        const wrapped = resolveWrappedAdapter();
        const currentPin = this.sessionAdapterPins.get(sessionId);
        const currentInstanceId = this.sessionRuntimeInstances.get(sessionId);
        if (wrapped && currentPin && currentPin !== wrapped) {
          return;
        }
        if (runtimeInstanceId && currentInstanceId && currentInstanceId !== runtimeInstanceId) {
          return;
        }
        if (runtimeInstanceId && !currentPin && !currentInstanceId) {
          return;
        }
        this.unpinSessionAdapter(sessionId, wrapped, runtimeInstanceId);
        if (this.deps.isDbOpen()) {
          this.deps.interactions.cancelBySession(sessionId);
        }
      },
    };
  }

  private wrapAdapterWithSessionPinning(
    adapter: HarnessAdapter,
    registeredHarnessId?: HarnessId,
  ): HarnessAdapter {
    const self = this;
    const origRuntime = adapter.runtime;
    const adapterId = origRuntime.harnessId || registeredHarnessId || "";
    let cachedStateless: boolean | undefined;
    const isStatelessAdapter = async (): Promise<boolean> => {
      if (cachedStateless !== undefined) return cachedStateless;
      const probe = await self.safeGetAdapterCapabilities(adapter);
      if (!probe.ok) {
        return false;
      }
      cachedStateless = probe.caps?.statelessRuntime === true;
      return cachedStateless;
    };

    const assertNotTainted = (sessionId: string): void => {
      const taint = self.getTaintedRuntimeError(sessionId, adapterId);
      if (taint) {
        throw Object.assign(new Error(taint.message), {
          code: taint.code,
          status: 409,
        });
      }
    };

    const pinAfterAcquire = (sessionId: string, beforeSeq: number, expectedAcquireEpoch: number): void => {
      if (self.sessionAcquireEpoch.get(sessionId) !== expectedAcquireEpoch) {
        return;
      }
      const scope = self.sessionAcquireScope.getStore();
      if (scope && scope.sessionId === sessionId && !scope.isStillAuthoritative()) {
        return;
      }
      const hookBound = self.lastHookBoundInstanceBySession.get(sessionId);
      if (
        hookBound &&
        hookBound.adapter === wrapped &&
        hookBound.seq > beforeSeq &&
        self.sessionAdapterPins.get(sessionId) === wrapped &&
        self.sessionRuntimeInstances.get(sessionId) === hookBound.instanceId
      ) {
        if (scope && scope.sessionId === sessionId) {
          scope.boundInstanceIds.add(hookBound.instanceId);
          self.instanceOwnerCheckByKey.set(
            `${sessionId}::${hookBound.instanceId}`,
            scope.isStillAuthoritative,
          );
        }
        return;
      }
      const freshInst = `rt_${randomUUID()}`;
      if (self.pinSessionAdapter(sessionId, wrapped, freshInst)) {
        if (scope && scope.sessionId === sessionId) {
          scope.boundInstanceIds.add(freshInst);
          self.instanceOwnerCheckByKey.set(
            `${sessionId}::${freshInst}`,
            scope.isStillAuthoritative,
          );
        }
      }
    };

    const registerTurnTracker = (
      sessionId: string,
    ): { tracker: TurnInstanceTracker; unregister: () => void } => {
      const capturedInstanceId =
        self.sessionAdapterPins.get(sessionId) === wrapped
          ? (self.sessionRuntimeInstances.get(sessionId) ?? "")
          : "";
      const turnSeq = (self.latestTurnSeqBySession.get(sessionId) ?? 0) + 1;
      self.latestTurnSeqBySession.set(sessionId, turnSeq);
      const tracker: TurnInstanceTracker = {
        adapter: wrapped,
        instanceId: capturedInstanceId,
        turnSeq,
      };
      let set = self.activeTurnInstanceTrackers.get(sessionId);
      if (!set) {
        set = new Set();
        self.activeTurnInstanceTrackers.set(sessionId, set);
      }
      set.add(tracker);
      return {
        tracker,
        unregister: () => {
          const cur = self.activeTurnInstanceTrackers.get(sessionId);
          if (!cur) return;
          cur.delete(tracker);
          if (cur.size === 0) self.activeTurnInstanceTrackers.delete(sessionId);
        },
      };
    };

    const isTurnOwnerStillAuthoritative = (
      sessionId: string,
      tracker: TurnInstanceTracker,
    ): boolean => {
      if (self.latestTurnSeqBySession.get(sessionId) !== tracker.turnSeq) {
        return false;
      }
      const currentPin = self.sessionAdapterPins.get(sessionId);
      const currentInst = self.sessionRuntimeInstances.get(sessionId);
      if (tracker.instanceId) {
        return currentPin === wrapped && currentInst === tracker.instanceId;
      }
      return (!currentPin || currentPin === wrapped) && !currentInst;
    };

    const handlePostTurnCredentialTeardown = async (
      sessionId: string,
      errKind: RuntimeError["kind"] | undefined,
      turnOwner: TurnInstanceTracker,
      nativeSessionId?: string,
    ): Promise<void> => {
      if (!isTurnOwnerStillAuthoritative(sessionId, turnOwner)) {
        return;
      }

      if (nativeSessionId?.trim() && self.deps.isDbOpen()) {
        const trimmedNative = nativeSessionId.trim();
        if (self.deps.validateMirrorNativeSessionId(sessionId, trimmedNative)) {
          try {
            self.deps.sessions.bindNativeSessionId(sessionId, trimmedNative);
          } catch {
            // Best-effort late nativeSessionId persistence before teardown.
          }
        }
      }
      if (!requiresImmediateProcessTeardownAfterError(errKind)) return;
      if (await isStatelessAdapter()) return;
      if (!isTurnOwnerStillAuthoritative(sessionId, turnOwner)) return;

      const expectedInstanceId = turnOwner.instanceId || undefined;

      if (typeof origRuntime.terminateSession !== "function") {
        const msg = `Adapter "${adapterId}" does not implement terminateSession() and cannot rebuild stale credential runtime for session "${sessionId}"`;
        self.markRuntimeTainted(
          sessionId,
          wrapped,
          adapterId,
          "stale_credential_runtime_cannot_rebuild",
          msg,
          expectedInstanceId,
        );
        self.unpinSessionAdapter(sessionId, wrapped, expectedInstanceId);
        return;
      }

      const endRetirement = self.beginSessionRetirement(sessionId);
      try {
        await origRuntime.terminateSession(sessionId);
        if (isTurnOwnerStillAuthoritative(sessionId, turnOwner)) {
          self.clearRuntimeTainted(sessionId, wrapped, expectedInstanceId);
          self.unpinSessionAdapter(sessionId, wrapped, expectedInstanceId);
        }
      } catch (teardownErr) {
        const detail = teardownErr instanceof Error ? teardownErr.message : String(teardownErr);
        if (isTurnOwnerStillAuthoritative(sessionId, turnOwner)) {
          const msg = `Failed to terminate stale credential runtime for session "${sessionId}" on "${adapterId}": ${detail}`;
          self.markRuntimeTainted(
            sessionId,
            wrapped,
            adapterId,
            "stale_credential_runtime_teardown_failed",
            msg,
            expectedInstanceId,
          );
          self.unpinSessionAdapter(sessionId, wrapped, expectedInstanceId);
        }
        self.deps.onLogWarn?.("runtime.credential_teardown_failed", {
          sessionId,
          adapterId,
          errKind,
          error: detail,
        });
      } finally {
        endRetirement();
      }
    };

    const runTrackedTurn = async (
      sessionId: string,
      signal: AbortSignal | undefined,
      exec: () => Promise<TurnOutcome>,
    ): Promise<TurnOutcome> => {
      if (signal?.aborted) {
        return normalizeTurnOutcome({ status: "cancelled", text: "" });
      }
      assertNotTainted(sessionId);
      self.beginAdapterOp(wrapped);
      const { tracker, unregister } = registerTurnTracker(sessionId);
      try {
        const rawOutcome = await exec();
        const normalized = normalizeTurnOutcome(rawOutcome);
        const errKind =
          normalized.status === "failed"
            ? normalized.runtimeError?.kind ??
              normalized.errorClass ??
              (normalized.error ? classifyRuntimeError(normalized.error).kind : undefined)
            : undefined;
        await handlePostTurnCredentialTeardown(
          sessionId,
          errKind,
          tracker,
          normalized.nativeSessionId,
        );
        return normalized;
      } catch (err) {
        const classified = classifyRuntimeError(err, Boolean(signal?.aborted));
        await handlePostTurnCredentialTeardown(sessionId, classified.kind, tracker);
        throw err;
      } finally {
        const capture = self.turnInstanceCaptureScope.getStore();
        if (capture) {
          capture.finalInstanceId = tracker.instanceId || undefined;
        }
        unregister();
        self.endAdapterOp(wrapped);
      }
    };

    const isPreRpcFenced = Boolean(
      (adapter as unknown as Record<symbol, unknown>)[PRE_RPC_ACQUISITION_FENCED],
    );
    const runTrackedAcquisition = async <T extends SessionRecord>(
      sessionId: string,
      nativeSessionId: string | undefined,
      exec: () => Promise<T>,
    ): Promise<T> => {
      assertNotTainted(sessionId);
      const scope = self.sessionAcquireScope.getStore();
      const myAcquireEpoch =
        scope && scope.sessionId === sessionId
          ? scope.acquireEpoch
          : (self.sessionAcquireEpoch.get(sessionId) ?? 0) + 1;
      if (!(scope && scope.sessionId === sessionId)) {
        self.sessionAcquireEpoch.set(sessionId, myAcquireEpoch);
      }
      const acq: ActiveSessionAcquisition = {
        id: randomUUID(),
        sessionId,
        harnessId: adapterId,
        ...(nativeSessionId?.trim() ? { nativeSessionId: nativeSessionId.trim() } : {}),
        acquireEpoch: myAcquireEpoch,
        boundInstanceIds: new Set<string>(),
        fenced: isPreRpcFenced,
        cancelled: false,
      };
      if (adapterId && acq.nativeSessionId) {
        acq.releaseNativeLease = self.acquireNativeWriterLease(
          adapterId,
          acq.nativeSessionId,
          `acquire:${sessionId}:${acq.id}`,
        );
      }
      let set = self.inFlightSessionAcquisitions.get(sessionId);
      if (!set) {
        set = new Set();
        self.inFlightSessionAcquisitions.set(sessionId, set);
      }
      set.add(acq);
      self.beginAdapterOp(wrapped);
      const beforeSeq = self.runtimeBindSeq;
      let quarantineAcqLease = false;
      let handledCancelledTeardown = false;
      const teardownCancelledAcquisition = async (
        targetSid: string,
        fromError: boolean,
      ): Promise<void> => {
        if (handledCancelledTeardown) return;
        handledCancelledTeardown = true;
        if (fromError && (acq.fenced || !acq.releaseNativeLease)) return;
        // Resolve capabilities before final ownership check so no await separates ownership
        // verification from opening the synchronous retirement barrier.
        const stateless = await isStatelessAdapter();
        if (stateless) return;
        const ownedInstances = new Set<string>(acq.boundInstanceIds);
        if (scope && scope.sessionId === targetSid) {
          for (const id of scope.boundInstanceIds) ownedInstances.add(id);
        }
        const ownership = self.isAcquisitionStillCurrentOwner(
          targetSid,
          wrapped,
          ownedInstances,
          myAcquireEpoch,
        );
        if (!ownership.owned) {
          return;
        }
        const { hasOwnedPin, currentInst } = ownership;
        const endRetirement = self.beginSessionRetirement(targetSid);
        try {
          if (fromError) {
            let stillLive = false;
            try {
              if (origRuntime.terminateSession) {
                await Promise.resolve(origRuntime.terminateSession(targetSid));
              } else {
                const st = await origRuntime.getSessionStatus(targetSid);
                stillLive = Boolean(st && st.status !== "failed" && st.status !== "cancelled");
              }
            } catch {
              stillLive = true;
            }
            if (hasOwnedPin && currentInst && !stillLive) {
              self.unpinSessionAdapter(targetSid, wrapped, currentInst);
            }
            if (stillLive) {
              quarantineAcqLease = true;
            }
            return;
          }
          let teardownThrew = false;
          try {
            if (origRuntime.terminateSession) {
              await Promise.resolve(origRuntime.terminateSession(targetSid));
            } else {
              await origRuntime.cancelSession(targetSid);
            }
          } catch {
            teardownThrew = true;
          }
          if (hasOwnedPin && currentInst) {
            self.unpinSessionAdapter(targetSid, wrapped, currentInst);
          }
          if (typeof origRuntime.terminateSession !== "function" || teardownThrew) {
            quarantineAcqLease = true;
          }
        } finally {
          endRetirement();
        }
      };

      try {
        return await self.activeAcquisitionContext.run(acq, async () => {
          if (self.deps.isGroupMirrorRemovedOrRemoving(sessionId)) {
            throw Object.assign(
              new Error(`Group member for mirror "${sessionId}" was removed`),
              { status: 409, code: "group_member_removed" },
            );
          }
          const rec = await exec();
          const removedMirror = self.deps.isGroupMirrorRemovedOrRemoving(rec.sessionId);
          if (acq.cancelled || removedMirror) {
            await teardownCancelledAcquisition(rec.sessionId, false);
            if (removedMirror) {
              throw Object.assign(
                new Error(`Group member for mirror "${rec.sessionId}" was removed during resume`),
                { status: 409, code: "group_member_removed" },
              );
            }
            throw Object.assign(
              new Error(`Runtime acquisition for session "${rec.sessionId}" was invalidated`),
              { status: 409, code: "runtime_instance_rejected" },
            );
          }
          pinAfterAcquire(rec.sessionId, beforeSeq, myAcquireEpoch);
          return rec;
        });
      } catch (err) {
        if (acq.cancelled) {
          await teardownCancelledAcquisition(sessionId, true);
        }
        throw err;
      } finally {
        const curSet = self.inFlightSessionAcquisitions.get(sessionId);
        if (curSet) {
          curSet.delete(acq);
          if (curSet.size === 0) self.inFlightSessionAcquisitions.delete(sessionId);
        }
        if (!quarantineAcqLease && acq.releaseNativeLease) {
          const rel = acq.releaseNativeLease;
          acq.releaseNativeLease = undefined;
          rel();
        }
        self.endAdapterOp(wrapped);
      }
    };

    const wrapped: HarnessAdapter = {
      capabilities: () => adapter.capabilities(),
      ...(adapter.staticDescriptor ? { staticDescriptor: () => adapter.staticDescriptor!() } : {}),
      ...(adapter.uiSurface ? { uiSurface: adapter.uiSurface } : {}),
      ...(adapter.dispose ? { dispose: () => adapter.dispose!() } : {}),
      ...(adapter[Symbol.asyncDispose]
        ? { [Symbol.asyncDispose]: () => adapter[Symbol.asyncDispose]!() }
        : {}),
      runtime: new Proxy(origRuntime, {
        get(target, prop, receiver) {
          if (prop === "spawnSession") {
            return async (input: Parameters<typeof target.spawnSession>[0]) =>
              runTrackedAcquisition(input.sessionId, undefined, () => target.spawnSession(input));
          }
          if (prop === "resumeSession" && target.resumeSession) {
            return async (input: Parameters<NonNullable<typeof target.resumeSession>>[0]) =>
              runTrackedAcquisition(input.sessionId, input.nativeSessionId, () =>
                target.resumeSession!(input),
              );
          }
          if (prop === "forkSession" && target.forkSession) {
            return async (input: Parameters<NonNullable<typeof target.forkSession>>[0]) =>
              runTrackedAcquisition(input.newSessionId, undefined, () =>
                target.forkSession!(input),
              );
          }
          if (prop === "terminateSession" && target.terminateSession) {
            return async (sessionId: string) => {
              const expectedInstanceId =
                self.sessionAdapterPins.get(sessionId) === wrapped
                  ? self.sessionRuntimeInstances.get(sessionId)
                  : undefined;
              const endRetirement = self.beginSessionRetirement(sessionId);
              try {
                await target.terminateSession!(sessionId);
                if (
                  expectedInstanceId === undefined ||
                  (self.sessionAdapterPins.get(sessionId) === wrapped &&
                    self.sessionRuntimeInstances.get(sessionId) === expectedInstanceId)
                ) {
                  self.clearRuntimeTainted(sessionId, wrapped, expectedInstanceId);
                  self.unpinSessionAdapter(sessionId, wrapped, expectedInstanceId);
                }
              } finally {
                endRetirement();
              }
            };
          }
          if (prop === "getSessionStatus") {
            return async (sessionId: string) => {
              const taint = self.getTaintedRuntimeError(sessionId, adapterId);
              const live = await target.getSessionStatus(sessionId);
              if (taint) {
                const base = live ?? (self.deps.isDbOpen() ? self.deps.sessions.get(sessionId) : undefined);
                if (base) {
                  return { ...base, status: "failed" as const, updatedAt: Date.now() };
                }
                return undefined;
              }
              return live;
            };
          }
          if (prop === "sendTurn") {
            return async (
              input: Parameters<typeof target.sendTurn>[0],
              onEvent?: Parameters<typeof target.sendTurn>[1],
            ) => runTrackedTurn(input.sessionId, input.signal, () => target.sendTurn(input, onEvent));
          }
          if (prop === "retryLastTurn" && target.retryLastTurn) {
            return async (
              input: Parameters<NonNullable<typeof target.retryLastTurn>>[0],
              onEvent?: Parameters<NonNullable<typeof target.retryLastTurn>>[1],
            ) =>
              runTrackedTurn(input.sessionId, input.signal, () =>
                target.retryLastTurn!(input, onEvent),
              );
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    this.rawAdapterByWrapped.set(wrapped, adapter);
    this.adapterGenerations.set(wrapped, ++this.adapterGenerationSeq);
    return wrapped;
  }

  /** Returns the currently pinned opaque `runtimeInstanceId` for `sessionId`, if any. */
  getSessionRuntimeInstanceId(sessionId: string): string | undefined {
    return this.sessionRuntimeInstances.get(sessionId);
  }

  /**
   * Pins an active session to the exact adapter generation and runtime instance that spawned it.
   * Refuses to let a late-completing spawn from an older/retired generation overwrite a newer pin.
   */
  pinSessionAdapter(
    sessionId: string,
    adapter: HarnessAdapter,
    runtimeInstanceId?: string,
  ): boolean {
    const existing = this.sessionAdapterPins.get(sessionId);
    if (existing && existing !== adapter) {
      const existingGen = this.adapterGenerations.get(existing) ?? 0;
      const nextGen = this.adapterGenerations.get(adapter) ?? 0;
      if (
        (this.retiredAdapters.has(adapter) && !this.retiredAdapters.has(existing)) ||
        (existingGen > 0 && nextGen > 0 && nextGen < existingGen)
      ) {
        return false;
      }
    }
    this.sessionAdapterPins.set(sessionId, adapter);
    if (runtimeInstanceId !== undefined) {
      this.sessionRuntimeInstances.set(sessionId, runtimeInstanceId);
    } else if (!this.sessionRuntimeInstances.has(sessionId)) {
      this.sessionRuntimeInstances.set(sessionId, `rt_${randomUUID()}`);
    }
    return true;
  }

  /**
   * Atomically replaces the pinned runtime instance for an internal transparent rebuild
   * strictly when both the pinned adapter and `expectedPreviousInstanceId` still match.
   */
  replaceSessionRuntimeInstance(
    sessionId: string,
    adapter: HarnessAdapter,
    expectedPreviousInstanceId: string,
    nextInstanceId: string,
  ): boolean {
    if (this.deps.isGroupMirrorRemovedOrRemoving(sessionId)) {
      return false;
    }
    const pinnedAdapter = this.sessionAdapterPins.get(sessionId);
    const currentInstanceId = this.sessionRuntimeInstances.get(sessionId);
    if (pinnedAdapter !== adapter || currentInstanceId !== expectedPreviousInstanceId) {
      return false;
    }
    this.sessionRuntimeInstances.set(sessionId, nextInstanceId);
    const prevKey = `${sessionId}::${expectedPreviousInstanceId}`;
    const nextKey = `${sessionId}::${nextInstanceId}`;
    const prevPolicy = this.sessionRuntimePolicies.get(prevKey);
    if (prevPolicy !== undefined) {
      this.sessionRuntimePolicies.delete(prevKey);
      this.sessionRuntimePolicies.set(nextKey, prevPolicy);
    }
    const prevOwnerCheck = this.instanceOwnerCheckByKey.get(prevKey);
    if (prevOwnerCheck !== undefined) {
      this.instanceOwnerCheckByKey.delete(prevKey);
      this.instanceOwnerCheckByKey.set(nextKey, prevOwnerCheck);
    }
    const trackers = this.activeTurnInstanceTrackers.get(sessionId);
    const latestTurnSeq = this.latestTurnSeqBySession.get(sessionId);
    if (trackers) {
      for (const t of trackers) {
        if (
          t.adapter === adapter &&
          t.instanceId === expectedPreviousInstanceId &&
          t.turnSeq === latestTurnSeq
        ) {
          t.instanceId = nextInstanceId;
        }
      }
    }
    return true;
  }

  /**
   * Releases a session's adapter pin (strictly matching `expectedAdapter` and optional
   * `expectedInstanceId` so an older generation/instance can never evict a newer live pin)
   * and disposes any retired adapter once unreferenced.
   */
  unpinSessionAdapter(
    sessionId: string,
    expectedAdapter?: HarnessAdapter,
    expectedInstanceId?: string,
  ): void {
    const pinned = this.sessionAdapterPins.get(sessionId);
    if (!pinned) return;
    if (expectedAdapter && pinned !== expectedAdapter) return;
    if (
      expectedInstanceId !== undefined &&
      this.sessionRuntimeInstances.get(sessionId) !== expectedInstanceId
    ) {
      return;
    }
    const prevInst = this.sessionRuntimeInstances.get(sessionId);
    this.sessionAdapterPins.delete(sessionId);
    this.sessionRuntimeInstances.delete(sessionId);
    if (prevInst) {
      this.sessionRuntimePolicies.delete(`${sessionId}::${prevInst}`);
      this.instanceOwnerCheckByKey.delete(`${sessionId}::${prevInst}`);
    }
    this.lastHookBoundInstanceBySession.delete(sessionId);
    this.maybeDisposeRetiredAdapter(pinned);
  }

  /** Returns the pinned adapter for an existing session or the latest registered adapter for `harnessId`. */
  getAdapterForSession(sessionId: string, harnessId: HarnessId): HarnessAdapter | undefined {
    return this.sessionAdapterPins.get(sessionId) ?? this.adapters.get(harnessId);
  }

  /**
   * Acquires the session's adapter and holds an `inFlightAdapterOps` reference across the entire
   * async operation so a concurrent hot reload retires the generation safely instead of disposing
   * it mid-use.
   */
  async withSessionAdapter<T>(
    sessionId: string,
    harnessId: HarnessId,
    fn: (adapter: HarnessAdapter | undefined) => Promise<T>,
  ): Promise<T> {
    const adapter = this.getAdapterForSession(sessionId, harnessId);
    if (!adapter) {
      return fn(undefined);
    }
    this.beginAdapterOp(adapter);
    try {
      return await fn(adapter);
    } finally {
      this.endAdapterOp(adapter);
    }
  }

  /** Synchronizes enabled configured profiles while keeping pinned or in-flight generations alive until drained. */
  async syncConfiguredAdapters<TProfile extends { id: HarnessId; enabled: boolean }>(
    profiles: ReadonlyArray<TProfile>,
    createAdapter: (profile: TProfile, lifecycleHooks: RuntimeLifecycleHooks) => HarnessAdapter,
  ): Promise<void> {
    const disposals: Array<Promise<void>> = [];
    const pinnedSet = new Set(this.sessionAdapterPins.values());
    for (const id of this.syncedHarnessIds) {
      const existing = this.adapters.get(id);
      this.adapters.delete(id);
      if (existing) {
        const hasInFlight = (this.inFlightAdapterOps.get(existing) ?? 0) > 0;
        if (
          pinnedSet.has(existing) ||
          hasInFlight ||
          this.hasTaintedSessionsForAdapter(existing)
        ) {
          this.retiredAdapters.add(existing);
        } else if (!this.isRawAdapterActive(existing)) {
          const p = this.disposeAdapterOnce(existing);
          if (p) disposals.push(p);
        }
      }
    }
    this.syncedHarnessIds.clear();
    if (disposals.length > 0) {
      await Promise.all(disposals);
    }
    for (const [id, builtin] of this.builtinAdapters.entries()) {
      if (!this.adapters.has(id)) {
        this.adapters.set(id, builtin);
      }
    }
    for (const profile of profiles) {
      if (!profile.enabled) continue;
      let wrappedAdapter: HarnessAdapter | undefined;
      const adapter = createAdapter(
        profile,
        this.createRuntimeLifecycleHooks(() => wrappedAdapter),
      );
      wrappedAdapter = this.wrapAdapterWithSessionPinning(adapter, profile.id);
      this.adapters.set(profile.id, wrappedAdapter);
      this.syncedHarnessIds.add(profile.id);
    }
  }

  /** Registers an external/native HarnessAdapter without modifying the adapter driver contract. */
  registerAdapter(adapter: HarnessAdapter, harnessId: HarnessId): HarnessAdapter {
    const prev = this.adapters.get(harnessId);
    const wrapped = this.wrapAdapterWithSessionPinning(adapter, harnessId);
    this.adapters.set(harnessId, wrapped);
    if (prev && prev !== wrapped && !this.isRawAdapterActive(prev)) {
      this.retiredAdapters.add(prev);
    }
    return wrapped;
  }

  /** Unregisters a runtime HarnessAdapter cleanly by harnessId. */
  unregisterAdapter(harnessId: HarnessId): boolean {
    const prevBuiltin = this.builtinAdapters.get(harnessId);
    const prevActive = this.adapters.get(harnessId);
    this.builtinAdapters.delete(harnessId);
    this.syncedHarnessIds.delete(harnessId);
    const deleted = this.adapters.delete(harnessId);
    for (const displaced of new Set<HarnessAdapter>(
      [prevActive, prevBuiltin].filter((a): a is HarnessAdapter => Boolean(a)),
    )) {
      if (!this.isRawAdapterActive(displaced)) {
        this.retiredAdapters.add(displaced);
      }
    }
    return deleted;
  }

  /**
   * Registers a built-in native HarnessAdapter that remains active whenever no enabled profile
   * overrides `harnessId`, and is restored automatically after harness resyncs.
   */
  registerBuiltinAdapter(adapter: HarnessAdapter, harnessId: HarnessId): HarnessAdapter {
    const prevBuiltin = this.builtinAdapters.get(harnessId);
    const prevActive = !this.syncedHarnessIds.has(harnessId)
      ? this.adapters.get(harnessId)
      : undefined;
    const wrapped = this.wrapAdapterWithSessionPinning(adapter, harnessId);
    this.builtinAdapters.set(harnessId, wrapped);
    if (!this.syncedHarnessIds.has(harnessId)) {
      this.adapters.set(harnessId, wrapped);
    }
    for (const displaced of new Set<HarnessAdapter>(
      [prevActive, prevBuiltin].filter((a): a is HarnessAdapter => Boolean(a)),
    )) {
      if (displaced !== wrapped && !this.isRawAdapterActive(displaced)) {
        this.retiredAdapters.add(displaced);
      }
    }
    return wrapped;
  }

  getAdapter(harnessId: HarnessId): HarnessAdapter | undefined {
    return this.adapters.get(harnessId);
  }

  listAdapters(): Array<{ harnessId: HarnessId; adapter: HarnessAdapter }> {
    return [...this.adapters.entries()].map(([harnessId, adapter]) => ({ harnessId, adapter }));
  }

  listActiveAdapterValues(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  /** Disposes every active, built-in, retired, and tainted adapter exactly once during daemon shutdown. */
  async disposeAllAdapters(): Promise<void> {
    const allAdapters = new Set<HarnessAdapter>([
      ...this.adapters.values(),
      ...this.builtinAdapters.values(),
      ...this.retiredAdapters.values(),
    ]);
    for (const byAdapter of this.unterminatedTaintedSessions.values()) {
      for (const entry of byAdapter.values()) {
        allAdapters.add(entry.adapter);
      }
    }
    this.sessionAdapterPins.clear();
    this.sessionRuntimeInstances.clear();
    this.sessionRuntimePolicies.clear();
    this.instanceOwnerCheckByKey.clear();
    this.retiredAdapters.clear();
    this.unterminatedTaintedSessions.clear();
    this.adapters.clear();
    this.builtinAdapters.clear();
    this.syncedHarnessIds.clear();
    for (const adapter of allAdapters) {
      const p = this.disposeAdapterOnce(adapter);
      if (p) await p;
    }
  }
}
