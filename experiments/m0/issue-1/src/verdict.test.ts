// Pure cleanup/exit decision tests (fabricated evidence; no microVM, no namespace, no KVM evidence).
import { describe, expect, test } from "bun:test";
import { finalOutcome, NOT_RUN, removalVerdict, type RemovalEvidence } from "./verdict.ts";

const good: RemovalEvidence = { phaseOk: true, workerVerified: true, ownedKnown: true, identityProblems: [], namespaceProblems: [] };

describe("removalVerdict", () => {
  test("verified only with phase, worker, identity and namespace evidence together", () => {
    expect(removalVerdict(good)).toEqual({ verified: true, sdkVerified: true, containedByNamespaceTeardown: false, problems: [] });
  });

  test("worker claiming success is not trusted when the VM pid or listener remains", () => {
    const v = removalVerdict({ ...good, identityProblems: ["listener remains on host port 41000: tcp:0100007F"] });
    expect(v.verified).toBe(false);
    expect(v.containedByNamespaceTeardown).toBe(false);
  });

  test("a remaining process in the namespace is never SDK cleanup success, only containment", () => {
    const v = removalVerdict({ ...good, namespaceProblems: ["process remains in the private namespace: 40:boxlite-shim:S"] });
    expect(v.verified).toBe(false);
    expect(v.sdkVerified).toBe(false);
    expect(v.containedByNamespaceTeardown).toBe(true);
  });

  test("worker reporting false/undefined, failed phase or unknown identity refuse PASS", () => {
    expect(removalVerdict({ ...good, workerVerified: false }).verified).toBe(false);
    expect(removalVerdict({ ...good, workerVerified: undefined }).verified).toBe(false);
    expect(removalVerdict({ ...good, phaseOk: false }).verified).toBe(false);
    expect(removalVerdict({ ...good, ownedKnown: false }).verified).toBe(false);
  });
});

describe("finalOutcome (primary remove and recovery cleanup stay separate)", () => {
  const verified = removalVerdict(good);
  const unverified = removalVerdict({ ...good, namespaceProblems: ["process remains in the private namespace: 40:boxlite-shim:S"] });

  test("passes only with all phases ok and an independently verified primary remove", () => {
    expect(finalOutcome({ interrupted: undefined, phasesOk: true, primary: verified, recovery: null })).toEqual({ exitCode: 0, pass: true, nature: "primary-verified", homePreserved: false });
    expect(finalOutcome({ interrupted: undefined, phasesOk: false, primary: verified, recovery: null }).exitCode).toBe(1);
  });

  test("remove worker exited ok but unverified + recovery cleanup verified => exit 1, nature recovery-verified", () => {
    const o = finalOutcome({ interrupted: undefined, phasesOk: true, primary: unverified, recovery: verified });
    expect(o).toEqual({ exitCode: 1, pass: false, nature: "recovery-verified", homePreserved: false });
  });

  test("neither verified => exit 1, run directory preserved", () => {
    expect(finalOutcome({ interrupted: undefined, phasesOk: true, primary: unverified, recovery: unverified })).toEqual({ exitCode: 1, pass: false, nature: "unverified", homePreserved: true });
  });

  test("primary never ran (earlier phase failed) cannot pass even if recovery verified", () => {
    const o = finalOutcome({ interrupted: undefined, phasesOk: false, primary: NOT_RUN, recovery: verified });
    expect(o.exitCode).toBe(1);
    expect(o.nature).toBe("recovery-verified");
  });

  test("signals win over success", () => {
    expect(finalOutcome({ interrupted: "SIGINT", phasesOk: true, primary: verified, recovery: null }).exitCode).toBe(130);
    expect(finalOutcome({ interrupted: "SIGTERM", phasesOk: true, primary: verified, recovery: null }).exitCode).toBe(143);
  });
});
