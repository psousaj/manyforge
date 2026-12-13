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

export type Lane = "normal" | "high";

type Job = { readonly task: () => Promise<unknown>; readonly resolve: (value: unknown) => void; readonly reject: (error: unknown) => void };

/**
 * Serializes async work: one task at a time; within a lane in call order. A `high` task is taken before any queued
 * `normal` one (it never preempts the task that is running), so recovery work is not stuck behind a queue of
 * provisioning. A failed task never blocks the next.
 */
export class Mutex {
  #running = false;
  readonly #lanes: Record<Lane, Job[]> = { high: [], normal: [] };

  run<T>(task: () => Promise<T>, lane: Lane = "normal"): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#lanes[lane].push({ task, resolve: resolve as (value: unknown) => void, reject });
      this.#next();
    });
  }

  #next(): void {
    if (this.#running) return;
    const job = this.#lanes.high.shift() ?? this.#lanes.normal.shift();
    if (job === undefined) return;
    this.#running = true;
    // A microtask first, like a chained promise: the caller's `run` returns before the task starts.
    void Promise.resolve()
      .then(job.task)
      .then(job.resolve, job.reject)
      .finally(() => {
        this.#running = false;
        this.#next();
      });
  }
}
