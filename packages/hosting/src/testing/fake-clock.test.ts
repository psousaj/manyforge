import { describe, expect, test } from "bun:test";
import { FakeClock } from "./fake-clock";

/** A periodic job like the supervisor's liveness check: fires, awaits a promise hop, then re-arms from the time it ran. */
function periodic(clock: FakeClock, everyMs: number, ran: number[]): void {
  const arm = () =>
    clock.timer(everyMs, () => {
      ran.push(clock.now());
      void Promise.resolve()
        .then(() => undefined)
        .then(arm);
    });
  arm();
}

describe("FakeClock.advance settle rounds", () => {
  test("counts the immediate hops a settle spends, so a coarse stretch is bounded by its rounds, not the default 25", async () => {
    const clock = new FakeClock();
    const ran: number[] = [];
    periodic(clock, 15_000, ran);
    const originalSetImmediate = globalThis.setImmediate;
    let hops = 0;
    globalThis.setImmediate = ((fn: () => void) => {
      hops++;
      return originalSetImmediate(fn);
    }) as typeof setImmediate;
    try {
      await clock.advance(60 * 60 * 1000, { settleRounds: 1 });
    } finally {
      globalThis.setImmediate = originalSetImmediate;
    }
    expect(ran).toHaveLength(240);
    // one hop per fired timer, plus the leading and trailing full settles of the call
    expect(hops).toBe(240 + 2 * 25);
  });

  test("a coarse advance keeps the period exact for chains made of promise continuations", async () => {
    const clock = new FakeClock();
    const start = clock.now();
    const ran: number[] = [];
    periodic(clock, 15_000, ran);
    await clock.advance(24 * 60 * 60 * 1000, { settleRounds: 1 });
    expect(ran).toHaveLength(5760);
    expect(ran.map((at) => at - start)).toEqual(Array.from({ length: 5760 }, (_, i) => (i + 1) * 15_000));
    expect(clock.now()).toBe(start + 24 * 60 * 60 * 1000);
  });

  test("the default still lets a chain that needs several immediate hops finish before the next timer", async () => {
    const clock = new FakeClock();
    const log: string[] = [];
    clock.timer(1_000, () => {
      void (async () => {
        for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
        log.push(`chain@${clock.now()}`);
      })();
    });
    clock.timer(2_000, () => log.push(`next@${clock.now()}`));
    const start = clock.now();
    await clock.advance(2_000);
    expect(log).toEqual([`chain@${start + 1_000}`, `next@${start + 2_000}`]);
  });

  test("advanceIdle reaches the same time and firings as advance, and settles the tail with the full default", async () => {
    const clock = new FakeClock();
    const start = clock.now();
    const ran: number[] = [];
    periodic(clock, 15_000, ran);
    const tail: string[] = [];
    // a chain that needs several immediate hops, due inside the tail: the full settle must let it finish before the next timer
    clock.timer(24 * 60 * 60 * 1000 - 20 * 60 * 1000, () => {
      void (async () => {
        for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
        tail.push(`chain@${clock.now() - start}`);
      })();
    });
    clock.timer(24 * 60 * 60 * 1000 - 20 * 60 * 1000 + 1_000, () => tail.push(`next@${clock.now() - start}`));
    await clock.advanceIdle(24 * 60 * 60 * 1000);
    expect(clock.now()).toBe(start + 24 * 60 * 60 * 1000);
    expect(ran.map((at) => at - start)).toEqual(Array.from({ length: 5760 }, (_, i) => (i + 1) * 15_000));
    expect(tail).toEqual([`chain@${24 * 3600_000 - 20 * 60_000}`, `next@${24 * 3600_000 - 20 * 60_000 + 1_000}`]);
  });

  test("advanceIdle shorter than its tail is a plain advance", async () => {
    const clock = new FakeClock();
    const start = clock.now();
    await clock.advanceIdle(60_000);
    expect(clock.now()).toBe(start + 60_000);
  });

  test("refuses a settle that spends no round", async () => {
    await expect(new FakeClock().advance(1, { settleRounds: 0 })).rejects.toThrow(/settleRounds/);
  });
});
