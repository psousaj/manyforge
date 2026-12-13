/** In-memory throttles for the OAuth endpoints. Single node, so process memory is the right scope. */

const MINUTE_MS = 60_000;

/**
 * Fixed-window counter per key. Memory is bounded: past `maxKeys` expired windows are dropped, and if
 * that is not enough the oldest keys are evicted (an attacker flooding keys can only reset buckets of
 * keys it does not control the traffic of, never raise a limit for its own).
 */
export class WindowLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #maxKeys: number;
  readonly #windows = new Map<string, { count: number; resetAt: number }>();

  constructor(options: { readonly limit: number; readonly windowMs: number; readonly now: () => number; readonly maxKeys?: number }) {
    this.#limit = options.limit;
    this.#windowMs = options.windowMs;
    this.#now = options.now;
    this.#maxKeys = options.maxKeys ?? 10_000;
  }

  /** Counts one hit. `undefined` when allowed, otherwise the seconds until the window ends. */
  hit(key: string): number | undefined {
    const now = this.#now();
    let entry = this.#windows.get(key);
    if (entry === undefined || entry.resetAt <= now) {
      if (this.#windows.size >= this.#maxKeys) this.#makeRoom(now);
      entry = { count: 0, resetAt: now + this.#windowMs };
      this.#windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count > this.#limit ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : undefined;
  }

  #makeRoom(now: number): void {
    for (const [key, entry] of this.#windows) if (entry.resetAt <= now) this.#windows.delete(key);
    while (this.#windows.size >= this.#maxKeys) {
      const oldest = this.#windows.keys().next();
      if (oldest.done) break;
      this.#windows.delete(oldest.value);
    }
  }
}

export type LoginThrottleOptions = {
  readonly now: () => number;
  /** Failures inside `windowMs` that lock the login. Default 5. */
  readonly maxFailures?: number;
  /** Default 15 minutes. */
  readonly windowMs?: number;
  /** First lockout duration; each further lockout doubles it. Default 15 minutes. */
  readonly baseLockMs?: number;
  /** Cap of the doubling. Default 24 hours. */
  readonly maxLockMs?: number;
};

/**
 * Global lockout of the one operator login: `maxFailures` wrong passwords within `windowMs` lock it for
 * `baseLockMs`, then 2x, 4x, ... up to `maxLockMs`. While locked even the right password is refused
 * (nothing is verified, so the lock leaks nothing). A success resets everything; so does 24 hours
 * without a lockout. It is global on purpose: there is one operator, and a distributed guesser must
 * not get a fresh budget per address.
 */
export class LoginThrottle {
  readonly #now: () => number;
  readonly #maxFailures: number;
  readonly #windowMs: number;
  readonly #baseLockMs: number;
  readonly #maxLockMs: number;
  #failures: number[] = [];
  #level = 0;
  #lockedUntil = 0;

  constructor(options: LoginThrottleOptions) {
    this.#now = options.now;
    this.#maxFailures = options.maxFailures ?? 5;
    this.#windowMs = options.windowMs ?? 15 * MINUTE_MS;
    this.#baseLockMs = options.baseLockMs ?? 15 * MINUTE_MS;
    this.#maxLockMs = options.maxLockMs ?? 24 * 60 * MINUTE_MS;
  }

  /** Seconds the login stays locked, or 0. */
  lockedForSeconds(): number {
    const left = this.#lockedUntil - this.#now();
    return left > 0 ? Math.ceil(left / 1000) : 0;
  }

  /** Records a wrong password. Returns the new lock duration in ms when this failure locked the login. */
  recordFailure(at: number = this.#now()): { readonly lockMs: number } | undefined {
    if (this.#level > 0 && at - this.#lockedUntil >= this.#maxLockMs) this.#level = 0;
    this.#failures = this.#failures.filter((time) => at - time < this.#windowMs);
    this.#failures.push(at);
    if (this.#failures.length < this.#maxFailures) return undefined;
    const lockMs = Math.min(this.#maxLockMs, this.#baseLockMs * 2 ** this.#level);
    this.#level += 1;
    this.#lockedUntil = at + lockMs;
    this.#failures = [];
    return { lockMs };
  }

  recordSuccess(): void {
    this.#failures = [];
    this.#level = 0;
    this.#lockedUntil = 0;
  }
}

export type LoginThrottlesOptions = LoginThrottleOptions & {
  /** Failures from all buckets together, within `globalWindowMs`, that lock every bucket. Default 50. */
  readonly globalCeiling?: number;
  /** Default 1 hour. */
  readonly globalWindowMs?: number;
  /** Buckets remembered at once. Default 10 000. */
  readonly maxBuckets?: number;
};

/**
 * Login lockout per address bucket, plus a much higher global ceiling.
 *
 * Each bucket (the caller's network bucket, or `unknown`) has its own `LoginThrottle`: 5 failures in 15
 * minutes lock that bucket for 15 minutes, doubling up to 24 hours. A guesser therefore locks out only its
 * own bucket, never the operator's. Distributed guessing is bounded by the ceiling: `globalCeiling`
 * failures within `globalWindowMs`, from any buckets, refuse every login until enough of them age out. An
 * operator unlock (`reset`) clears all of it. Memory is bounded: past `maxBuckets` the oldest bucket that
 * is not locked is dropped.
 */
export class LoginThrottles {
  readonly #now: () => number;
  readonly #options: LoginThrottleOptions;
  readonly #ceiling: number;
  readonly #windowMs: number;
  readonly #maxBuckets: number;
  readonly #buckets = new Map<string, LoginThrottle>();
  #failures: number[] = [];

  constructor(options: LoginThrottlesOptions) {
    this.#now = options.now;
    this.#options = options;
    this.#ceiling = options.globalCeiling ?? 50;
    this.#windowMs = options.globalWindowMs ?? 60 * MINUTE_MS;
    this.#maxBuckets = options.maxBuckets ?? 10_000;
  }

  #bucket(key: string): LoginThrottle {
    let throttle = this.#buckets.get(key);
    if (throttle === undefined) {
      if (this.#buckets.size >= this.#maxBuckets) {
        for (const [name, candidate] of this.#buckets) {
          if (candidate.lockedForSeconds() === 0) {
            this.#buckets.delete(name);
            break;
          }
        }
      }
      throttle = new LoginThrottle(this.#options);
      this.#buckets.set(key, throttle);
    }
    return throttle;
  }

  /** Seconds a login from `key` stays refused: its own lock or the global ceiling, whichever is longer. */
  lockedForSeconds(key: string): number {
    const own = this.#buckets.get(key)?.lockedForSeconds() ?? 0;
    return Math.max(own, this.#globalLockedSeconds());
  }

  #globalLockedSeconds(): number {
    const now = this.#now();
    this.#failures = this.#failures.filter((time) => now - time < this.#windowMs);
    if (this.#failures.length < this.#ceiling) return 0;
    // The earliest failures that must age out for the count to fall below the ceiling.
    const releasing = this.#failures[this.#failures.length - this.#ceiling] as number;
    return Math.max(1, Math.ceil((releasing + this.#windowMs - now) / 1000));
  }

  /** Records a wrong password from `key`. Returns the bucket's new lock duration when this failure locked it. */
  recordFailure(key: string, at: number = this.#now()): { readonly lockMs: number } | undefined {
    this.#failures = this.#failures.filter((time) => at - time < this.#windowMs);
    this.#failures.push(at);
    return this.#bucket(key).recordFailure(at);
  }

  /** A correct password from `key` clears that bucket only. */
  recordSuccess(key: string): void {
    this.#buckets.get(key)?.recordSuccess();
  }

  /** Operator unlock: forget every failure and every lock. */
  reset(): void {
    this.#buckets.clear();
    this.#failures = [];
  }
}

/** Runs async jobs one at a time and refuses new ones past `maxWaiting`, so password hashing cannot pile up. */
export class SingleFlight {
  readonly #maxWaiting: number;
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;

  constructor(maxWaiting: number) {
    this.#maxWaiting = maxWaiting;
  }

  /** `undefined` when too many jobs are already queued. */
  run<T>(job: () => Promise<T>): Promise<T> | undefined {
    if (this.#pending > this.#maxWaiting) return undefined;
    this.#pending += 1;
    const result = this.#tail.then(job, job);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.#pending -= 1;
    });
  }
}
