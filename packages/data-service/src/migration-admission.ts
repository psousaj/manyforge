import { DATA_MIGRATION_CONNECTIONS } from "./capacity";
import { deriveDataNames } from "./names";

/**
 * Fixed, value-free busy codes. Neither names a project, and they are distinct so a caller can tell
 * "this project is already migrating" (retry later, same request) from "the service is at its
 * migration budget" (retry later, any project).
 */
export type MigrationBusyCode = "migration_project_busy" | "migration_capacity_busy";

export type MigrationAdmit =
  | {
      readonly ok: true;
      /** Frees the slot. Idempotent, and a release from an earlier admission never frees a later one. */
      readonly release: () => void;
    }
  | { readonly ok: false; readonly code: MigrationBusyCode };

export type MigrationRun<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: MigrationBusyCode };

/**
 * Process-local admission for the migration runner: at most one active migration per project and at
 * most `limit` (default {@link DATA_MIGRATION_CONNECTIONS}) across projects, refused immediately
 * (never queued) when either bound is reached.
 *
 * This bounds one process only. The cross-process guarantees (a PostgreSQL advisory lock per project,
 * a budget across every ManyForge process) are separate requirements that this does not provide.
 * Every consumer of the same budget must share one instance; {@link processMigrationAdmission} is
 * that instance for the service, and tests construct their own.
 */
export class MigrationAdmission {
  readonly limit: number;
  /** Canonical project key (the id's hex) -> that admission's token. Holds nothing once idle. */
  readonly #active = new Map<string, symbol>();

  constructor(options: { readonly limit?: number } = {}) {
    const limit = options.limit ?? DATA_MIGRATION_CONNECTIONS;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("migration admission limit must be a positive integer");
    this.limit = limit;
  }

  /** Migrations currently admitted. */
  get active(): number {
    return this.#active.size;
  }

  /** Throws `InvalidProjectIdError` for an id that is not canonical, before touching any state. */
  tryAdmit(projectId: string): MigrationAdmit {
    const key = deriveDataNames(projectId).hex;
    if (this.#active.has(key)) return { ok: false, code: "migration_project_busy" };
    if (this.#active.size >= this.limit) return { ok: false, code: "migration_capacity_busy" };
    const token = Symbol("migration");
    this.#active.set(key, token);
    return {
      ok: true,
      release: () => {
        if (this.#active.get(key) === token) this.#active.delete(key);
      },
    };
  }

  /** Runs `work` while admitted and releases afterwards, whether it resolves, rejects or throws. */
  async run<T>(projectId: string, work: () => Promise<T> | T): Promise<MigrationRun<T>> {
    const admit = this.tryAdmit(projectId);
    if (!admit.ok) return admit;
    try {
      return { ok: true, value: await work() };
    } finally {
      admit.release();
    }
  }
}

/** The service's single admission: every consumer of the migration connection budget in this process uses it. */
export const processMigrationAdmission = new MigrationAdmission();
