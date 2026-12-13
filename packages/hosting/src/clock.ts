/**
 * Time as the supervisor sees it: a clock with timers, so backoff, health gates, drains and lifetimes can be
 * driven deterministically in tests (`FakeClock` in `testing/`) and by real timers in production.
 */
export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
  /** Runs `fn` once after `ms`; the returned function cancels it. */
  timer(ms: number, fn: () => void): () => void;
  /** Resolves after `ms`. */
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  timer(ms, fn) {
    // setTimeout cannot hold more than about 24.8 days; every timer here is far shorter.
    const handle = setTimeout(fn, Math.max(0, Math.min(ms, 2_147_483_000)));
    handle.unref?.();
    return () => clearTimeout(handle);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

/** Serializes async work: one task at a time, in call order, a failed task never blocks the next. */
export class Mutex {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}
