export type StartupCleanupOwner = {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly purpose: "build" | "runtime";
};

export type StartupCleanupObligations = {
  readonly sdkBoxIds: readonly string[];
  readonly processes: readonly unknown[];
  readonly uninspectableProcesses?: readonly unknown[];
  readonly attributedOwners?: readonly StartupCleanupOwner[];
  readonly unknown: boolean;
};

export type StartupCleanupGate = {
  readonly unknown: boolean;
  readonly blockedScopes: readonly string[];
};

/**
 * Convert adapter cleanup obligations into hosting writer gates. Known owners
 * block only their instance scope; missing/corrupt ownership remains global.
 */
export function startupCleanupGate(
  obligations: StartupCleanupObligations,
  getInstance: (deploymentId: string) => { readonly projectId: string; readonly kind: string } | undefined,
): StartupCleanupGate {
  const hasWork = obligations.sdkBoxIds.length > 0 || obligations.processes.length > 0 ||
    (obligations.uninspectableProcesses?.length ?? 0) > 0;
  let unknown = obligations.unknown || (hasWork && (obligations.attributedOwners?.length ?? 0) === 0);
  const blockedScopes = new Set<string>();
  for (const owner of obligations.attributedOwners ?? []) {
    const instance = getInstance(owner.deploymentId);
    if (instance === undefined || instance.projectId !== owner.projectId ||
      (instance.kind !== "production" && instance.kind !== "preview")) {
      unknown = true;
      continue;
    }
    blockedScopes.add(`${instance.projectId}/${instance.kind}`);
  }
  return { unknown, blockedScopes: [...blockedScopes] };
}
