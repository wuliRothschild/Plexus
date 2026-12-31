import type { ChildProcessWithoutNullStreams } from "node:child_process";

export interface SupervisedChildState {
  readonly record: { sessionId: string };
  readonly child: ChildProcessWithoutNullStreams;
  closingPromise?: Promise<void>;
}

/**
 * Single-source process lifecycle supervisor shared by all stdio/RPC harness drivers.
 * Tracks pre-commit pending spawns, coordinates single-flight per-state teardown promises,
 * retains states whose OS process exit was not yet confirmed, and propagates teardown
 * failures consistently across `terminateSession`, `cancelSession`, and `dispose`.
 */
export class RuntimeProcessSupervisor<TState extends SupervisedChildState> {
  private readonly pendingSpawns = new Map<string, Set<TState>>();
  private readonly closingSessions = new Map<string, Set<Promise<void>>>();
  private readonly unconfirmedExitStates = new Map<string, Set<TState>>();

  trackPendingSpawn(sessionId: string, state: TState): void {
    let set = this.pendingSpawns.get(sessionId);
    if (!set) {
      set = new Set();
      this.pendingSpawns.set(sessionId, set);
    }
    set.add(state);
  }

  untrackPendingSpawn(sessionId: string, state: TState): void {
    const set = this.pendingSpawns.get(sessionId);
    if (!set) return;
    set.delete(state);
    if (set.size === 0) {
      this.pendingSpawns.delete(sessionId);
    }
  }

  entriesPendingSpawns(): IterableIterator<[string, ReadonlySet<TState>]> {
    return this.pendingSpawns.entries();
  }

  drainPendingSpawns(sessionId: string): TState[] {
    const set = this.pendingSpawns.get(sessionId);
    if (!set) return [];
    this.pendingSpawns.delete(sessionId);
    return [...set];
  }

  getUnconfirmedExitStates(sessionId: string): readonly TState[] {
    const set = this.unconfirmedExitStates.get(sessionId);
    return set ? [...set] : [];
  }

  trackUnconfirmedExitState(state: TState): void {
    const sessionId = state.record.sessionId;
    let set = this.unconfirmedExitStates.get(sessionId);
    if (!set) {
      set = new Set();
      this.unconfirmedExitStates.set(sessionId, set);
    }
    if (set.has(state)) return;
    set.add(state);
    state.child.once("close", () => {
      this.untrackUnconfirmedExitState(state);
    });
  }

  untrackUnconfirmedExitState(state: TState): void {
    const sessionId = state.record.sessionId;
    const set = this.unconfirmedExitStates.get(sessionId);
    if (!set) return;
    set.delete(state);
    if (set.size === 0) {
      this.unconfirmedExitStates.delete(sessionId);
    }
  }

  trackClosingPromise(sessionId: string, promise: Promise<void>): Promise<void> {
    let set = this.closingSessions.get(sessionId);
    if (!set) {
      set = new Set();
      this.closingSessions.set(sessionId, set);
    }
    set.add(promise);
    const cleanup = () => {
      const cur = this.closingSessions.get(sessionId);
      if (cur) {
        cur.delete(promise);
        if (cur.size === 0) {
          this.closingSessions.delete(sessionId);
        }
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async awaitClosingSessions(
    sessionId: string,
    opts?: { swallowErrors?: boolean },
  ): Promise<void> {
    let hasErr = false;
    let firstErr: unknown;
    while (true) {
      const set = this.closingSessions.get(sessionId);
      if (!set || set.size === 0) break;
      const results = await Promise.allSettled([...set]);
      for (const r of results) {
        if (r.status === "rejected" && !hasErr) {
          hasErr = true;
          firstErr = r.reason;
        }
      }
    }
    if (hasErr && !opts?.swallowErrors) {
      throw firstErr;
    }
  }

  /**
   * Executes single-flight teardown for `state`. Concurrent callers receive the exact same
   * closing promise; if teardown fails while the child has not exited, `closingPromise` is
   * cleared and `state` is retained in `unconfirmedExitStates` so subsequent retries can kill it.
   */
  closeState(state: TState, runClose: () => Promise<void>): Promise<void> {
    if (state.closingPromise) {
      return state.closingPromise;
    }
    const wrapped = (async () => {
      this.untrackPendingSpawn(state.record.sessionId, state);
      try {
        await runClose();
        this.untrackUnconfirmedExitState(state);
      } catch (err) {
        if (state.child.exitCode === null && state.child.signalCode === null) {
          state.closingPromise = undefined;
          this.trackUnconfirmedExitState(state);
        }
        throw err;
      }
    })();
    const tracked = this.trackClosingPromise(state.record.sessionId, wrapped);
    state.closingPromise = tracked;
    return tracked;
  }

  /**
   * Closes all explicit targets plus any pending spawns and previously unconfirmed states for
   * `sessionId`, awaits all inflight closing promises for `sessionId`, and rethrows the first
   * failure strictly after every target settles.
   */
  async closeSessionTargets(
    sessionId: string,
    explicitTargets: Iterable<TState>,
    closeOne: (state: TState) => Promise<void>,
    opts?: { preservePendingSpawns?: boolean },
  ): Promise<void> {
    const targets = new Set<TState>(explicitTargets);
    if (opts?.preservePendingSpawns) {
      const pending = this.pendingSpawns.get(sessionId);
      if (pending) {
        for (const p of pending) targets.add(p);
      }
    } else {
      for (const p of this.drainPendingSpawns(sessionId)) {
        targets.add(p);
      }
    }
    for (const u of this.getUnconfirmedExitStates(sessionId)) {
      targets.add(u);
    }

    let hasErr = false;
    let firstErr: unknown;
    if (targets.size > 0) {
      const results = await Promise.allSettled([...targets].map((s) => closeOne(s)));
      for (const r of results) {
        if (r.status === "rejected" && !hasErr) {
          hasErr = true;
          firstErr = r.reason;
        }
      }
    }
    try {
      await this.awaitClosingSessions(sessionId);
    } catch (err) {
      if (!hasErr) {
        hasErr = true;
        firstErr = err;
      }
    }
    if (hasErr) {
      throw firstErr;
    }
  }

  /** Best-effort shutdown across every active, pending, unconfirmed, and inflight closing state. */
  async disposeAll(
    activeStates: Iterable<TState>,
    closeOne: (state: TState) => Promise<void>,
  ): Promise<void> {
    const targets = new Set<TState>(activeStates);
    for (const pending of this.pendingSpawns.values()) {
      for (const p of pending) targets.add(p);
    }
    this.pendingSpawns.clear();
    for (const unconfirmed of this.unconfirmedExitStates.values()) {
      for (const u of unconfirmed) targets.add(u);
    }
    this.unconfirmedExitStates.clear();
    await Promise.allSettled([...targets].map((s) => closeOne(s)));
    while (this.closingSessions.size > 0) {
      const inflight = [...this.closingSessions.values()].flatMap((set) => [...set]);
      if (inflight.length === 0) break;
      await Promise.allSettled(inflight);
    }
  }
}
