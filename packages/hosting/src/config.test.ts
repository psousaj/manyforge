import { describe, expect, test } from "bun:test";
import { HostingConfigError, readHostingConfig } from "./config";
import { Mutex } from "./clock";

describe("readHostingConfig", () => {
  test("the owner's lean defaults", () => {
    expect(readHostingConfig({}, "/data")).toEqual({
      maxInstances: 2,
      maxMemoryMiB: 512,
      instanceMemoryMiB: 256,
      instanceCpuCount: 1,
      instanceDiskMiB: 1024,
      minAvailableMemoryMiB: 600,
      minFreeDiskBytes: 3 * 1024 ** 3,
      vmmOverheadMiB: 128,
      logDir: "/data/runtime/logs",
    });
  });

  test("reads the four budget variables; empty means unset", () => {
    const config = readHostingConfig(
      { MANYFORGE_RUNTIME_MAX_INSTANCES: "3", MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "768", MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB: "800", MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB: "5000" },
      "/d",
    );
    expect([config.maxInstances, config.maxMemoryMiB, config.minAvailableMemoryMiB, config.minFreeDiskBytes]).toEqual([3, 768, 800, 5000 * 1024 * 1024]);
    expect(readHostingConfig({ MANYFORGE_RUNTIME_MAX_INSTANCES: "", MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB: "" }, "/d").maxInstances).toBe(2);
  });

  test("bad values are refused by name, never echoed", () => {
    for (const [name, value] of [["MANYFORGE_RUNTIME_MAX_INSTANCES", "0"], ["MANYFORGE_RUNTIME_MAX_INSTANCES", "two-secret"], ["MANYFORGE_RUNTIME_MAX_MEMORY_MIB", "128"], ["MANYFORGE_RUNTIME_MAX_MEMORY_MIB", "1e3"], ["MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", "64"], ["MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", "lots-secret"], ["MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", "100"], ["MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", "-5"]] as const) {
      try {
        readHostingConfig({ [name]: value }, "/d");
        throw new Error("expected a refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(HostingConfigError);
        expect((error as HostingConfigError).problems.join()).toContain(name);
        expect((error as Error).message).not.toContain(["0", "128", "64", "100", "-5"].includes(value) ? "never" : value);
      }
    }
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
