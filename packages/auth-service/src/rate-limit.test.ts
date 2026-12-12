import { describe, expect, test } from "bun:test";
import { clientBucketKey, ProcessRateLimiter, TokenBuckets } from "./rate-limit";

describe("ProcessRateLimiter", () => {
  test("allows max requests per window, then denies with a retry time; a denial does not extend the window", () => {
    let now = 1_000_000;
    const limiter = new ProcessRateLimiter({ clock: () => now });
    const rule = { window: 10, max: 3 };
    for (let i = 0; i < 3; i++) expect(limiter.consume("p", "ip|/sign-in/email", rule).allowed).toBe(true);
    now += 4_000;
    const denied = limiter.consume("p", "ip|/sign-in/email", rule);
    expect(denied).toEqual({ allowed: false, retryAfter: 6 - 0 });
    now += 5_999;
    expect(limiter.consume("p", "ip|/sign-in/email", rule).allowed).toBe(false);
    now += 1;
    expect(limiter.consume("p", "ip|/sign-in/email", rule).allowed).toBe(true);
  });

  test("projects and keys are independent", () => {
    const limiter = new ProcessRateLimiter({ clock: () => 5 });
    const rule = { window: 10, max: 1 };
    expect(limiter.consume("a", "k", rule).allowed).toBe(true);
    expect(limiter.consume("a", "k", rule).allowed).toBe(false);
    expect(limiter.consume("b", "k", rule).allowed).toBe(true);
    expect(limiter.consume("a", "other", rule).allowed).toBe(true);
  });

  test("storage objects of one project share counters, which is what makes limits survive instance eviction", async () => {
    const limiter = new ProcessRateLimiter({ clock: () => 5 });
    const first = limiter.storageFor("a");
    const second = limiter.storageFor("a"); // a rebuilt instance gets a new storage object
    const rule = { window: 10, max: 1 };
    expect((await first.consume("k", rule)).allowed).toBe(true);
    expect((await second.consume("k", rule)).allowed).toBe(false);
  });

  test("when full it fails closed: live counters are never evicted, new keys are denied, existing keys keep counting", () => {
    let now = 0;
    const limiter = new ProcessRateLimiter({ maxEntries: 3, clock: () => now });
    const rule = { window: 10, max: 2 };
    for (const key of ["1", "2", "3"]) expect(limiter.consume("p", key, rule).allowed).toBe(true);
    expect(limiter.size).toBe(3);

    // A fourth key is refused, with the rule's window as the retry hint, and nothing was dropped.
    expect(limiter.consume("p", "4", rule)).toEqual({ allowed: false, retryAfter: 10 });
    expect(limiter.size).toBe(3);
    // The live counters are intact: key 1 has used one of two and is then limited, as if nothing happened.
    expect(limiter.consume("p", "1", rule).allowed).toBe(true);
    expect(limiter.consume("p", "1", rule).allowed).toBe(false);
    // Flooding new keys never resets the key it wants to abuse.
    for (let i = 0; i < 20; i++) limiter.consume("p", `flood${i}`, rule);
    expect(limiter.consume("p", "1", rule).allowed).toBe(false);
    expect(limiter.size).toBe(3);

    // Once the counters expire (and the sweep, at most once a second, runs) there is room again.
    now += 11_000;
    expect(limiter.consume("p", "4", rule).allowed).toBe(true);
    expect(limiter.size).toBe(1);
  });

  test("a full table does not sweep on every request", () => {
    let now = 0;
    const limiter = new ProcessRateLimiter({ maxEntries: 2, clock: () => now });
    const rule = { window: 1, max: 5 };
    limiter.consume("p", "a", rule);
    limiter.consume("p", "b", rule);
    now += 1_001; // both expired
    expect(limiter.consume("p", "c", rule).allowed).toBe(true); // sweeps
    expect(limiter.size).toBe(1);
    limiter.consume("p", "d", rule);
    now += 500; // nothing expired; the next sweep is not due, and the table is full of live counters
    expect(limiter.consume("p", "e", rule).allowed).toBe(false);
  });
});

describe("TokenBuckets", () => {
  test("a burst of perSecond passes, the next request is refused, and tokens refill over time", () => {
    let now = 0;
    const buckets = new TokenBuckets({ perSecond: 50, clock: () => now });
    for (let i = 0; i < 50; i++) expect(buckets.take("p")).toBe(true);
    expect(buckets.take("p")).toBe(false);
    expect(buckets.take("other")).toBe(true);
    now += 100; // 5 tokens
    for (let i = 0; i < 5; i++) expect(buckets.take("p")).toBe(true);
    expect(buckets.take("p")).toBe(false);
    now += 60_000; // never more than one second's worth
    for (let i = 0; i < 50; i++) expect(buckets.take("p")).toBe(true);
    expect(buckets.take("p")).toBe(false);
  });

  test("the map is bounded and fails closed: only fully refilled idle buckets are dropped to make room", () => {
    let now = 0;
    const buckets = new TokenBuckets({ perSecond: 2, maxKeys: 2, clock: () => now });
    expect(buckets.take("a")).toBe(true);
    expect(buckets.take("b")).toBe(true);
    // Full of recently used buckets: a new key is refused (and nothing was evicted).
    expect(buckets.take("c")).toBe(false);
    expect(buckets.take("a")).toBe(true); // a still has its second token...
    expect(buckets.take("a")).toBe(false); // ...and is then empty: its state was not reset
    now += 1_000; // everything has refilled
    expect(buckets.take("c")).toBe(true); // the least recently used idle bucket made room
  });
});

describe("clientBucketKey", () => {
  test("IPv4 is the address; IPv6 collapses to its /64; no address shares one bucket", () => {
    expect(clientBucketKey("203.0.113.7")).toBe("203.0.113.7");
    expect(clientBucketKey("2001:db8:1:2:3:4:5:6")).toBe("2001:0db8:0001:0002::/64");
    expect(clientBucketKey("2001:db8:1:2::9")).toBe("2001:0db8:0001:0002::/64");
    expect(clientBucketKey("2001:db8::1")).toBe("2001:0db8:0000:0000::/64");
    expect(clientBucketKey("::1")).toBe("0000:0000:0000:0000::/64");
    expect(clientBucketKey(null)).toBe("unknown");
  });
});
