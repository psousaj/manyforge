// Cleanup / exit decisions for the M0 #1 KVM harness, kept pure so they are unit-testable without a microVM.
//
// Invariant: only evidence produced through the SDK path (worker reports verified, row gone, recorded VM pid
// gone, no listener) AND the supervisor's own independent look at the private PID namespace can make removal
// "verified". Whatever is left in the namespace is killed by namespace teardown when the supervisor exits;
// that is containment and never counts as cleanup success.

export type RemovalEvidence = {
  /** The phase child exited 0 and wrote ok:true. */
  phaseOk: boolean;
  /** The worker's own claim (row gone, stopped, VM pid gone, no listener). Untrusted on its own. */
  workerVerified: boolean | undefined;
  /** owned.json could be read and parsed (false = unknown identity). */
  ownedKnown: boolean;
  /** Supervisor-side problems for the recorded identity (VM pid alive, listener on recorded port). */
  identityProblems: string[];
  /** Supervisor-side problems from the private namespace population (remaining processes / unknown state). */
  namespaceProblems: string[];
};

export type RemovalVerdict = { verified: boolean; sdkVerified: boolean; containedByNamespaceTeardown: boolean; problems: string[] };

export function removalVerdict(e: RemovalEvidence): RemovalVerdict {
  const problems: string[] = [];
  if (!e.phaseOk) problems.push("SDK phase did not succeed");
  if (e.workerVerified !== true) problems.push("worker did not report removal verified");
  if (!e.ownedKnown) problems.push("owned box identity unknown");
  problems.push(...e.identityProblems, ...e.namespaceProblems);
  const verified = problems.length === 0;
  return {
    verified,
    sdkVerified: verified,
    // Residue exists only inside the namespace; its teardown contains it, but it is not a pass.
    containedByNamespaceTeardown: !verified && e.namespaceProblems.length > 0,
    problems,
  };
}

/** The primary remove phase never ran (earlier phase failed or interrupted): unverified by definition. */
export const NOT_RUN: RemovalVerdict = { verified: false, sdkVerified: false, containedByNamespaceTeardown: false, problems: ["primary remove phase was not run"] };

export type CleanupNature = "primary-verified" | "recovery-verified" | "unverified";
export type FinalOutcome = { exitCode: number; pass: boolean; nature: CleanupNature; homePreserved: boolean };

/**
 * Only an independently verified PRIMARY remove (with all phases ok, not interrupted) can pass. A recovery
 * cleanup that verifies the box gone only changes `nature` and lets the private run directory be deleted;
 * the run stays failed (exit 1).
 */
export function finalOutcome(i: { interrupted: "SIGINT" | "SIGTERM" | undefined; phasesOk: boolean; primary: RemovalVerdict; recovery: RemovalVerdict | null }): FinalOutcome {
  const nature: CleanupNature = i.primary.verified ? "primary-verified" : i.recovery?.verified === true ? "recovery-verified" : "unverified";
  const exitCode = i.interrupted ? (i.interrupted === "SIGINT" ? 130 : 143) : i.phasesOk && i.primary.verified ? 0 : 1;
  return { exitCode, pass: exitCode === 0, nature, homePreserved: nature === "unverified" };
}
