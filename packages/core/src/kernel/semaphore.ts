export interface PoolPermit extends AsyncDisposable {
  readonly pool: string;
  release(): void;
}

interface PoolWaiter {
  limit: number;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface PoolBucket {
  active: number;
  waiters: PoolWaiter[];
}

/**
 * FIFO semaphore registry enforcing per-pool concurrency limits (e.g., quota-capped models)
 * with AbortSignal cancellation and `await using` permit cleanup.
 */
export class ResourcePoolRegistry implements AsyncDisposable {
  private readonly pools = new Map<string, PoolBucket>();
  private disposed = false;

  private getOrCreate(pool: string): PoolBucket {
    let bucket = this.pools.get(pool);
    if (!bucket) {
      bucket = { active: 0, waiters: [] };
      this.pools.set(pool, bucket);
    }
    return bucket;
  }

  private pump(pool: string): void {
    const bucket = this.pools.get(pool);
    if (!bucket) return;
    let i = 0;
    while (i < bucket.waiters.length) {
      const next = bucket.waiters[i]!;
      if (bucket.active < next.limit) {
        bucket.waiters.splice(i, 1);
        bucket.active += 1;
        next.resolve();
        continue;
      }
      i += 1;
    }
    if (bucket.active === 0 && bucket.waiters.length === 0) {
      this.pools.delete(pool);
    }
  }

  private createPermit(pool: string): PoolPermit {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const bucket = this.pools.get(pool);
      if (!bucket) return;
      bucket.active = Math.max(0, bucket.active - 1);
      this.pump(pool);
    };
    return {
      pool,
      release,
      [Symbol.asyncDispose]: async () => {
        release();
      },
    };
  }

  async acquire(pool: string, limit: number, signal?: AbortSignal): Promise<PoolPermit> {
    if (this.disposed) {
      throw new Error("ResourcePoolRegistry has been disposed");
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(`Pool limit for "${pool}" must be a positive integer, got ${limit}`);
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    const bucket = this.getOrCreate(pool);
    if (bucket.active < limit && !bucket.waiters.some((w) => bucket.active < w.limit)) {
      bucket.active += 1;
      return this.createPermit(pool);
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: PoolWaiter = {
        limit,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = bucket.waiters.indexOf(waiter);
        if (idx !== -1) bucket.waiters.splice(idx, 1);
        this.pump(pool);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      bucket.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    return this.createPermit(pool);
  }

  async within<T>(
    pool: string,
    limit: number,
    fn: () => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    await using _permit = await this.acquire(pool, limit, signal);
    return await fn();
  }

  activeCount(pool: string): number {
    return this.pools.get(pool)?.active ?? 0;
  }

  queuedCount(pool: string): number {
    return this.pools.get(pool)?.waiters.length ?? 0;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const bucket of this.pools.values()) {
      for (const waiter of bucket.waiters.splice(0)) {
        waiter.reject(new Error("ResourcePoolRegistry has been disposed"));
      }
    }
    this.pools.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
