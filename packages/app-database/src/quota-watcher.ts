import type { AppDatabaseRow, AppDatabaseScope, ProjectAppDatabaseStore } from "@manyforge/storage";
import type { Pool, PoolClient } from "pg";
import { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO } from "./limits";
import { quoteAppIdentifier } from "./names";

const WATCH_INTERVAL_MS = 5 * 60_000;

type QuotaStore = Pick<ProjectAppDatabaseStore, "listAll" | "get" | "recordSize" | "suspend" | "beginResume" | "setQuota" | "totals">;
type QuotaQueryClient = Pick<PoolClient, "query">;
export type AppDatabaseQuotaApplyOutcome = {
  readonly row: AppDatabaseRow | undefined;
  readonly resumeAttempted: boolean;
  readonly resumeSucceeded: boolean | undefined;
};

export type AppDatabaseQuotaWatcherOptions = {
  readonly store: QuotaStore;
  readonly pool: Pick<Pool, "query">;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly onMeasurementFailure?: (row: Pick<AppDatabaseRow, "projectId" | "scope">) => void;
  readonly withScopeLock?: <T>(
    projectId: string,
    scope: AppDatabaseScope,
    work: (client: QuotaQueryClient) => Promise<T>,
  ) => Promise<T>;
  /** Drives a previously unfinished provisioning intent after quota control is cleared. */
  readonly onResumeProvisioning?: (projectId: string, scope: AppDatabaseScope) => Promise<boolean>;
  readonly withCredentialMaintenance?: <T>(
    projectId: string,
    scope: AppDatabaseScope,
    operation: () => Promise<T>,
  ) => Promise<T>;
};

/**
 * Measures each tenant database on a bounded cadence and enforces its configured quota. PostgreSQL role and database
 * names are sourced only from persisted, validated intents; user values are always query parameters.
 */
export class AppDatabaseQuotaWatcher {
  readonly #store: QuotaStore;
  readonly #pool: Pick<Pool, "query">;
  readonly #intervalMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #onMeasurementFailure: (row: Pick<AppDatabaseRow, "projectId" | "scope">) => void;
  readonly #withScopeLock: NonNullable<AppDatabaseQuotaWatcherOptions["withScopeLock"]>;
  readonly #onResumeProvisioning: AppDatabaseQuotaWatcherOptions["onResumeProvisioning"];
  #withCredentialMaintenance: AppDatabaseQuotaWatcherOptions["withCredentialMaintenance"];
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;
  /** Scope keys whose quota resume is actively coordinated through credential maintenance. */
  #activeResumes = new Set<string>();
  #closed = false;

  constructor(options: AppDatabaseQuotaWatcherOptions) {
    this.#store = options.store;
    this.#pool = options.pool;
    this.#intervalMs = options.intervalMs ?? WATCH_INTERVAL_MS;
    if (!Number.isSafeInteger(this.#intervalMs) || this.#intervalMs < 1) throw new RangeError("intervalMs must be a positive integer");
    this.#onError = options.onError ?? (() => {});
    this.#onMeasurementFailure = options.onMeasurementFailure ?? (() => {});
    this.#withScopeLock = options.withScopeLock ?? ((_projectId, _scope, work) => work(this.#pool as QuotaQueryClient));
    this.#onResumeProvisioning = options.onResumeProvisioning;
    this.#withCredentialMaintenance = options.withCredentialMaintenance;
  }

  /** Start the five-minute watcher. The first measurement is immediate and failures are reported, not fatal to the server. */
  start(): void {
    if (this.#closed || this.#timer !== undefined) return;
    void this.checkOnce().catch(this.#onError);
    this.#timer = setInterval(() => void this.checkOnce().catch(this.#onError), this.#intervalMs);
    this.#timer.unref();
  }

  setCredentialMaintenance(
    withCredentialMaintenance: NonNullable<AppDatabaseQuotaWatcherOptions["withCredentialMaintenance"]>,
  ): void {
    this.#withCredentialMaintenance = withCredentialMaintenance;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#running;
  }

  /** One reconciliation pass. Concurrent calls share the same pass. */
  checkOnce(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#running !== undefined) return this.#running;
    const run = this.#checkAll().finally(() => {
      if (this.#running === run) this.#running = undefined;
    });
    this.#running = run;
    return run;
  }

  async #checkAll(): Promise<void> {
    for (const row of this.#store.listAll()) {
      try {
        await this.#withScopeLock(row.projectId, row.scope, async (client) => {
          const latestBeforeMeasure = this.#store.get(row.projectId, row.scope);
          if (latestBeforeMeasure === undefined || latestBeforeMeasure.deletedAt !== null) return;
          const resumeActive = this.#activeResumes.has(`${row.projectId}/${row.scope}`);
          // A persisted suspension is enforced before measurement: a failed size read must not reopen or leave an interrupted
          // suspension unenforced. An active resume is the exception: it owns the scope maintenance gate, and this pass will
          // still enforce a real over-quota measurement below.
          if (
            !resumeActive &&
            (latestBeforeMeasure.quotaSuspended ||
              latestBeforeMeasure.state === "suspended" ||
              (latestBeforeMeasure.suspendedState !== null && latestBeforeMeasure.suspendedState !== undefined))
          ) {
            await this.#verifyProvenance(client, latestBeforeMeasure);
            this.#store.suspend(row.projectId, row.scope);
            const suspended = this.#store.get(row.projectId, row.scope);
            if (suspended === undefined || !suspended.quotaSuspended) {
              throw new Error("quota suspension intent was not recorded");
            }
            await this.#enforceSuspended(client, suspended);
          }
          const sizeBytes = await this.#size(client, row.dbName);
          this.#store.recordSize(row.projectId, row.scope, sizeBytes);
          const latest = this.#store.get(row.projectId, row.scope);
          if (latest === undefined) return;
          if (latest.quotaSuspended || latest.state === "suspended") await this.#enforceSuspended(client, latest);
          // `failed` is a provisioning state, not a quota exemption: compromise-recovery rotation can leave a
          // live role behind, so close it too when the database is over quota.
          else if (sizeBytes >= latest.quotaBytes) {
            await this.#verifyProvenance(client, latest);
            await this.#suspend(client, latest);
          }
          // A periodic pass never changes login availability. Suspension/resumption is an explicit,
          // actor-coordinated maintenance operation.
        });
      } catch (error) {
        this.#onMeasurementFailure(row);
        this.#onError(error);
      }
    }
  }

  /** Admin-only quota change. A suspended database resumes only after the new limit is strictly above its measured size. */
  async setQuota(projectId: string, scope: AppDatabaseScope, quotaBytes: number): Promise<AppDatabaseRow | undefined> {
    return (await this.setQuotaWithOutcome(projectId, scope, quotaBytes)).row;
  }

  async setQuotaWithOutcome(projectId: string, scope: AppDatabaseScope, quotaBytes: number): Promise<AppDatabaseQuotaApplyOutcome> {
    if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024) throw new RangeError("quotaBytes must be an integer of at least 1 MiB");
    this.#store.setQuota(projectId, scope, quotaBytes);
    return this.applyQuotaWithOutcome(projectId, scope);
  }

  /** Applies the latest persisted quota intent under the scope lock; safe after an external global quota reservation. */
  async applyQuota(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseRow | undefined> {
    return (await this.applyQuotaWithOutcome(projectId, scope)).row;
  }

  async applyQuotaWithOutcome(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseQuotaApplyOutcome> {
    const classification = await this.#withScopeLock(projectId, scope, async (client) => {
      const row = this.#store.get(projectId, scope);
      if (row === undefined || row.deletedAt !== null) return { row: undefined, resume: false };
      const sizeBytes = await this.#size(client, row.dbName);
      this.#store.recordSize(projectId, scope, sizeBytes);
      let latest = this.#store.get(projectId, scope);
      if (latest === undefined) return { row: latest, resume: false };
      if (
        latest.suspendedState !== null &&
        latest.suspendedState !== undefined &&
        !latest.quotaSuspended &&
        latest.state !== "suspended" &&
        !this.#activeResumes.has(`${projectId}/${scope}`)
      ) {
        await this.#verifyProvenance(client, latest);
        this.#store.suspend(projectId, scope);
        latest = this.#store.get(projectId, scope);
        if (latest === undefined) return { row: latest, resume: false };
      }
      if (sizeBytes >= latest.quotaBytes) {
        await this.#verifyProvenance(client, latest);
        await this.#suspend(client, latest);
        return { row: this.#store.get(projectId, scope), resume: false };
      }
      if (!latest.quotaSuspended && latest.state !== "suspended") return { row: latest, resume: false };
      if (this.#onResumeProvisioning === undefined) {
        return { row: latest, resume: false };
      }
      await this.#verifyProvenance(client, latest);
      return { row: latest, resume: true };
    });
    if (!classification.resume) {
      return { row: classification.row, resumeAttempted: false, resumeSucceeded: undefined };
    }

    // Never carry the PostgreSQL scope lock into actor acquisition. The locked observation above decides whether this
    // is a no-op/suspension or a candidate resume; the candidate is re-read after the actor gate is acquired.
    const resume = async (): Promise<AppDatabaseQuotaApplyOutcome> => {
      const began = await this.#withScopeLock(projectId, scope, async (client) => {
        const row = this.#store.get(projectId, scope);
        if (row === undefined || row.deletedAt !== null) return { row: undefined, resume: false };
        const sizeBytes = await this.#size(client, row.dbName);
        this.#store.recordSize(projectId, scope, sizeBytes);
        const latest = this.#store.get(projectId, scope);
        if (latest === undefined) return { row: latest, resume: false };
        if (sizeBytes >= latest.quotaBytes) {
          await this.#verifyProvenance(client, latest);
          await this.#suspend(client, latest);
          return { row: this.#store.get(projectId, scope), resume: false };
        }
        if ((!latest.quotaSuspended && latest.state !== "suspended") || this.#onResumeProvisioning === undefined) {
          return { row: latest, resume: false };
        }
        await this.#verifyProvenance(client, latest);
        if (!this.#store.beginResume(projectId, scope)) {
          return { row: this.#store.get(projectId, scope), resume: false };
        }
        this.#activeResumes.add(`${projectId}/${scope}`);
        return { row: this.#store.get(projectId, scope), resume: true };
      });
      if (!began.resume) return { row: began.row, resumeAttempted: false, resumeSucceeded: undefined };
      try {
        return await this.#finishResume(projectId, scope);
      } finally {
        this.#activeResumes.delete(`${projectId}/${scope}`);
      }
    };
    return this.#withCredentialMaintenance === undefined
      ? resume()
      : this.#withCredentialMaintenance(projectId, scope, resume);
  }

  async #finishResume(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseQuotaApplyOutcome> {
    let resumeSucceeded = false;
    try {
      const ready = await this.#onResumeProvisioning?.(projectId, scope);
      resumeSucceeded = ready === true;
      if (ready !== true) await this.#restoreSuspension(projectId, scope);
    } catch (error) {
      await this.#restoreSuspension(projectId, scope);
      throw error;
    }
    return { row: this.#store.get(projectId, scope), resumeAttempted: true, resumeSucceeded };
  }

  async #restoreSuspension(projectId: string, scope: AppDatabaseScope): Promise<void> {
    const beforeLock = this.#store.get(projectId, scope);
    if (beforeLock === undefined || beforeLock.deletedAt !== null || beforeLock.state === "ready") return;
    if (!beforeLock.quotaSuspended && beforeLock.state !== "suspended") {
      this.#store.suspend(projectId, scope);
    }
    await this.#withScopeLock(projectId, scope, async (client) => {
      const row = this.#store.get(projectId, scope);
      if (row === undefined || row.deletedAt !== null || row.state === "ready") return;
      await this.#verifyProvenance(client, row);
      this.#store.suspend(projectId, scope);
      const suspended = this.#store.get(projectId, scope);
      if (suspended === undefined || !suspended.quotaSuspended) throw new Error("failed quota resume could not be safely re-suspended");
      await this.#enforceSuspended(client, suspended);
    });
  }

  async #suspend(client: QuotaQueryClient, row: AppDatabaseRow): Promise<void> {
    // Persist intended state before touching PostgreSQL; every pass reapplies it after interruption.
    const applied = this.#store.suspend(row.projectId, row.scope);
    const latest = this.#store.get(row.projectId, row.scope);
    if (!applied && latest?.quotaSuspended !== true && latest?.state !== "suspended") {
      throw new Error("quota suspension intent was not recorded");
    }
    if (latest === undefined) return;
    await this.#enforceSuspended(client, latest);
  }

  async #enforceSuspended(client: QuotaQueryClient, row: AppDatabaseRow): Promise<void> {
    // NOLOGIN prevents new connections before any existing tenant session is terminated.
    await client.query(`ALTER ROLE ${quoteAppIdentifier(row.roleName)} NOLOGIN`);
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
      [row.roleName],
    );
    await this.#verifyRole(client, row.roleName, false);
    const backends = await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
      [row.roleName],
    );
    if (Number(backends.rows[0]?.count) !== 0) throw new Error("tenant backends remain after suspension");
  }

  async #verifyRole(client: QuotaQueryClient, roleName: string, login: boolean): Promise<void> {
    const result = await client.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1",
      [roleName],
    );
    if (result.rows.length !== 1 || result.rows[0]?.rolcanlogin !== login) {
      throw new Error("PostgreSQL role login state did not converge");
    }
  }

  async #verifyProvenance(client: QuotaQueryClient, row: AppDatabaseRow): Promise<void> {
    const expected = `manyforge-appdb:v1:${row.projectId}:${row.scope}:${row.roleName}`;
    const result = await client.query<{ marker: string | null; owner: string | null }>(
      `SELECT pg_catalog.shobj_description(r.oid, 'pg_authid') AS marker,
              pg_catalog.pg_get_userbyid(d.datdba)::pg_catalog.text AS owner
         FROM pg_catalog.pg_roles r
         LEFT JOIN pg_catalog.pg_database d ON d.datname::pg_catalog.text = $2::pg_catalog.text
        WHERE r.rolname::pg_catalog.text = $1::pg_catalog.text`,
      [row.roleName, row.dbName],
    );
    if (result.rows.length !== 1 || result.rows[0]?.marker !== expected || result.rows[0]?.owner !== row.roleName) {
      throw new Error("app database role provenance or ownership check failed");
    }
  }

  async #size(client: QuotaQueryClient, database: string): Promise<number> {
    const result = await client.query<{ size_bytes: string }>("SELECT pg_database_size($1)::text AS size_bytes", [database]);
    const size = Number(result.rows[0]?.size_bytes);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("PostgreSQL returned an invalid database size");
    return size;
  }
}

export { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO };
