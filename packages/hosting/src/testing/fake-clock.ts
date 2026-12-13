import type { Clock } from "../clock";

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
  async settle(): Promise<void> {
    for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async advance(ms: number): Promise<void> {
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
      await this.settle();
    }
    this.#now = target;
    await this.settle();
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
