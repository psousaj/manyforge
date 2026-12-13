/**
 * Startup preflight of the hosting runtime (ADR 0012, issue #14 block 7). `artifact-hosting` refuses to start, naming
 * every check that failed, instead of serving without a runtime: no tenant code ever falls back to the host, and a
 * dynamic artifact is never served as files. Nothing here starts a VM or touches tenant data; it reads the host and
 * creates only the runtime's own empty directories (mode 0700).
 *
 * Checks: `/dev/kvm` opens read/write; the BoxLite home, the sandbox state directory and the asset directory
 * (`$XDG_DATA_HOME`, or `$HOME/.local/share`) exist, are writable and are not on a `noexec` mount (BoxLite extracts
 * and executes its VMM there); `/tmp` is writable (BoxLite's socket directories); the exclude addresses are set; free
 * memory and free disk are at or above their floors. The runtime lock is the last one and is taken by opening the
 * runtime (`hosting-runtime.ts`): a second process on the same home fails closed there.
 *
 * Messages name paths and variables the operator configured, never a value from a request or a secret.
 */
import { accessSync, chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { createHostProbe, type HostProbe } from "@manyforge/hosting";
import type { RuntimeConfig } from "./config";

export class PreflightError extends Error {
  override readonly name = "PreflightError";
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`the hosting runtime cannot start; refusing to serve without one:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

export type PreflightOptions = {
  readonly dataRoot: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly kvmPath?: string;
  readonly procRoot?: string;
  readonly probe?: HostProbe;
  readonly tmpDir?: string;
};

/** The mount point that holds `path` and its options, from `<proc>/self/mountinfo` (the longest matching mount point). */
export function mountOptionsFor(path: string, procRoot = "/proc"): readonly string[] | undefined {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return undefined;
  }
  let text: string;
  try {
    text = readFileSync(join(procRoot, "self", "mountinfo"), "utf8");
  } catch {
    return undefined;
  }
  const unescape = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  let best: { point: string; options: string[] } | undefined;
  for (const line of text.split("\n")) {
    const fields = line.split(" ");
    const point = fields[4];
    const options = fields[5];
    if (point === undefined || options === undefined) continue;
    const mount = unescape(point);
    const inside = real === mount || real.startsWith(mount === "/" ? "/" : `${mount}${sep}`);
    if (inside && (best === undefined || mount.length >= best.point.length)) best = { point: mount, options: options.split(",") };
  }
  return best?.options;
}

function checkDirectory(label: string, path: string | undefined, procRoot: string, problems: string[]): void {
  if (path === undefined || path === "" || !isAbsolute(path) || resolve(path) !== path) {
    problems.push(`${label} must be set to a normalized absolute path`);
    return;
  }
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!statSync(path).isDirectory()) throw new Error("not a directory");
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch {
    problems.push(`${label} (${path}) does not exist or is not writable by this process`);
    return;
  }
  const options = mountOptionsFor(path, procRoot);
  if (options?.includes("noexec") === true) {
    problems.push(`${label} (${path}) is on a noexec mount; BoxLite must execute its VMM from there`);
  }
}

export function runtimePreflight(runtime: RuntimeConfig, options: PreflightOptions): void {
  const problems: string[] = [];
  const env = options.env ?? process.env;
  const procRoot = options.procRoot ?? "/proc";

  const kvm = options.kvmPath ?? "/dev/kvm";
  try {
    closeSync(openSync(kvm, constants.O_RDWR));
  } catch {
    problems.push(`${kvm} cannot be opened for reading and writing (map the device into the container and add its group with group_add)`);
  }

  checkDirectory("the BoxLite home", runtime.boxliteHome, procRoot, problems);
  checkDirectory("the sandbox state directory", runtime.sandboxStateDir, procRoot, problems);
  const assets =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== ""
      ? env.XDG_DATA_HOME
      : env.HOME !== undefined && env.HOME !== ""
        ? join(env.HOME, ".local", "share")
        : undefined;
  if (assets === undefined) problems.push("HOME or XDG_DATA_HOME must be set to a writable directory on the data volume (BoxLite extracts its native assets there)");
  else checkDirectory("the BoxLite asset directory (XDG_DATA_HOME)", assets, procRoot, problems);
  const tmp = options.tmpDir ?? "/tmp";
  try {
    accessSync(tmp, constants.W_OK);
  } catch {
    problems.push(`${tmp} is not writable (BoxLite creates its socket directories there; mount a small tmpfs)`);
  }

  if (runtime.excludeAddresses.length === 0) problems.push("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES is not set");

  try {
    // The disk floor is measured where the VM disks live: the filesystem that holds the BoxLite home.
    const probe = options.probe ?? createHostProbe({ dataDir: runtime.boxliteHome });
    const memory = probe.memAvailableMiB();
    if (memory < runtime.hosting.minAvailableMemoryMiB) {
      problems.push(`free memory is ${memory} MiB, below the floor of ${runtime.hosting.minAvailableMemoryMiB} MiB (MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB)`);
    }
    const disk = Math.floor(probe.freeDiskBytes() / (1024 * 1024));
    const floor = Math.ceil(runtime.hosting.minFreeDiskBytes / (1024 * 1024));
    if (disk < floor) problems.push(`free disk on the data volume is ${disk} MiB, below the floor of ${floor} MiB (MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB)`);
  } catch {
    problems.push("the host's free memory or disk could not be read");
  }

  if (problems.length > 0) throw new PreflightError(problems);
}

/**
 * Creates the directories named by HOME, XDG_DATA_HOME and TMPDIR (mode 0700; parents the same). Inside the data root
 * a pre-existing one is also tightened to 0700; anything outside it is only created, never chmodded.
 */
export function prepareProcessDirectories(dataRoot: string, env: Readonly<Record<string, string | undefined>> = process.env): void {
  for (const name of ["HOME", "XDG_DATA_HOME", "TMPDIR"] as const) {
    const path = env[name];
    if (path === undefined || path === "" || !isAbsolute(path)) continue;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (path === dataRoot || path.startsWith(`${dataRoot}${sep}`)) chmodSync(path, 0o700);
  }
}
