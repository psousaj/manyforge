import { randomBytes } from "node:crypto";
import { Pool, escapeIdentifier, escapeLiteral, type PoolClient } from "pg";
import {
  SCRAM_VERIFIER_SHAPE,
  acquireTrusted,
  checkAdminRole,
  errorCode,
  scramSha256Verifier,
  trustedConnectionString,
} from "@manyforge/auth-service";
import type { AppDatabaseFailureReason, AppDatabaseRow, AppDatabaseScope, ProjectAppDatabaseStore } from "@manyforge/storage";
import { appDatabaseUrl, loginWorks, APP_DATABASE_PORT } from "./connection";
import type { AppDatabaseCrypto } from "./crypto";
import { DEFAULT_DATABASE_QUOTA_BYTES, ROLE_CONNECTION_LIMIT, ROLE_DATABASE_SETTINGS } from "./limits";
import { InvalidProjectIdError, deriveAppDatabaseNames, quoteAppIdentifier, type AppDatabaseNames } from "./names";

const OPERATION_TIMEOUT_MS = 120_000;
/** How long one run waits for another run on the same database (separate from statement_timeout). */
const DEFAULT_LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 100;
/** Everything `CREATE ROLE` may name; the rest (SUPERUSER, REPLICATION, BYPASSRLS) is verified, a CREATEROLE admin cannot even say it in ALTER ROLE. */
const ROLE_ATTRIBUTES = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT";

/** Fixed, value-free failure codes. They are stored and returned; error messages never are. */
export type AppDatabaseProvisionFailureReason = AppDatabaseFailureReason;

export type AppDatabaseProvisionError =
  | { readonly code: "invalid_project_id" }
  | { readonly code: "project_not_found" }
  /** The database is suspended (quota). It is opened by raising the quota, never by provisioning. Nothing was changed. */
  | { readonly code: "suspended" }
  /** Another run held the database's lock for longer than the wait bound. Not recorded on the row. */
  | { readonly code: "lock_timeout" }
  /** A rotation was refused because a provisioning run is in flight for the database. Nothing was changed; try again. */
  | { readonly code: "busy" }
  /** Capacity has not been verified; no PostgreSQL object was allocated and the durable intent remains retryable. */
  | { readonly code: "capacity_unavailable" }
  /** The PostgreSQL volume is below its free-space floor; no missing database was allocated. */
  | { readonly code: "disk_capacity_unavailable" }
  /** The admin role is unsafe (a superuser, BYPASSRLS, a privileged membership, a `SET ROLE` session, ...). Nothing was changed. */
  | { readonly code: "admin_role_unsafe" }
  /** PostgreSQL older than 16. Nothing was changed. */
  | { readonly code: "postgres_unsupported" }
  | { readonly code: "provisioning_failed"; readonly reason: AppDatabaseProvisionFailureReason };

export type AppDatabaseProvisionResult =
  | { readonly ok: true; readonly projectId: string; readonly scope: AppDatabaseScope; readonly alreadyReady: boolean }
  | { readonly ok: false; readonly error: AppDatabaseProvisionError };

export type AppDatabaseReconcileReport = {
  readonly attempted: number;
  readonly ready: readonly { readonly projectId: string; readonly scope: AppDatabaseScope }[];
  readonly failed: readonly { readonly projectId: string; readonly scope: AppDatabaseScope; readonly error: AppDatabaseProvisionError }[];
};

export type AppDatabaseFailureReport = {
  readonly projectId: string;
  readonly scope: AppDatabaseScope;
  readonly reason: AppDatabaseProvisionFailureReason | "lock_timeout";
  /** PostgreSQL SQLSTATE or Node error code, when there is one. Never a message. */
  readonly code?: string;
};

/** What a ready database hands to a workload; contains the password, so it is for the supervisor's frame only. */
export type AppDatabaseConnection = {
  readonly url: string;
  readonly password: string;
  readonly secretVersion: number;
  readonly database: string;
  readonly role: string;
};

export type AppDatabaseProvisionerOptions = {
  /** PostgreSQL URL of the platform admin role (the same one ManyForge Auth uses). */
  readonly config: { readonly databaseUrl: string };
  readonly store: ProjectAppDatabaseStore;
  readonly crypto: AppDatabaseCrypto;
  /** Where a tenant reaches the gate: the address the connection URL carries and the final login probe dials. */
  readonly gate: { readonly address: string; readonly port?: number };
  /** Called after a run fails; receives codes only, so it is safe to log. */
  readonly onFailure?: (report: AppDatabaseFailureReport) => void;
  /** Quota of a new database. Defaults to 1 GiB. */
  readonly defaultQuotaBytes?: number;
  /** Bound on waiting for another run on the same database, in ms: a finite number, zero or more. Defaults to 60 s. */
  readonly lockWaitMs?: number;
  /** For tests: decides whether a tenant login works. Defaults to a real connection through the gate address. */
  readonly loginProbe?: (connectionString: string) => Promise<boolean>;
  /** New role/database allocations fail closed until the live PostgreSQL capacity check is healthy. */
  readonly capacityReady?: () => boolean;
  /** Free-disk floor gate, checked only when the database itself must be allocated. */
  readonly databaseAllocationReady?: () => boolean;
  /** Test seam at the exact verifier mutation boundary; production leaves this unset. */
  readonly onVerifierWrite?: (projectId: string, scope: AppDatabaseScope) => void | Promise<void>;
};

/** Stage failure: carries only a fixed code and, for diagnostics, PostgreSQL's SQLSTATE. */
class StageError extends Error {
  constructor(
    readonly reason: AppDatabaseProvisionFailureReason | "lock_timeout",
    readonly sqlState?: string,
    /** False when the failure says nothing about the database's own state (a lock wait timed out). */
    readonly record = true,
  ) {
    super(reason);
  }
}
class DiskCapacityError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The lock-holding session. Marked broken when its state can no longer be trusted. */
type AdminSession = { readonly client: PoolClient; broken: boolean };

async function rollback(session: AdminSession): Promise<void> {
  try {
    await session.client.query("ROLLBACK");
  } catch {
    // The transaction state is unknown: this connection must not go back to the pool.
    session.broken = true;
  }
}

/** Provenance marker kept as the role's comment: only a role ManyForge created for this database carries it. */
export function appDatabaseMarker(projectId: string, scope: AppDatabaseScope, role: string): string {
  return `manyforge-appdb:v1:${projectId}:${scope}:${role}`;
}

/**
 * Creates and converges each project's app databases (ADR 0014): per scope one login role and the database it owns. It follows the auth and
 * data provisioners' rules: admin preflight, intent row first (the sealed password is stored before PostgreSQL is touched), an advisory lock
 * in its own namespace with a bounded wait, compare-and-set status, `template0`, SCRAM verifiers (the plaintext never reaches PostgreSQL),
 * and refusal of dirty pre-existing state. **Nothing here ever drops a database or a role.** The last step is a real login through the gate's
 * address, so a database is `ready` only if a tenant can actually use it.
 *
 * Runs are serialised inside one process, so a provisioner never holds more than one admin connection for them; a second is left for the
 * quota watcher. That is the "2 admin" in the startup connection requirement.
 */
export class AppDatabaseProvisioner {
  readonly #databaseUrl: string;
  readonly #store: ProjectAppDatabaseStore;
  readonly #crypto: AppDatabaseCrypto;
  readonly #gate: { readonly address: string; readonly port: number };
  readonly #onFailure: ((report: AppDatabaseFailureReport) => void) | undefined;
  readonly #quotaBytes: number;
  readonly #lockWaitMs: number;
  readonly #probe: (connectionString: string) => Promise<boolean>;
  readonly #capacityReady: () => boolean;
  readonly #databaseAllocationReady: () => boolean;
  readonly #onVerifierWrite: AppDatabaseProvisionerOptions["onVerifierWrite"];
  readonly #pool: Pool;
  readonly #inflight = new Map<string, { readonly operation: "provision" | "rotate"; readonly promise: Promise<AppDatabaseProvisionResult> }>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: AppDatabaseProvisionerOptions) {
    this.#databaseUrl = options.config.databaseUrl;
    this.#store = options.store;
    this.#crypto = options.crypto;
    this.#gate = { address: options.gate.address, port: options.gate.port ?? APP_DATABASE_PORT };
    // Fail now rather than at the first provisioning: the address must be one a URL can carry.
    appDatabaseUrl({ address: this.#gate.address, port: this.#gate.port, names: { database: "x", role: "x" }, password: "x" });
    this.#onFailure = options.onFailure;
    this.#quotaBytes = options.defaultQuotaBytes ?? DEFAULT_DATABASE_QUOTA_BYTES;
    if (!Number.isSafeInteger(this.#quotaBytes) || this.#quotaBytes < 1024 * 1024) throw new RangeError("defaultQuotaBytes must be an integer of at least 1 MiB");
    const lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    // The wait loop compares a deadline with the clock: NaN would never expire and a negative or infinite value is not a bound.
    if (typeof lockWaitMs !== "number" || !Number.isFinite(lockWaitMs) || lockWaitMs < 0) {
      throw new RangeError("lockWaitMs must be a finite number of milliseconds, zero or more");
    }
    this.#lockWaitMs = lockWaitMs;
    this.#probe = options.loginProbe ?? loginWorks;
    this.#capacityReady = options.capacityReady ?? (() => true);
    this.#databaseAllocationReady = options.databaseAllocationReady ?? (() => true);
    this.#onVerifierWrite = options.onVerifierWrite;
    this.#pool = new Pool({
      // The search path is pinned (and verified per connection) before anything else runs.
      connectionString: trustedConnectionString(this.#databaseUrl),
      // One connection for a run (the lock session) and one for the quota watcher: the "2 admin" of the connection budget.
      max: 2,
      connectionTimeoutMillis: 10_000,
      statement_timeout: OPERATION_TIMEOUT_MS,
      application_name: "manyforge-appdb-provisioner",
    });
    // An idle connection dropped by the server must not crash the process.
    this.#pool.on("error", () => {});
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  /** Runs quota control under exactly the same PostgreSQL advisory lock as provisioning and password rotation. */
  async withScopeLock<T>(projectId: string, scope: AppDatabaseScope, work: (client: PoolClient) => Promise<T>): Promise<T> {
    deriveAppDatabaseNames(projectId, scope);
    const session: AdminSession = { client: await acquireTrusted(this.#pool, true), broken: false };
    const lockKey = `manyforge-appdb:${projectId}:${scope}`;
    let locked = false;
    try {
      locked = await this.#acquireLock(session, lockKey);
      return await work(session.client);
    } finally {
      if (locked) {
        try {
          await session.client.query(
            "SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8))",
            [lockKey],
          );
        } catch {
          session.broken = true;
        }
      }
      session.client.release(session.broken ? true : undefined);
    }
  }

  /** The admin pool, for the quota watcher (its second connection). */
  get adminPool(): Pool {
    return this.#pool;
  }

  /** Runs `work` after every earlier serialised run, so the connection budget holds. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The admin-role check (shared with ManyForge Auth and Data). Nothing is changed. */
  preflight(): Promise<AppDatabaseProvisionError | undefined> {
    return this.#serial(() => this.#preflight());
  }

  async #preflight(): Promise<AppDatabaseProvisionError | undefined> {
    let client: PoolClient;
    try {
      client = await acquireTrusted(this.#pool, false);
    } catch {
      return { code: "provisioning_failed", reason: "postgres_unreachable" };
    }
    try {
      const failure = await checkAdminRole(client);
      return failure === undefined ? undefined : { code: failure };
    } catch {
      return { code: "provisioning_failed", reason: "postgres_unreachable" };
    } finally {
      client.release();
    }
  }

  #key(projectId: string, scope: AppDatabaseScope): string {
    return `${projectId}/${scope}`;
  }

  #shared(
    projectId: string,
    scope: AppDatabaseScope,
    operation: "provision" | "rotate",
    work: () => Promise<AppDatabaseProvisionResult>,
  ): Promise<AppDatabaseProvisionResult> {
    const key = this.#key(projectId, scope);
    const running = this.#inflight.get(key);
    if (running) {
      return running.operation === operation
        ? running.promise
        : Promise.resolve({ ok: false, error: { code: "busy" } });
    }
    const run = work().finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, { operation, promise: run });
    return run;
  }

  /**
   * Makes sure the project has its app database for `scope`, converging any partial state. Idempotent and safe to call concurrently, in this
   * process (calls share one run) and across processes (advisory lock). Returns without touching PostgreSQL when the database is already
   * `ready`. A `suspended` database is refused (`suspended`), never reopened here.
   */
  ensureProvisioned(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseProvisionResult> {
    let names: AppDatabaseNames;
    try {
      names = deriveAppDatabaseNames(projectId, scope);
    } catch (error) {
      if (error instanceof InvalidProjectIdError) return Promise.resolve({ ok: false, error: { code: "invalid_project_id" } });
      throw error;
    }
    const current = this.#store.get(projectId, scope);
    if (current !== undefined && current.deletedAt === null) {
      if (current.state === "ready" && !current.quotaSuspended) return Promise.resolve({ ok: true, projectId, scope, alreadyReady: true });
      if (current.quotaSuspended || current.state === "suspended") return Promise.resolve({ ok: false, error: { code: "suspended" } });
    }
    return this.#shared(projectId, scope, "provision", () =>
      this.#serial(async (): Promise<AppDatabaseProvisionResult> => {
        const unsafe = await this.#preflight();
        if (unsafe !== undefined) return { ok: false, error: unsafe };
        const intent = this.#store.ensureIntent(projectId, scope, () => ({
          dbName: names.database,
          roleName: names.role,
          passwordEnc: this.#crypto.seal(randomBytes(32).toString("base64url"), { projectId, scope }),
          keyVersion: this.#crypto.keyVersion,
          quotaBytes: this.#quotaBytes,
        }));
        if (!intent.ok) return { ok: false, error: { code: "project_not_found" } };
        return this.#drive(intent.row, names);
      }),
    );
  }

  /** Reserves durable quota intents before any PostgreSQL I/O. */
  reserveBoth(projectId: string): boolean {
    for (const scope of ["production", "preview"] as const) {
      const names = deriveAppDatabaseNames(projectId, scope);
      const intent = this.#store.ensureIntent(projectId, scope, () => ({
        dbName: names.database,
        roleName: names.role,
        passwordEnc: this.#crypto.seal(randomBytes(32).toString("base64url"), { projectId, scope }),
        keyVersion: this.#crypto.keyVersion,
        quotaBytes: this.#quotaBytes,
      }));
      if (!intent.ok) return false;
    }
    return true;
  }

  /** Both scopes, production first (a failure of one does not stop the other). */
  async ensureBoth(projectId: string): Promise<Readonly<Record<AppDatabaseScope, AppDatabaseProvisionResult>>> {
    const production = await this.ensureProvisioned(projectId, "production");
    const preview = await this.ensureProvisioned(projectId, "preview");
    return { production, preview };
  }

  /**
   * Gives the database a new password: seals a fresh one, stores it (`secret_version` moves up by one and the row is `provisioning` again), then
   * applies it to PostgreSQL and verifies a login. Intent first, like every change here: if the run fails or the process dies, the stored password
   * is the one the next run (or `reconcile()`) applies. Only a `ready` or `failed` database can be rotated.
   */
  rotate(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseProvisionResult> {
    let names: AppDatabaseNames;
    try {
      names = deriveAppDatabaseNames(projectId, scope);
    } catch (error) {
      if (error instanceof InvalidProjectIdError) return Promise.resolve({ ok: false, error: { code: "invalid_project_id" } });
      throw error;
    }
    const observed = this.#store.get(projectId, scope);
    if (observed === undefined || observed.deletedAt !== null) return Promise.resolve({ ok: false, error: { code: "project_not_found" } });
    if (observed.quotaSuspended || observed.state === "suspended") return Promise.resolve({ ok: false, error: { code: "suspended" } });
    return this.#shared(projectId, scope, "rotate", () =>
      this.#serial(async (): Promise<AppDatabaseProvisionResult> => {
        let session: AdminSession | undefined;
        let locked = false;
        let handedOff = false;
        const lockKey = `manyforge-appdb:${projectId}:${scope}`;
        try {
          try {
            session = { client: await acquireTrusted(this.#pool, true), broken: false };
          } catch (error) {
            return { ok: false, error: { code: "provisioning_failed", reason: "postgres_unreachable" } };
          }
          locked = await this.#acquireLock(session, lockKey);
          const current = this.#store.get(projectId, scope);
          if (current === undefined || current.deletedAt !== null) return { ok: false, error: { code: "project_not_found" } };
          if (current.quotaSuspended || current.state === "suspended") return { ok: false, error: { code: "suspended" } };
          if (current.state === "provisioning") return { ok: false, error: { code: "busy" } };
          let unsafe: AppDatabaseProvisionError | undefined;
          try {
            const failure = await checkAdminRole(session.client);
            if (failure !== undefined) unsafe = { code: failure };
          } catch {
            unsafe = { code: "provisioning_failed", reason: "postgres_unreachable" };
          }
          if (unsafe !== undefined) return { ok: false, error: unsafe };
          // Persist rotation intent only after the advisory lock has excluded quota enforcement and every other writer.
          const row = this.#store.beginRotation(projectId, scope, {
            passwordEnc: this.#crypto.seal(randomBytes(32).toString("base64url"), { projectId, scope }),
            keyVersion: this.#crypto.keyVersion,
          });
          if (row === undefined) return { ok: false, error: { code: "busy" } };
          handedOff = true;
          return await this.#drive(row, names, session, true, true);
        } catch (error) {
          if (error instanceof StageError && error.reason === "lock_timeout") {
            this.#onFailure?.({ projectId, scope, reason: "lock_timeout" });
            return { ok: false, error: { code: "lock_timeout" } };
          }
          return { ok: false, error: { code: "provisioning_failed", reason: "postgres_unreachable" } };
        } finally {
          if (session !== undefined && !handedOff) {
            if (locked) {
              try {
                await session.client.query(
                  "SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8))",
                  [lockKey],
                );
              } catch {
                session.broken = true;
              }
            }
            session.client.release(session.broken ? true : undefined);
          }
        }
      }),
    );
  }

  /** Re-drives every row that is provisioning or failed (never a suspended one). */
  async reconcile(
    withMaintenance?: <T>(projectId: string, scope: AppDatabaseScope, operation: () => Promise<T>) => Promise<T>,
    only?: readonly { readonly projectId: string; readonly scope: AppDatabaseScope }[],
  ): Promise<AppDatabaseReconcileReport> {
    const selected = only === undefined ? undefined : new Set(only.map(({ projectId, scope }) => `${projectId}/${scope}`));
    const rows = this.#store.listNeedingReconcile().filter((row) => selected === undefined || selected.has(`${row.projectId}/${row.scope}`));
    const ready: { projectId: string; scope: AppDatabaseScope }[] = [];
    const failed: { projectId: string; scope: AppDatabaseScope; error: AppDatabaseProvisionError }[] = [];
    for (const row of rows) {
      const run = () => this.#forced(row.projectId, row.scope);
      let result: AppDatabaseProvisionResult;
      try {
        result = withMaintenance === undefined
          ? await run()
          : await withMaintenance(row.projectId, row.scope, run);
      } catch {
        // One scope's startup cleanup/gate failure must not starve other durable intents in this pass.
        result = { ok: false, error: { code: "provisioning_failed", reason: "finalize_failed" } };
      }
      if (result.ok) ready.push({ projectId: row.projectId, scope: row.scope });
      else failed.push({ projectId: row.projectId, scope: row.scope, error: result.error });
    }
    return { attempted: rows.length, ready, failed };
  }

  #forced(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseProvisionResult> {
    return this.#shared(projectId, scope, "provision", () =>
      this.#serial(async (): Promise<AppDatabaseProvisionResult> => {
        const row = this.#store.get(projectId, scope);
        if (row === undefined || row.deletedAt !== null) return { ok: false, error: { code: "project_not_found" } };
        const unsafe = await this.#preflight();
        if (unsafe !== undefined) return { ok: false, error: unsafe };
        return this.#drive(row, deriveAppDatabaseNames(projectId, scope));
      }),
    );
  }

  async #drive(
    row: AppDatabaseRow,
    names: AppDatabaseNames,
    heldSession?: AdminSession,
    lockAlreadyHeld = false,
    compromiseRecovery = false,
  ): Promise<AppDatabaseProvisionResult> {
    const { projectId, scope } = row;
    if (row.dbName !== names.database || row.roleName !== names.role) {
      // The CHECK constraints make this unreachable; refuse rather than act on foreign names.
      return this.#fail(projectId, scope, "database_failed");
    }
    let session: AdminSession | undefined = heldSession;
    const lockKey = `manyforge-appdb:${projectId}:${scope}`;
    let locked = lockAlreadyHeld;
    try {
      if (session === undefined) {
        try {
          session = { client: await acquireTrusted(this.#pool, true), broken: false };
        } catch (error) {
          throw new StageError("postgres_unreachable", errorCode(error));
        }
      }
      if (!locked) locked = await this.#acquireLock(session, lockKey);

      // Everything below runs on a fresh read: another process may have changed the row while this one waited for the lock.
      const fresh = this.#store.get(projectId, scope);
      if (fresh === undefined || fresh.deletedAt !== null) return { ok: false, error: { code: "project_not_found" } };
      if (fresh.state === "ready" && !fresh.quotaSuspended) return { ok: true, projectId, scope, alreadyReady: true };
      if (fresh.quotaSuspended || fresh.state === "suspended") return { ok: false, error: { code: "suspended" } };
      const allocation = await session.client.query<{ role_exists: boolean; database_exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname::pg_catalog.text = $1::pg_catalog.text) AS role_exists,
                EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname::pg_catalog.text = $2::pg_catalog.text) AS database_exists`,
        [names.role, names.database],
      );
      const objects = allocation.rows[0];
      if (objects !== undefined && (!objects.role_exists || !objects.database_exists) && !this.#capacityReady()) {
        return { ok: false, error: { code: "capacity_unavailable" } };
      }
      if (fresh.state === "failed") this.#store.markProvisioning(projectId, scope);

      let password: string;
      try {
        password = this.#crypto.open(fresh.passwordEnc, { projectId, scope, keyVersion: fresh.keyVersion });
      } catch {
        throw new StageError("secrets_unreadable");
      }

      // A persisted non-ready intent can be a rotation whose process died after the
      // SQLite commit. The in-memory rotation flag is not durable, so drain any
      // existing sessions whenever recovering an intent for an already-created role.
      if ((compromiseRecovery || fresh.state !== "ready") && objects?.role_exists) {
        await this.#closeRoleSessions(session, fresh, names);
      }
      await this.#converge(session, projectId, names, password);
      let marked = false;
      try {
        marked = this.#store.markReady(projectId, scope);
      } catch (error) {
        throw new StageError("finalize_failed", errorCode(error));
      }
      if (!marked) throw new StageError("finalize_failed");
      return { ok: true, projectId, scope, alreadyReady: false };
    } catch (error) {
      if (error instanceof DiskCapacityError) {
        return { ok: false, error: { code: "disk_capacity_unavailable" } };
      }
      const stage = error instanceof StageError ? error : new StageError("finalize_failed", errorCode(error));
      if (stage.reason === "lock_timeout") {
        this.#onFailure?.({ projectId, scope, reason: "lock_timeout" });
        return { ok: false, error: { code: "lock_timeout" } };
      }
      return this.#fail(projectId, scope, stage.reason, stage.sqlState);
    } finally {
      if (session !== undefined) {
        if (locked) {
          try {
            await session.client.query(
              "SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8))",
              [lockKey],
            );
          } catch {
            session.broken = true; // closing the connection releases the session lock
          }
        }
        session.client.release(session.broken ? true : undefined);
      }
    }
  }

  /** Disables new logins and drains every existing session before a compromise-recovery password change. */
  async #closeRoleSessions(session: AdminSession, row: AppDatabaseRow, names: AppDatabaseNames): Promise<void> {
    const { rows } = await session.client.query<{ marker: string | null; owner: string | null }>(
      `SELECT pg_catalog.shobj_description(r.oid, 'pg_authid') AS marker,
              pg_catalog.pg_get_userbyid(d.datdba)::pg_catalog.text AS owner
         FROM pg_catalog.pg_roles r
         LEFT JOIN pg_catalog.pg_database d ON d.datname::pg_catalog.text = $2::pg_catalog.text
        WHERE r.rolname::pg_catalog.text = $1::pg_catalog.text`,
      [names.role, names.database],
    );
    if (
      rows.length !== 1 ||
      rows[0]?.marker !== appDatabaseMarker(row.projectId, row.scope, row.roleName) ||
      (rows[0]?.owner !== null && rows[0]?.owner !== row.roleName)
    ) {
      throw new StageError("preexisting_state_unsafe");
    }
    await session.client.query(`ALTER ROLE ${quoteAppIdentifier(names.role)} NOLOGIN`);
    await session.client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
      [names.role],
    );
    const state = await session.client.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1",
      [names.role],
    );
    const backends = await session.client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
      [names.role],
    );
    if (state.rows[0]?.rolcanlogin !== false || Number(backends.rows[0]?.count) !== 0) {
      throw new StageError("roles_failed");
    }
  }

  /** Polls `pg_try_advisory_lock` so the wait has its own bound, independent of statement_timeout. */
  async #acquireLock(session: AdminSession, key: string): Promise<boolean> {
    const deadline = Date.now() + this.#lockWaitMs;
    for (;;) {
      let acquired: boolean;
      try {
        const { rows } = await session.client.query<{ ok: boolean }>(
          "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1::pg_catalog.text, 0::pg_catalog.int8)) AS ok",
          [key],
        );
        acquired = rows[0]?.ok === true;
      } catch (error) {
        session.broken = true;
        throw new StageError("postgres_unreachable", errorCode(error));
      }
      if (acquired) return true;
      if (Date.now() >= deadline) throw new StageError("lock_timeout", undefined, false);
      await sleep(LOCK_POLL_MS);
    }
  }

  #fail(projectId: string, scope: AppDatabaseScope, reason: AppDatabaseProvisionFailureReason | "lock_timeout", code?: string): AppDatabaseProvisionResult {
    if (reason === "lock_timeout") return { ok: false, error: { code: "lock_timeout" } };
    try {
      // Compare-and-set: only a `provisioning` row becomes `failed`, never a ready one.
      this.#store.markFailed(projectId, scope, reason);
    } catch {
      // Recording the failure is best effort; the next run starts from whatever state is stored.
    }
    this.#onFailure?.({ projectId, scope, reason, ...(code !== undefined ? { code } : {}) });
    return { ok: false, error: { code: "provisioning_failed", reason } };
  }

  async #stage<T>(reason: AppDatabaseProvisionFailureReason, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof StageError || error instanceof DiskCapacityError) throw error;
      throw new StageError(reason, errorCode(error));
    }
  }

  async #converge(session: AdminSession, projectId: string, names: AppDatabaseNames, password: string): Promise<void> {
    const admin = session.client;
    const role = quoteAppIdentifier(names.role);
    const db = quoteAppIdentifier(names.database);
    const marker = appDatabaseMarker(projectId, names.scope, names.role);

    // 1. The role. The verifier is computed here; no plaintext password reaches PostgreSQL.
    await this.#stage("roles_failed", async () => {
      const verifier = scramSha256Verifier(password);
      if (!SCRAM_VERIFIER_SHAPE.test(verifier)) throw new Error("unexpected verifier shape");
      const known = async (): Promise<{ exists: boolean; marker: string | null }> => {
        const { rows } = await admin.query<{ marker: string | null }>(
          `SELECT pg_catalog.shobj_description(r.oid, 'pg_authid') AS marker
             FROM pg_catalog.pg_roles r WHERE r.rolname::pg_catalog.text = $1::pg_catalog.text`,
          [names.role],
        );
        return { exists: rows.length > 0, marker: rows[0]?.marker ?? null };
      };
      if (!(await known()).exists) {
        // Created and marked in one transaction, so a role of ours never exists without its provenance.
        await admin.query("BEGIN");
        try {
          await admin.query(`CREATE ROLE ${role} LOGIN ${ROLE_ATTRIBUTES} CONNECTION LIMIT ${ROLE_CONNECTION_LIMIT}`);
          await admin.query(`COMMENT ON ROLE ${role} IS ${escapeLiteral(marker)}`);
          await admin.query("COMMIT");
        } catch (error) {
          await rollback(session);
          if (errorCode(error) !== "42710") throw error; // duplicate_object: someone else's role; judged below
        }
      }
      // Never adopt a role of unknown provenance, clean or not: it may be anyone's.
      const found = await known();
      if (!found.exists || found.marker !== marker) throw new StageError("preexisting_state_unsafe");

      // Memberships: the role is a member of nothing and nobody but the admin is a member of it (the admin's own is ours, below).
      const { rows: dirty } = await admin.query(
        `SELECT 1
           FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
           JOIN pg_catalog.pg_roles member ON member.oid = m.member
          WHERE (granted.rolname::pg_catalog.text = $1::pg_catalog.text OR member.rolname::pg_catalog.text = $1::pg_catalog.text)
            AND NOT (granted.rolname::pg_catalog.text = $1::pg_catalog.text AND member.rolname::pg_catalog.text = current_user::pg_catalog.text)`,
        [names.role],
      );
      if (dirty.length > 0) throw new StageError("preexisting_state_unsafe");

      // Provenance and memberships are validated, so this is a known managed role: its settings are repaired, never adopted.
      const { rows: foreign } = await admin.query<{ database: string | null; global: boolean }>(
        `SELECT d.datname::pg_catalog.text AS database, (s.setdatabase = 0) AS global
           FROM pg_catalog.pg_db_role_setting s
           JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
           LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
          WHERE r.rolname::pg_catalog.text = $1::pg_catalog.text`,
        [names.role],
      );
      for (const row of foreign) {
        if (row.global) await admin.query(`ALTER ROLE ${role} RESET ALL`);
        else if (row.database !== null) await admin.query(`ALTER ROLE ${role} IN DATABASE ${escapeIdentifier(row.database)} RESET ALL`);
      }

      // A CREATEROLE admin may not even name SUPERUSER, REPLICATION or BYPASSRLS in ALTER ROLE, so converge only the attributes it may
      // change and verify the rest below.
      await this.#onVerifierWrite?.(projectId, names.scope);
      await admin.query(
        `ALTER ROLE ${role} LOGIN NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT ${ROLE_CONNECTION_LIMIT} VALID UNTIL 'infinity' PASSWORD '${verifier}'`,
      );
      // The admin may SET ROLE to the owner (to create the database for it and to set its grants) without inheriting its privileges, for this
      // run only: the grant is taken back below.
      await admin.query(`GRANT ${role} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      // Refuse a role that is more privileged than a ManyForge-created one.
      try {
        const { rows: attributes } = await admin.query<{ ok: boolean }>(
          `SELECT (NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls AND NOT rolinherit
                   AND rolcanlogin AND rolconnlimit = $2::pg_catalog.int4
                   AND (rolvaliduntil IS NULL OR rolvaliduntil = 'infinity'::pg_catalog.timestamptz)) AS ok
             FROM pg_catalog.pg_roles WHERE rolname::pg_catalog.text = $1::pg_catalog.text`,
          [names.role, ROLE_CONNECTION_LIMIT],
        );
        if (attributes.length !== 1 || attributes[0]?.ok !== true) throw new Error("role attributes are not as required");
      } catch (error) {
        // A failure from this point onward must not leave the admin able to SET ROLE to the tenant.
        await this.#revokeSet(session, names.role);
        throw error;
      }
    });

    // The window in which the admin may `SET ROLE` to the tenant role is closed again whatever happens next.
    try {
      const adminName = await this.#stage("database_failed", async () => {
        const { rows } = await admin.query<{ name: string }>("SELECT current_user::pg_catalog.text AS name");
        return (rows[0] as { name: string }).name;
      });

      // 2. The database: template0 and an explicit encoding, never whatever someone left in template1.
      await this.#stage("database_failed", async () => {
        const lookup = () =>
          admin.query<{ owner: string }>(
            "SELECT pg_catalog.pg_get_userbyid(datdba)::pg_catalog.text AS owner FROM pg_catalog.pg_database WHERE datname::pg_catalog.text = $1::pg_catalog.text",
            [names.database],
          );
        if ((await lookup()).rows.length === 0) {
          if (!this.#databaseAllocationReady()) throw new DiskCapacityError();
          try {
            await admin.query(`CREATE DATABASE ${db} OWNER ${role} TEMPLATE template0 ENCODING 'UTF8'`);
          } catch (error) {
            if (errorCode(error) !== "42P04") throw error; // duplicate_database: already created
          }
        }
        const found = (await lookup()).rows[0];
        // A database of this name that the role does not own is somebody else's.
        if (found?.owner !== names.role) throw new StageError("preexisting_state_unsafe");
      });

      // 3. The database's ACL: only the owner's own entry and the admin's CONNECT. Only the owner may change it, so act as the owner.
      await this.#stage("database_grants_failed", async () => {
        const adminRole = escapeIdentifier(adminName);
        await admin.query("BEGIN");
        try {
          await admin.query(`SET LOCAL ROLE ${role}`);
          await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
          // The admin keeps its own way back in (to measure and repair), after the PUBLIC revoke.
          await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${adminRole}`);
          const { rows } = await admin.query(
            `SELECT 1
               FROM pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
              WHERE d.datname::pg_catalog.text = $1::pg_catalog.text
                AND a.grantee <> d.datdba
                AND pg_catalog.pg_get_userbyid(a.grantee)::pg_catalog.text <> $2::pg_catalog.text`,
            [names.database, adminName],
          );
          if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
          await admin.query("COMMIT");
        } catch (error) {
          await rollback(session);
          throw error;
        }
      });
    } finally {
      await this.#revokeSet(session, names.role);
    }

    // 4. Per-database defaults of the role (the admin needs no membership option for these, only ADMIN OPTION on the role).
    await this.#stage("settings_failed", async () => {
      for (const [name, value] of Object.entries(ROLE_DATABASE_SETTINGS)) {
        if (!/^[a-z_]+$/.test(name) || !/^[0-9]+(?:ms|s|min|kB|MB)$/.test(value)) throw new RangeError("unexpected setting");
        await admin.query(`ALTER ROLE ${role} IN DATABASE ${db} SET ${name} = '${value}'`);
      }
      // The admin must now hold neither SET nor INHERIT on the role (only ADMIN OPTION, which it got by creating it).
      const { rows } = await admin.query(
        `SELECT 1
           FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
           JOIN pg_catalog.pg_roles member ON member.oid = m.member
          WHERE granted.rolname::pg_catalog.text = $1::pg_catalog.text
            AND (m.set_option OR m.inherit_option)`,
        [names.role],
      );
      if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
    });

    // 5. The last word: a real login, as the tenant, through the address a workload reaches the database at.
    await this.#stage("login_probe_failed", async () => {
      const url = appDatabaseUrl({ address: this.#gate.address, port: this.#gate.port, names, password });
      if (!(await this.#probe(url))) throw new StageError("login_probe_failed");
    });
  }

  /** Removes the temporary `SET` and `INHERIT` membership; errors fail the run, and reconciliation retries cleanup. */
  async #revokeSet(session: AdminSession, role: string): Promise<void> {
    try {
      await session.client.query(`REVOKE SET OPTION FOR ${quoteAppIdentifier(role)} FROM CURRENT_USER`);
      await session.client.query(`REVOKE INHERIT OPTION FOR ${quoteAppIdentifier(role)} FROM CURRENT_USER`);
    } catch (error) {
      await rollback(session);
      throw new StageError("settings_failed", errorCode(error));
    }
  }

  /** The row, but only while it is `ready`. */
  #readyRow(projectId: string, scope: AppDatabaseScope): AppDatabaseRow | undefined {
    const row = this.#store.get(projectId, scope);
    return row !== undefined && row.deletedAt === null && row.state === "ready" ? row : undefined;
  }

  /**
   * What a workload of this scope needs to reach its database, or undefined unless the database is `ready` (and its password can be opened).
   * Contains the password: the caller builds the environment in memory and never stores or logs it.
   */
  connectionFor(projectId: string, scope: AppDatabaseScope): AppDatabaseConnection | undefined {
    const row = this.#readyRow(projectId, scope);
    if (row === undefined) return undefined;
    let password: string;
    try {
      password = this.#crypto.open(row.passwordEnc, { projectId, scope, keyVersion: row.keyVersion });
    } catch {
      this.#onFailure?.({ projectId, scope, reason: "secrets_unreadable" });
      return undefined;
    }
    const names = deriveAppDatabaseNames(projectId, scope);
    return {
      url: appDatabaseUrl({ address: this.#gate.address, port: this.#gate.port, names, password }),
      password,
      secretVersion: row.secretVersion,
      database: row.dbName,
      role: row.roleName,
    };
  }

  /** The gate address and port workloads are given (an operator-supplied value, never the tenant's). */
  get gate(): { readonly address: string; readonly port: number } {
    return this.#gate;
  }

  /** The quota a newly created database gets (the owner-approved default, 1 GiB, unless constructed otherwise). */
  get defaultQuotaBytes(): number {
    return this.#quotaBytes;
  }
}
