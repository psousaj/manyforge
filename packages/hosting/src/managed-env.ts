/**
 * Variables the platform adds to a workload's environment in memory (ADR 0014): today `DATABASE_URL` of the project's app database. They are
 * never stored in the environment store, never returned by an API and never set by an agent; the supervisor asks for them when it creates an
 * instance and hands them to the guest process. A project has one database: previews and production get the same variables.
 */
export type ManagedEnvScope = "production" | "preview";

export type ManagedEnv = {
  /** Injected after the stored environment (a managed name always wins) and counted as present for `env.required`. */
  readonly values: Readonly<Record<string, string>>;
  /** Secrets that are not whole values (the bare password inside a URL), by the name they are redacted as. */
  readonly extraSecrets: Readonly<Record<string, string>>;
  /** RFC 1918 IPv4 addresses the instance may reach in addition to its network mode (the database gate). Operator-supplied, never the tenant's. */
  readonly privateAddresses: readonly string[];
};

export type ManagedEnvSource = {
  /** The managed variables of a project's scope, or `undefined` when it has none (no database, or one that is not `ready`). */
  forScope(projectId: string, scope: ManagedEnvScope): ManagedEnv | undefined;
  /**
   * Empties the project's database; the supervisor calls it once, before the project's first release goes live and before any production
   * instance starts. Resolves true when there was no database or it is now empty, false when it could not be emptied (the publish then fails).
   */
  resetForGoLive?(projectId: string): Promise<boolean>;
};
