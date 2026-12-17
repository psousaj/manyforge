import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { PROJECT_DATA_HOLD_REASONS, projectData, projects, type ProjectDataHoldReason } from "./schema";

export { PROJECT_DATA_HOLD_REASONS, type ProjectDataHoldReason };

export type ProjectDataRow = typeof projectData.$inferSelect;

export function isProjectDataHoldReason(value: unknown): value is ProjectDataHoldReason {
  return typeof value === "string" && (PROJECT_DATA_HOLD_REASONS as readonly string[]).includes(value);
}

function assertHoldReason(reason: unknown): asserts reason is ProjectDataHoldReason {
  if (!isProjectDataHoldReason(reason)) throw new RangeError("hold reason must be one of the fixed hold codes");
}

function assertConfigVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new RangeError("expected config version must be a positive integer");
  }
}

/** Derived names and encrypted secrets for a new project_data row. Built by the caller (crypto lives elsewhere). */
export type ProjectDataIntent = {
  readonly dbName: string;
  readonly ownerRole: string;
  readonly appRole: string;
  readonly anonRole: string;
  readonly userRole: string;
  readonly runtimeRole: string;
  readonly appPasswordEnc: string;
  readonly rtPasswordEnc: string;
  readonly keyVersion: number;
};

export type EnsureDataIntentResult =
  | { readonly ok: true; readonly row: ProjectDataRow; readonly created: boolean }
  | { readonly ok: false; readonly error: { readonly code: "project_not_found"; readonly projectId: string } };

export type ProjectDataStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. */
  readonly clock?: () => number;
};

const FAILURE_REASON = /^[a-z0-9_]{1,100}$/;

/**
 * Control-plane state for ManyForge Data (ADR 0009). Same shape and rules as `ProjectAuthStore`: it
 * stores intent and lifecycle only, never talks to PostgreSQL and never sees a plaintext secret.
 * `project_data` rows are never deleted (migration 0006): disabling sets `enabled = 0` and drops
 * nothing. The status writes are compare-and-set on the current state and return whether they
 * applied, so a stale writer cannot overwrite what a newer one recorded.
 */
export class ProjectDataStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: ProjectDataStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    }
    return now;
  }

  get(projectId: string): ProjectDataRow | undefined {
    return this.#db.select().from(projectData).where(eq(projectData.projectId, projectId)).get();
  }

  /**
   * Returns the existing row, or creates it in `provisioning` with the secrets `build` produces.
   * One immediate transaction, so concurrent callers (also across processes) get one row and the
   * secrets of the first writer; `build` runs only when the row is actually created.
   */
  ensureIntent(projectId: string, build: () => ProjectDataIntent): EnsureDataIntentResult {
    return this.#db.transaction(
      (tx): EnsureDataIntentResult => {
        const existing = tx.select().from(projectData).where(eq(projectData.projectId, projectId)).get();
        if (existing) return { ok: true, row: existing, created: false };
        const project = tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).get();
        if (!project) return { ok: false, error: { code: "project_not_found", projectId } };
        const intent = build();
        const now = this.#now();
        const row = tx
          .insert(projectData)
          .values({
            projectId,
            enabled: true,
            state: "provisioning",
            failureReason: null,
            dbName: intent.dbName,
            ownerRole: intent.ownerRole,
            appRole: intent.appRole,
            anonRole: intent.anonRole,
            userRole: intent.userRole,
            runtimeRole: intent.runtimeRole,
            appPasswordEnc: intent.appPasswordEnc,
            rtPasswordEnc: intent.rtPasswordEnc,
            keyVersion: intent.keyVersion,
            schemaVersion: 0,
            configVersion: 1,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .get();
        return { ok: true, row, created: true };
      },
      { behavior: "immediate" },
    );
  }

  /** `updated_at` never moves backwards, even if the clock stepped back; the CHECK only requires >= created_at. */
  #stamp() {
    return sql`max(${projectData.updatedAt}, ${projectData.createdAt}, ${this.#now()})`;
  }

  /** `failed` -> `provisioning` before a retry, clearing the recorded reason. False when not `failed`. */
  markProvisioning(projectId: string): boolean {
    return (
      this.#db
        .update(projectData)
        .set({ state: "provisioning", failureReason: null, updatedAt: this.#stamp() })
        .where(and(eq(projectData.projectId, projectId), eq(projectData.state, "failed")))
        .returning({ projectId: projectData.projectId })
        .all().length > 0
    );
  }

  /** `provisioning` or `ready` (an upgrade) -> `ready` at `schemaVersion`. False when the row is `failed`. */
  markReady(projectId: string, schemaVersion: number): boolean {
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
      throw new RangeError("schemaVersion must be a positive integer");
    }
    return (
      this.#db
        .update(projectData)
        .set({ state: "ready", failureReason: null, schemaVersion, updatedAt: this.#stamp() })
        .where(and(eq(projectData.projectId, projectId), inArray(projectData.state, ["provisioning", "ready"])))
        .returning({ projectId: projectData.projectId })
        .all().length > 0
    );
  }

  /**
   * `provisioning` -> `failed`. A `ready` row is never flipped: a failed upgrade leaves the
   * last-known-good state usable. `reason` is a fixed lowercase code (never an error message, which
   * could carry secrets). False when the row is not `provisioning`.
   */
  markFailed(projectId: string, reason: string): boolean {
    if (!FAILURE_REASON.test(reason)) throw new RangeError("failure reason must be a fixed [a-z0-9_] code");
    return (
      this.#db
        .update(projectData)
        .set({ state: "failed", failureReason: reason, updatedAt: this.#stamp() })
        .where(and(eq(projectData.projectId, projectId), eq(projectData.state, "provisioning")))
        .returning({ projectId: projectData.projectId })
        .all().length > 0
    );
  }

  /**
   * Turns data on or off for a project. Never drops anything. A real change (the flag differs)
   * also bumps `config_version`; setting the value it already has changes nothing. Returns whether
   * the flag changed (false too when there is no row).
   */
  setEnabled(projectId: string, enabled: boolean): boolean {
    return (
      this.#db
        .update(projectData)
        .set({ enabled, configVersion: sql`${projectData.configVersion} + 1`, updatedAt: this.#stamp() })
        .where(and(eq(projectData.projectId, projectId), ne(projectData.enabled, enabled)))
        .returning({ projectId: projectData.projectId })
        .all().length > 0
    );
  }

  /**
   * Holds the project out of service for `reason` (migration 0007). Compare-and-set on the
   * `config_version` the caller observed when it decided to hold, and only while no hold exists: a
   * writer working from an older read (the config moved, or the hold was cleared and re-set since)
   * changes nothing, and an existing hold is never replaced by another reason. A real change bumps
   * `config_version`, so anything that caches on it rebuilds. Returns whether it applied (false too
   * when there is no row). Touches nothing else: not `state`, `enabled`, the secrets or the names.
   */
  setHold(projectId: string, reason: ProjectDataHoldReason, expectedConfigVersion: number): boolean {
    assertHoldReason(reason);
    assertConfigVersion(expectedConfigVersion);
    return (
      this.#db
        .update(projectData)
        .set({ holdReason: reason, configVersion: sql`${projectData.configVersion} + 1`, updatedAt: this.#stamp() })
        .where(
          and(
            eq(projectData.projectId, projectId),
            isNull(projectData.holdReason),
            eq(projectData.configVersion, expectedConfigVersion),
          ),
        )
        .returning({ projectId: projectData.projectId })
        .all().length > 0
    );
  }

  /**
   * Lifts a hold. Compare-and-set on both the reason and the `config_version` the caller observed,
   * so a stale writer cannot lift a hold that was set, cleared and set again by newer writers (the
   * version has moved even when the reason is the same). Bumps `config_version`. Returns whether it
   * applied.
   */
  clearHold(projectId: string, expectedReason: ProjectDataHoldReason, expectedConfigVersion: number): boolean {
    assertHoldReason(expectedReason);
    assertConfigVersion(expectedConfigVersion);
    return (
      this.#db
        .update(projectData)
        .set({ holdReason: null, configVersion: sql`${projectData.configVersion} + 1`, updatedAt: this.#stamp() })
        .where(
          and(
            eq(projectData.projectId, projectId),
            eq(projectData.holdReason, expectedReason),
            eq(projectData.configVersion, expectedConfigVersion),
          ),
        )
        .returning({ projectId: projectData.projectId })
        .all().length > 0
    );
  }

  /**
   * Enabled rows a reconciler must re-drive: still provisioning, failed, or provisioned by an older
   * schema version than `currentSchemaVersion`.
   */
  listNeedingReconcile(currentSchemaVersion: number): ProjectDataRow[] {
    return this.#db
      .select()
      .from(projectData)
      .where(
        and(
          eq(projectData.enabled, true),
          or(
            eq(projectData.state, "provisioning"),
            eq(projectData.state, "failed"),
            lt(projectData.schemaVersion, currentSchemaVersion),
          ),
        ),
      )
      .orderBy(projectData.createdAt, projectData.projectId)
      .all();
  }
}
