import { describe, expect, test } from "bun:test";
import {
  APP_DATABASE_ADDITIONAL_CONNECTIONS,
  AuthCapacityError,
  MIN_AVAILABLE_CONNECTIONS,
  type ConnectionCapacity,
} from "@manyforge/auth-service";
import { DATA_ADDITIONAL_CONNECTIONS, DataCapacityError } from "@manyforge/data-service";
import { capacityCheckFor, requiredAvailableConnections, runOnceWhenReady, startCapacityWatch } from "./pg-capacity";

const SMALL: ConnectionCapacity = { maxConnections: 40, superuserReserved: 3, reserved: 0, available: 37 };

/** A timer that only runs when the test says so. */
function manualTimers() {
  const queue: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  return {
    queue,
    setTimer: (callback: () => void, ms: number) => {
      const entry = { callback, ms, cleared: false };
      queue.push(entry);
      return Object.assign(entry, { unref: () => undefined });
    },
    clearTimer: (timer: object) => {
      (timer as { cleared: boolean }).cleared = true;
    },
    async fire() {
      const next = queue.shift();
      if (next === undefined || next.cleared) return false;
      next.callback();
      await Bun.sleep(0);
      return true;
    },
  };
}

describe("requiredAvailableConnections", () => {
  test("auth alone, with Data, with app databases and with both", () => {
    expect(requiredAvailableConnections({ data: false, appDatabases: false })).toBe(MIN_AVAILABLE_CONNECTIONS);
    expect(requiredAvailableConnections({ data: false, appDatabases: false })).toBe(85);
    expect(requiredAvailableConnections({ data: true, appDatabases: false })).toBe(166);
    expect(requiredAvailableConnections({ data: false, appDatabases: true })).toBe(103);
    expect(requiredAvailableConnections({ data: true, appDatabases: true })).toBe(85 + DATA_ADDITIONAL_CONNECTIONS + APP_DATABASE_ADDITIONAL_CONNECTIONS);
  });
});

describe("startCapacityWatch", () => {
  test("a reachable server with enough room is ok at once and nothing is scheduled", async () => {
    const timers = manualTimers();
    const lines: string[] = [];
    const watch = await startCapacityWatch({ verify: async () => SMALL, log: (l) => lines.push(l), ...timers });
    expect(watch.state()).toBe("ok");
    expect(timers.queue).toHaveLength(0);
    expect(lines).toEqual([]);
  });

  test("a server that answers with too few connections refuses to start, with the numbers and without a URL", async () => {
    const timers = manualTimers();
    const error = await startCapacityWatch({
      verify: async () => {
        throw new AuthCapacityError(SMALL, 103);
      },
      explain: "(auth 85 + app databases 18 = 103)",
      log: () => undefined,
      ...timers,
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain("allows 37 ordinary connections");
    expect((error as Error).message).toContain("at least 103");
    expect((error as Error).message).toContain("app databases 18");
    expect((error as Error).message).not.toContain("postgres://");
    expect(timers.queue).toHaveLength(0);
  });

  test("the Data capacity error keeps its message", async () => {
    const error = await startCapacityWatch({
      verify: async () => {
        throw new DataCapacityError(SMALL, 166);
      },
      log: () => undefined,
      ...manualTimers(),
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain("ManyForge Auth plus ManyForge Data need at least 166");
  });

  test("an unreachable server does not stop startup: it is retried with a growing delay until it answers", async () => {
    const timers = manualTimers();
    const lines: string[] = [];
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls < 4) throw Object.assign(new Error("connect ENOENT /run/manyforge-pg"), { code: "ENOENT" });
        return SMALL;
      },
      log: (l) => lines.push(l),
      firstDelayMs: 100,
      maxDelayMs: 300,
      ...timers,
    });
    expect(watch.state()).toBe("pending");
    expect(timers.queue.map((t) => t.ms)).toEqual([100]);
    await timers.fire();
    expect(watch.state()).toBe("pending");
    expect(timers.queue.map((t) => t.ms)).toEqual([200]);
    await timers.fire();
    expect(timers.queue.map((t) => t.ms)).toEqual([300]); // capped
    await timers.fire();
    expect(watch.state()).toBe("ok");
    expect(timers.queue).toHaveLength(0); // retrying ends at the first success
    expect(calls).toBe(4);
    expect(lines.join("\n")).toContain("not reachable at startup");
    expect(lines.join("\n")).toContain("is reachable and has the connections");
    expect(lines.join("\n")).not.toContain("ENOENT");
  });

  test("found too small in the background it is logged and reported, not thrown, and retrying stops", async () => {
    const timers = manualTimers();
    const lines: string[] = [];
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls === 1) throw new Error("ECONNREFUSED");
        throw new AuthCapacityError(SMALL, 103);
      },
      log: (l) => lines.push(l),
      ...timers,
    });
    await timers.fire();
    expect(watch.state()).toBe("insufficient");
    expect(timers.queue).toHaveLength(0);
    expect(lines.join("\n")).toContain("app databases are not provisioned until this is fixed");
  });

  test("stop() cancels the pending retry and nothing runs afterwards", async () => {
    const timers = manualTimers();
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        throw new Error("down");
      },
      log: () => undefined,
      ...timers,
    });
    watch.stop();
    watch.stop();
    expect(await timers.fire()).toBe(false);
    expect(calls).toBe(1);
  });

  test("onReady runs immediately when the check already succeeded, but never after stop", async () => {
    const watch = await startCapacityWatch({ verify: async () => SMALL, log: () => undefined, ...manualTimers() });
    let ready = 0;
    watch.onReady(() => ready++);
    expect(ready).toBe(1);
    watch.stop();
    let afterStop = 0;
    watch.onReady(() => afterStop++);
    expect(afterStop).toBe(0);
    expect(ready).toBe(1);
  });

  test("onReady waits for PostgreSQL to become reachable and runs exactly once", async () => {
    const timers = manualTimers();
    let calls = 0;
    const lines: string[] = [];
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls === 1) throw new Error("connect ENOENT /run/manyforge-pg");
        return SMALL;
      },
      log: (line) => lines.push(line),
      ...timers,
    });
    let ready = 0;
    watch.onReady(() => ready++);
    expect(ready).toBe(0);
    await timers.fire();
    expect(watch.state()).toBe("ok");
    expect(ready).toBe(1);
    expect(timers.queue).toHaveLength(0);
    // A later registration is immediate like any other listener on an already-ok watch; the first did not repeat.
    expect(ready).toBe(1);
    watch.stop();
    expect(ready).toBe(1);
  });

  test("onReady never runs when the background check finds too few connections, and retrying stops", async () => {
    const timers = manualTimers();
    const lines: string[] = [];
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls === 1) throw new Error("ECONNREFUSED");
        throw new AuthCapacityError(SMALL, 103);
      },
      log: (line) => lines.push(line),
      ...timers,
    });
    let ready = 0;
    watch.onReady(() => ready++);
    await timers.fire();
    expect(watch.state()).toBe("insufficient");
    expect(ready).toBe(0);
    expect(timers.queue).toHaveLength(0);
    // Registering after the decision changes nothing either.
    watch.onReady(() => ready++);
    expect(ready).toBe(0);
    expect(lines.join("\n")).toContain("app databases are not provisioned until this is fixed");
  });

  test("waitForReady resolves unavailable when a late capacity check is insufficient", async () => {
    const timers = manualTimers();
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        if (++calls === 1) throw new Error("ECONNREFUSED");
        throw new AuthCapacityError(SMALL, 103);
      },
      log: () => undefined,
      ...timers,
    });
    const outcome = watch.waitForReady();
    await timers.fire();
    expect(await outcome).toBe("unavailable");
    watch.stop();
  });

  test("waitForReady resolves cancelled when shutdown stops a pending capacity watch", async () => {
    const watch = await startCapacityWatch({
      verify: async () => { throw new Error("ECONNREFUSED"); },
      log: () => undefined,
      ...manualTimers(),
    });
    const outcome = watch.waitForReady();
    watch.stop();
    expect(await outcome).toBe("cancelled");
  });

  test("stop() discards listeners and wins a race with an in-flight background check that succeeds", async () => {
    const timers = manualTimers();
    let calls = 0;
    let markBackground!: () => void;
    const backgroundStarted = new Promise<void>((resolve) => (markBackground = resolve));
    let release!: (capacity: ConnectionCapacity) => void;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls === 1) throw new Error("down");
        markBackground();
        return await new Promise<ConnectionCapacity>((resolve) => (release = resolve));
      },
      log: () => undefined,
      ...timers,
    });
    let ready = 0;
    watch.onReady(() => ready++);
    const firing = timers.fire();
    await backgroundStarted;
    watch.stop();
    release(SMALL);
    await firing;
    await Bun.sleep(0);
    expect(ready).toBe(0);
    expect(watch.state()).toBe("pending");
    expect(timers.queue).toHaveLength(0);
  });
});

describe("runOnceWhenReady", () => {
  test("does not start before arm(), starts once when capacity is already ok, and ignores duplicates and close", async () => {
    const watch = await startCapacityWatch({ verify: async () => SMALL, log: () => undefined, ...manualTimers() });
    let runs = 0;
    const reconciler = runOnceWhenReady({ capacity: watch, run: async () => void runs++ });
    expect(runs).toBe(0);
    reconciler.arm();
    expect(runs).toBe(1);
    reconciler.arm();
    await reconciler.close();
    await reconciler.close();
    reconciler.arm();
    expect(runs).toBe(1);
  });

  test("arms while pending, runs on first availability, and close waits for that run to settle", async () => {
    const timers = manualTimers();
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls === 1) throw new Error("down");
        return SMALL;
      },
      log: () => undefined,
      ...timers,
    });
    let release!: () => void;
    const work = new Promise<void>((resolve) => (release = resolve));
    let runs = 0;
    const reconciler = runOnceWhenReady({
      capacity: watch,
      run: async () => {
        runs++;
        await work;
      },
    });
    reconciler.arm();
    expect(runs).toBe(0);
    await timers.fire();
    expect(runs).toBe(1);
    const closing = reconciler.close();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    expect(closed).toBe(false);
    release();
    await closing;
    expect(closed).toBe(true);
    expect(runs).toBe(1);
  });

  test("close before availability prevents a later notification from starting the run", async () => {
    const timers = manualTimers();
    let calls = 0;
    const watch = await startCapacityWatch({
      verify: async () => {
        calls++;
        if (calls === 1) throw new Error("down");
        return SMALL;
      },
      log: () => undefined,
      ...timers,
    });
    let runs = 0;
    const reconciler = runOnceWhenReady({ capacity: watch, run: async () => void runs++ });
    reconciler.arm();
    await reconciler.close();
    await timers.fire();
    expect(watch.state()).toBe("ok");
    expect(runs).toBe(0);
    reconciler.arm();
    expect(runs).toBe(0);
  });

  test("duplicate notifications and concurrent arm calls cannot start concurrent runs", async () => {
    let listener: (() => void) | undefined;
    const watch = {
      state: () => "pending" as const,
      onReady: (registered: () => void) => {
        listener = registered;
      },
      stop: () => undefined,
    };
    let release!: () => void;
    const work = new Promise<void>((resolve) => (release = resolve));
    let runs = 0;
    const reconciler = runOnceWhenReady({
      capacity: watch,
      run: async () => {
        runs++;
        await work;
      },
    });
    reconciler.arm();
    reconciler.arm();
    listener?.();
    listener?.();
    expect(runs).toBe(1);
    release();
    await reconciler.close();
  });

  test("a failing run reports once and close still resolves", async () => {
    const watch = await startCapacityWatch({ verify: async () => SMALL, log: () => undefined, ...manualTimers() });
    let errors = 0;
    const reconciler = runOnceWhenReady({
      capacity: watch,
      run: async () => {
        throw new Error("boom");
      },
      onError: () => errors++,
    });
    reconciler.arm();
    await reconciler.close();
    expect(errors).toBe(1);
  });
});

describe("capacityCheckFor", () => {
  test("names the requirement's parts for the combined check only", () => {
    expect(capacityCheckFor("postgres://x", { data: false, appDatabases: true }).explain).toBe("(auth 85 + app databases 18 = 103)");
    expect(capacityCheckFor("postgres://x", { data: true, appDatabases: true }).explain).toBe(`(auth 85 + data ${DATA_ADDITIONAL_CONNECTIONS} + app databases 18 = ${85 + DATA_ADDITIONAL_CONNECTIONS + 18})`);
    expect(capacityCheckFor("postgres://x", { data: false, appDatabases: false }).explain).toBeUndefined();
    expect(capacityCheckFor("postgres://x", { data: true, appDatabases: false }).explain).toBeUndefined();
  });
});
