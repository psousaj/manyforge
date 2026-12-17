import { describe, expect, test } from "bun:test";
import { HostingConfigError, MIN_INSTANCE_MEMORY_MIB, instanceMemoryFor, readHostingConfig } from "./config";
import { Mutex } from "./clock";

const problemsOf = (env: Record<string, string>): string => {
  try {
    readHostingConfig(env, "/d");
  } catch (error) {
    expect(error).toBeInstanceOf(HostingConfigError);
    return (error as HostingConfigError).problems.join("\n");
  }
  throw new Error("expected a refusal");
};

describe("readHostingConfig", () => {
  test("the defaults: no instance cap, 512 MiB of guests in total, 256 MiB each, an app may declare 96 to 512", () => {
    expect(readHostingConfig({}, "/data")).toEqual({
      maxInstances: undefined,
      maxMemoryMiB: 512,
      instanceMemoryMiB: 256,
      instanceMinMemoryMiB: 96,
      instanceMaxMemoryMiB: 512,
      instanceCpuCount: 1,
      instanceDiskMiB: 1024,
      minAvailableMemoryMiB: 600,
      minFreeDiskBytes: 3 * 1024 ** 3,
      vmmOverheadMiB: 128,
      logDir: "/data/runtime/logs",
    });
    expect(MIN_INSTANCE_MEMORY_MIB).toBe(96);
  });

  test("reads the budget variables; empty means unset", () => {
    const config = readHostingConfig(
      { MANYFORGE_RUNTIME_MAX_INSTANCES: "3", MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "768", MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB: "800", MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB: "5000" },
      "/d",
    );
    expect([config.maxInstances, config.maxMemoryMiB, config.minAvailableMemoryMiB, config.minFreeDiskBytes]).toEqual([3, 768, 800, 5000 * 1024 * 1024]);
    expect(readHostingConfig({ MANYFORGE_RUNTIME_MAX_INSTANCES: "", MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB: "" }, "/d").maxInstances).toBeUndefined();
  });

  test("the instance cap is optional and, when set, any positive integer up to a sanity bound (no 16 or 64 ceiling)", () => {
    for (const value of ["1", "16", "17", "64", "65", "1000", "100000"]) {
      expect(readHostingConfig({ MANYFORGE_RUNTIME_MAX_INSTANCES: value }, "/d").maxInstances).toBe(Number(value));
    }
    for (const value of ["0", "-1", "100001", "many-secret", "2.5"]) {
      expect(problemsOf({ MANYFORGE_RUNTIME_MAX_INSTANCES: value })).toContain("MANYFORGE_RUNTIME_MAX_INSTANCES must be an integer from 1 to 100000");
    }
  });

  test("per-instance memory: default 256, min 96 (the guest floor), max 512; each is bounded and they must nest", () => {
    const config = readHostingConfig(
      {
        MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "128",
        MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB: "112",
        MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB: "1024",
        MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "2048",
      },
      "/d",
    );
    expect([config.instanceMemoryMiB, config.instanceMinMemoryMiB, config.instanceMaxMemoryMiB, config.maxMemoryMiB]).toEqual([128, 112, 1024, 2048]);
    // the operator's minimum cannot go below the guest floor, and nothing exceeds the 4096 ceiling
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB: "95" })).toContain("MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB must be an integer from 96 to 4096");
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "95" })).toContain("MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB must be an integer from 96 to 4096");
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "4097" })).toContain("MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB must be an integer from 96 to 4096");
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB: "4097" })).toContain("MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB must be an integer from 96 to 4096");
    expect(readHostingConfig({ MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB: "96", MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "96", MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB: "96" }, "/d").instanceMaxMemoryMiB).toBe(96);
    // default within min..max
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "128", MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB: "200" })).toContain(
      "MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB",
    );
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "1024" })).toContain("MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB"); // default max is 512
    expect(problemsOf({ MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB: "300", MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "300", MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB: "200" })).toContain(
      "MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB",
    );
  });

  test("the guest total is bounded below by the configured minimum instance memory, not by 256", () => {
    expect(readHostingConfig({ MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "256" }, "/d").maxMemoryMiB).toBe(256);
    expect(readHostingConfig({ MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "128", MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "128" }, "/d").maxMemoryMiB).toBe(128);
    expect(readHostingConfig({ MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "96", MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "96" }, "/d").maxMemoryMiB).toBe(96);
    expect(problemsOf({ MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "95" })).toContain("MANYFORGE_RUNTIME_MAX_MEMORY_MIB must be an integer from 96 to 65536");
    // below the configured minimum or the default instance, nothing could ever start
    expect(problemsOf({ MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "150", MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB: "160", MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB: "160" })).toContain(
      "MANYFORGE_RUNTIME_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB",
    );
    expect(problemsOf({ MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "128" })).toContain("MANYFORGE_RUNTIME_MAX_MEMORY_MIB must be at least MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB"); // default instance is 256
  });

  test("bad values are refused by name, never echoed", () => {
    for (const [name, value] of [["MANYFORGE_RUNTIME_MAX_INSTANCES", "0"], ["MANYFORGE_RUNTIME_MAX_INSTANCES", "two-secret"], ["MANYFORGE_RUNTIME_MAX_MEMORY_MIB", "64"], ["MANYFORGE_RUNTIME_MAX_MEMORY_MIB", "1e3"], ["MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB", "lots-secret"], ["MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB", "32"], ["MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB", "9999"], ["MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", "64"], ["MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", "lots-secret"], ["MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", "100"], ["MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", "-5"]] as const) {
      try {
        readHostingConfig({ [name]: value }, "/d");
        throw new Error("expected a refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(HostingConfigError);
        expect((error as HostingConfigError).problems.join()).toContain(name);
        expect((error as Error).message).not.toContain(["0", "64", "32", "100", "-5", "9999"].includes(value) ? "never" : value);
      }
    }
  });
});

describe("instanceMemoryFor", () => {
  const config = { instanceMemoryMiB: 256, instanceMinMemoryMiB: 96, instanceMaxMemoryMiB: 512 };
  test("a declared value, else the default, always inside the operator's bounds", () => {
    expect(instanceMemoryFor(config, undefined)).toBe(256);
    expect(instanceMemoryFor(config, 64 + 32)).toBe(96);
    expect(instanceMemoryFor(config, 128)).toBe(128);
    expect(instanceMemoryFor(config, 512)).toBe(512);
    // an artifact accepted under looser bounds is clamped when it starts, never created beyond the operator's limits
    expect(instanceMemoryFor(config, 4096)).toBe(512);
    expect(instanceMemoryFor({ ...config, instanceMinMemoryMiB: 200 }, 96)).toBe(200);
    expect(instanceMemoryFor({ ...config, instanceMaxMemoryMiB: 192 }, undefined)).toBe(192);
  });
});

describe("Mutex", () => {
  test("runs tasks one at a time in order, and a failure does not block the next", async () => {
    const mutex = new Mutex();
    const log: string[] = [];
    const a = mutex.run(async () => {
      log.push("a1");
      await new Promise((r) => setTimeout(r, 5));
      log.push("a2");
    });
    const b = mutex.run(async () => {
      log.push("b");
      throw new Error("boom");
    });
    const c = mutex.run(async () => log.push("c"));
    await a;
    await expect(b).rejects.toThrow("boom");
    await c;
    expect(log).toEqual(["a1", "a2", "b", "c"]);
  });
});
