interface LaneEntry {
  tail: Promise<void>;
  pending: number;
}

/**
 * Serializes asynchronous operations per lane key (e.g., `session:<id>`) in strict FIFO order
 * so prompt turns, steers, wakeups, and git checkpoints never race.
 */
export class SessionLaneRegistry implements AsyncDisposable {
  private readonly lanes = new Map<string, LaneEntry>();
  private disposed = false;

  enqueue<T>(
    key: string,
    fn: () => Promise<T> | T,
    opts: { signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error("SessionLaneRegistry has been disposed"));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(opts.signal.reason ?? new DOMException("Aborted", "AbortError"));
    }

    const entry = this.lanes.get(key) ?? { tail: Promise.resolve(), pending: 0 };
    entry.pending += 1;
    this.lanes.set(key, entry);

    const runPromise = entry.tail.then(async () => {
      if (this.disposed) {
        throw new Error("SessionLaneRegistry has been disposed");
      }
      if (opts.signal?.aborted) {
        throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      return await fn();
    });

    // Advance the chain regardless of resolution or rejection so one failure never blocks the lane.
    entry.tail = runPromise.then(
      () => undefined,
      () => undefined,
    );

    return runPromise.finally(() => {
      entry.pending -= 1;
      if (entry.pending === 0 && this.lanes.get(key) === entry) {
        this.lanes.delete(key);
      }
    });
  }

  pendingCount(key: string): number {
    return this.lanes.get(key)?.pending ?? 0;
  }

  async drain(key: string): Promise<void> {
    while (true) {
      const entry = this.lanes.get(key);
      if (!entry) return;
      await entry.tail;
      if (this.lanes.get(key)?.pending === 0 || !this.lanes.has(key)) return;
    }
  }

  async drainAll(): Promise<void> {
    while (this.lanes.size > 0) {
      const currentTails = [...this.lanes.values()].map((e) => e.tail);
      await Promise.allSettled(currentTails);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.drainAll();
    this.lanes.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
