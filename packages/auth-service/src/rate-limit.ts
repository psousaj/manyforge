/**
 * Rate-limit state that lives for the whole process, independent of any Better Auth instance.
 * Instances are evicted and rebuilt (LRU, idle, config change); if counters lived inside an
 * instance, evicting it would reset the limits, so an attacker could force that. Both structures
 * here are bounded in memory.
 */

export type RateLimitRule = { readonly window: number; readonly max: number };
export type RateLimitDecision = { allowed: boolean; retryAfter: number | null };
/** What Better Auth's `rateLimit.customStorage` expects. */
export type RateLimitStorage = {
  consume(key: string, rule: RateLimitRule): Promise<RateLimitDecision>;
};

export const DEFAULT_RATE_LIMIT_ENTRIES = 100_000;

type Counter = { count: number; lastRequest: number; expiresAt: number };

/**
 * Fixed-window counters keyed `<projectId>:<key>` (Better Auth's key is `<ip>|<path>`). Same
 * decision as Better Auth's own in-memory storage (`window` seconds counted from the last allowed
 * request; a denied request does not extend the window), but shared across instances.
 *
 * **Fail closed when full.** A live counter is never evicted to make room (that would let a flood of
 * distinct keys reset the limit of the key it wants to abuse). Expired counters are swept, at most
 * once a second, and while the table is still full of live ones a request with a *new* key is denied
 * (`retryAfter` is the rule's window); requests for keys that already have a counter are unaffected.
 * Reaching that point takes `maxEntries` distinct live keys, which the per-project token buckets in
 * front make a sustained flood of many projects.
 */
export class ProcessRateLimiter {
  readonly #counters = new Map<string, Counter>();
  readonly #max: number;
  readonly #clock: () => number;
  #lastSweep = Number.NEGATIVE_INFINITY;

  constructor(options: { readonly maxEntries?: number; readonly clock?: () => number } = {}) {
    this.#max = options.maxEntries ?? DEFAULT_RATE_LIMIT_ENTRIES;
    this.#clock = options.clock ?? Date.now;
  }

  get size(): number {
    return this.#counters.size;
  }

  /** The storage one project's Better Auth instance is given. */
  storageFor(projectId: string): RateLimitStorage {
    return { consume: (key, rule) => Promise.resolve(this.consume(projectId, key, rule)) };
  }

  consume(projectId: string, key: string, rule: RateLimitRule): RateLimitDecision {
    const now = this.#clock();
    const id = `${projectId}:${key}`;
    const windowMs = rule.window * 1000;
    const data = this.#counters.get(id);
    const live = data !== undefined && now < data.expiresAt ? data : undefined;

    if (live === undefined || now - live.lastRequest >= windowMs) {
      if (data === undefined && this.#counters.size >= this.#max && !this.#makeRoom(now)) {
        return { allowed: false, retryAfter: Math.max(1, Math.ceil(rule.window)) };
      }
      this.#counters.delete(id);
      this.#counters.set(id, { count: 1, lastRequest: now, expiresAt: now + windowMs });
      return { allowed: true, retryAfter: null };
    }
    if (live.count >= rule.max) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((live.lastRequest + windowMs - now) / 1000)) };
    }
    this.#counters.delete(id);
    this.#counters.set(id, { count: live.count + 1, lastRequest: now, expiresAt: now + windowMs });
    return { allowed: true, retryAfter: null };
  }

  /** Sweeps expired counters (rate-limited, so a full table cannot be used to burn CPU). */
  #makeRoom(now: number): boolean {
    if (now - this.#lastSweep >= 1000) {
      this.#lastSweep = now;
      for (const [key, value] of this.#counters) if (now >= value.expiresAt) this.#counters.delete(key);
    }
    return this.#counters.size < this.#max;
  }
}

/**
 * Token buckets of `perSecond` tokens (burst = `perSecond`), one per key. Used by ManyForge in
 * front of Better Auth, which only limits per client address and path: a bucket per project keeps
 * one project from monopolising the shared PostgreSQL connections, and a bucket per (project,
 * client) keeps one client from draining the project's.
 *
 * The map is bounded and fails closed. Only a bucket that has been idle long enough to be full again
 * is dropped to make room (that loses nothing); if every bucket is in recent use the new key is
 * refused.
 */
export class TokenBuckets {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  readonly #perSecond: number;
  readonly #maxKeys: number;
  readonly #clock: () => number;

  constructor(options: { readonly perSecond: number; readonly maxKeys?: number; readonly clock?: () => number }) {
    this.#perSecond = options.perSecond;
    this.#maxKeys = options.maxKeys ?? 4096;
    this.#clock = options.clock ?? Date.now;
  }

  /** True when a request may proceed (and consumes a token). */
  take(key: string): boolean {
    const now = this.#clock();
    const existing = this.#buckets.get(key);
    if (existing === undefined && this.#buckets.size >= this.#maxKeys && !this.#dropIdle(now)) return false;
    const bucket = existing ?? { tokens: this.#perSecond, at: now };
    const refilled = Math.min(this.#perSecond, bucket.tokens + Math.max(0, now - bucket.at) * (this.#perSecond / 1000));
    const allowed = refilled >= 1;
    this.#buckets.delete(key); // re-insert: insertion order is recency order
    this.#buckets.set(key, { tokens: allowed ? refilled - 1 : refilled, at: now });
    return allowed;
  }

  /** Drops the least recently used bucket if it has refilled completely. */
  #dropIdle(now: number): boolean {
    const oldest = this.#buckets.entries().next().value as [string, { tokens: number; at: number }] | undefined;
    if (oldest === undefined) return true;
    const [key, bucket] = oldest;
    const full = bucket.tokens + Math.max(0, now - bucket.at) * (this.#perSecond / 1000) >= this.#perSecond;
    if (!full) return false;
    this.#buckets.delete(key);
    return true;
  }
}

/**
 * The key a client's bucket is kept under: the address itself for IPv4, the /64 for IPv6 (as Better
 * Auth does), so one host cannot spread over its whole prefix to get a bucket per address.
 */
export function clientBucketKey(ip: string | null): string {
  if (ip === null || !ip.includes(":")) return ip ?? "unknown";
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => group.padStart(4, "0")).join(":")}::/64`;
}
