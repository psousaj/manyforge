import { describe, expect, test } from "bun:test";
import {
  APP_DATABASE_ADDITIONAL_CONNECTIONS,
  AuthCapacityError,
  MIN_AVAILABLE_CONNECTIONS,
  type ConnectionCapacity,
} from "@manyforge/auth-service";
import { DATA_ADDITIONAL_CONNECTIONS, DataCapacityError } from "@manyforge/data-service";
import { capacityCheckFor, requiredAvailableConnections, startCapacityWatch } from "./pg-capacity";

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
});

describe("capacityCheckFor", () => {
  test("names the requirement's parts for the combined check only", () => {
    expect(capacityCheckFor("postgres://x", { data: false, appDatabases: true }).explain).toBe("(auth 85 + app databases 18 = 103)");
    expect(capacityCheckFor("postgres://x", { data: true, appDatabases: true }).explain).toBe(`(auth 85 + data ${DATA_ADDITIONAL_CONNECTIONS} + app databases 18 = ${85 + DATA_ADDITIONAL_CONNECTIONS + 18})`);
    expect(capacityCheckFor("postgres://x", { data: false, appDatabases: false }).explain).toBeUndefined();
    expect(capacityCheckFor("postgres://x", { data: true, appDatabases: false }).explain).toBeUndefined();
  });
});
