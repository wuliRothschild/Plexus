export interface ClockTimerHandle {
  readonly id: unknown;
}

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof globalThis.setTimeout>;
  clearTimeout(handle: ReturnType<typeof globalThis.setTimeout>): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      if (ms <= 0) {
        resolve();
        return;
      }
      const timer = globalThis.setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        globalThis.clearTimeout(timer);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

interface ScheduledTimer {
  id: number;
  fireAt: number;
  fn: () => void;
}

/** Deterministic injectable clock for zero-sleep unit tests. */
export class ManualClock implements Clock {
  private currentMs: number;
  private nextTimerId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(ms: number): void {
    const target = this.currentMs + Math.max(0, ms);
    while (true) {
      const due = [...this.timers.values()]
        .filter((t) => t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
      const next = due[0];
      if (!next) break;
      this.currentMs = Math.max(this.currentMs, next.fireAt);
      this.timers.delete(next.id);
      next.fn();
    }
    this.currentMs = Math.max(this.currentMs, target);
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const id = this.nextTimerId++;
      const onAbort = () => {
        this.timers.delete(id);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      this.timers.set(id, {
        id,
        fireAt: this.currentMs + ms,
        fn: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> {
    const id = this.nextTimerId++;
    this.timers.set(id, {
      id,
      fireAt: this.currentMs + Math.max(0, ms),
      fn,
    });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof globalThis.setTimeout>): void {
    this.timers.delete(Number(handle));
  }
}
