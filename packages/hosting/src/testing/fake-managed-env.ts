import type { ManagedEnv, ManagedEnvScope, ManagedEnvSource } from "../managed-env";

/** Mutable, notifying credential source for race tests; test-only and never used by production wiring. */
export class FakeManagedEnv implements ManagedEnvSource {
  readonly #scopes = new Map<string, ManagedEnv>();
  readonly #listeners = new Set<() => void>();
  #readiness: "ready" | "unavailable" | "cancelled" | "pending" = "ready";

  hasIntent(projectId: string, scope: ManagedEnvScope): boolean {
    return this.#scopes.has(`${projectId}/${scope}`);
  }

  readiness(): "ready" | "unavailable" | "cancelled" | "pending" {
    return this.#readiness;
  }

  forScope(projectId: string, scope: ManagedEnvScope): ManagedEnv | undefined {
    return this.#scopes.get(`${projectId}/${scope}`);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  set(projectId: string, scope: ManagedEnvScope, value: ManagedEnv): void {
    this.setSilently(projectId, scope, value);
    this.notify();
  }

  setSilently(projectId: string, scope: ManagedEnvScope, value: ManagedEnv): void {
    this.#scopes.set(`${projectId}/${scope}`, Object.freeze({
      values: Object.freeze({ ...value.values }),
      version: value.version,
      extraSecrets: Object.freeze({ ...value.extraSecrets }),
      privateAddresses: Object.freeze([...value.privateAddresses]),
    }));
  }

  setReadiness(value: "ready" | "unavailable" | "cancelled" | "pending"): void {
    this.#readiness = value;
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  notify(): void {
    this.#notify();
  }
}
