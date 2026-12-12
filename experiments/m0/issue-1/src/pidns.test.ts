// Pure decision tests with FABRICATED facts. These never create a namespace, a microVM or any process and are
// NOT hardware/KVM evidence; they only pin the fail-closed gating and cleanup decisions.
import { describe, expect, test } from "bun:test";
import { isInert, parseCapEff, parseNsPid, parseProcStat, parseUidMap, phaseNamespaceProblems, quiescenceProblems, residualProcs, supervisorNamespaceProblems, type NsFacts, type PidNsBinding, type Population, type Proc } from "./pidns.ts";

const PIDNS = "pid:[4026533000]";
const OUTER = "pid:[4026531836]";

const supervisorFacts = (over: Partial<NsFacts> = {}): NsFacts => ({
  pid: 1,
  ppid: 0,
  uid: 1001,
  selfLink: "1",
  pidNs: PIDNS,
  pid1Ns: PIDNS,
  pid1StartTicks: 777,
  outerPidNs: OUTER,
  nspid: [1],
  capEff: "0000000000000000",
  uidMap: [{ inside: 1001, outside: 1001, count: 1 }],
  procPids: [1],
  ...over,
});
const binding: PidNsBinding = { pidNs: PIDNS, initStartTicks: 777 };
const phaseFacts = (over: Partial<NsFacts> = {}): NsFacts => supervisorFacts({ pid: 9, ppid: 1, selfLink: "9", nspid: [9], procPids: [1, 9], ...over });
const proc = (over: Partial<Proc> = {}): Proc => ({ pid: 40, comm: "boxlite-shim", state: "S", ppid: 1, startTicks: 1, tasks: [40], ...over });

describe("supervisor namespace gating", () => {
  test("accepts a fresh unprivileged namespace with namespace-local /proc", () => {
    expect(supervisorNamespaceProblems(supervisorFacts())).toEqual([]);
  });

  test("refuses direct invocation in the host PID namespace", () => {
    const p = supervisorNamespaceProblems(supervisorFacts({ pid: 31337, ppid: 4000, selfLink: "31337", nspid: [31337], outerPidNs: null, pidNs: OUTER, pid1Ns: OUTER, procPids: [1, 2, 31337] }));
    expect(p.some((m) => m.includes("not namespace PID 1"))).toBe(true);
    expect(p.some((m) => m.includes("MF1_OUTER_PIDNS missing"))).toBe(true);
    expect(p.some((m) => m.includes("not empty at start"))).toBe(true);
  });

  test("refuses PID 1 whose /proc is the outer procfs (host pids visible)", () => {
    expect(supervisorNamespaceProblems(supervisorFacts({ selfLink: "28123", nspid: [28123, 1] })).length).toBeGreaterThanOrEqual(2);
    expect(supervisorNamespaceProblems(supervisorFacts({ selfLink: null }))[0]).toContain("not this PID namespace's procfs");
  });

  test("refuses a namespace equal to the launcher's, e.g. a plain container PID 1", () => {
    expect(supervisorNamespaceProblems(supervisorFacts({ outerPidNs: PIDNS }))).toContain("PID namespace equals the launcher's: not a fresh namespace");
  });

  test("refuses privileged or wide-mapped user namespaces", () => {
    expect(supervisorNamespaceProblems(supervisorFacts({ capEff: "000001ffffffffff" })).some((m) => m.includes("unprivileged"))).toBe(true);
    expect(supervisorNamespaceProblems(supervisorFacts({ uidMap: [{ inside: 0, outside: 0, count: 4294967295 }] })).some((m) => m.includes("uid_map"))).toBe(true);
    expect(supervisorNamespaceProblems(supervisorFacts({ uidMap: null })).some((m) => m.includes("uid_map"))).toBe(true);
  });

  test("any unreadable fact is a problem, never assumed fine", () => {
    for (const over of [{ pidNs: null, pid1Ns: null }, { nspid: null }, { procPids: null }, { capEff: null }, { outerPidNs: null }] as Partial<NsFacts>[]) {
      expect(supervisorNamespaceProblems(supervisorFacts(over)).length).toBeGreaterThan(0);
    }
  });
});

describe("phase child binding", () => {
  test("accepts a direct child of the bound PID 1", () => {
    expect(phaseNamespaceProblems(phaseFacts(), binding)).toEqual([]);
  });

  test("refuses a direct --phase invocation from the host namespace", () => {
    const p = phaseNamespaceProblems(phaseFacts({ pid: 5000, ppid: 4999, selfLink: "5000", nspid: [5000], pidNs: OUTER, pid1Ns: OUTER, pid1StartTicks: 12, outerPidNs: null }), binding);
    expect(p.some((m) => m.includes("not the namespace PID 1"))).toBe(true);
    expect(p.some((m) => m.includes("not the one bound"))).toBe(true);
    expect(p.some((m) => m.includes("not the supervisor that issued"))).toBe(true);
  });

  test("repeats per-phase uid map, capabilities, procfs and namespace checks (fails closed without a real PID namespace)", () => {
    expect(phaseNamespaceProblems(phaseFacts({ uidMap: [{ inside: 0, outside: 0, count: 4294967295 }] }), binding).some((m) => m.includes("uid_map"))).toBe(true);
    expect(phaseNamespaceProblems(phaseFacts({ uidMap: null }), binding).some((m) => m.includes("uid_map"))).toBe(true);
    expect(phaseNamespaceProblems(phaseFacts({ capEff: "000001ffffffffff" }), binding).some((m) => m.includes("unprivileged"))).toBe(true);
    expect(phaseNamespaceProblems(phaseFacts({ selfLink: "31337", nspid: [31337, 9] }), binding).length).toBeGreaterThanOrEqual(2);
    expect(phaseNamespaceProblems(phaseFacts({ outerPidNs: null }), binding).some((m) => m.includes("MF1_OUTER_PIDNS"))).toBe(true);
    // a plain host process: not PID-1-parented, no outer id, host namespace, wide uid map, full caps
    const host = phaseFacts({ pid: 5000, ppid: 4999, selfLink: "5000", nspid: [5000], pidNs: OUTER, pid1Ns: OUTER, pid1StartTicks: 12, outerPidNs: null, capEff: "000001ffffffffff", uidMap: [{ inside: 0, outside: 0, count: 4294967295 }] });
    expect(phaseNamespaceProblems(host, binding).length).toBeGreaterThanOrEqual(6);
  });

  test("refuses a run identity without a namespace binding", () => {
    expect(phaseNamespaceProblems(phaseFacts(), null)).toContain("run identity carries no PID namespace binding");
  });

  test("refuses another namespace, another PID 1, a grandchild and PID 1 itself", () => {
    expect(phaseNamespaceProblems(phaseFacts({ pidNs: "pid:[4026539999]", pid1Ns: "pid:[4026539999]" }), binding).length).toBeGreaterThan(0);
    expect(phaseNamespaceProblems(phaseFacts({ pid1StartTicks: 778 }), binding)).toContain("PID 1 is not the supervisor that issued this run");
    expect(phaseNamespaceProblems(phaseFacts({ ppid: 7 }), binding).some((m) => m.includes("not the namespace PID 1"))).toBe(true);
    expect(phaseNamespaceProblems(supervisorFacts(), binding)).toContain("phase child must not be PID 1");
  });
});

describe("/proc parsing", () => {
  test("stat with spaces and parentheses in comm", () => {
    const stat = "42 (a) b (c) S 1 42 42 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 3 0 98765 1000 100 18446744073709551615";
    expect(parseProcStat(stat)).toEqual({ pid: 42, comm: "a) b (c", state: "S", ppid: 1, startTicks: 98765 });
  });
  test("malformed stat is null", () => {
    expect(parseProcStat("garbage")).toBeNull();
    expect(parseProcStat("1 (x) SS 1")).toBeNull();
  });
  test("NSpid, CapEff, uid_map", () => {
    expect(parseNsPid("Name:\tx\nNSpid:\t1\nFoo:\t2\n")).toEqual([1]);
    expect(parseNsPid("NSpid:\t4242\t1\n")).toEqual([4242, 1]);
    expect(parseNsPid("nothing")).toBeNull();
    expect(parseCapEff("CapEff:\t0000000000000000\n")).toBe("0000000000000000");
    expect(parseUidMap("      1001       1001          1\n")).toEqual([{ inside: 1001, outside: 1001, count: 1 }]);
    expect(parseUidMap("1 2\n")).toBeNull();
  });
});

describe("namespace population", () => {
  test("inert zombies are ignored; a zombie leader with live threads is not", () => {
    expect(isInert(proc({ state: "Z", tasks: [40] }))).toBe(true);
    expect(isInert(proc({ state: "Z", tasks: [40, 41] }))).toBe(false);
    expect(isInert(proc({ state: "S" }))).toBe(false);
  });

  test("only the supervisor (and inert zombies) is quiescent", () => {
    const self = proc({ pid: 1, comm: "bun" });
    expect(quiescenceProblems({ procs: [self], unknown: [] }, 1)).toEqual([]);
    expect(quiescenceProblems({ procs: [self, proc({ pid: 77, state: "Z", tasks: [77] })], unknown: [] }, 1)).toEqual([]);
  });

  test("a remaining process or unknown state blocks success", () => {
    const pop: Population = { procs: [proc({ pid: 1, comm: "bun" }), proc({ pid: 40 })], unknown: ["pid 41 unreadable"] };
    expect(residualProcs(pop, 1).map((p) => p.pid)).toEqual([40]);
    expect(quiescenceProblems(pop, 1)).toEqual(["process remains in the private namespace: 40:boxlite-shim:S", "unknown namespace state: pid 41 unreadable"]);
  });
});
