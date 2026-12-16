/**
 * Variables the platform adds to a workload's environment in memory (ADR 0014): today `DATABASE_URL` of the project's app database. They are
 * never stored in the environment store, never returned by an API and never set by an agent; the supervisor asks for them when it creates an
 * instance and hands them to the guest process.
 */
export type ManagedEnvScope = "production" | "preview";

export type ManagedEnv = {
  /** Injected after the stored environment (a managed name always wins) and counted as present for `env.required`. */
  readonly values: Readonly<Record<string, string>>;
  /**
   * Moves whenever any managed value does (a rotation): an instance created before is stale, and the log matcher of the old version is not reused
   * for the new one.
   */
  readonly version: number;
  /** Secrets that are not whole values (the bare password inside a URL), by the name they are redacted as. */
  readonly extraSecrets: Readonly<Record<string, string>>;
  /** RFC 1918 IPv4 addresses the instance may reach in addition to its network mode (the database gate). Operator-supplied, never the tenant's. */
  readonly privateAddresses: readonly string[];
};

export type ManagedEnvSource = {
  /** True when durable managed-resource intent exists, even if its credential is not ready yet. */
  hasIntent?(projectId: string, scope: ManagedEnvScope): boolean;
  /** Platform-wide capacity/reconciliation gate; pending and terminal failures are not credential-ready. */
  readiness?(): "ready" | "unavailable" | "cancelled" | "pending";
  /** The managed variables of a project's scope, or `undefined` when there is no ready credential. */
  forScope(projectId: string, scope: ManagedEnvScope): ManagedEnv | undefined;
  /** A credential/readiness change can kick blocked recovery without polling. */
  subscribe?(listener: () => void): () => void;
};
