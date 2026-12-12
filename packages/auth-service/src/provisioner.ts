import { randomBytes } from "node:crypto";
import { getMigrations } from "better-auth/db/migration";
import { PostgresDialect } from "kysely";
import { Client, Pool, escapeIdentifier, type ClientConfig, type PoolClient } from "pg";
import type { ProjectAuthRow, ProjectAuthStore } from "@manyforge/storage";
import { AUTH_SCHEMA, schemaOptions } from "./auth-options";
import { ROLE_PASSWORD_COLUMN, SECRET_COLUMN } from "./columns";
import type { AuthConfig } from "./config";
import type { AuthCrypto } from "./crypto";
import { InvalidProjectIdError, deriveProjectNames, quoteIdentifier, type ProjectNames } from "./names";
import { SCRAM_VERIFIER_SHAPE, scramSha256Verifier } from "./scram";

export { ROLE_PASSWORD_COLUMN, SECRET_COLUMN } from "./columns";

/**
 * Bump when the provisioned layout changes (grants, schema, Better Auth upgrade that alters its
 * tables). `reconcile()` re-drives every project provisioned with an older version.
 */
export const AUTH_SCHEMA_VERSION = 1;
const MIN_POSTGRES_VERSION_NUM = 160000;
const CONNECTION_LIMIT = 3;
const OPERATION_TIMEOUT_MS = 120_000;
/** How long one run waits for another run on the same project (separate from statement_timeout). */
const DEFAULT_LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 100;

/** Fixed, value-free failure codes. They are stored and returned; error messages never are. */
export type ProvisionFailureReason =
  | "postgres_unreachable"
  /** Another run held the project's lock for longer than the wait bound. Not recorded on the row. */
  | "lock_timeout"
  | "secrets_unreadable"
  | "roles_failed"
  | "database_failed"
  | "database_grants_failed"
  | "schema_failed"
  | "migration_failed"
  | "grants_failed"
  /** A role, database or schema that already existed carries state ManyForge did not put there. */
  | "preexisting_state_unsafe"
  | "finalize_failed";

export type ProvisionError =
  | { readonly code: "invalid_project_id" }
  | { readonly code: "project_not_found" }
  | { readonly code: "auth_disabled" }
  /**
   * The admin role is a superuser, has BYPASSRLS, lacks CREATEDB/CREATEROLE, is a member of a
   * superuser/BYPASSRLS role or of a host-file/program role, or is connected through SET ROLE.
   * Nothing was changed.
   */
  | { readonly code: "admin_role_unsafe" }
  /** PostgreSQL older than 16 (role membership options are required). Nothing was changed. */
  | { readonly code: "postgres_unsupported" }
  | { readonly code: "provisioning_failed"; readonly reason: ProvisionFailureReason };

export type ProvisionResult =
  | { readonly ok: true; readonly projectId: string; readonly schemaVersion: number; readonly alreadyReady: boolean }
  | { readonly ok: false; readonly error: ProvisionError };

export type ReconcileReport = {
  readonly attempted: number;
  readonly ready: readonly string[];
  readonly failed: readonly { readonly projectId: string; readonly error: ProvisionError }[];
};

/** Stage failure: carries only a fixed code and, for diagnostics, PostgreSQL's SQLSTATE. */
class StageError extends Error {
  constructor(
    readonly reason: ProvisionFailureReason,
    readonly sqlState?: string,
    /** False when the failure says nothing about the project's own state (e.g. a lock wait timed out). */
    readonly record = true,
  ) {
    super(reason);
  }
}

export type ProvisionFailureReport = {
  readonly projectId: string;
  readonly reason: ProvisionFailureReason;
  /** PostgreSQL SQLSTATE or Node error code, when there is one. Never a message. */
  readonly code?: string;
};

export type AuthProvisionerOptions = {
  readonly config: Pick<AuthConfig, "databaseUrl">;
  readonly store: ProjectAuthStore;
  readonly crypto: AuthCrypto;
  /** Called after a run fails; receives codes only, so it is safe to log. */
  readonly onFailure?: (report: ProvisionFailureReport) => void;
  /** Layout version to provision to. Defaults to {@link AUTH_SCHEMA_VERSION}; a build declares a newer one to roll out a layout change. */
  readonly schemaVersion?: number;
  /** Bound on waiting for another run on the same project. Defaults to 60 s. */
  readonly lockWaitMs?: number;
};

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Same URL, different database. */
function withDatabase(databaseUrl: string, database: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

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

/**
 * Creates and converges each project's PostgreSQL side of ManyForge Auth: an owner role, a
 * least-privilege runtime role, a private database, and Better Auth's tables in schema `auth`.
 * Every step is idempotent, so a crashed or failed run is repaired by running again (or by
 * `reconcile()`). Nothing here ever drops a database, schema or role. Roles, databases and
 * schemas that already exist under a project's name are accepted only if they carry nothing
 * ManyForge did not put there.
 */
export class AuthProvisioner {
  readonly #databaseUrl: string;
  readonly #store: ProjectAuthStore;
  readonly #crypto: AuthCrypto;
  readonly #onFailure: ((report: ProvisionFailureReport) => void) | undefined;
  readonly #schemaVersion: number;
  readonly #lockWaitMs: number;
  readonly #pool: Pool;
  readonly #inflight = new Map<string, Promise<ProvisionResult>>();

  constructor(options: AuthProvisionerOptions) {
    this.#databaseUrl = options.config.databaseUrl;
    this.#store = options.store;
    this.#crypto = options.crypto;
    this.#onFailure = options.onFailure;
    this.#schemaVersion = options.schemaVersion ?? AUTH_SCHEMA_VERSION;
    this.#lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    this.#pool = new Pool({
      connectionString: this.#databaseUrl,
      max: 4,
      connectionTimeoutMillis: 10_000,
      statement_timeout: OPERATION_TIMEOUT_MS,
      application_name: "manyforge-auth-provisioner",
    });
    // An idle connection dropped by the server must not crash the process.
    this.#pool.on("error", () => {});
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  /**
   * Verifies the admin role is safe to run with: on PostgreSQL 16 or newer, holding CREATEDB and
   * CREATEROLE, not a superuser, no BYPASSRLS, not a member (directly or indirectly) of any
   * superuser or BYPASSRLS role or of pg_execute_server_program / pg_read_server_files /
   * pg_write_server_files, and connected as itself (session_user = current_user).
   */
  async preflight(): Promise<ProvisionError | undefined> {
    let client: PoolClient;
    try {
      client = await this.#pool.connect();
    } catch {
      return { code: "provisioning_failed", reason: "postgres_unreachable" };
    }
    try {
      return await this.#preflight(client);
    } catch {
      return { code: "provisioning_failed", reason: "postgres_unreachable" };
    } finally {
      client.release();
    }
  }

  async #preflight(client: Pick<Client, "query">): Promise<ProvisionError | undefined> {
    const { rows } = await client.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      version_num: number;
      same_user: boolean;
      in_unsafe_role: boolean;
      in_host_role: boolean;
    }>(
      `SELECT r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole,
              current_setting('server_version_num')::int AS version_num,
              (session_user = current_user) AS same_user,
              EXISTS (SELECT 1 FROM pg_roles o
                       WHERE o.oid <> r.oid AND (o.rolsuper OR o.rolbypassrls)
                         AND pg_has_role(r.oid, o.oid, 'MEMBER')) AS in_unsafe_role,
              (pg_has_role(r.oid, 'pg_execute_server_program', 'MEMBER')
               OR pg_has_role(r.oid, 'pg_read_server_files', 'MEMBER')
               OR pg_has_role(r.oid, 'pg_write_server_files', 'MEMBER')) AS in_host_role
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    const role = rows[0];
    if (
      !role ||
      role.rolsuper ||
      role.rolbypassrls ||
      !role.rolcreatedb ||
      !role.rolcreaterole ||
      !role.same_user ||
      role.in_unsafe_role ||
      role.in_host_role
    ) {
      return { code: "admin_role_unsafe" };
    }
    if (role.version_num < MIN_POSTGRES_VERSION_NUM) return { code: "postgres_unsupported" };
    return undefined;
  }

  /**
   * Makes sure the project has its auth database, converging any partial state. Idempotent and safe
   * to call concurrently, in this process (calls share one run) and across processes (advisory
   * lock). Returns without touching PostgreSQL when the project is already `ready` at the current
   * schema version.
   */
  ensureProvisioned(projectId: string): Promise<ProvisionResult> {
    return this.#shared(projectId, () => this.#ensure(projectId));
  }

  #shared(projectId: string, work: () => Promise<ProvisionResult>): Promise<ProvisionResult> {
    const running = this.#inflight.get(projectId);
    if (running) return running;
    const run = work().finally(() => this.#inflight.delete(projectId));
    this.#inflight.set(projectId, run);
    return run;
  }

  #isCurrent(row: ProjectAuthRow): boolean {
    return row.state === "ready" && row.schemaVersion >= this.#schemaVersion;
  }

  async #ensure(projectId: string): Promise<ProvisionResult> {
    let names: ProjectNames;
    try {
      names = deriveProjectNames(projectId);
    } catch (error) {
      if (error instanceof InvalidProjectIdError) return { ok: false, error: { code: "invalid_project_id" } };
      throw error;
    }

    const current = this.#store.get(projectId);
    if (current !== undefined && !current.enabled) return { ok: false, error: { code: "auth_disabled" } };
    if (current !== undefined && this.#isCurrent(current)) {
      return { ok: true, projectId, schemaVersion: current.schemaVersion, alreadyReady: true };
    }

    const unsafe = await this.preflight();
    if (unsafe !== undefined) return { ok: false, error: unsafe };

    const intent = this.#store.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      runtimeRole: names.runtimeRole,
      rolePasswordEnc: this.#crypto.seal(randomBytes(32).toString("base64url"), {
        projectId,
        column: ROLE_PASSWORD_COLUMN,
      }),
      secretEnc: this.#crypto.seal(randomBytes(32).toString("hex"), { projectId, column: SECRET_COLUMN }),
      keyVersion: this.#crypto.keyVersion,
    }));
    if (!intent.ok) return { ok: false, error: { code: "project_not_found" } };
    return this.#drive(intent.row, names);
  }

  /** Re-drives every enabled row that is provisioning, failed or provisioned by an older version. */
  async reconcile(): Promise<ReconcileReport> {
    const rows = this.#store.listNeedingReconcile(this.#schemaVersion);
    const ready: string[] = [];
    const failed: { projectId: string; error: ProvisionError }[] = [];
    for (const row of rows) {
      // Stale-but-ready rows skip the ready fast path; force a drive for them.
      const result = await this.#forced(row.projectId);
      if (result.ok) ready.push(row.projectId);
      else failed.push({ projectId: row.projectId, error: result.error });
    }
    return { attempted: rows.length, ready, failed };
  }

  #forced(projectId: string): Promise<ProvisionResult> {
    return this.#shared(projectId, async () => {
      const row = this.#store.get(projectId);
      if (!row) return { ok: false, error: { code: "project_not_found" } };
      if (!row.enabled) return { ok: false, error: { code: "auth_disabled" } };
      const unsafe = await this.preflight();
      if (unsafe !== undefined) return { ok: false, error: unsafe };
      return this.#drive(row, deriveProjectNames(projectId));
    });
  }

  async #drive(row: ProjectAuthRow, names: ProjectNames): Promise<ProvisionResult> {
    const projectId = row.projectId;
    if (row.dbName !== names.database || row.ownerRole !== names.ownerRole || row.runtimeRole !== names.runtimeRole) {
      // The CHECK constraints make this unreachable; refuse rather than act on foreign names.
      return this.#fail(projectId, "database_failed");
    }
    let password: string;
    try {
      password = this.#crypto.open(row.rolePasswordEnc, {
        projectId,
        column: ROLE_PASSWORD_COLUMN,
        keyVersion: row.keyVersion,
      });
    } catch {
      return this.#fail(projectId, "secrets_unreadable");
    }

    let session: AdminSession | undefined;
    const lockKey = `manyforge-auth:${projectId}`;
    let locked = false;
    try {
      try {
        session = { client: await this.#pool.connect(), broken: false };
      } catch (error) {
        throw new StageError("postgres_unreachable", errorCode(error));
      }
      locked = await this.#acquireLock(session, lockKey);

      // Everything below runs on a fresh read: another process may have changed the row while this
      // one waited for the lock.
      const fresh = this.#store.get(projectId);
      if (!fresh) return { ok: false, error: { code: "project_not_found" } };
      if (!fresh.enabled) return { ok: false, error: { code: "auth_disabled" } };
      if (this.#isCurrent(fresh)) {
        return { ok: true, projectId, schemaVersion: fresh.schemaVersion, alreadyReady: true };
      }
      // Only a failed row moves back to provisioning. A ready row being upgraded stays ready (and
      // usable) for the whole run, and stays ready if the upgrade fails.
      if (fresh.state === "failed") this.#store.markProvisioning(projectId);

      await this.#converge(session, names, password);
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
            await session.client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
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
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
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

  #fail(projectId: string, reason: ProvisionFailureReason, code?: string, record = true): ProvisionResult {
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

  async #stage<T>(reason: ProvisionFailureReason, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw error instanceof StageError ? error : new StageError(reason, errorCode(error));
    }
  }

  async #converge(session: AdminSession, names: ProjectNames, password: string): Promise<void> {
    const admin = session.client;
    const db = quoteIdentifier(names.database);
    const own = quoteIdentifier(names.ownerRole);
    const rt = quoteIdentifier(names.runtimeRole);
    // Only usable in CREATE ROLE; see the comment on ALTER ROLE below.
    const attributes = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

    // Roles. The verifier is computed here; the plaintext never reaches PostgreSQL.
    await this.#stage("roles_failed", async () => {
      const verifier = scramSha256Verifier(password);
      if (!SCRAM_VERIFIER_SHAPE.test(verifier)) throw new Error("unexpected verifier shape");
      await createRoleIfMissing(admin, `CREATE ROLE ${own} NOLOGIN ${attributes}`);
      await createRoleIfMissing(
        admin,
        `CREATE ROLE ${rt} LOGIN ${attributes} CONNECTION LIMIT ${CONNECTION_LIMIT}`,
      );
      // A role that already existed must carry nothing but what we put there, before we touch it.
      const { rows: dirty } = await admin.query<{ rolname: string }>(
        `SELECT r.rolname
           FROM pg_roles r
          WHERE r.rolname IN ($1, $2)
            AND (r.rolvaliduntil IS NOT NULL
                 OR r.rolconfig IS NOT NULL
                 OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)
                 OR EXISTS (SELECT 1
                              FROM pg_db_role_setting s
                              LEFT JOIN pg_database d ON d.oid = s.setdatabase
                             WHERE s.setrole = r.oid
                               AND (d.datname IS DISTINCT FROM $3
                                    OR s.setconfig IS DISTINCT FROM ARRAY['search_path=${AUTH_SCHEMA}']::text[])))`,
        [names.ownerRole, names.runtimeRole, names.database],
      );
      if (dirty.length > 0) throw new StageError("preexisting_state_unsafe");
      // A CREATEROLE admin may not even name SUPERUSER, REPLICATION or BYPASSRLS in ALTER ROLE, so
      // converge only the attributes it may change and verify the rest below.
      await admin.query(`ALTER ROLE ${own} NOLOGIN NOCREATEDB NOCREATEROLE`);
      await admin.query(
        `ALTER ROLE ${rt} LOGIN NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${CONNECTION_LIMIT} PASSWORD '${verifier}'`,
      );
      // The admin may SET ROLE to the owner (needed to create the database for it and to run
      // migrations as it) without inheriting its privileges.
      await admin.query(`GRANT ${own} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      // Refuse a pre-existing role that is more privileged than a ManyForge-created one.
      const { rows } = await admin.query<{ rolname: string; ok: boolean }>(
        `SELECT rolname,
                (NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
                 AND rolcanlogin = (rolname = $2) AND rolconnlimit = (CASE WHEN rolname = $2 THEN $3::int ELSE -1 END)) AS ok
           FROM pg_roles WHERE rolname IN ($1, $2)`,
        [names.ownerRole, names.runtimeRole, CONNECTION_LIMIT],
      );
      if (rows.length !== 2 || rows.some((role) => !role.ok)) throw new Error("role attributes are not as required");
    });

    const adminName = await this.#stage("database_failed", async () => {
      const { rows } = await admin.query<{ name: string }>("SELECT current_user AS name");
      return (rows[0] as { name: string }).name;
    });

    await this.#stage("database_failed", async () => {
      try {
        // template0 + explicit encoding: never inherit whatever someone left in template1.
        await admin.query(`CREATE DATABASE ${db} OWNER ${own} TEMPLATE template0 ENCODING 'UTF8'`);
      } catch (error) {
        if (errorCode(error) !== "42P04") throw error; // duplicate_database: already created
      }
      const { rows } = await admin.query<{ owner: string }>(
        "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1",
        [names.database],
      );
      if (rows[0]?.owner !== names.ownerRole) throw new Error("database has an unexpected owner");
    });

    await this.#stage("database_grants_failed", async () => {
      // Only the owner may change these, so act as the owner for this transaction.
      await admin.query("BEGIN");
      try {
        await admin.query(`SET LOCAL ROLE ${own}`);
        await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
        await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${rt}`);
        // The admin keeps its own way back in (to repair or migrate), after the PUBLIC revoke.
        await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${escapeIdentifier(adminName)}`);
        await admin.query("COMMIT");
      } catch (error) {
        await rollback(session);
        throw error;
      }
      // Nobody but the owner, the runtime role and the admin may hold any privilege on it.
      const { rows } = await admin.query(
        `SELECT 1
           FROM pg_database d, aclexplode(d.datacl) a
          WHERE d.datname = $1
            AND a.grantee <> ALL (SELECT oid FROM pg_roles WHERE rolname = ANY($2::text[]))`,
        [names.database, [names.ownerRole, names.runtimeRole, adminName]],
      );
      if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
    });

    const asOwner = (): ClientConfig => ({
      connectionString: withDatabase(this.#databaseUrl, names.database),
      options: `-c role=${names.ownerRole}`,
      connectionTimeoutMillis: 10_000,
      statement_timeout: OPERATION_TIMEOUT_MS,
      application_name: "manyforge-auth-provisioner",
    });

    await this.#stage("schema_failed", async () => {
      const client = new Client(asOwner());
      client.on("error", () => {});
      await client.connect();
      try {
        await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
        await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(AUTH_SCHEMA)} AUTHORIZATION ${own}`);
        await client.query(`REVOKE ALL ON SCHEMA ${quoteIdentifier(AUTH_SCHEMA)} FROM PUBLIC`);
        const { rows } = await client.query(
          `SELECT 1
             FROM pg_namespace n, aclexplode(n.nspacl) a
            WHERE n.nspname = $1
              AND a.grantee <> ALL (SELECT oid FROM pg_roles WHERE rolname = ANY($2::text[]))`,
          [AUTH_SCHEMA, [names.ownerRole, names.runtimeRole, adminName]],
        );
        if (rows.length > 0) throw new StageError("preexisting_state_unsafe");
      } finally {
        await client.end().catch(() => {});
      }
    });

    await this.#stage("migration_failed", async () => {
      const pool = new Pool({ ...asOwner(), max: 1 });
      pool.on("error", () => {});
      try {
        const plan = await getMigrations(schemaOptions(new PostgresDialect({ pool })));
        if (plan.schemaProblems.length > 0) throw new Error("existing schema conflicts with Better Auth");
        await plan.runMigrations();
      } finally {
        await pool.end().catch(() => {});
      }
    });

    await this.#stage("grants_failed", async () => {
      const client = new Client(asOwner());
      client.on("error", () => {});
      await client.connect();
      const schema = quoteIdentifier(AUTH_SCHEMA);
      try {
        await client.query("BEGIN");
        await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${rt}`);
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${rt}`);
        await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${rt}`);
        await client.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${own} IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${rt}`,
        );
        await client.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${own} IN SCHEMA ${schema} GRANT USAGE ON SEQUENCES TO ${rt}`,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        await client.end().catch(() => {});
      }
      await admin.query(`ALTER ROLE ${rt} IN DATABASE ${db} SET search_path = ${schema}`);
    });
  }

  /** The row, but only while auth is enabled for the project and provisioned (`ready`). */
  #usableRow(projectId: string): ProjectAuthRow | undefined {
    const row = this.#store.get(projectId);
    return row !== undefined && row.enabled && row.state === "ready" ? row : undefined;
  }

  /**
   * Decrypted per-project Better Auth secret, or undefined unless the project is enabled and
   * `ready`. Only for the auth instance, never for responses.
   */
  getProjectSecret(projectId: string): string | undefined {
    const row = this.#usableRow(projectId);
    if (!row) return undefined;
    return this.#crypto.open(row.secretEnc, { projectId, column: SECRET_COLUMN, keyVersion: row.keyVersion });
  }

  /**
   * Connection string of the runtime role for an enabled, `ready` project (same server as the admin
   * URL), or undefined otherwise. Contains a password: pass it to a pool, never log it.
   */
  getRuntimeConnectionString(projectId: string): string | undefined {
    const row = this.#usableRow(projectId);
    if (!row) return undefined;
    const password = this.#crypto.open(row.rolePasswordEnc, {
      projectId,
      column: ROLE_PASSWORD_COLUMN,
      keyVersion: row.keyVersion,
    });
    const url = new URL(withDatabase(this.#databaseUrl, row.dbName));
    url.username = row.runtimeRole;
    url.password = password;
    return url.toString();
  }
}

async function createRoleIfMissing(client: Pick<Client, "query">, statement: string): Promise<void> {
  try {
    await client.query(statement);
  } catch (error) {
    if (errorCode(error) !== "42710") throw error; // duplicate_object: role already exists
  }
}
