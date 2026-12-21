import type { Clock } from "../clock";

const SETTLE_ROUNDS = 25;

/**
 * A manual clock for tests (tests only). `advance` moves time forward, firing due timers in order and letting the
 * promise continuations they trigger settle before the next one; `until` drives time while a promise is pending.
 */
export class FakeClock implements Clock {
  #now: number;
  #seq = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();

  constructor(start = 1_800_000_000_000) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  timer(ms: number, fn: () => void): () => void {
    const id = this.#seq++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), fn });
    return () => void this.#timers.delete(id);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => void this.timer(ms, resolve));
  }

  get pendingTimers(): number {
    return this.#timers.size;
  }

  /** Lets queued microtasks and I/O callbacks run (the supervisor's chains are made of them). */
  async settle(rounds = SETTLE_ROUNDS): Promise<void> {
    if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`settleRounds must be a positive integer, got ${rounds}`);
    for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  /**
   * Moves time forward by `ms`, firing the due timers in order and settling after each. `settleRounds` is how many
   * immediate hops each fired timer is given to finish its chain (default 25, enough for chains with real I/O).
   * A long idle stretch of nothing but periodic timers (the 15 s liveness check, over a day: thousands of firings)
   * can pass `settleRounds: 1`: a chain of promise continuations is done within one hop, so the period stays exact,
   * and the cost is no longer 25 hops per firing. Never use it across a moment that does real work (an expiry, a
   * rollout, a destroy): advance up to it coarsely, then step over it with the default. The call's own leading and
   * trailing settles always use the full default.
   */
  async advance(ms: number, options: { readonly settleRounds?: number } = {}): Promise<void> {
    const rounds = options.settleRounds ?? SETTLE_ROUNDS;
    if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`settleRounds must be a positive integer, got ${rounds}`);
    const target = this.#now + ms;
    await this.settle();
    for (;;) {
      let next: { id: number; at: number } | undefined;
      for (const [id, timer] of this.#timers) if (timer.at <= target && (next === undefined || timer.at < next.at)) next = { id, at: timer.at };
      if (next === undefined) break;
      const timer = this.#timers.get(next.id);
      this.#timers.delete(next.id);
      this.#now = Math.max(this.#now, next.at);
      timer?.fn();
      await this.settle(rounds);
    }
    this.#now = target;
    await this.settle();
  }

  /**
   * `advance(ms)` for a long wait whose first part is idle (only periodic timers due): all but the last `tailMs` is
   * advanced with `settleRounds: 1`, then the tail with the default settle, so whatever happens at the end of the
   * wait (an expiry, a recycle) is settled exactly as `advance` would. The target time and the order of firings are the same.
   */
  async advanceIdle(ms: number, tailMs = 30 * 60 * 1000): Promise<void> {
    const idle = ms - tailMs;
    if (idle > 0) await this.advance(idle, { settleRounds: 1 });
    await this.advance(Math.min(ms, tailMs));
  }

  /** Advances in `stepMs` steps until `promise` settles (at most `maxMs` of fake time), then returns its result. */
  async until<T>(promise: Promise<T>, options: { stepMs?: number; maxMs?: number } = {}): Promise<T> {
    const step = options.stepMs ?? 250;
    const max = options.maxMs ?? 10 * 60 * 1000;
    let settled = false;
    let value: T | undefined;
    let error: unknown;
    let failed = false;
    promise.then(
      (v) => {
        settled = true;
        value = v;
      },
      (e: unknown) => {
        settled = true;
        failed = true;
        error = e;
      },
    );
    for (let waited = 0; !settled && waited <= max; waited += step) await this.advance(step);
    if (!settled) throw new Error(`promise still pending after ${max} ms of fake time`);
    if (failed) throw error;
    return value as T;
  }
}
