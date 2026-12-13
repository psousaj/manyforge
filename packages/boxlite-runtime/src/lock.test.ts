import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError } from "@manyforge/sandbox";
import { acquireRuntimeLock } from "./lock";
import { readBootId, readSnapshot } from "./procfs";

const dirs: string[] = [];
function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mf-lock-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runtime lock", () => {
  test("a second holder fails with a typed conflict until the first releases", () => {
    const dir = stateDir();
    const first = acquireRuntimeLock(dir);
    expect(first.tookOverStale).toBe(false);
    try {
      acquireRuntimeLock(dir);
      throw new Error("expected conflict");
    } catch (error) {
      expect(error).toBeInstanceOf(SandboxError);
      expect((error as SandboxError).code).toBe("conflict");
    }
    first.release();
    first.release(); // idempotent
    const second = acquireRuntimeLock(dir);
    second.release();
  });

  test("takes over a lock whose holder is dead", () => {
    const dir = stateDir();
    writeFileSync(join(dir, "runtime.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, startTicks: 1, bootId: readBootId() }));
    const lock = acquireRuntimeLock(dir);
    expect(lock.tookOverStale).toBe(true);
    lock.release();
  });

  test("a recycled pid (same pid, different start time) is not a live holder", () => {
    const dir = stateDir();
    const self = readSnapshot(process.pid) as { startTicks: number };
    writeFileSync(
      join(dir, "runtime.lock"),
      JSON.stringify({ pid: process.pid, startTicks: self.startTicks + 7, bootId: readBootId() }),
    );
    const lock = acquireRuntimeLock(dir);
    expect(lock.tookOverStale).toBe(true);
    lock.release();
  });

  test("a lock from a previous boot is stale, a corrupt lock is stale", () => {
    const dir = stateDir();
    const self = readSnapshot(process.pid) as { startTicks: number };
    writeFileSync(join(dir, "runtime.lock"), JSON.stringify({ pid: process.pid, startTicks: self.startTicks, bootId: "other-boot" }));
    acquireRuntimeLock(dir).release();
    writeFileSync(join(dir, "runtime.lock"), "{not json");
    const lock = acquireRuntimeLock(dir);
    expect(lock.tookOverStale).toBe(true);
    lock.release();
  });

  test("release never removes a lock someone else now holds", () => {
    const dir = stateDir();
    const lock = acquireRuntimeLock(dir);
    writeFileSync(join(dir, "runtime.lock"), JSON.stringify({ pid: 1, startTicks: 99, bootId: "x" }));
    lock.release();
    expect(readFileSync(join(dir, "runtime.lock"), "utf8")).toContain('"pid":1');
  });
});
