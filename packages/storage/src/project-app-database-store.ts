import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { StorageDb } from "./database";
import {
  APP_DATABASE_FAILURE_REASONS,
  APP_DATABASE_SCOPES,
  APP_DATABASE_STATES,
  projectAppDatabases,
  projects,
  type AppDatabaseFailureReason,
  type AppDatabaseScope,
  type AppDatabaseState,
} from "./schema";

export {
  APP_DATABASE_FAILURE_REASONS,
  APP_DATABASE_SCOPES,
  APP_DATABASE_STATES,
  type AppDatabaseFailureReason,
  type AppDatabaseScope,
  type AppDatabaseState,
};

export type AppDatabaseRow = typeof projectAppDatabases.$inferSelect;

/** Derived names, the sealed password and the quota for a new row. Built by the caller (names and crypto live elsewhere). */
export type AppDatabaseIntent = {
  readonly dbName: string;
  readonly roleName: string;
  readonly passwordEnc: string;
  readonly keyVersion: number;
  readonly quotaBytes: number;
};

export type EnsureAppDatabaseIntentResult =
  | { readonly ok: true; readonly row: AppDatabaseRow; readonly created: boolean }
  | { readonly ok: false; readonly error: { readonly code: "project_not_found"; readonly projectId: string } };

export type ProjectAppDatabaseStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. */
  readonly clock?: () => number;
};
export type AppDatabaseChangeListener = (projectId: string, scope: AppDatabaseScope) => void;
export type AppDatabaseStateTransitionListener = (row: AppDatabaseRow) => void;

export function isAppDatabaseScope(value: unknown): value is AppDatabaseScope {
  return typeof value === "string" && (APP_DATABASE_SCOPES as readonly string[]).includes(value);
}

function assertScope(scope: unknown): asserts scope is AppDatabaseScope {
  if (!isAppDatabaseScope(scope)) throw new RangeError("scope must be production or preview");
}

function assertReason(reason: unknown): asserts reason is AppDatabaseFailureReason {
  if (typeof reason !== "string" || !(APP_DATABASE_FAILURE_REASONS as readonly string[]).includes(reason)) {
    throw new RangeError("failure reason must be one of the fixed provisioning codes");
  }
}

function assertBytes(value: number, name: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} must be an integer of at least ${min}`);
}

/**
 * Control-plane state of the per-project app databases (ADR 0014), the intent side of the provisioner: it stores names, lifecycle and the
 * sealed password, never talks to PostgreSQL and never sees a plaintext secret. Rows are never deleted (migration 0018). The status writes
 * are compare-and-set on the current state and return whether they applied, so a stale writer cannot overwrite what a newer one recorded.
 *
 * `secret_version` moves exactly when the password does (rotation), so anything that cached the password (a running instance's environment,
 * the log redactor) can tell it went stale.
 */
export class ProjectAppDatabaseStore {
  readonly #db: StorageDb;
  readonly #clock: () => number;
  readonly #listeners = new Set<AppDatabaseChangeListener>();
  readonly #stateTransitionListeners = new Set<AppDatabaseStateTransitionListener>();

  constructor(db: StorageDb, options: ProjectAppDatabaseStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
  }

  /** Subscribe to durable intent/version changes; callbacks run synchronously after the write commits. */
  onChange(listener: AppDatabaseChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Subscribe only to committed lifecycle/version transitions, including silent quota-resume preparation. */
  onStateTransition(listener: AppDatabaseStateTransitionListener): () => void {
    this.#stateTransitionListeners.add(listener);
    return () => this.#stateTransitionListeners.delete(listener);
  }

  #notify(
    projectId: string,
    scope: AppDatabaseScope,
    options: { readonly stateTransition?: boolean } = {},
  ): void {
    if (options.stateTransition !== false) this.#notifyStateTransition(projectId, scope);
    for (const listener of this.#listeners) {
      try {
        listener(projectId, scope);
      } catch {
        // A notification consumer cannot turn a committed database write into an apparent failure.
      }
    }
  }

  #notifyStateTransition(projectId: string, scope: AppDatabaseScope): void {
    const row = this.get(projectId, scope);
    if (row === undefined) return;
    for (const listener of this.#stateTransitionListeners) {
      try {
        listener(row);
      } catch {
        // Logging/observation cannot turn a committed state transition into an apparent failure.
      }
    }
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    }
    return now;
  }

  /** `updated_at` never moves backwards, even if the clock stepped back; the CHECK only requires >= created_at. */
  #stamp() {
    return sql`max(${projectAppDatabases.updatedAt}, ${projectAppDatabases.createdAt}, ${this.#now()})`;
  }

  get(projectId: string, scope: AppDatabaseScope): AppDatabaseRow | undefined {
    assertScope(scope);
    return this.#db
      .select()
      .from(projectAppDatabases)
      .where(and(eq(projectAppDatabases.projectId, projectId), eq(projectAppDatabases.scope, scope)))
      .get();
  }

  /** The project's rows, `production` first. */
  list(projectId: string): AppDatabaseRow[] {
    return this.#db
      .select()
      .from(projectAppDatabases)
      .where(eq(projectAppDatabases.projectId, projectId))
      .orderBy(sql`CASE ${projectAppDatabases.scope} WHEN 'production' THEN 0 ELSE 1 END`)
      .all();
  }

  /** Every live row (not a tombstone), oldest first. */
  listAll(): AppDatabaseRow[] {
    return this.#db
      .select()
      .from(projectAppDatabases)
      .where(isNull(projectAppDatabases.deletedAt))
      .orderBy(asc(projectAppDatabases.createdAt), asc(projectAppDatabases.projectId), asc(projectAppDatabases.scope))
      .all();
  }

  /** Rows the reconciler must re-drive: still provisioning, or failed. Suspended rows are never re-driven (their role must stay closed). */
  listNeedingReconcile(): AppDatabaseRow[] {
    return this.#db
      .select()
      .from(projectAppDatabases)
      .where(and(inArray(projectAppDatabases.state, ["provisioning", "failed"]), eq(projectAppDatabases.quotaSuspended, false), isNull(projectAppDatabases.deletedAt)))
      .orderBy(asc(projectAppDatabases.createdAt), asc(projectAppDatabases.projectId), asc(projectAppDatabases.scope))
      .all();
  }

  /**
   * Returns the existing row, or creates it in `provisioning` with the secrets `build` produces. One immediate transaction, so concurrent
   * callers (also across processes) get one row and the password of the first writer; `build` runs only when the row is actually created.
   */
  ensureIntent(projectId: string, scope: AppDatabaseScope, build: () => AppDatabaseIntent): EnsureAppDatabaseIntentResult {
    assertScope(scope);
    const result = this.#db.transaction(
      (tx): EnsureAppDatabaseIntentResult => {
        const existing = tx
          .select()
          .from(projectAppDatabases)
          .where(and(eq(projectAppDatabases.projectId, projectId), eq(projectAppDatabases.scope, scope)))
          .get();
        if (existing) return { ok: true, row: existing, created: false };
        const project = tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get();
        if (!project) return { ok: false, error: { code: "project_not_found", projectId } };
        const intent = build();
        const now = this.#now();
        const row = tx
          .insert(projectAppDatabases)
          .values({
            projectId,
            scope,
            dbName: intent.dbName,
            roleName: intent.roleName,
            state: "provisioning",
            failureReason: null,
            passwordEnc: intent.passwordEnc,
            keyVersion: intent.keyVersion,
            secretVersion: 1,
            sizeBytes: null,
            sizeCheckedAt: null,
            quotaBytes: intent.quotaBytes,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            quotaSuspended: false,
          })
          .returning()
          .get();
        return { ok: true, row, created: true };
      },
      { behavior: "immediate" },
    );
    if (result.ok && result.created) this.#notify(projectId, scope);
    return result;
  }

  #transition(
    projectId: string,
    scope: AppDatabaseScope,
    from: readonly AppDatabaseState[],
    set: Partial<typeof projectAppDatabases.$inferInsert>,
  ): boolean {
    assertScope(scope);
    const changed = (
      this.#db
        .update(projectAppDatabases)
        .set({ ...set, updatedAt: this.#stamp() })
        .where(
          and(
            eq(projectAppDatabases.projectId, projectId),
            eq(projectAppDatabases.scope, scope),
            inArray(projectAppDatabases.state, [...from]),
            isNull(projectAppDatabases.deletedAt),
          ),
        )
        .returning({ projectId: projectAppDatabases.projectId })
        .all().length > 0
    );
    if (changed) this.#notify(projectId, scope);
    return changed;
  }

  /** `failed` -> `provisioning` before a retry, clearing the recorded reason. False when not `failed`. */
  markProvisioning(projectId: string, scope: AppDatabaseScope): boolean {
    return this.#transition(projectId, scope, ["failed"], { state: "provisioning", failureReason: null });
  }

  /** `provisioning` -> `ready`. False when the row is anything else (a `suspended` row is resumed, never provisioned). */
  markReady(projectId: string, scope: AppDatabaseScope): boolean {
    return this.#transition(projectId, scope, ["provisioning"], {
      state: "ready",
      failureReason: null,
      suspendedState: null,
      suspendedFailureReason: null,
    });
  }

  /** Starts quota resumption in a non-ready state without notifying managed-environment readers. */
  beginResume(projectId: string, scope: AppDatabaseScope): boolean {
    assertScope(scope);
    const changed = this.#db.update(projectAppDatabases)
      .set({
        state: "provisioning",
        failureReason: null,
        // Keep the previous suspension lifecycle as a durable "must re-suspend unless verified ready" marker.
        quotaSuspended: false,
        updatedAt: this.#stamp(),
      })
      .where(and(
        eq(projectAppDatabases.projectId, projectId),
        eq(projectAppDatabases.scope, scope),
        eq(projectAppDatabases.state, "suspended"),
        eq(projectAppDatabases.quotaSuspended, true),
        isNull(projectAppDatabases.deletedAt),
      ))
      .returning({ projectId: projectAppDatabases.projectId }).all().length > 0;
    if (changed) this.#notifyStateTransition(projectId, scope);
    return changed;
  }

  /**
   * `provisioning` -> `failed`. A `ready` row is never flipped by a failed run. `reason` is one of the fixed codes (never an error
   * message, which could carry secrets). False when the row is not `provisioning`.
   */
  markFailed(projectId: string, scope: AppDatabaseScope, reason: AppDatabaseFailureReason): boolean {
    assertReason(reason);
    return this.#transition(projectId, scope, ["provisioning"], { state: "failed", failureReason: reason });
  }

  /**
   * Starts a rotation: stores the new sealed password, moves `secret_version` up by one and sets the row back to `provisioning` (the
   * provisioner applies the password to PostgreSQL and verifies a login before it is `ready` again). Only from `ready` or `failed`: a run in
   * flight (`provisioning`) or a quota suspension (`suspended`, whose role must stay closed) is refused. Returns the new row, or
   * `undefined` when nothing applied.
   */
  beginRotation(projectId: string, scope: AppDatabaseScope, next: { readonly passwordEnc: string; readonly keyVersion: number }): AppDatabaseRow | undefined {
    assertScope(scope);
    const row = this.#db
      .update(projectAppDatabases)
      .set({
        state: "provisioning",
        failureReason: null,
        passwordEnc: next.passwordEnc,
        keyVersion: next.keyVersion,
        secretVersion: sql`${projectAppDatabases.secretVersion} + 1`,
        updatedAt: this.#stamp(),
      })
      .where(
        and(
          eq(projectAppDatabases.projectId, projectId),
          eq(projectAppDatabases.scope, scope),
          inArray(projectAppDatabases.state, ["ready", "failed"]),
          eq(projectAppDatabases.quotaSuspended, false),
          isNull(projectAppDatabases.deletedAt),
        ),
      )
      .returning()
      .get();
    if (row !== undefined) this.#notify(projectId, scope);
    return row;
  }

  /** Persists quota suspension regardless of lifecycle state. The role is closed by the watcher under its scope lock. */
  suspend(projectId: string, scope: AppDatabaseScope): boolean {
    const changed = this.#db.update(projectAppDatabases)
      .set({
        state: "suspended",
        suspendedState: projectAppDatabases.state,
        suspendedFailureReason: projectAppDatabases.failureReason,
        failureReason: null,
        quotaSuspended: true,
        updatedAt: this.#stamp(),
      })
      .where(and(
        eq(projectAppDatabases.projectId, projectId),
        eq(projectAppDatabases.scope, scope),
        inArray(projectAppDatabases.state, ["ready", "failed", "provisioning"]),
        eq(projectAppDatabases.quotaSuspended, false),
        isNull(projectAppDatabases.deletedAt),
      ))
      .returning({ projectId: projectAppDatabases.projectId }).all().length > 0;
    if (changed) this.#notify(projectId, scope);
    return changed;
  }

  /** Clears only a persisted quota suspension after the operator's higher quota was verified against current size. */
  resume(projectId: string, scope: AppDatabaseScope): boolean {
    const changed = this.#db.update(projectAppDatabases)
      .set({
        state: sql`coalesce(${projectAppDatabases.suspendedState}, 'ready')`,
        failureReason: projectAppDatabases.suspendedFailureReason,
        suspendedState: null,
        suspendedFailureReason: null,
        quotaSuspended: false,
        updatedAt: this.#stamp(),
      })
      .where(and(
        eq(projectAppDatabases.projectId, projectId),
        eq(projectAppDatabases.scope, scope),
        eq(projectAppDatabases.state, "suspended"),
        eq(projectAppDatabases.quotaSuspended, true),
        isNull(projectAppDatabases.deletedAt),
      ))
      .returning({ projectId: projectAppDatabases.projectId }).all().length > 0;
    if (changed) this.#notify(projectId, scope);
    return changed;
  }

  /** Records the last measured size (never moves `updated_at` backwards, changes nothing else). False when there is no live row. */
  recordSize(projectId: string, scope: AppDatabaseScope, sizeBytes: number): boolean {
    assertScope(scope);
    assertBytes(sizeBytes, "sizeBytes", 0);
    const now = this.#now();
    return (
      this.#db
        .update(projectAppDatabases)
        .set({ sizeBytes, sizeCheckedAt: now, updatedAt: this.#stamp() })
        .where(and(eq(projectAppDatabases.projectId, projectId), eq(projectAppDatabases.scope, scope), isNull(projectAppDatabases.deletedAt)))
        .returning({ projectId: projectAppDatabases.projectId })
        .all().length > 0
    );
  }

  /** Sets a database's quota (at least 1 MiB). Returns the row, or `undefined` when there is none. */
  setQuota(projectId: string, scope: AppDatabaseScope, quotaBytes: number): AppDatabaseRow | undefined {
    assertScope(scope);
    assertBytes(quotaBytes, "quotaBytes", 1024 * 1024);
    const row = this.#db
      .update(projectAppDatabases)
      .set({ quotaBytes, updatedAt: this.#stamp() })
      .where(and(eq(projectAppDatabases.projectId, projectId), eq(projectAppDatabases.scope, scope), isNull(projectAppDatabases.deletedAt)))
        .returning()
        .get();
    if (row !== undefined) this.#notify(projectId, scope, { stateTransition: false });
    return row;
  }

  /** What the live rows add up to: how many, their quotas (the number a new database must fit under) and the sizes last measured. */
  totals(): { readonly count: number; readonly quotaBytes: number; readonly sizeBytes: number } {
    const row = this.#db
      .select({
        count: sql<number>`count(*)`,
        quota: sql<number>`coalesce(sum(${projectAppDatabases.quotaBytes}), 0)`,
        size: sql<number>`coalesce(sum(${projectAppDatabases.sizeBytes}), 0)`,
      })
      .from(projectAppDatabases)
      .where(isNull(projectAppDatabases.deletedAt))
      .get();
    return { count: Number(row?.count ?? 0), quotaBytes: Number(row?.quota ?? 0), sizeBytes: Number(row?.size ?? 0) };
  }
}
