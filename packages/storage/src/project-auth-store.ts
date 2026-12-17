import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import { projectAuth, projectAuthProviders, projects, type AuthProvider, AUTH_PROVIDERS } from "./schema";

export type ProjectAuthRow = typeof projectAuth.$inferSelect;
export type ProjectAuthProviderRow = typeof projectAuthProviders.$inferSelect;

/** Encrypted secrets and derived names for a new project_auth row. Built by the caller (crypto lives elsewhere). */
export type ProjectAuthIntent = {
  readonly dbName: string;
  readonly ownerRole: string;
  readonly runtimeRole: string;
  readonly rolePasswordEnc: string;
  readonly secretEnc: string;
  readonly keyVersion: number;
};

export type EnsureIntentResult =
  | { readonly ok: true; readonly row: ProjectAuthRow; readonly created: boolean }
  | { readonly ok: false; readonly error: { readonly code: "project_not_found"; readonly projectId: string } };

export type ProjectAuthStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. */
  readonly clock?: () => number;
};

const FAILURE_REASON = /^[a-z0-9_]{1,100}$/;

/**
 * Control-plane state for ManyForge Auth. It stores intent and lifecycle only; it never talks to
 * PostgreSQL and never sees a plaintext secret. `project_auth` rows are never deleted (migration
 * 0005): disabling a project's auth sets `enabled = 0` and drops nothing. Provider rows can be
 * removed. The status writes (`markProvisioning`, `markReady`, `markFailed`) are compare-and-set
 * on the current state and return whether they applied, so a stale writer cannot overwrite what a
 * newer one recorded.
 */
export class ProjectAuthStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;

  constructor(db: StorageDb, options: ProjectAuthStoreOptions = {}) {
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

  get(projectId: string): ProjectAuthRow | undefined {
    return this.#db.select().from(projectAuth).where(eq(projectAuth.projectId, projectId)).get();
  }

  /**
   * Returns the existing row, or creates it in `provisioning` with the secrets `build` produces.
   * One immediate transaction, so concurrent callers (also across processes) get one row and the
   * secrets of the first writer; `build` runs only when the row is actually created.
   */
  ensureIntent(projectId: string, build: () => ProjectAuthIntent): EnsureIntentResult {
    return this.#db.transaction(
      (tx): EnsureIntentResult => {
        const existing = tx.select().from(projectAuth).where(eq(projectAuth.projectId, projectId)).get();
        if (existing) return { ok: true, row: existing, created: false };
        const project = tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).get();
        if (!project) return { ok: false, error: { code: "project_not_found", projectId } };
        const intent = build();
        const now = this.#now();
        const row = tx
          .insert(projectAuth)
          .values({
            projectId,
            enabled: true,
            state: "provisioning",
            failureReason: null,
            dbName: intent.dbName,
            ownerRole: intent.ownerRole,
            runtimeRole: intent.runtimeRole,
            rolePasswordEnc: intent.rolePasswordEnc,
            secretEnc: intent.secretEnc,
            secretVersion: 1,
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
    return sql`max(${projectAuth.updatedAt}, ${projectAuth.createdAt}, ${this.#now()})`;
  }

  /** `failed` -> `provisioning` before a retry, clearing the recorded reason. False when not `failed`. */
  markProvisioning(projectId: string): boolean {
    return (
      this.#db
        .update(projectAuth)
        .set({ state: "provisioning", failureReason: null, updatedAt: this.#stamp() })
        .where(and(eq(projectAuth.projectId, projectId), eq(projectAuth.state, "failed")))
        .returning({ projectId: projectAuth.projectId })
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
        .update(projectAuth)
        .set({ state: "ready", failureReason: null, schemaVersion, updatedAt: this.#stamp() })
        .where(
          and(eq(projectAuth.projectId, projectId), inArray(projectAuth.state, ["provisioning", "ready"])),
        )
        .returning({ projectId: projectAuth.projectId })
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
        .update(projectAuth)
        .set({ state: "failed", failureReason: reason, updatedAt: this.#stamp() })
        .where(and(eq(projectAuth.projectId, projectId), eq(projectAuth.state, "provisioning")))
        .returning({ projectId: projectAuth.projectId })
        .all().length > 0
    );
  }

  /**
   * Turns auth on or off for a project. Never drops anything. A real change (the flag differs)
   * also bumps `config_version`, so running instances notice and retire; setting the value it
   * already has changes nothing. Returns whether the flag changed (false too when there is no row).
   */
  setEnabled(projectId: string, enabled: boolean): boolean {
    return (
      this.#db
        .update(projectAuth)
        .set({ enabled, configVersion: sql`${projectAuth.configVersion} + 1`, updatedAt: this.#stamp() })
        .where(and(eq(projectAuth.projectId, projectId), ne(projectAuth.enabled, enabled)))
        .returning({ projectId: projectAuth.projectId })
        .all().length > 0
    );
  }

  /**
   * Enabled rows a reconciler must re-drive: still provisioning, failed, or provisioned by an older
   * schema version than `currentSchemaVersion`.
   */
  listNeedingReconcile(currentSchemaVersion: number): ProjectAuthRow[] {
    return this.#db
      .select()
      .from(projectAuth)
      .where(
        and(
          eq(projectAuth.enabled, true),
          or(
            eq(projectAuth.state, "provisioning"),
            eq(projectAuth.state, "failed"),
            lt(projectAuth.schemaVersion, currentSchemaVersion),
          ),
        ),
      )
      .orderBy(projectAuth.createdAt, projectAuth.projectId)
      .all();
  }

  /** Inserts or replaces a provider's credentials. `clientSecretEnc` must already be encrypted. */
  upsertProvider(input: {
    readonly projectId: string;
    readonly provider: AuthProvider;
    readonly clientId: string;
    readonly clientSecretEnc: string;
    readonly keyVersion: number;
    readonly enabled: boolean;
  }): void {
    if (!AUTH_PROVIDERS.includes(input.provider)) throw new RangeError("unsupported provider");
    const updatedAt = this.#now();
    this.#db.transaction(
      (tx) => {
        tx.insert(projectAuthProviders)
          .values({ ...input, updatedAt })
          .onConflictDoUpdate({
            target: [projectAuthProviders.projectId, projectAuthProviders.provider],
            set: {
              clientId: input.clientId,
              clientSecretEnc: input.clientSecretEnc,
              keyVersion: input.keyVersion,
              enabled: input.enabled,
              updatedAt,
            },
          })
          .run();
        // Provider changes alter the effective Better Auth config: bump the version so running
        // instances know to reload it.
        const row = tx.select().from(projectAuth).where(eq(projectAuth.projectId, input.projectId)).get();
        if (row) {
          tx.update(projectAuth)
            .set({ configVersion: row.configVersion + 1, updatedAt: Math.max(updatedAt, row.updatedAt) })
            .where(eq(projectAuth.projectId, input.projectId))
            .run();
        }
      },
      { behavior: "immediate" },
    );
  }

  listProviders(projectId: string): ProjectAuthProviderRow[] {
    return this.#db
      .select()
      .from(projectAuthProviders)
      .where(eq(projectAuthProviders.projectId, projectId))
      .orderBy(projectAuthProviders.provider)
      .all();
  }

  /**
   * A project deletion: removes the provider credentials and then the configuration row itself. The row's delete trigger (migration 0025)
   * allows this only for a project that is being deleted. The caller has already disabled auth and dropped its PostgreSQL objects.
   * Idempotent. Returns whether a configuration row was removed.
   */
  deleteForProject(projectId: string): boolean {
    return this.#db.transaction(
      (tx) => {
        tx.delete(projectAuthProviders).where(eq(projectAuthProviders.projectId, projectId)).run();
        return (
          tx.delete(projectAuth).where(eq(projectAuth.projectId, projectId)).returning({ projectId: projectAuth.projectId }).all().length > 0
        );
      },
      { behavior: "immediate" },
    );
  }

  removeProvider(projectId: string, provider: AuthProvider): boolean {
    return this.#db.transaction(
      (tx) => {
        const removed = tx
          .delete(projectAuthProviders)
          .where(and(eq(projectAuthProviders.projectId, projectId), eq(projectAuthProviders.provider, provider)))
          .returning({ provider: projectAuthProviders.provider })
          .all();
        if (removed.length === 0) return false;
        const row = tx.select().from(projectAuth).where(eq(projectAuth.projectId, projectId)).get();
        if (row) {
          tx.update(projectAuth)
            .set({
              configVersion: row.configVersion + 1,
              updatedAt: Math.max(this.#now(), row.updatedAt),
            })
            .where(eq(projectAuth.projectId, projectId))
            .run();
        }
        return true;
      },
      { behavior: "immediate" },
    );
  }
}
