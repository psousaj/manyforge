import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

/** Linux USER_HZ: `/proc/<pid>/stat` times are in units of 1/100 s on every supported platform. */
const CLOCK_TICKS_PER_SECOND = 100;
const NANOS_PER_TICK = 1_000_000_000 / CLOCK_TICKS_PER_SECOND;

export const DEFAULT_PROC_ROOT = "/proc";

export type ProcessSnapshot = {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  /** Single-letter state; `Z` and `X` mean the process is gone for our purposes. */
  readonly state: string;
  /** Start time in clock ticks since boot; with the pid it identifies a process despite pid reuse. */
  readonly startTicks: number;
  readonly cpuTicks: number;
};

export type ProcessIdentity = { readonly pid: number; readonly startTicks: number };
export type ProcessIdentityStatus = "alive" | "gone" | "uninspectable";
export type ProcessTreeCapture =
  | { readonly kind: "identities"; readonly identities: readonly ProcessSnapshot[] }
  | { readonly kind: "confirmed-gone" }
  | { readonly kind: "uninspectable" };
export type PidInventory =
  | { readonly kind: "pids"; readonly pids: readonly number[] }
  | { readonly kind: "uninspectable" };

export type BoxProcess = ProcessIdentity & { readonly kind: "shim" | "bwrap" };
export type BoxProcessDiscovery =
  | { readonly kind: "complete"; readonly processes: readonly BoxProcess[] }
  | { readonly kind: "uninspectable"; readonly processes: readonly BoxProcess[]; readonly unresolvedPids: readonly number[] };

type ProcFileRead =
  | { readonly kind: "read"; readonly content: string }
  | { readonly kind: "gone" }
  | { readonly kind: "uninspectable" };

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Parses `/proc/<pid>/stat`; the command name may contain spaces and parentheses, so split at the last `)`. */
export function parseStat(pid: number, content: string): ProcessSnapshot | undefined {
  const close = content.lastIndexOf(")");
  if (close < 0) return undefined;
  const open = content.indexOf("(");
  if (open < 0 || open >= close) return undefined;
  const comm = content.slice(open + 1, close);
  const fields = content.slice(close + 2).split(" ");
  // fields[0] is the state (field 3); ppid field 4; utime 14; stime 15; starttime 22.
  const state = fields[0];
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const startTicks = Number(fields[19]);
  if (!state || [ppid, utime, stime, startTicks].some((value) => !Number.isFinite(value))) return undefined;
  return { pid, ppid, comm, state, startTicks, cpuTicks: utime + stime };
}

export function readSnapshot(pid: number, root = DEFAULT_PROC_ROOT): ProcessSnapshot | undefined {
  try {
    return parseStat(pid, readFileSync(join(root, String(pid), "stat"), "utf8"));
  } catch {
    return undefined;
  }
}

export function listPids(root = DEFAULT_PROC_ROOT): PidInventory {
  try {
    return {
      kind: "pids",
      pids: readdirSync(root)
        .filter((entry) => /^[0-9]+$/.test(entry))
        .map(Number),
    };
  } catch {
    return { kind: "uninspectable" };
  }
}

export function readBootId(root = DEFAULT_PROC_ROOT): string {
  try {
    return readFileSync(join(root, "sys/kernel/random/boot_id"), "utf8").trim();
  } catch {
    return "unknown";
  }
}

function readProcFile(path: string): ProcFileRead {
  try {
    return { kind: "read", content: readFileSync(path, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? { kind: "gone" } : { kind: "uninspectable" };
  }
}

function fdTargets(pid: number, root: string): { readonly kind: "targets"; readonly targets: readonly string[] } | { readonly kind: "uninspectable" } {
  const dir = join(root, String(pid), "fd");
  const targets: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { kind: "uninspectable" };
  }
  for (const entry of entries) {
    try {
      targets.push(readlinkSync(join(dir, entry)));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH") return { kind: "uninspectable" };
    }
  }
  return { kind: "targets", targets };
}

export function isAlive(identity: ProcessIdentity, root = DEFAULT_PROC_ROOT): boolean {
  return inspectProcessIdentity(identity, root) === "alive";
}

/** Distinguishes confirmed absence/PID reuse from an unreadable or malformed stat file. */
export function inspectProcessIdentity(identity: ProcessIdentity, root = DEFAULT_PROC_ROOT): ProcessIdentityStatus {
  const observation = observeSnapshot(identity.pid, root);
  if (observation.kind !== "snapshot") return observation.kind;
  const snapshot = observation.snapshot;
  if (snapshot.startTicks !== identity.startTicks || snapshot.state === "Z" || snapshot.state === "X") return "gone";
  return "alive";
}

/** Inspect a PID without a captured start time; used only for conservative unresolved obligations. */
export function inspectProcessPid(pid: number, root = DEFAULT_PROC_ROOT): ProcessIdentityStatus {
  const observation = observeSnapshot(pid, root);
  if (observation.kind !== "snapshot") return observation.kind;
  return observation.snapshot.state === "Z" || observation.snapshot.state === "X" ? "gone" : "alive";
}

/** Sends a signal only when the pid still names the same process. Returns false when it is gone. */
export function signalProcess(
  identity: ProcessIdentity,
  signal: NodeJS.Signals,
  root = DEFAULT_PROC_ROOT,
): boolean {
  if (!isAlive(identity, root)) return false;
  try {
    process.kill(identity.pid, signal);
    return true;
  } catch {
    return false;
  }
}

export async function waitForExit(
  identities: readonly ProcessIdentity[],
  timeoutMs: number,
  root = DEFAULT_PROC_ROOT,
): Promise<ProcessIdentity[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = identities.filter((identity) => inspectProcessIdentity(identity, root) !== "gone");
  while (alive.length > 0 && Date.now() < deadline) {
    await delay(20);
    alive = alive.filter((identity) => inspectProcessIdentity(identity, root) !== "gone");
  }
  return alive;
}

/** SIGTERM, grace period, SIGKILL. Returns the processes that are still alive afterwards. */
export async function terminateProcesses(
  identities: readonly ProcessIdentity[],
  options: { readonly graceMs: number; readonly root?: string },
): Promise<ProcessIdentity[]> {
  const root = options.root ?? DEFAULT_PROC_ROOT;
  for (const identity of identities) signalProcess(identity, "SIGTERM", root);
  let alive = await waitForExit(identities, options.graceMs, root);
  for (const identity of alive) signalProcess(identity, "SIGKILL", root);
  alive = await waitForExit(alive, 2000, root);
  return alive;
}

function observeSnapshot(
  pid: number,
  root: string,
): { readonly kind: "snapshot"; readonly snapshot: ProcessSnapshot } | { readonly kind: "gone" } | { readonly kind: "uninspectable" } {
  let content: string;
  try {
    content = readFileSync(join(root, String(pid), "stat"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? { kind: "gone" } : { kind: "uninspectable" };
  }
  const snapshot = parseStat(pid, content);
  return snapshot === undefined ? { kind: "uninspectable" } : { kind: "snapshot", snapshot };
}

/** The process and everything below it, parents first; uncertainty is never flattened into an empty tree. */
export function processTree(rootPid: number, root = DEFAULT_PROC_ROOT): ProcessTreeCapture {
  const rootObservation = observeSnapshot(rootPid, root);
  if (rootObservation.kind === "gone") return { kind: "confirmed-gone" };
  if (rootObservation.kind === "uninspectable") return { kind: "uninspectable" };
  if (rootObservation.snapshot.state === "Z" || rootObservation.snapshot.state === "X") {
    return { kind: "confirmed-gone" };
  }
  const inventory = listPids(root);
  if (inventory.kind === "uninspectable") return { kind: "uninspectable" };
  const byParent = new Map<number, ProcessSnapshot[]>();
  const snapshots = new Map<number, ProcessSnapshot>();
  for (const pid of inventory.pids) {
    const result = observeSnapshot(pid, root);
    if (result.kind === "uninspectable") return { kind: "uninspectable" };
    if (result.kind === "gone") continue;
    const snapshot = result.snapshot;
    if (snapshot.state === "Z" || snapshot.state === "X") continue;
    snapshots.set(pid, snapshot);
    byParent.set(snapshot.ppid, [...(byParent.get(snapshot.ppid) ?? []), snapshot]);
  }
  const start = snapshots.get(rootPid) ?? rootObservation.snapshot;
  const out: ProcessSnapshot[] = [];
  const seen = new Set<number>();
  const walk = (snapshot: ProcessSnapshot): void => {
    if (seen.has(snapshot.pid)) return;
    seen.add(snapshot.pid);
    out.push(snapshot);
    for (const child of byParent.get(snapshot.pid) ?? []) walk(child);
  };
  walk(start);
  return { kind: "identities", identities: out };
}

function residentBytes(pid: number, root: string): number {
  try {
    const match = /^VmRSS:\s+([0-9]+)\s+kB/m.exec(readFileSync(join(root, String(pid), "status"), "utf8"));
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

/**
 * Resident memory and CPU time of a process tree read from `/proc` (M0: `JsBoxMetrics.memoryBytes` is
 * unreliable with the jailer on; it reported the bwrap process, 2 MB, for a 117 MB VM).
 */
export function treeUsage(
  rootPid: number,
  root = DEFAULT_PROC_ROOT,
): { readonly memoryBytes: number; readonly cpuTimeNanos: number } | undefined {
  const tree = processTree(rootPid, root);
  if (tree.kind !== "identities" || tree.identities.length === 0) return undefined;
  return {
    memoryBytes: tree.identities.reduce((sum, snapshot) => sum + residentBytes(snapshot.pid, root), 0),
    cpuTimeNanos: Math.round(tree.identities.reduce((sum, snapshot) => sum + snapshot.cpuTicks, 0) * NANOS_PER_TICK),
  };
}

/**
 * Finds VMM processes that belong to one BoxLite home: `boxlite-shim` processes holding files below
 * `<home>/boxes/`, the `bwrap` jailer processes above them, and `bwrap` processes naming that directory.
 * The shim's command line carries no home path (M0 probe), so open descriptors are the evidence.
 */
export function discoverBoxProcesses(homeDir: string, root = DEFAULT_PROC_ROOT): BoxProcessDiscovery {
  let home: string;
  try {
    home = realpathSync(homeDir);
  } catch {
    home = homeDir;
  }
  const prefixes = [...new Set([`${home}/boxes/`, `${homeDir}/boxes/`])];
  const found = new Map<number, BoxProcess>();
  const unresolvedPids = new Set<number>();
  let incomplete = false;
  const remember = (snapshot: ProcessSnapshot, kind: "shim" | "bwrap"): void => {
    found.set(snapshot.pid, { pid: snapshot.pid, startTicks: snapshot.startTicks, kind });
  };

  const inventory = listPids(root);
  if (inventory.kind === "uninspectable") return { kind: "uninspectable", processes: [], unresolvedPids: [] };
  for (const pid of inventory.pids) {
    if (pid === process.pid) continue;
    const stat = observeSnapshot(pid, root);
    if (stat.kind === "gone") continue;
    if (stat.kind === "uninspectable") {
      incomplete = true;
      unresolvedPids.add(pid);
      continue;
    }
    const argv = readProcFile(join(root, String(pid), "cmdline"));
    if (argv.kind === "gone") continue;
    if (argv.kind === "uninspectable") {
      // cmdline is commonly restricted for unrelated host processes. The
      // comm from stat is candidate evidence when it names a BoxLite shim or
      // jailer; without that evidence, do not turn ordinary host pids into
      // cleanup obligations.
      if (stat.snapshot.comm !== "boxlite-shim" && stat.snapshot.comm !== "bwrap") continue;
      incomplete = true;
      unresolvedPids.add(pid);
      continue;
    }
    const argv0 = argv.content.split("\0")[0] || undefined;
    if (argv0 === undefined) continue;
    const name = basename(argv0);
    if (name !== "boxlite-shim" && name !== "bwrap") continue;
    const snapshot = stat.snapshot;
    if (snapshot.state === "Z" || snapshot.state === "X") continue;
    if (name === "boxlite-shim") {
      const targets = fdTargets(pid, root);
      if (targets.kind === "uninspectable") {
        incomplete = true;
        unresolvedPids.add(pid);
        continue;
      }
      if (targets.targets.some((target) => prefixes.some((prefix) => target.startsWith(prefix)))) {
        remember(snapshot, "shim");
        // Jailer parents: walk up while the parent is a bwrap process.
        let parentResult = observeSnapshot(snapshot.ppid, root);
        while (parentResult.kind === "snapshot" && parentResult.snapshot.pid > 1) {
          const parent = parentResult.snapshot;
          const parentArgv = readProcFile(join(root, String(parent.pid), "cmdline"));
          if (parentArgv.kind === "uninspectable") {
            incomplete = true;
            unresolvedPids.add(parent.pid);
            break;
          }
          if (parentArgv.kind === "gone" || basename(parentArgv.content.split("\0")[0] ?? "") !== "bwrap") break;
          remember(parent, "bwrap");
          parentResult = observeSnapshot(parent.ppid, root);
          if (parentResult.kind === "uninspectable") {
            incomplete = true;
            unresolvedPids.add(parent.ppid);
            break;
          }
        }
      }
    } else {
      const cmdline = readProcFile(join(root, String(pid), "cmdline"));
      if (cmdline.kind === "uninspectable") {
        incomplete = true;
        unresolvedPids.add(pid);
      } else if (cmdline.kind === "read" && prefixes.some((prefix) => cmdline.content.includes(prefix))) {
        remember(snapshot, "bwrap");
      }
    }
  }
  return incomplete
    ? { kind: "uninspectable", processes: [...found.values()], unresolvedPids: [...unresolvedPids] }
    : { kind: "complete", processes: [...found.values()] };
}

/** Compatibility view for diagnostics; cleanup paths must use `discoverBoxProcesses` and honor uncertainty. */
export function findBoxProcesses(homeDir: string, root = DEFAULT_PROC_ROOT): BoxProcess[] {
  return [...discoverBoxProcesses(homeDir, root).processes];
}
