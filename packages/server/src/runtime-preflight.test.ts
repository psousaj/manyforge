import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProbe } from "@manyforge/hosting";
import { hostingConfig } from "@manyforge/hosting";
import type { RuntimeConfig } from "./config";
import { PreflightError, mountOptionsFor, prepareProcessDirectories, runtimePreflight } from "./runtime-preflight";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await chmod(dir, 0o700).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
async function temp(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-preflight-")));
  dirs.push(dir);
  return dir;
}
const probe = (memory: number, diskBytes: number): HostProbe => ({ memAvailableMiB: () => memory, cgroupHeadroomMiB: () => undefined, freeDiskBytes: () => diskBytes });

async function fixture(overrides: Partial<RuntimeConfig> = {}) {
  const root = await temp();
  const runtime: RuntimeConfig = {
    hosting: hostingConfig({ logDir: join(root, "runtime", "logs") }),
    jailer: "off",
    excludeAddresses: ["15.235.63.92"],
    maxRequestBytes: 10 * 1024 * 1024,
    boxliteHome: join(root, "boxlite"),
    sandboxStateDir: join(root, "sandbox-state"),
    ...overrides,
  };
  const options = { dataRoot: root, env: { HOME: join(root, "home"), XDG_DATA_HOME: join(root, "home", ".local", "share") }, kvmPath: "/dev/null", probe: probe(4000, 50 * 1024 ** 3), tmpDir: root };
  return { root, runtime, options };
}
function problemsOf(run: () => void): string[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    return [...(error as PreflightError).problems];
  }
  return [];
}

describe("runtimePreflight", () => {
  test("passes on a host that can run it, and creates the runtime's empty directories with mode 0700", async () => {
    const { runtime, options } = await fixture();
    expect(problemsOf(() => runtimePreflight(runtime, options))).toEqual([]);
    for (const dir of [runtime.boxliteHome, runtime.sandboxStateDir, options.env.XDG_DATA_HOME]) expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  test("refuses, naming each failed check, and reports all of them at once", async () => {
    const { runtime, options } = await fixture({ excludeAddresses: [] });
    const found = problemsOf(() =>
      runtimePreflight(runtime, { ...options, kvmPath: join(options.dataRoot, "no-kvm"), env: {}, probe: probe(300, 100 * 1024 * 1024), tmpDir: join(options.dataRoot, "no-tmp") }),
    ).join("\n");
    expect(found).toContain("no-kvm cannot be opened for reading and writing");
    expect(found).toContain("HOME or XDG_DATA_HOME must be set");
    expect(found).toContain("no-tmp is not writable");
    expect(found).toContain("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES is not set");
    expect(found).toContain("free memory is 300 MiB, below the floor of 600 MiB");
    expect(found).toContain("free disk on the data volume is 100 MiB, below the floor of 3072 MiB");
  });

  test("the floors are inclusive: exactly at the floor passes, one below does not", async () => {
    const { runtime, options } = await fixture();
    const floorDisk = runtime.hosting.minFreeDiskBytes;
    expect(problemsOf(() => runtimePreflight(runtime, { ...options, probe: probe(600, floorDisk) }))).toEqual([]);
    expect(problemsOf(() => runtimePreflight(runtime, { ...options, probe: probe(599, floorDisk) })).join()).toContain("free memory is 599 MiB");
    expect(problemsOf(() => runtimePreflight(runtime, { ...options, probe: probe(600, floorDisk - 1024 * 1024) })).join()).toContain("free disk");
  });

  test("a directory that is not writable is named, not created around", async () => {
    const { runtime, options } = await fixture();
    await mkdir(runtime.boxliteHome, { mode: 0o500 });
    await chmod(runtime.boxliteHome, 0o500);
    const found = problemsOf(() => runtimePreflight(runtime, options)).join("\n");
    expect(found).toContain("the BoxLite home");
    expect(found).toContain("not writable");
  });

  test("a noexec mount is refused: BoxLite executes its VMM from the data volume", async () => {
    const { root, runtime, options } = await fixture();
    const proc = join(root, "proc");
    await mkdir(join(proc, "self"), { recursive: true });
    await writeFile(join(proc, "self", "mountinfo"), [`1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw`, `2 1 0:40 / ${root} rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw`].join("\n") + "\n");
    const found = problemsOf(() => runtimePreflight(runtime, { ...options, procRoot: proc })).join("\n");
    expect(found).toContain("is on a noexec mount");
    expect(found.match(/noexec/g)?.length).toBeGreaterThanOrEqual(3); // home, state and assets all live there
  });
});

describe("mountOptionsFor", () => {
  test("picks the longest mount point that holds the path, handles escapes, and is undefined without evidence", async () => {
    const root = await temp();
    const proc = join(root, "proc");
    await mkdir(join(proc, "self"), { recursive: true });
    await mkdir(join(root, "a b", "c"), { recursive: true });
    await writeFile(
      join(proc, "self", "mountinfo"),
      [`1 0 8:1 / / rw,relatime - ext4 x rw`, `2 1 0:5 / ${root} ro,noexec - ext4 x rw`, `3 2 0:6 / ${root.replaceAll(" ", "\\040")}/a\\040b rw,nosuid - tmpfs x rw`].join("\n") + "\n",
    );
    expect(mountOptionsFor(join(root, "a b", "c"), proc)).toEqual(["rw", "nosuid"]);
    expect(mountOptionsFor(root, proc)).toEqual(["ro", "noexec"]);
    expect(mountOptionsFor(join(root, "nonexistent"), proc)).toBeUndefined();
    expect(mountOptionsFor(root, join(root, "missing-proc"))).toBeUndefined();
    // `/data` must not match a mount point `/dat`
    await mkdir(join(root, "data"), { recursive: true });
    await writeFile(join(proc, "self", "mountinfo"), `1 0 8:1 / / rw - ext4 x rw\n2 1 0:5 / ${root}/dat noexec - ext4 x rw\n`);
    expect(mountOptionsFor(join(root, "data"), proc)).toEqual(["rw"]);
  });
});

describe("prepareProcessDirectories", () => {
  test("creates HOME, XDG_DATA_HOME and TMPDIR 0700, tightens ones inside the data root, leaves the outside alone", async () => {
    const root = await temp();
    const outside = await temp();
    await mkdir(join(root, "home"), { mode: 0o755 });
    await chmod(join(root, "home"), 0o755);
    await chmod(outside, 0o755);
    prepareProcessDirectories(root, { HOME: join(root, "home"), XDG_DATA_HOME: join(root, "home", ".local", "share"), TMPDIR: join(root, "tmp") });
    for (const dir of [join(root, "home"), join(root, "home", ".local", "share"), join(root, "tmp")]) expect((await stat(dir)).mode & 0o777).toBe(0o700);
    prepareProcessDirectories(root, { HOME: outside, TMPDIR: "relative/path" });
    expect((await stat(outside)).mode & 0o777).toBe(0o755);
  });
});
