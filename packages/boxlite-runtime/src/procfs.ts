import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

/** Linux USER_HZ: `/proc/<pid>/stat` times are in units of 1/100 s on every supported platform. */
const CLOCK_TICKS_PER_SECOND = 100;
const NANOS_PER_TICK = 1_000_000_000 / CLOCK_TICKS_PER_SECOND;

export const DEFAULT_PROC_ROOT = "/proc";

export type ProcessSnapshot = {
  readonly pid: number;
  readonly ppid: number;
  /** Single-letter state; `Z` and `X` mean the process is gone for our purposes. */
  readonly state: string;
  /** Start time in clock ticks since boot; with the pid it identifies a process despite pid reuse. */
  readonly startTicks: number;
  readonly cpuTicks: number;
};

export type ProcessIdentity = { readonly pid: number; readonly startTicks: number };
export type ProcessIdentityStatus = "alive" | "gone" | "uninspectable";

export type BoxProcess = ProcessIdentity & { readonly kind: "shim" | "bwrap" };

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Parses `/proc/<pid>/stat`; the command name may contain spaces and parentheses, so split at the last `)`. */
export function parseStat(pid: number, content: string): ProcessSnapshot | undefined {
  const close = content.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = content.slice(close + 2).split(" ");
  // fields[0] is the state (field 3); ppid field 4; utime 14; stime 15; starttime 22.
  const state = fields[0];
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const startTicks = Number(fields[19]);
  if (!state || [ppid, utime, stime, startTicks].some((value) => !Number.isFinite(value))) return undefined;
  return { pid, ppid, state, startTicks, cpuTicks: utime + stime };
}

export function readSnapshot(pid: number, root = DEFAULT_PROC_ROOT): ProcessSnapshot | undefined {
  try {
    return parseStat(pid, readFileSync(join(root, String(pid), "stat"), "utf8"));
  } catch {
    return undefined;
  }
}

export function listPids(root = DEFAULT_PROC_ROOT): number[] {
  try {
    return readdirSync(root)
      .filter((entry) => /^[0-9]+$/.test(entry))
      .map(Number);
  } catch {
    return [];
  }
}

export function readBootId(root = DEFAULT_PROC_ROOT): string {
  try {
    return readFileSync(join(root, "sys/kernel/random/boot_id"), "utf8").trim();
  } catch {
    return "unknown";
  }
}

function readArgv0(pid: number, root: string): string | undefined {
  try {
    const raw = readFileSync(join(root, String(pid), "cmdline"), "utf8");
    return raw.split("\0")[0] || undefined;
  } catch {
    return undefined;
  }
}

function readCmdline(pid: number, root: string): string {
  try {
    return readFileSync(join(root, String(pid), "cmdline"), "utf8").replace(/\0/g, " ");
  } catch {
    return "";
  }
}

function fdTargets(pid: number, root: string): string[] {
  const dir = join(root, String(pid), "fd");
  const targets: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return targets;
  }
  for (const entry of entries) {
    try {
      targets.push(readlinkSync(join(dir, entry)));
    } catch {
      // descriptor closed while scanning
    }
  }
  return targets;
}

export function isAlive(identity: ProcessIdentity, root = DEFAULT_PROC_ROOT): boolean {
  return inspectProcessIdentity(identity, root) === "alive";
}

/** Distinguishes confirmed absence/PID reuse from an unreadable or malformed stat file. */
export function inspectProcessIdentity(identity: ProcessIdentity, root = DEFAULT_PROC_ROOT): ProcessIdentityStatus {
  let content: string;
  try {
    content = readFileSync(join(root, String(identity.pid), "stat"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "gone" : "uninspectable";
  }
  const snapshot = parseStat(identity.pid, content);
  if (snapshot === undefined) return "uninspectable";
  if (snapshot.startTicks !== identity.startTicks || snapshot.state === "Z" || snapshot.state === "X") return "gone";
  return "alive";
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

/** The process and everything below it, parents first. */
export function processTree(rootPid: number, root = DEFAULT_PROC_ROOT): ProcessSnapshot[] {
  const byParent = new Map<number, ProcessSnapshot[]>();
  for (const pid of listPids(root)) {
    const snapshot = readSnapshot(pid, root);
    if (!snapshot) continue;
    byParent.set(snapshot.ppid, [...(byParent.get(snapshot.ppid) ?? []), snapshot]);
  }
  const start = readSnapshot(rootPid, root);
  if (!start || start.state === "Z" || start.state === "X") return [];
  const out: ProcessSnapshot[] = [];
  const seen = new Set<number>();
  const walk = (snapshot: ProcessSnapshot): void => {
    if (seen.has(snapshot.pid)) return;
    seen.add(snapshot.pid);
    out.push(snapshot);
    for (const child of byParent.get(snapshot.pid) ?? []) walk(child);
  };
  walk(start);
  return out;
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
  if (tree.length === 0) return undefined;
  return {
    memoryBytes: tree.reduce((sum, snapshot) => sum + residentBytes(snapshot.pid, root), 0),
    cpuTimeNanos: Math.round(tree.reduce((sum, snapshot) => sum + snapshot.cpuTicks, 0) * NANOS_PER_TICK),
  };
}

/**
 * Finds VMM processes that belong to one BoxLite home: `boxlite-shim` processes holding files below
 * `<home>/boxes/`, the `bwrap` jailer processes above them, and `bwrap` processes naming that directory.
 * The shim's command line carries no home path (M0 probe), so open descriptors are the evidence.
 */
export function findBoxProcesses(homeDir: string, root = DEFAULT_PROC_ROOT): BoxProcess[] {
  let home: string;
  try {
    home = realpathSync(homeDir);
  } catch {
    home = homeDir;
  }
  const prefixes = [...new Set([`${home}/boxes/`, `${homeDir}/boxes/`])];
  const found = new Map<number, BoxProcess>();
  const remember = (snapshot: ProcessSnapshot, kind: "shim" | "bwrap"): void => {
    found.set(snapshot.pid, { pid: snapshot.pid, startTicks: snapshot.startTicks, kind });
  };

  for (const pid of listPids(root)) {
    if (pid === process.pid) continue;
    const argv0 = readArgv0(pid, root);
    if (argv0 === undefined) continue;
    const name = basename(argv0);
    if (name !== "boxlite-shim" && name !== "bwrap") continue;
    const snapshot = readSnapshot(pid, root);
    if (!snapshot || snapshot.state === "Z" || snapshot.state === "X") continue;
    if (name === "boxlite-shim") {
      if (fdTargets(pid, root).some((target) => prefixes.some((prefix) => target.startsWith(prefix)))) {
        remember(snapshot, "shim");
        // Jailer parents: walk up while the parent is a bwrap process.
        let parent = readSnapshot(snapshot.ppid, root);
        while (parent && parent.pid > 1 && basename(readArgv0(parent.pid, root) ?? "") === "bwrap") {
          remember(parent, "bwrap");
          parent = readSnapshot(parent.ppid, root);
        }
      }
    } else if (prefixes.some((prefix) => readCmdline(pid, root).includes(prefix))) {
      remember(snapshot, "bwrap");
    }
  }
  return [...found.values()];
}
