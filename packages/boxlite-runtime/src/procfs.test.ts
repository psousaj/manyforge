import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findBoxProcesses,
  discoverBoxProcesses,
  inspectProcessIdentity,
  isAlive,
  listPids,
  parseStat,
  processTree,
  readSnapshot,
  terminateProcesses,
  treeUsage,
  waitForExit,
} from "./procfs";
import { reapOrphanProcesses, startupSurvivorsGone } from "./reconcile";

const dirs: string[] = [];
const children: Array<{ kill(): void }> = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const linux = process.platform === "linux" ? test : test.skip;

/** A stand-in "boxlite-shim": a runtime launched with that argv[0], holding a file open under `<home>/boxes/`. */
function spawnFakeShim(home: string): { pid: number; kill(): void } {
  mkdirSync(join(home, "boxes", "AbCdEfGh1234"), { recursive: true });
  const held = join(home, "boxes", "AbCdEfGh1234", "disk.qcow2");
  writeFileSync(held, "x");
  const fd = openSync(held, "r");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], {
    argv0: join(home, "..", "boxlite-shim"),
    stdio: ["ignore", "ignore", "ignore", fd],
  });
  closeSync(fd);
  children.push(child);
  return { pid: child.pid as number, kill: () => child.kill("SIGKILL") };
}

describe("parseStat", () => {
  test("handles a command name containing spaces and parentheses", () => {
    const stat = "42 (libkrun VM (x) y) S 7 42 42 0 -1 4194304 1 0 0 0 11 22 0 0 20 0 3 0 999 100 5 1 2 3";
    expect(parseStat(42, stat)).toEqual({ pid: 42, ppid: 7, comm: "libkrun VM (x) y", state: "S", startTicks: 999, cpuTicks: 33 });
    expect(parseStat(1, "garbage")).toBeUndefined();
  });

  test("process identity status distinguishes uninspectable stat from absence or PID reuse", () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const pid = 4_000_099;
    const directory = join(root, String(pid));
    mkdirSync(directory);
    writeFileSync(join(directory, "stat"), "malformed\n");
    const identity = { pid, startTicks: 17 };
    expect(inspectProcessIdentity(identity, root)).toBe("uninspectable");
    writeFileSync(join(directory, "stat"), `${pid} (worker) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 18 0\n`);
    expect(inspectProcessIdentity(identity, root)).toBe("gone");
    rmSync(directory, { recursive: true, force: true });
    expect(inspectProcessIdentity(identity, root)).toBe("gone");
  });

  test("process tree distinguishes an unreadable root from a confirmed-gone process", () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const pid = 4_000_100;
    mkdirSync(join(root, String(pid), "stat"), { recursive: true });

    expect(processTree(pid, root)).toEqual({ kind: "uninspectable" });
    expect(processTree(pid + 1, root)).toEqual({ kind: "confirmed-gone" });
  });

  test("process inventory distinguishes unreadable procfs from an empty process list", () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const notDirectory = join(root, "proc-file");
    writeFileSync(notDirectory, "not procfs");

    expect(listPids(notDirectory)).toEqual({ kind: "uninspectable" });
  });
});

describe("process discovery and reaping", () => {
  linux("finds the shim of one home only, and treeUsage reads real /proc data", async () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const homeA = join(root, "homeA");
    const homeB = join(root, "homeB");
    mkdirSync(homeA);
    mkdirSync(homeB);
    const shim = spawnFakeShim(homeA);
    await Bun.sleep(400);
    const found = findBoxProcesses(homeA);
    expect(found).toMatchObject([{ pid: shim.pid, kind: "shim" }]);
    expect(findBoxProcesses(homeB)).toEqual([]);
    const usage = treeUsage(shim.pid);
    expect(usage?.memoryBytes).toBeGreaterThan(0);
    expect(treeUsage(2 ** 22 + 1)).toBeUndefined();
    const tree = processTree(shim.pid);
    expect(tree).toMatchObject({ kind: "identities" });
    if (tree.kind === "identities") expect(tree.identities.map((snapshot) => snapshot.pid)).toContain(shim.pid);
  });

  test("startup reaping retains a candidate whose box descriptors cannot be inspected", async () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const home = join(root, "home");
    const proc = join(root, "proc");
    mkdirSync(join(home, "boxes"), { recursive: true });
    const pid = 4_000_101;
    const procPid = join(proc, String(pid));
    mkdirSync(procPid, { recursive: true });
    writeFileSync(join(procPid, "cmdline"), `${join(home, "boxlite-shim")}\0`);
    mkdirSync(join(procPid, "stat"));

    expect(discoverBoxProcesses(home, proc)).toEqual({
      kind: "uninspectable",
      processes: [],
      unresolvedPids: [pid],
    });
    const reaped = await reapOrphanProcesses({ homeDir: home, procRoot: proc });
    expect(reaped).toMatchObject({
      survivors: [pid],
      uninspectableProcesses: [{ pid }],
      unknown: false,
    });
  });

  linux("reapOrphanProcesses terminates the orphan and verifies it is gone", async () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const shim = spawnFakeShim(home);
    await Bun.sleep(400);
    const identity = { pid: shim.pid, startTicks: (readSnapshot(shim.pid) as { startTicks: number }).startTicks };
    expect(isAlive(identity)).toBe(true);
    const audit: string[] = [];
    const result = await reapOrphanProcesses({ homeDir: home, audit: (event) => audit.push(`${event.action}:${event.subject}`) });
    expect(result.reaped).toEqual([shim.pid]);
    expect(result.survivors).toEqual([]);
    expect(audit).toEqual([`reap_process:${shim.pid}`]);
    expect(await waitForExit([identity], 1000)).toEqual([]);
    expect(findBoxProcesses(home)).toEqual([]);
  });

  linux("startup survivor re-verification uses the captured PID and start time", async () => {
    const root = mkdtempSync(join(tmpdir(), "mf-proc-"));
    dirs.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const shim = spawnFakeShim(home);
    const snapshot = readSnapshot(shim.pid);
    if (snapshot === undefined) throw new Error("fake shim process did not start");
    const identity = { pid: shim.pid, startTicks: snapshot.startTicks };
    expect(startupSurvivorsGone([identity])).toBe(false);
    shim.kill();
    await waitForExit([identity], 1000);
    expect(startupSurvivorsGone([identity])).toBe(true);
  });

  linux("never signals a pid that was recycled", async () => {
    const identity = { pid: process.pid, startTicks: 1 };
    expect(isAlive(identity)).toBe(false);
    expect(await terminateProcesses([identity], { graceMs: 10 })).toEqual([]);
  });
});
