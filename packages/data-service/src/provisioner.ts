import { randomBytes } from "node:crypto";
import { Client, Pool, escapeIdentifier, escapeLiteral, type PoolClient } from "pg";
import {
  SCRAM_VERIFIER_SHAPE,
  acquireTrusted,
  checkAdminRole,
  errorCode,
  openTrustedClient,
  scramSha256Verifier,
  trustedConnectionString,
  withDatabase,
  type AuthCrypto,
} from "@manyforge/auth-service";
import type { ProjectAuthStore, ProjectDataRow, ProjectDataStore } from "@manyforge/storage";
import { APP_PASSWORD_COLUMN, RT_PASSWORD_COLUMN } from "./columns";
import { loginWorks } from "./login-probe";
import { acquireProjectTransactionLock } from "./project-lock";
import { APP_CONNECTION_LIMIT, RT_CONNECTION_LIMIT } from "./capacity";
import {
  AUTH_HELPER_SCHEMA,
  InvalidProjectIdError,
  PLATFORM_SCHEMA,
  PUBLIC_SCHEMA,
  deriveDataNames,
  quoteIdentifier,
  type DataNames,
} from "./names";
import {
  LEDGER_POLICY_INSERT,
  LEDGER_POLICY_SELECT,
  ROLE_ATTRIBUTES,
  defaultPrivilegesSql,
  ledgerPolicySql,
  platformSetupSql,
} from "./sql";

/**
 * Bump when the provisioned layout changes (grants, schemas, helper functions, ledger).
 * `reconcile()` re-drives every project provisioned with an older version.
 */
export const DATA_SCHEMA_VERSION = 1;
const OPERATION_TIMEOUT_MS = 120_000;
/** How long one run waits for another run on the same project (separate from statement_timeout). */
const DEFAULT_LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 100;
/** The one setting we put on `_app` and `_rt`, per database. */
const SEARCH_PATH = `search_path=${PUBLIC_SCHEMA}`;

/** Fixed, value-free failure codes. They are stored and returned; error messages never are. */
export type DataProvisionFailureReason =
  | "postgres_unreachable"
  /** Another run held the project's lock for longer than the wait bound. Not recorded on the row. */
  | "lock_timeout"
  | "secrets_unreadable"
  | "roles_failed"
  | "database_failed"
  | "database_grants_failed"
  | "schema_failed"
  | "grants_failed"
  /** A role, database, schema, function or table that already existed carries state ManyForge did not put there. */
  | "preexisting_state_unsafe"
  | "finalize_failed";

export type DataProvisionError =
  | { readonly code: "invalid_project_id" }
  | { readonly code: "project_not_found" }
  | { readonly code: "data_disabled" }
  /**
   * The project's ManyForge Auth is not enabled and `ready`. Data identity (the user ids in RLS
   * policies) comes from auth, so data is never provisioned without it. Nothing was changed and
   * nothing is recorded on the row.
   */
  | { readonly code: "auth_not_ready" }
  /** `recoverCredentials` was called again for a project before its cooldown elapsed. Nothing was changed. */
  | { readonly code: "recovery_throttled" }
  /**
   * The admin role or its environment is unsafe (see `checkAdminRole`): a privileged role, a
   * membership of one, a `SET ROLE` session, or a maintenance-database `public` schema that
   * anyone but its owner may create in. Nothing was changed.
   */
  | { readonly code: "admin_role_unsafe" }
  /** PostgreSQL older than 16. Nothing was changed. */
  | { readonly code: "postgres_unsupported" }
  | { readonly code: "provisioning_failed"; readonly reason: DataProvisionFailureReason };

export type DataProvisionResult =
  | { readonly ok: true; readonly projectId: string; readonly schemaVersion: number; readonly alreadyReady: boolean }
  | { readonly ok: false; readonly error: DataProvisionError };

export type DataReconcileReport = {
  readonly attempted: number;
  readonly ready: readonly string[];
  readonly failed: readonly { readonly projectId: string; readonly error: DataProvisionError }[];
};

/** Stage failure: carries only a fixed code and, for diagnostics, PostgreSQL's SQLSTATE. */
class StageError extends Error {
  constructor(
    readonly reason: DataProvisionFailureReason,
    readonly sqlState?: string,
    /** False when the failure says nothing about the project's own state (e.g. a lock wait timed out). */
    readonly record = true,
  ) {
    super(reason);
  }
}

export type DataProvisionFailureReport = {
  readonly projectId: string;
  readonly reason: DataProvisionFailureReason;
  /** PostgreSQL SQLSTATE or Node error code, when there is one. Never a message. */
  readonly code?: string;
};

export type DataProvisionerOptions = {
  /** PostgreSQL URL of the platform admin role (the same one ManyForge Auth uses). */
  readonly config: { readonly databaseUrl: string };
  readonly store: ProjectDataStore;
  /** Data depends on auth: only `get` is used, to require an enabled, `ready` auth row. */
  readonly authStore: Pick<ProjectAuthStore, "get">;
  readonly crypto: AuthCrypto;
  /** Called after a run fails; receives codes only, so it is safe to log. */
  readonly onFailure?: (report: DataProvisionFailureReport) => void;
  /** Layout version to provision to. Defaults to {@link DATA_SCHEMA_VERSION}. */
  readonly schemaVersion?: number;
  /**
   * Bound on waiting for another run on the same project (the maintenance-database lock), in ms: a
   * finite number, zero or more (zero is one immediate try); anything else throws `RangeError`.
   * Defaults to 60 s. It is spent once per run. The in-database stages never wait: they try the
   * project's own lock once and answer `lock_timeout` if it is held.
   */
  readonly lockWaitMs?: number;
  /** Minimum time between two `recoverCredentials` runs for one project. Defaults to 60 s. */
  readonly recoveryCooldownMs?: number;
  /** Trusted epoch-millisecond clock for the recovery cooldown; defaults to `Date.now`. */
  readonly now?: () => number;
};

/** Most projects whose last recovery time is remembered; the oldest are forgotten first. */
const MAX_RECOVERY_ENTRIES = 1024;
const DEFAULT_RECOVERY_COOLDOWN_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The lock-holding session. Marked broken when its state can no longer be trusted. */
type AdminSession = { readonly client: PoolClient; broken: boolean };

/**
 * Creates and converges each project's PostgreSQL side of ManyForge Data (ADR 0009): a private
 * database `mfd_<h>`, five roles (`_own`, `_app`, `_anon`, `_user`, `_rt`), and the platform SQL
 * inside it (`auth.uid()`, `auth.role()`, the migrations ledger, `manyforge.apply`). It follows
 * the auth provisioner's rules: admin preflight, intent row first, advisory lock with a bounded
 * wait, compare-and-set status, template0, SCRAM verifiers, and refusal of dirty pre-existing
 * state. Nothing here ever drops a database, schema, role or table, and the roles never log in as
 * anyone but themselves: setup runs on an admin session that does `SET ROLE _own` / `_app`.
 *
 * Runs are serialised inside one process, so a provisioner never holds more than two admin
 * connections (the lock session and the project-database session): that is the "2 admin" in the
 * startup connection requirement.
 */
export class DataProvisioner {
  readonly #databaseUrl: string;
  readonly #store: ProjectDataStore;
  readonly #authStore: Pick<ProjectAuthStore, "get">;
  readonly #crypto: AuthCrypto;
  readonly #onFailure: ((report: DataProvisionFailureReport) => void) | undefined;
  readonly #schemaVersion: number;
  readonly #lockWaitMs: number;
  readonly #recoveryCooldownMs: number;
  readonly #now: () => number;
  readonly #recoveredAt = new Map<string, number>();
  readonly #pool: Pool;
  readonly #inflight = new Map<string, Promise<DataProvisionResult>>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: DataProvisionerOptions) {
    this.#databaseUrl = options.config.databaseUrl;
    this.#store = options.store;
    this.#authStore = options.authStore;
    this.#crypto = options.crypto;
    this.#onFailure = options.onFailure;
    this.#schemaVersion = options.schemaVersion ?? DATA_SCHEMA_VERSION;
    const lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    // The wait loop compares a deadline with the clock: NaN would never expire and a negative or infinite
    // value is not a bound, so none of them is accepted.
    if (typeof lockWaitMs !== "number" || !Number.isFinite(lockWaitMs) || lockWaitMs < 0) {
      throw new RangeError("lockWaitMs must be a finite number of milliseconds, zero or more");
    }
    this.#lockWaitMs = lockWaitMs;
    this.#recoveryCooldownMs = options.recoveryCooldownMs ?? DEFAULT_RECOVERY_COOLDOWN_MS;
    this.#now = options.now ?? Date.now;
    this.#pool = new Pool({
      // The search path is pinned (and verified per connection) before anything else runs.
      connectionString: trustedConnectionString(this.#databaseUrl),
      max: 1,
      connectionTimeoutMillis: 10_000,
      statement_timeout: OPERATION_TIMEOUT_MS,
      application_name: "manyforge-data-provisioner",
    });
    // An idle connection dropped by the server must not crash the process.
    this.#pool.on("error", () => {});
  }

  async close(): Promise<void> {
    await this.#pool.end();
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

  /** The admin-role check (shared with ManyForge Auth). Nothing is changed. */
  preflight(): Promise<DataProvisionError | undefined> {
    return this.#serial(() => this.#preflight());
  }

  async #preflight(): Promise<DataProvisionError | undefined> {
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

  /** Data needs the project's auth enabled and provisioned. */
  #authReady(projectId: string): boolean {
    const auth = this.#authStore.get(projectId);
    return auth !== undefined && auth.enabled && auth.state === "ready";
  }

  /**
   * Makes sure the project has its data database, converging any partial state. Refused with
   * `auth_not_ready` (changing nothing) unless the project's auth is enabled and `ready`.
   * Idempotent and safe to call concurrently, in this process (calls share one run) and across
   * processes (advisory lock). Returns without touching PostgreSQL when the project is already
   * `ready` at the current schema version.
   */
  ensureProvisioned(projectId: string): Promise<DataProvisionResult> {
    return this.#shared(projectId, () => this.#ensure(projectId));
  }

  #shared(projectId: string, work: () => Promise<DataProvisionResult>): Promise<DataProvisionResult> {
    const running = this.#inflight.get(projectId);
    if (running) return running;
    const run = work().finally(() => this.#inflight.delete(projectId));
    this.#inflight.set(projectId, run);
    return run;
  }

  #isCurrent(row: ProjectDataRow): boolean {
    return row.state === "ready" && row.schemaVersion >= this.#schemaVersion;
  }

  async #ensure(projectId: string): Promise<DataProvisionResult> {
    let names: DataNames;
    try {
      names = deriveDataNames(projectId);
    } catch (error) {
      if (error instanceof InvalidProjectIdError) return { ok: false, error: { code: "invalid_project_id" } };
      throw error;
    }
    if (!this.#authReady(projectId)) return { ok: false, error: { code: "auth_not_ready" } };

    const current = this.#store.get(projectId);
    if (current !== undefined && !current.enabled) return { ok: false, error: { code: "data_disabled" } };
    if (current !== undefined && this.#isCurrent(current)) {
      return { ok: true, projectId, schemaVersion: current.schemaVersion, alreadyReady: true };
    }

    return this.#serial(async (): Promise<DataProvisionResult> => {
      const unsafe = await this.#preflight();
      if (unsafe !== undefined) return { ok: false, error: unsafe };
      // The auth check above ran before this run waited its turn in the queue; auth may have been
      // disabled since. Look again immediately before the intent row (and so the secrets) is written.
      if (!this.#authReady(projectId)) return { ok: false, error: { code: "auth_not_ready" } };
      const intent = this.#store.ensureIntent(projectId, () => ({
        dbName: names.database,
        ownerRole: names.ownerRole,
        appRole: names.appRole,
        anonRole: names.anonRole,
        userRole: names.userRole,
        runtimeRole: names.runtimeRole,
        appPasswordEnc: this.#crypto.seal(randomBytes(32).toString("base64url"), {
          projectId,
          column: APP_PASSWORD_COLUMN,
        }),
        rtPasswordEnc: this.#crypto.seal(randomBytes(32).toString("base64url"), {
          projectId,
          column: RT_PASSWORD_COLUMN,
        }),
        keyVersion: this.#crypto.keyVersion,
      }));
      if (!intent.ok) return { ok: false, error: { code: "project_not_found" } };
      return this.#drive(intent.row, names);
    });
  }

  /** Re-drives every enabled row that is provisioning, failed or provisioned by an older version. */
  async reconcile(): Promise<DataReconcileReport> {
    const rows = this.#store.listNeedingReconcile(this.#schemaVersion);
    const ready: string[] = [];
    const failed: { projectId: string; error: DataProvisionError }[] = [];
    for (const row of rows) {
      // Stale-but-ready rows skip the ready fast path; force a drive for them.
      const result = await this.#forced(row.projectId);
      if (result.ok) ready.push(row.projectId);
      else failed.push({ projectId: row.projectId, error: result.error });
    }
    return { attempted: rows.length, ready, failed };
  }

  #forced(projectId: string): Promise<DataProvisionResult> {
    return this.#shared(projectId, () =>
      this.#serial(async (): Promise<DataProvisionResult> => {
        const row = this.#store.get(projectId);
        if (!row) return { ok: false, error: { code: "project_not_found" } };
        if (!row.enabled) return { ok: false, error: { code: "data_disabled" } };
        if (!this.#authReady(projectId)) return { ok: false, error: { code: "auth_not_ready" } };
        const unsafe = await this.#preflight();
        if (unsafe !== undefined) return { ok: false, error: unsafe };
        return this.#drive(row, deriveDataNames(projectId));
      }),
    );
  }

  async #drive(row: ProjectDataRow, names: DataNames, force = false): Promise<DataProvisionResult> {
    const projectId = row.projectId;
    if (
      row.dbName !== names.database ||
      row.ownerRole !== names.ownerRole ||
      row.appRole !== names.appRole ||
      row.anonRole !== names.anonRole ||
      row.userRole !== names.userRole ||
      row.runtimeRole !== names.runtimeRole
    ) {
      // The CHECK constraints make this unreachable; refuse rather than act on foreign names.
      return this.#fail(projectId, "database_failed");
    }
    let appPassword: string;
    let rtPassword: string;
    try {
      appPassword = this.#crypto.open(row.appPasswordEnc, {
        projectId,
        column: APP_PASSWORD_COLUMN,
        keyVersion: row.keyVersion,
      });
      rtPassword = this.#crypto.open(row.rtPasswordEnc, {
        projectId,
        column: RT_PASSWORD_COLUMN,
        keyVersion: row.keyVersion,
      });
    } catch {
      return this.#fail(projectId, "secrets_unreadable");
    }

    let session: AdminSession | undefined;
    const lockKey = `manyforge-data:${projectId}`;
    let locked = false;
    try {
      try {
        session = { client: await acquireTrusted(this.#pool, true), broken: false };
      } catch (error) {
        throw new StageError("postgres_unreachable", errorCode(error));
      }
      locked = await this.#acquireLock(session, lockKey);

      // Everything below runs on a fresh read: another process may have changed the rows while this
      // one waited for the lock.
      const fresh = this.#store.get(projectId);
      if (!fresh) return { ok: false, error: { code: "project_not_found" } };
      if (!fresh.enabled) return { ok: false, error: { code: "data_disabled" } };
      if (!this.#authReady(projectId)) return { ok: false, error: { code: "auth_not_ready" } };
      if (!force && this.#isCurrent(fresh)) {
        return { ok: true, projectId, schemaVersion: fresh.schemaVersion, alreadyReady: true };
      }
      // Only a failed row moves back to provisioning. A ready row being upgraded stays ready (and
      // usable) for the whole run, and stays ready if the upgrade fails.
      if (fresh.state === "failed") this.#store.markProvisioning(projectId);

      // `initial`: the project has never completed a run, so its database stays closed while its ACLs are built.
      await this.#converge(session, projectId, names, appPassword, rtPassword, fresh.state !== "ready");
      let marked = false;
      try {
        marked = this.#store.markReady(projectId, this.#schemaVersion);
      } catch (error) {
        throw new StageError("finalize_failed", errorCode(error));
      }
      if (!marked) throw new StageError("finalize_failed");
      return { ok: true, projectId, schemaVersion: this.#schemaVersion, alreadyReady: false };
    } catch (error) {
      const stage = error instanceof StageError ? error : new StageError("finalize_failed", errorCode(error));
      return this.#fail(projectId, stage.reason, stage.sqlState, stage.record);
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

  #fail(projectId: string, reason: DataProvisionFailureReason, code?: string, record = true): DataProvisionResult {
    if (record) {
      try {
        // Compare-and-set: only a `provisioning` row becomes `failed`, never a ready one.
        this.#store.markFailed(projectId, reason);
      } catch {
        // Recording the failure is best effort; the next run starts from whatever state is stored.
      }
    }
    this.#onFailure?.({ projectId, reason, ...(code !== undefined ? { code } : {}) });
    return { ok: false, error: { code: "provisioning_failed", reason } };
  }

  async #stage<T>(reason: DataProvisionFailureReason, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw error instanceof StageError ? error : new StageError(reason, errorCode(error));
    }
  }

  /** Provenance marker kept as the role's comment: only a role ManyForge created for this project carries it. */
  static marker(projectId: string, role: string): string {
    return `manyforge-data:v1:${projectId}:${role}`;
  }

  async #converge(
    session: AdminSession,
    projectId: string,
    names: DataNames,
    appPassword: string,
    rtPassword: string,
    /** True until the project's first successful run: the database is held closed while its ACLs are (re)built. */
    initial: boolean,
  ): Promise<void> {
    const admin = session.client;
    const db = quoteIdentifier(names.database);
    const own = quoteIdentifier(names.ownerRole);
    const app = quoteIdentifier(names.appRole);
    const anon = quoteIdentifier(names.anonRole);
    const user = quoteIdentifier(names.userRole);
    const rt = quoteIdentifier(names.runtimeRole);
    const allRoles = [names.ownerRole, names.appRole, names.anonRole, names.userRole, names.runtimeRole];
    const loginRoles = [names.appRole, names.runtimeRole];
    const inertRoles = [names.ownerRole, names.anonRole, names.userRole];
    const requestRoles = [names.anonRole, names.userRole];
    const adminSetRoles = [names.ownerRole, names.appRole];

    // Roles. The verifiers are computed here; no plaintext password reaches PostgreSQL.
    await this.#stage("roles_failed", async () => {
      const appVerifier = scramSha256Verifier(appPassword);
      const rtVerifier = scramSha256Verifier(rtPassword);
      if (!SCRAM_VERIFIER_SHAPE.test(appVerifier) || !SCRAM_VERIFIER_SHAPE.test(rtVerifier)) {
        throw new Error("unexpected verifier shape");
      }
      const create = (role: string, definition: string) => `CREATE ROLE ${quoteIdentifier(role)} ${definition} ${ROLE_ATTRIBUTES}`;
      const definitions: readonly (readonly [string, string])[] = [
        [names.ownerRole, "NOLOGIN"],
        [names.anonRole, "NOLOGIN"],
        [names.userRole, "NOLOGIN"],
        [names.appRole, `LOGIN CONNECTION LIMIT ${APP_CONNECTION_LIMIT}`],
        [names.runtimeRole, `LOGIN CONNECTION LIMIT ${RT_CONNECTION_LIMIT}`],
      ];
      const known = async (): Promise<Map<string, string | null>> => {
        const { rows } = await admin.query<{ name: string; marker: string | null }>(
          `SELECT r.rolname::pg_catalog.text AS name, pg_catalog.shobj_description(r.oid, 'pg_authid') AS marker
             FROM pg_catalog.pg_roles r WHERE r.rolname::pg_catalog.text = ANY($1::pg_catalog.text[])`,
          [allRoles],
        );
        return new Map(rows.map((row) => [row.name, row.marker]));
      };
      let existing = await known();
      for (const [role, definition] of definitions) {
        if (existing.has(role)) continue;
        // Created and marked in one transaction, so a role of ours never exists without its provenance.
        await admin.query("BEGIN");
        try {
          await admin.query(create(role, definition));
          await admin.query(`COMMENT ON ROLE ${quoteIdentifier(role)} IS ${escapeLiteral(DataProvisioner.marker(projectId, role))}`);
          await admin.query("COMMIT");
        } catch (error) {
          await rollback(session);
          if (errorCode(error) !== "42710") throw error; // duplicate_object: someone else's role; judged below
        }
      }
      existing = await known();
      // Never adopt a role of unknown provenance, clean or not: it may be anyone's.
      for (const role of allRoles) {
        if (existing.get(role) !== DataProvisioner.marker(projectId, role)) throw new StageError("preexisting_state_unsafe");
      }

      // The nologin roles carry no expiry (a finite one is refused, never repaired), and `_own` carries no
      // setting at all: it is the owner of everything in the database, so it fails closed. (The request
      // roles' settings are repaired below, after the membership check.)
      const { rows: dirtyInert } = await admin.query(
        `SELECT 1
           FROM pg_catalog.pg_roles r
          WHERE (r.rolname::pg_catalog.text = ANY($1::pg_catalog.text[])
                 AND r.rolvaliduntil IS NOT NULL AND r.rolvaliduntil <> 'infinity'::pg_catalog.timestamptz)
             OR (r.rolname::pg_catalog.text = $2::pg_catalog.text
                 AND EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s WHERE s.setrole = r.oid))`,
        [inertRoles, names.ownerRole],
      );
      if (dirtyInert.length > 0) throw new StageError("preexisting_state_unsafe");

      // Memberships: nothing beyond the ones granted below, in either direction, and nobody but the
      // admin may hold ADMIN OPTION on any of our roles (they could grant membership onward).
      const { rows: dirtyMemberships } = await admin.query(
        `SELECT 1
           FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
           JOIN pg_catalog.pg_roles member ON member.oid = m.member
          WHERE (granted.rolname::pg_catalog.text = ANY($1::pg_catalog.text[]) OR member.rolname::pg_catalog.text = ANY($1::pg_catalog.text[]))
            AND member.rolname::pg_catalog.text <> current_user::pg_catalog.text
            AND (m.admin_option
                 OR NOT (member.rolname::pg_catalog.text = ANY($2::pg_catalog.text[]) AND granted.rolname::pg_catalog.text = ANY($3::pg_catalog.text[])))`,
        [allRoles, loginRoles, requestRoles],
      );
      if (dirtyMemberships.length > 0) throw new StageError("preexisting_state_unsafe");

      // Provenance and memberships are validated, so these are known managed roles. Their settings are
      // repaired, never adopted: on the login roles everything except `search_path = public` in this
      // database, and on the request roles (`_anon`, `_user`) every setting, global or per database
      // (a request role has no use for one, so not even the login roles' own `search_path` may remain
      // there). Only these four roles' settings are touched; `_own` was refused above.
      const { rows: foreign } = await admin.query<{ role: string; database: string | null; global: boolean }>(
        `SELECT r.rolname::pg_catalog.text AS role, d.datname::pg_catalog.text AS database, (s.setdatabase = 0) AS global
           FROM pg_catalog.pg_db_role_setting s
           JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
           LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
          WHERE r.rolname::pg_catalog.text = ANY($3::pg_catalog.text[])
             OR (r.rolname::pg_catalog.text = ANY($1::pg_catalog.text[])
                 AND (s.setdatabase = 0
                      OR d.datname::pg_catalog.text IS DISTINCT FROM $2::pg_catalog.text
                      OR s.setconfig IS DISTINCT FROM ARRAY['${SEARCH_PATH}']::pg_catalog.text[]))`,
        [loginRoles, names.database, requestRoles],
      );
      for (const row of foreign) {
        const role = escapeIdentifier(row.role);
        if (row.global) await admin.query(`ALTER ROLE ${role} RESET ALL`);
        else if (row.database !== null) await admin.query(`ALTER ROLE ${role} IN DATABASE ${escapeIdentifier(row.database)} RESET ALL`);
      }
      const { rows: expiring } = await admin.query<{ role: string }>(
        `SELECT r.rolname::pg_catalog.text AS role FROM pg_catalog.pg_roles r
          WHERE r.rolname::pg_catalog.text = ANY($1::pg_catalog.text[])
            AND r.rolvaliduntil IS NOT NULL AND r.rolvaliduntil <> 'infinity'::pg_catalog.timestamptz`,
        [loginRoles],
      );
      for (const row of expiring) await admin.query(`ALTER ROLE ${escapeIdentifier(row.role)} VALID UNTIL 'infinity'`);

      // A CREATEROLE admin may not even name SUPERUSER, REPLICATION or BYPASSRLS in ALTER ROLE, so
      // converge only the attributes it may change and verify the rest below.
      for (const role of [own, anon, user]) {
        await admin.query(`ALTER ROLE ${role} NOLOGIN NOCREATEDB NOCREATEROLE CONNECTION LIMIT -1`);
      }
      await admin.query(
        `ALTER ROLE ${app} LOGIN NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${APP_CONNECTION_LIMIT} PASSWORD '${appVerifier}'`,
      );
      await admin.query(
        `ALTER ROLE ${rt} LOGIN NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${RT_CONNECTION_LIMIT} PASSWORD '${rtVerifier}'`,
      );
      // The admin may SET ROLE to the owner (to create the database for it and to set it up) and to
      // _app (to set its default privileges) without inheriting their privileges.
      await admin.query(`GRANT ${own} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await admin.query(`GRANT ${app} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      // The login roles may switch to the request roles, but never inherit their privileges: a bare
      // _rt connection holds nothing, and a request opts in with SET LOCAL ROLE.
      for (const request of [anon, user]) {
        await admin.query(`GRANT ${request} TO ${rt}, ${app} WITH INHERIT FALSE, SET TRUE`);
      }
      // What the memberships are now, whoever granted them: no row of ours inherits (the admin's own
      // included, which `createrole_self_grant` could otherwise have given it), the admin holds SET only
      // on _own and _app, and ADMIN OPTION belongs to the admin alone. A row granted by someone else
      // cannot be undone by this admin: refuse.
      const { rows: unsafeMemberships } = await admin.query(
        `SELECT 1
           FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
           JOIN pg_catalog.pg_roles member ON member.oid = m.member
          WHERE (granted.rolname::pg_catalog.text = ANY($1::pg_catalog.text[]) OR member.rolname::pg_catalog.text = ANY($1::pg_catalog.text[]))
            AND (m.inherit_option
                 OR (m.admin_option AND member.rolname::pg_catalog.text <> current_user::pg_catalog.text)
                 OR (m.set_option AND member.rolname::pg_catalog.text = current_user::pg_catalog.text
                     AND granted.rolname::pg_catalog.text <> ALL ($2::pg_catalog.text[])))`,
        [allRoles, adminSetRoles],
      );
      if (unsafeMemberships.length > 0) throw new StageError("preexisting_state_unsafe");
      // Refuse a role that is more privileged than a ManyForge-created one.
      const { rows } = await admin.query<{ rolname: string; ok: boolean }>(
        `SELECT rolname::pg_catalog.text AS rolname,
                (NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
                 AND rolcanlogin = (rolname::pg_catalog.text = ANY($2::pg_catalog.text[]))
                 AND rolconnlimit = (CASE rolname::pg_catalog.text WHEN $3::pg_catalog.text THEN $5::pg_catalog.int4 WHEN $4::pg_catalog.text THEN $6::pg_catalog.int4 ELSE -1 END)
                 AND (rolvaliduntil IS NULL OR rolvaliduntil = 'infinity'::pg_catalog.timestamptz)) AS ok
           FROM pg_catalog.pg_roles WHERE rolname::pg_catalog.text = ANY($1::pg_catalog.text[])`,
        [allRoles, loginRoles, names.appRole, names.runtimeRole, APP_CONNECTION_LIMIT, RT_CONNECTION_LIMIT],
      );
      if (rows.length !== allRoles.length || rows.some((role) => !role.ok)) {
        throw new Error("role attributes are not as required");
      }
    });

    const adminName = await this.#stage("database_failed", async () => {
      const { rows } = await admin.query<{ name: string }>("SELECT current_user::pg_catalog.text AS name");
      return (rows[0] as { name: string }).name;
    });

    // The database is created closed (ALLOW_CONNECTIONS false): a database the default ACL would let
    // anyone connect to is never reachable. It is opened only after its ACLs are committed below, so a
    // crash anywhere in between leaves it closed, and the next run (the row is still not ready) closes
    // it again before it touches the ACLs.
    const asOwnerTransaction = async (...statements: string[]) => {
      await admin.query("BEGIN");
      try {
        await admin.query(`SET LOCAL ROLE ${own}`);
        for (const statement of statements) await admin.query(statement);
        await admin.query("COMMIT");
      } catch (error) {
        await rollback(session);
        throw error;
      }
    };
    await this.#stage("database_failed", async () => {
      const lookup = () =>
        admin.query<{ owner: string; open: boolean }>(
          `SELECT pg_catalog.pg_get_userbyid(datdba)::pg_catalog.text AS owner, datallowconn AS open
             FROM pg_catalog.pg_database WHERE datname::pg_catalog.text = $1::pg_catalog.text`,
          [names.database],
        );
      if ((await lookup()).rows.length === 0) {
        try {
          // template0 + explicit encoding: never inherit whatever someone left in template1.
          await admin.query(`CREATE DATABASE ${db} OWNER ${own} TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false`);
        } catch (error) {
          if (errorCode(error) !== "42P04") throw error; // duplicate_database: already created
        }
      }
      const found = (await lookup()).rows[0];
      if (found?.owner !== names.ownerRole) throw new Error("database has an unexpected owner");
      if (initial && found.open) await asOwnerTransaction(`ALTER DATABASE ${db} WITH ALLOW_CONNECTIONS false`);
    });

    await this.#stage("database_grants_failed", async () => {
      // Only the owner may change these, so act as the owner for this transaction. CONNECT only:
      // no TEMP and no CREATE for anyone, which is why _app cannot create schemas, extensions or
      // temporary tables.
      const adminRole = escapeIdentifier(adminName);
      await admin.query("BEGIN");
      try {
        await admin.query(`SET LOCAL ROLE ${own}`);
        await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
        await admin.query(`REVOKE ALL ON DATABASE ${db} FROM ${app}, ${rt}, ${adminRole}`);
        await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${app}, ${rt}`);
        // The admin keeps its own way back in (to repair or migrate), after the PUBLIC revoke.
        await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${adminRole}`);
        // Nobody else may hold any privilege on it, and the owner's own entry is the only one that may be more than CONNECT.
        const { rows } = await admin.query(
          `SELECT 1
             FROM pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
            WHERE d.datname::pg_catalog.text = $1::pg_catalog.text
              AND a.grantee <> d.datdba
              AND (pg_catalog.pg_get_userbyid(a.grantee)::pg_catalog.text <> ALL ($2::pg_catalog.text[]) OR a.privilege_type <> 'CONNECT')`,
          [names.database, [names.appRole, names.runtimeRole, adminName]],
        );
        if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
        await admin.query("COMMIT");
      } catch (error) {
        await rollback(session);
        throw error;
      }
      // The ACLs are committed: only now may the database accept connections (idempotent).
      await asOwnerTransaction(`ALTER DATABASE ${db} WITH ALLOW_CONNECTIONS true`);
    });

    // Everything inside the project database runs on one admin login that does SET LOCAL ROLE, so
    // a bare `_own` or `_app` password never exists and the connection budget stays at two.
    await this.#withProjectDatabase(names, async (client) => {
      await this.#stage("schema_failed", async () => {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        try {
          await this.#lockProject(client, projectId, "schema_failed");
          await client.query(`SET LOCAL ROLE ${own}`);
          // Before anything is changed: `public` must still belong to its original owner (checked again after, with the rest).
          const { rows: publicOwner } = await client.query(
            `SELECT 1 FROM pg_catalog.pg_namespace n
              WHERE n.nspname::pg_catalog.text = '${PUBLIC_SCHEMA}'
                AND pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text <> 'pg_database_owner'`,
          );
          if (publicOwner.length > 0) throw new StageError("preexisting_state_unsafe");
          for (const statement of platformSetupSql(names)) await client.query(statement);
          // The policies on the ledger are created or altered by name; nothing is dropped.
          const { rows: policies } = await client.query<{ polname: string }>(
            `SELECT polname::pg_catalog.text AS polname FROM pg_catalog.pg_policy WHERE polrelid = $1::pg_catalog.regclass`,
            [`${PLATFORM_SCHEMA}.migrations`],
          );
          const existing = new Set(policies.map((policy) => policy.polname));
          for (const statement of ledgerPolicySql(names, existing)) await client.query(statement);
          await assertNoStrangers(client, names);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      });

      await this.#stage("grants_failed", async () => {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        try {
          await this.#lockProject(client, projectId, "grants_failed");
          await client.query(`SET LOCAL ROLE ${app}`);
          for (const statement of defaultPrivilegesSql(names)) await client.query(statement);
          await assertNoStrangerDefaults(client, names);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      });
    });

    await this.#stage("grants_failed", async () => {
      await admin.query(`ALTER ROLE ${app} IN DATABASE ${db} SET search_path = ${PUBLIC_SCHEMA}`);
      await admin.query(`ALTER ROLE ${rt} IN DATABASE ${db} SET search_path = ${PUBLIC_SCHEMA}`);
    });
  }

  /**
   * First statement after `BEGIN ISOLATION LEVEL READ COMMITTED` of each in-database transaction: the
   * project's transaction-scoped advisory lock (see `project-lock.ts`), so this run cannot interleave
   * with a migration (or another process's in-database stage) on the same project database. The
   * transaction is the helper's required kind (fresh connection, top level, READ COMMITTED), and its
   * `COMMIT` or `ROLLBACK` is what releases the lock.
   *
   * **One immediate try, no wait.** Runs are already serialised by this provisioner's queue, and each
   * waits up to `lockWaitMs` for the maintenance-database lock; a project-lock wait on top would add
   * up to that bound again per stage while the queue (and the maintenance lock) is held, and every
   * other project would wait behind it. So a held project lock is `lock_timeout` at once: never
   * recorded on the row (it says nothing about the project), the stage's transaction rolls back, and
   * a later run converges the rest. Anything else fails the stage with its own reason.
   */
  async #lockProject(client: Client, projectId: string, reason: DataProvisionFailureReason): Promise<void> {
    const lock = await acquireProjectTransactionLock(client, projectId, { waitMs: 0 });
    if (lock.ok) return;
    if (lock.code === "project_lock_busy") throw new StageError("lock_timeout", undefined, false);
    throw new StageError(reason, lock.errorCode);
  }

  async #withProjectDatabase<T>(names: DataNames, work: (client: Client) => Promise<T>): Promise<T> {
    let client: Client;
    try {
      client = await openTrustedClient(this.#databaseUrl, {
        database: names.database,
        config: {
          connectionTimeoutMillis: 10_000,
          statement_timeout: OPERATION_TIMEOUT_MS,
          application_name: "manyforge-data-provisioner",
        },
      });
    } catch (error) {
      throw new StageError("schema_failed", errorCode(error));
    }
    try {
      return await work(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  /**
   * Bounded recovery for a `ready` project whose stored managed credentials went stale (for example
   * `_rt` or `_app` had its password changed or its settings altered outside ManyForge). It
   * re-drives the project: the stored passwords are re-applied to the two managed login roles (their
   * provenance is verified first), their foreign settings and expiry are repaired, and every other
   * convergence step runs again; then both logins are verified with the stored passwords. It never
   * generates new passwords, adopts an unknown role or touches data. Bounded three ways: at most
   * one run per project per `recoveryCooldownMs` (a repeat answers `recovery_throttled` without
   * touching PostgreSQL), runs are serialised with every other run, and the lock wait is bounded
   * as usual. A recovery that fails leaves the row `ready`, as every failed upgrade does. If the
   * stored secrets cannot be opened (the master key was lost) it answers `secrets_unreadable`:
   * nothing here can recover that. A row that is not `ready` is simply provisioned instead.
   */
  async recoverCredentials(projectId: string): Promise<DataProvisionResult> {
    let names: DataNames;
    try {
      names = deriveDataNames(projectId);
    } catch (error) {
      if (error instanceof InvalidProjectIdError) return { ok: false, error: { code: "invalid_project_id" } };
      throw error;
    }
    if (!this.#authReady(projectId)) return { ok: false, error: { code: "auth_not_ready" } };
    const row = this.#store.get(projectId);
    if (row === undefined) return { ok: false, error: { code: "project_not_found" } };
    if (!row.enabled) return { ok: false, error: { code: "data_disabled" } };
    if (row.state !== "ready") return this.ensureProvisioned(projectId);

    const now = this.#now();
    const last = this.#recoveredAt.get(projectId);
    if (last !== undefined && now - last < this.#recoveryCooldownMs) {
      return { ok: false, error: { code: "recovery_throttled" } };
    }
    this.#recoveredAt.delete(projectId);
    this.#recoveredAt.set(projectId, now);
    while (this.#recoveredAt.size > MAX_RECOVERY_ENTRIES) {
      const oldest = this.#recoveredAt.keys().next().value;
      if (oldest === undefined) break;
      this.#recoveredAt.delete(oldest);
    }

    const driven = await this.#shared(projectId, () =>
      this.#serial(async (): Promise<DataProvisionResult> => {
        const current = this.#store.get(projectId);
        if (!current) return { ok: false, error: { code: "project_not_found" } };
        if (!current.enabled) return { ok: false, error: { code: "data_disabled" } };
        if (!this.#authReady(projectId)) return { ok: false, error: { code: "auth_not_ready" } };
        const unsafe = await this.#preflight();
        if (unsafe !== undefined) return { ok: false, error: unsafe };
        return this.#drive(current, names, true);
      }),
    );
    if (!driven.ok) return driven;
    // Both managed logins must now work with the stored passwords.
    for (const role of ["app", "runtime"] as const) {
      const url = this.#connectionString(projectId, role);
      if (url === undefined || !(await loginWorks(url))) return this.#fail(projectId, "roles_failed");
    }
    return driven;
  }

  /** The row, but only while data is enabled for the project and provisioned (`ready`). */
  #usableRow(projectId: string): ProjectDataRow | undefined {
    const row = this.#store.get(projectId);
    return row !== undefined && row.enabled && row.state === "ready" ? row : undefined;
  }

  #connectionString(projectId: string, role: "runtime" | "app"): string | undefined {
    const row = this.#usableRow(projectId);
    if (!row) return undefined;
    const password =
      role === "runtime"
        ? this.#crypto.open(row.rtPasswordEnc, { projectId, column: RT_PASSWORD_COLUMN, keyVersion: row.keyVersion })
        : this.#crypto.open(row.appPasswordEnc, { projectId, column: APP_PASSWORD_COLUMN, keyVersion: row.keyVersion });
    const url = new URL(withDatabase(this.#databaseUrl, row.dbName));
    url.username = role === "runtime" ? row.runtimeRole : row.appRole;
    url.password = password;
    return url.toString();
  }

  /**
   * Connection string of the authenticator `_rt` for an enabled, `ready` project (same server as the
   * admin URL), or undefined otherwise. Contains a password: pass it to a pool, never log it.
   */
  getRuntimeConnectionString(projectId: string): string | undefined {
    return this.#connectionString(projectId, "runtime");
  }

  /**
   * Connection string of the migration role `_app` for an enabled, `ready` project, or undefined
   * otherwise. A migration must connect with this (never an admin session plus SET ROLE, because
   * RESET ROLE would return to the admin). Contains a password: never log it.
   */
  getAppConnectionString(projectId: string): string | undefined {
    return this.#connectionString(projectId, "app");
  }
}

async function rollback(session: AdminSession): Promise<void> {
  try {
    await session.client.query("ROLLBACK");
  } catch {
    // The transaction state is unknown: this connection must not go back to the pool.
    session.broken = true;
  }
}

/**
 * After the platform SQL has run (still inside its transaction), nothing may hold a privilege on
 * what it touched except the roles we put there: not PUBLIC, not a stranger. Objects ManyForge's
 * names live in must also be owned by `_own`, and `public` must still belong to its original
 * owner, `pg_database_owner`. A violation fails the stage and the transaction rolls back. Catalog
 * lookups are schema-qualified and every comparison is on explicitly typed text.
 */
async function assertNoStrangers(client: Pick<Client, "query">, names: DataNames): Promise<void> {
  const shared = [names.appRole, names.anonRole, names.userRole];
  const checks: readonly (readonly [string, readonly unknown[]])[] = [
    [
      // Schemas: `auth` and `manyforge` are ours (owner `_own`); `public` keeps its original owner.
      `SELECT n.nspname::pg_catalog.text
         FROM pg_catalog.pg_namespace n
        WHERE n.nspname::pg_catalog.text IN ('${PUBLIC_SCHEMA}', '${AUTH_HELPER_SCHEMA}', '${PLATFORM_SCHEMA}')
          AND ((n.nspname::pg_catalog.text <> '${PUBLIC_SCHEMA}' AND pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text <> $1::pg_catalog.text)
               OR (n.nspname::pg_catalog.text = '${PUBLIC_SCHEMA}' AND pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text <> 'pg_database_owner')
               OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(n.nspacl) a
                           WHERE a.grantee <> n.nspowner
                             AND pg_catalog.pg_get_userbyid(a.grantee)::pg_catalog.text <> ALL (CASE n.nspname::pg_catalog.text WHEN '${PLATFORM_SCHEMA}' THEN $3::pg_catalog.text[] ELSE $2::pg_catalog.text[] END)))`,
      [names.ownerRole, shared, [names.appRole]],
    ],
    [
      `SELECT p.oid::pg_catalog.regprocedure::pg_catalog.text
         FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE ((n.nspname::pg_catalog.text = '${AUTH_HELPER_SCHEMA}' AND p.proname::pg_catalog.text IN ('uid', 'role'))
               OR (n.nspname::pg_catalog.text = '${PLATFORM_SCHEMA}' AND p.proname::pg_catalog.text = 'apply'))
          AND (pg_catalog.pg_get_userbyid(p.proowner)::pg_catalog.text <> $1::pg_catalog.text
               OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a
                           WHERE a.grantee <> p.proowner
                             AND pg_catalog.pg_get_userbyid(a.grantee)::pg_catalog.text <> ALL (CASE n.nspname::pg_catalog.text WHEN '${AUTH_HELPER_SCHEMA}' THEN $2::pg_catalog.text[] ELSE $3::pg_catalog.text[] END)))`,
      [names.ownerRole, shared, [names.appRole]],
    ],
    [
      `SELECT c.relname::pg_catalog.text
         FROM pg_catalog.pg_class c
        WHERE c.oid = $2::pg_catalog.regclass
          AND (pg_catalog.pg_get_userbyid(c.relowner)::pg_catalog.text <> $1::pg_catalog.text
               OR NOT c.relrowsecurity OR NOT c.relforcerowsecurity
               OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) a
                           WHERE a.grantee <> c.relowner AND pg_catalog.pg_get_userbyid(a.grantee)::pg_catalog.text <> $3::pg_catalog.text))`,
      [names.ownerRole, `${PLATFORM_SCHEMA}.migrations`, names.appRole],
    ],
    [
      `SELECT polname::pg_catalog.text FROM pg_catalog.pg_policy
        WHERE polrelid = $1::pg_catalog.regclass AND polname::pg_catalog.text <> ALL ($2::pg_catalog.text[])`,
      [`${PLATFORM_SCHEMA}.migrations`, [LEDGER_POLICY_SELECT, LEDGER_POLICY_INSERT]],
    ],
  ];
  for (const [sql, params] of checks) {
    const { rows } = await client.query(sql, [...params]);
    if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
  }
}

/** Default privileges of `_own` and `_app` (any schema) may name only the request roles, and never TRUNCATE, REFERENCES or TRIGGER. */
async function assertNoStrangerDefaults(client: Pick<Client, "query">, names: DataNames): Promise<void> {
  const { rows } = await client.query(
    `SELECT 1
       FROM pg_catalog.pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a
      WHERE pg_catalog.pg_get_userbyid(d.defaclrole)::pg_catalog.text = ANY ($1::pg_catalog.text[])
        AND a.grantee <> d.defaclrole
        AND (pg_catalog.pg_get_userbyid(a.grantee)::pg_catalog.text <> ALL ($2::pg_catalog.text[])
             OR NOT ((d.defaclobjtype = 'r' AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE'))
                  OR (d.defaclobjtype = 'S' AND a.privilege_type IN ('USAGE', 'SELECT'))))`,
    [[names.ownerRole, names.appRole], [names.anonRole, names.userRole]],
  );
  if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
}
