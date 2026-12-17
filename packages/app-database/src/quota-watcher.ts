import type { AppDatabaseRow, AppDatabaseScope, ProjectAppDatabaseStore } from "@manyforge/storage";
import type { Pool, PoolClient } from "pg";
import { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO } from "./limits";
import { quoteAppIdentifier } from "./names";

const WATCH_INTERVAL_MS = 5 * 60_000;

type QuotaStore = Pick<ProjectAppDatabaseStore, "listAll" | "get" | "recordSize" | "suspend" | "resume" | "setQuota" | "totals">;
type QuotaQueryClient = Pick<PoolClient, "query">;

export type AppDatabaseQuotaWatcherOptions = {
  readonly store: QuotaStore;
  readonly pool: Pick<Pool, "query">;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly onMeasurementFailure?: (row: Pick<AppDatabaseRow, "projectId" | "scope">) => void;
  /** Called once when a pass finds a database at its quota and suspends it. Lifting the suspension is manual (`setQuota`/`applyQuota`). */
  readonly onSuspended?: (row: Pick<AppDatabaseRow, "projectId" | "scope">) => void;
  readonly withScopeLock?: <T>(
    projectId: string,
    scope: AppDatabaseScope,
    work: (client: QuotaQueryClient) => Promise<T>,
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
  readonly #onSuspended: (row: Pick<AppDatabaseRow, "projectId" | "scope">) => void;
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
    this.#onSuspended = options.onSuspended ?? (() => {});
    this.#withScopeLock = options.withScopeLock ?? ((_projectId, _scope, work) => work(this.#pool as QuotaQueryClient));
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
        await this.#withScopeLock(row.projectId, row.scope, async (client) => {
          const latestBeforeMeasure = this.#store.get(row.projectId, row.scope);
          if (latestBeforeMeasure === undefined || latestBeforeMeasure.deletedAt !== null) return;
          // A persisted suspension is enforced before measurement: a failed size read must not reopen or leave an interrupted
          // suspension unenforced.
          if (latestBeforeMeasure.quotaSuspended || latestBeforeMeasure.state === "suspended") {
            await this.#verifyProvenance(client, latestBeforeMeasure);
            await this.#enforceSuspended(client, latestBeforeMeasure);
          }
          const sizeBytes = await this.#size(client, row.dbName);
          this.#store.recordSize(row.projectId, row.scope, sizeBytes);
          const latest = this.#store.get(row.projectId, row.scope);
          if (latest === undefined) return;
          if (latest.quotaSuspended || latest.state === "suspended") await this.#enforceSuspended(client, latest);
          // `failed` is a provisioning state, not a quota exemption: a failed run can leave a live role behind, so close it too.
          else if (sizeBytes >= latest.quotaBytes) {
            await this.#verifyProvenance(client, latest);
            await this.#suspend(client, latest);
          }
          else if (latest.state === "ready") {
            // This writer shares the scope lock with quota intent changes and never opens an explicitly suspended role.
            if (!latest.quotaSuspended) {
              await this.#verifyProvenance(client, latest);
              await this.#ensureLogin(client, latest.roleName, true);
            }
          }
        });
      } catch (error) {
        this.#onMeasurementFailure(row);
        this.#onError(error);
      }
    }
  }

  /** Operator-only quota change. A suspended database is reopened only here (never by a pass), and only when the new limit is strictly above its measured size. */
  async setQuota(projectId: string, scope: AppDatabaseScope, quotaBytes: number): Promise<AppDatabaseRow | undefined> {
    if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024) throw new RangeError("quotaBytes must be an integer of at least 1 MiB");
    this.#store.setQuota(projectId, scope, quotaBytes);
    return this.applyQuota(projectId, scope);
  }

  /** Applies the latest persisted quota intent under the scope lock; safe after an external global quota reservation. */
  async applyQuota(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseRow | undefined> {
    return this.#serialize(() => this.#withScopeLock(projectId, scope, async (client) => {
      const row = this.#store.get(projectId, scope);
      if (row === undefined || row.deletedAt !== null) return undefined;
      if (row.state !== "ready" && !row.quotaSuspended && row.state !== "suspended") return row;
      const sizeBytes = await this.#size(client, row.dbName);
      this.#store.recordSize(projectId, scope, sizeBytes);
      if (!row.quotaSuspended && row.state !== "suspended") {
        // A lowered quota applies at once: a ready database already at or over it is suspended now, not at the next pass.
        if (sizeBytes >= row.quotaBytes) await this.#suspend(client, row);
        return this.#store.get(projectId, scope);
      }
      if (sizeBytes >= row.quotaBytes) return this.#store.get(projectId, scope);
      await this.#verifyProvenance(client, row);
      if (!this.#store.resume(projectId, scope)) return this.#store.get(projectId, scope);
      const resumed = this.#store.get(projectId, scope);
      if (resumed === undefined || resumed.quotaSuspended || resumed.state !== "ready") return resumed;
      await client.query(`ALTER ROLE ${quoteAppIdentifier(row.roleName)} LOGIN`);
      await this.#verifyRole(client, row.roleName, true);
      return this.#store.get(projectId, scope);
    }));
  }

  async #suspend(client: QuotaQueryClient, row: AppDatabaseRow): Promise<void> {
    // Persist intended state before touching PostgreSQL; every pass reapplies it after interruption.
    const applied = this.#store.suspend(row.projectId, row.scope);
    const latest = this.#store.get(row.projectId, row.scope);
    if (!applied && latest?.quotaSuspended !== true && latest?.state !== "suspended") {
      throw new Error("quota suspension intent was not recorded");
    }
    if (latest === undefined) return;
    if (applied) this.#onSuspended(row);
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

  async #ensureLogin(client: QuotaQueryClient, roleName: string, login: boolean): Promise<void> {
    const current = await client.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1",
      [roleName],
    );
    if (current.rows.length !== 1) throw new Error("PostgreSQL tenant role is missing");
    if (current.rows[0]?.rolcanlogin !== login) {
      await client.query(`ALTER ROLE ${quoteAppIdentifier(roleName)} ${login ? "LOGIN" : "NOLOGIN"}`);
    }
    await this.#verifyRole(client, roleName, login);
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
