// PID-namespace containment for the M0 #1 KVM harness (diagnostic fixture, NOT production code).
//
// Why: pinned BoxLite 0.16.4 signals numeric PIDs (shim.rs graceful_stop, `libc::kill(pid, ..)`, also on
// the force-remove path). On a shared host a reused PID could reach an unrelated process. The harness
// therefore runs the supervisor as PID 1 of a FRESH, UNPRIVILEGED PID namespace with its own procfs:
//
//   unshare --user --map-current-user --pid --fork --mount-proc --kill-child=SIGKILL -- <exe>
//
// (see scripts/pidns-launch.sh). Every numeric PID the SDK can address is then a PID of that namespace,
// and unrelated runner processes do not exist for it. Namespace teardown when PID 1 exits kills whatever is
// left: that is CONTAINMENT, never SDK cleanup success (see verdict.ts).
//
// This module holds the pure decision logic (unit-tested with fabricated facts, no microVM involved) and the
// /proc readers. It imports no SDK. Every unreadable fact is a problem, never "assumed fine".
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

export type UidMapLine = { inside: number; outside: number; count: number };
export type Proc = { pid: number; comm: string; state: string; ppid: number; startTicks: number; tasks: number[] };
/** `proc` entries that vanished mid-read are skipped (exited); anything else unreadable lands in `unknown`. */
export type Population = { procs: Proc[]; unknown: string[] };

export type NsFacts = {
  pid: number;
  ppid: number;
  uid: number;
  /** readlink /proc/self: equals `pid` only when /proc belongs to our PID namespace. */
  selfLink: string | null;
  /** readlink /proc/self/ns/pid, e.g. "pid:[4026532xxx]". */
  pidNs: string | null;
  pid1Ns: string | null;
  pid1StartTicks: number | null;
  /** The launcher's own PID namespace (MF1_OUTER_PIDNS); must differ from `pidNs`. */
  outerPidNs: string | null;
  /** /proc/self/status NSpid: PIDs from the viewpoint of the mounted procfs, innermost last. */
  nspid: number[] | null;
  capEff: string | null;
  uidMap: UidMapLine[] | null;
  /** Numeric top-level /proc entries. */
  procPids: number[] | null;
};

/** The identity the supervisor binds into run.json; phase children must reproduce it. */
export type PidNsBinding = { pidNs: string; initStartTicks: number };

// ------------------------------------------------------------------ parsing --

/** Parse /proc/<pid>/stat. comm may contain spaces and parentheses, so anchor on the LAST ')'. */
export function parseProcStat(text: string): { pid: number; comm: string; state: string; ppid: number; startTicks: number } | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 1 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 1).trim().split(/\s+/); // rest[0] is field 3 (state)
  const state = rest[0];
  const ppid = Number(rest[1]);
  const startTicks = Number(rest[19]); // field 22
  if (!Number.isInteger(pid) || !state || state.length !== 1 || !Number.isInteger(ppid) || !Number.isInteger(startTicks)) return null;
  return { pid, comm: text.slice(open + 1, close), state, ppid, startTicks };
}

export function parseNsPid(status: string): number[] | null {
  const line = status.split("\n").find((l) => l.startsWith("NSpid:"));
  if (!line) return null;
  const nums = line.slice("NSpid:".length).trim().split(/\s+/).map(Number);
  return nums.length > 0 && nums.every((n) => Number.isInteger(n) && n > 0) ? nums : null;
}

export function parseCapEff(status: string): string | null {
  const m = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(status);
  return m?.[1]?.toLowerCase() ?? null;
}

export function parseUidMap(text: string): UidMapLine[] | null {
  const lines: UidMapLine[] = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    const cols = raw.trim().split(/\s+/).map(Number);
    if (cols.length !== 3 || !cols.every((n) => Number.isInteger(n) && n >= 0)) return null;
    lines.push({ inside: cols[0] as number, outside: cols[1] as number, count: cols[2] as number });
  }
  return lines.length > 0 ? lines : null;
}

// ----------------------------------------------------------- pure decisions --

const NO_CAPS = "0000000000000000";

function commonProblems(f: NsFacts, out: string[]): void {
  if (f.selfLink !== String(f.pid)) out.push(`/proc is not this PID namespace's procfs (readlink /proc/self = ${f.selfLink ?? "unreadable"}, pid ${f.pid})`);
  if (!f.nspid || f.nspid.length !== 1 || f.nspid[0] !== f.pid) out.push(`NSpid shows outer namespaces or is unreadable (${JSON.stringify(f.nspid)}): /proc is not namespace-local`);
  if (f.pidNs === null) out.push("own PID namespace id unreadable");
  if (f.outerPidNs === null) out.push("MF1_OUTER_PIDNS missing: not started through scripts/pidns-launch.sh");
  else if (f.outerPidNs === f.pidNs) out.push("PID namespace equals the launcher's: not a fresh namespace");
  if (f.capEff !== NO_CAPS) out.push(`effective capabilities are ${f.capEff ?? "unreadable"}, expected none (must be unprivileged)`);
  if (!f.uidMap || f.uidMap.length !== 1 || f.uidMap[0]?.count !== 1 || f.uidMap[0]?.inside !== f.uid) out.push(`uid_map is not a single-uid mapping of the current user: ${JSON.stringify(f.uidMap)} (uid ${f.uid})`);
}

/** Facts the PID-1 supervisor must satisfy before it creates a run directory or touches the SDK. */
export function supervisorNamespaceProblems(f: NsFacts): string[] {
  const p: string[] = [];
  if (f.pid !== 1) p.push(`supervisor is PID ${f.pid}, not namespace PID 1: it was not started in a private PID namespace`);
  commonProblems(f, p);
  if (f.pid1Ns !== f.pidNs || f.pid1Ns === null) p.push("PID 1 is not in our PID namespace");
  if (f.procPids === null) p.push("cannot enumerate /proc");
  else if (f.procPids.length !== 1 || f.procPids[0] !== 1) p.push(`private namespace is not empty at start: pids ${f.procPids.join(",")}`);
  return p;
}

/** Facts a phase child must satisfy: same namespace, directly under the bound PID 1 of this run. */
export function phaseNamespaceProblems(f: NsFacts, bound: PidNsBinding | null): string[] {
  const p: string[] = [];
  if (f.pid <= 1) p.push("phase child must not be PID 1");
  if (f.ppid !== 1) p.push(`phase child's parent is ${f.ppid}, not the namespace PID 1 supervisor`);
  commonProblems(f, p);
  if (!bound) p.push("run identity carries no PID namespace binding");
  else {
    if (f.pidNs !== bound.pidNs) p.push(`PID namespace ${f.pidNs} is not the one bound to this run (${bound.pidNs})`);
    if (f.pid1Ns !== bound.pidNs) p.push(`PID 1 namespace ${f.pid1Ns} is not the bound namespace`);
    if (f.pid1StartTicks !== bound.initStartTicks) p.push("PID 1 is not the supervisor that issued this run");
  }
  return p;
}

/** A zombie whose every thread is gone holds no resources; a Z leader with live threads is NOT inert. */
export function isInert(p: Proc): boolean {
  return (p.state === "Z" || p.state === "X") && p.tasks.every((t) => t === p.pid);
}

export function residualProcs(pop: Population, selfPid: number): Proc[] {
  return pop.procs.filter((p) => p.pid !== selfPid && !isInert(p));
}

export const describeProc = (p: Proc): string => `${p.pid}:${p.comm}:${p.state}`;

/** Problems preventing "nothing but this supervisor (and inert zombies) remains in the namespace". */
export function quiescenceProblems(pop: Population, selfPid: number): string[] {
  return [...residualProcs(pop, selfPid).map((p) => `process remains in the private namespace: ${describeProc(p)}`), ...pop.unknown.map((u) => `unknown namespace state: ${u}`)];
}

// -------------------------------------------------------------- /proc readers --

const errCode = (e: unknown): string | undefined => (e as { code?: string }).code;
const tryRead = <T>(fn: () => T): T | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};
const link = (p: string): string | null => tryRead(() => readlinkSync(p));

export function readNsFacts(env: { [k: string]: string | undefined } = process.env): NsFacts {
  const status = tryRead(() => readFileSync("/proc/self/status", "utf8"));
  const stat1 = tryRead(() => parseProcStat(readFileSync("/proc/1/stat", "utf8")));
  const procPids = tryRead(() => readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n)).map(Number).sort((a, b) => a - b));
  const outer = env.MF1_OUTER_PIDNS;
  return {
    pid: process.pid,
    ppid: process.ppid,
    uid: process.getuid?.() ?? -1,
    selfLink: link("/proc/self"),
    pidNs: link("/proc/self/ns/pid"),
    pid1Ns: link("/proc/1/ns/pid"),
    pid1StartTicks: stat1?.startTicks ?? null,
    outerPidNs: outer && /^pid:\[\d+\]$/.test(outer) ? outer : null,
    nspid: status === null ? null : parseNsPid(status),
    capEff: status === null ? null : parseCapEff(status),
    uidMap: tryRead(() => parseUidMap(readFileSync("/proc/self/uid_map", "utf8"))),
    procPids,
  };
}

/** One process: `"gone"` (ENOENT mid-read) is a fact; any other failure is `"unknown"`. */
export function readProc(pid: number): Proc | "gone" | "unknown" {
  try {
    const st = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (!st) return "unknown";
    const tasks = readdirSync(`/proc/${pid}/task`).filter((n) => /^[0-9]+$/.test(n)).map(Number);
    return { ...st, tasks };
  } catch (e) {
    return errCode(e) === "ENOENT" || errCode(e) === "ESRCH" ? "gone" : "unknown";
  }
}

/** Every process currently in the private namespace. Reads only /proc stat/task; never signals anything. */
export function readPopulation(): Population {
  let names: string[];
  try {
    names = readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n));
  } catch (e) {
    return { procs: [], unknown: [`cannot list /proc: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const procs: Proc[] = [];
  const unknown: string[] = [];
  for (const n of names) {
    const r = readProc(Number(n));
    if (r === "unknown") unknown.push(`pid ${n} unreadable`);
    else if (r !== "gone") procs.push(r);
  }
  return { procs, unknown };
}

/** A process the SDK recorded is alive unless it is gone or an inert zombie (as upstream is_process_alive). */
export function vmPidProblem(pid: number): string | null {
  const r = readProc(pid);
  if (r === "gone") return null;
  if (r === "unknown") return `pid ${pid} state unknown (treated as not gone)`;
  return isInert(r) ? null : `pid ${pid} is still alive (${describeProc(r)})`;
}
