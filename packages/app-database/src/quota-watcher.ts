import type { AppDatabaseRow, AppDatabaseScope, ProjectAppDatabaseStore } from "@manyforge/storage";
import type { Pool } from "pg";
import { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO } from "./limits";
import { quoteAppIdentifier } from "./names";

const WATCH_INTERVAL_MS = 5 * 60_000;

type QuotaStore = Pick<ProjectAppDatabaseStore, "listAll" | "get" | "recordSize" | "suspend" | "resume" | "setQuota" | "totals">;

export type AppDatabaseQuotaWatcherOptions = {
  readonly store: QuotaStore;
  readonly pool: Pick<Pool, "query">;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly onMeasurementFailure?: (row: Pick<AppDatabaseRow, "projectId" | "scope">) => void;
  readonly withScopeLock?: <T>(projectId: string, scope: AppDatabaseScope, work: () => Promise<T>) => Promise<T>;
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
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;
  #closed = false;

  constructor(options: AppDatabaseQuotaWatcherOptions) {
    this.#store = options.store;
    this.#pool = options.pool;
    this.#intervalMs = options.intervalMs ?? WATCH_INTERVAL_MS;
    if (!Number.isSafeInteger(this.#intervalMs) || this.#intervalMs < 1) throw new RangeError("intervalMs must be a positive integer");
    this.#onError = options.onError ?? (() => {});
    this.#onMeasurementFailure = options.onMeasurementFailure ?? (() => {});
    this.#withScopeLock = options.withScopeLock ?? ((_projectId, _scope, work) => work());
  }

  /** Start the five-minute watcher. The first measurement is immediate and failures are reported, not fatal to the server. */
  start(): void {
    if (this.#closed || this.#timer !== undefined) return;
    void this.checkOnce().catch(this.#onError);
    this.#timer = setInterval(() => void this.checkOnce().catch(this.#onError), this.#intervalMs);
    this.#timer.unref();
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
        await this.#withScopeLock(row.projectId, row.scope, async () => {
          const sizeBytes = await this.#size(row.dbName);
          this.#store.recordSize(row.projectId, row.scope, sizeBytes);
          const latest = this.#store.get(row.projectId, row.scope);
          if (latest === undefined) return;
          if (latest.state === "suspended") await this.#enforceSuspended(latest);
          // `failed` is a provisioning state, not a quota exemption: compromise-recovery rotation can leave a
          // live role behind, so close it too when the database is over quota.
          else if (sizeBytes >= latest.quotaBytes) await this.#suspend(latest);
          else if (latest.state === "ready") await this.#ensureLogin(latest.roleName, true);
        });
      } catch (error) {
        this.#onMeasurementFailure(row);
        this.#onError(error);
      }
    }
  }

  /** Admin-only quota change. A suspended database resumes only after the new limit is strictly above its measured size. */
  async setQuota(projectId: string, scope: AppDatabaseScope, quotaBytes: number): Promise<AppDatabaseRow | undefined> {
    if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024) throw new RangeError("quotaBytes must be an integer of at least 1 MiB");
    return this.#serialize(() => this.#withScopeLock(projectId, scope, async () => {
      const row = this.#store.get(projectId, scope);
      if (row === undefined || row.deletedAt !== null) return undefined;
      const updated = this.#store.setQuota(projectId, scope, quotaBytes);
      if (updated === undefined || updated.state !== "suspended") return updated;
      const sizeBytes = await this.#size(updated.dbName);
      this.#store.recordSize(projectId, scope, sizeBytes);
      if (sizeBytes >= quotaBytes) return this.#store.get(projectId, scope);
      this.#store.resume(projectId, scope);
      await this.#pool.query(`ALTER ROLE ${quoteAppIdentifier(updated.roleName)} LOGIN`);
      await this.#verifyRole(updated.roleName, true);
      return this.#store.get(projectId, scope);
    }));
  }

  async #suspend(row: AppDatabaseRow): Promise<void> {
    // Persist intended state before touching PostgreSQL; every pass reapplies it after interruption.
    this.#store.suspend(row.projectId, row.scope);
    await this.#enforceSuspended(row);
  }

  async #enforceSuspended(row: AppDatabaseRow): Promise<void> {
    // NOLOGIN prevents new connections before any existing tenant session is terminated.
    await this.#pool.query(`ALTER ROLE ${quoteAppIdentifier(row.roleName)} NOLOGIN`);
    await this.#pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
      [row.roleName],
    );
    await this.#verifyRole(row.roleName, false);
    const backends = await this.#pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
      [row.roleName],
    );
    if (Number(backends.rows[0]?.count) !== 0) throw new Error("tenant backends remain after suspension");
  }

  async #verifyRole(roleName: string, login: boolean): Promise<void> {
    const result = await this.#pool.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1",
      [roleName],
    );
    if (result.rows.length !== 1 || result.rows[0]?.rolcanlogin !== login) {
      throw new Error("PostgreSQL role login state did not converge");
    }
  }

  async #ensureLogin(roleName: string, login: boolean): Promise<void> {
    const current = await this.#pool.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1",
      [roleName],
    );
    if (current.rows.length !== 1) throw new Error("PostgreSQL tenant role is missing");
    if (current.rows[0]?.rolcanlogin !== login) {
      await this.#pool.query(`ALTER ROLE ${quoteAppIdentifier(roleName)} ${login ? "LOGIN" : "NOLOGIN"}`);
    }
    await this.#verifyRole(roleName, login);
  }

  async #size(database: string): Promise<number> {
    const result = await this.#pool.query<{ size_bytes: string }>("SELECT pg_database_size($1)::text AS size_bytes", [database]);
    const size = Number(result.rows[0]?.size_bytes);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("PostgreSQL returned an invalid database size");
    return size;
  }

  async #serialize<T>(work: () => Promise<T>): Promise<T> {
    const prior = this.#running ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // A failed pass must not poison later operator updates or leave this lock unreleased.
    const run = prior.catch(() => undefined).then(() => gate);
    this.#running = run;
    try {
      await prior.catch(() => undefined);
      return await work();
    } finally {
      release();
      if (this.#running === run) this.#running = undefined;
    }
  }
}

export { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO };
