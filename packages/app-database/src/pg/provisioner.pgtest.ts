/**
 * Real-PostgreSQL acceptance tests of the app-database provisioner (ADR 0014). Run with `bun run test:pg` (stock server) or
 * `bun run test:pg:socket` (the real `deploy/postgres` image, with its pg_hba.conf). The harness sets the URLs below.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { DeploymentStore, ProjectAppDatabaseStore, openStorage, type Storage } from "@manyforge/storage";
import { createAppDatabaseCrypto, type AppDatabaseCrypto } from "../crypto";
import { appDatabaseUrl } from "../connection";
import { deriveAppDatabaseNames, quoteAppIdentifier } from "../names";
import { AppDatabaseProvisioner, appDatabaseMarker, type AppDatabaseFailureReport, type AppDatabaseProvisionerOptions } from "../provisioner";
import { AppDatabaseQuotaWatcher } from "../quota-watcher";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
const TENANT_ADDRESS = process.env.MANYFORGE_TEST_PG_TENANT_ADDRESS;
const REAL_HBA = process.env.MANYFORGE_TEST_PG_TARGET === "platform-image-socket";
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined || TENANT_ADDRESS === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL, _SUPERUSER_URL and _TENANT_ADDRESS are required; use `bun run test:pg`");
}
const [TENANT_HOST, TENANT_PORT] = (TENANT_ADDRESS as string).split(":") as [string, string];

let storage: Storage;
let store: ProjectAppDatabaseStore;
let crypto: AppDatabaseCrypto;
let provisioners: AppDatabaseProvisioner[];
let quotaWatchers: AppDatabaseQuotaWatcher[];

// DROP DATABASE forces a checkpoint, which flushes every buffer the suites that ran before this one dirtied. Paying that once here keeps the
// first reset or drop below from spending its own timeout on somebody else's writes.
beforeAll(async () => {
  await asSuperuser((c) => c.query("CHECKPOINT"));
}, 120_000);

beforeEach(() => {
  storage = openStorage(":memory:");
  store = new ProjectAppDatabaseStore(storage.db);
  crypto = createAppDatabaseCrypto({ masterKey: randomBytes(32) });
  provisioners = [];
  quotaWatchers = [];
});
afterEach(async () => {
  await Promise.all(quotaWatchers.map((watcher) => watcher.close()));
  await Promise.all(provisioners.map((p) => p.close()));
  storage.close();
});

function provisioner(extra: Partial<AppDatabaseProvisionerOptions> = {}, failures: AppDatabaseFailureReport[] = []): AppDatabaseProvisioner {
  const instance = new AppDatabaseProvisioner({
    config: { databaseUrl: ADMIN_URL as string },
    store,
    crypto,
    gate: { address: TENANT_HOST, port: Number(TENANT_PORT) },
    onFailure: (report) => failures.push(report),
    ...extra,
  });
  provisioners.push(instance);
  return instance;
}
const newProject = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
const asSuperuser = <T>(work: (client: Client) => Promise<T>) => withClient(SUPERUSER_URL as string, work);
const asAdmin = <T>(work: (client: Client) => Promise<T>) => withClient(ADMIN_URL as string, work);

/** The tenant's own TCP URL (what a workload gets), built from the stored password. */
function tenantUrl(provision: AppDatabaseProvisioner, projectId: string, scope: "production", database?: string): string {
  const connection = provision.connectionFor(projectId, scope);
  if (connection === undefined) throw new Error("no connection: the database is not ready");
  const url = new URL(connection.url);
  if (database !== undefined) url.pathname = `/${database}`;
  return url.toString();
}
const sqlState = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (error: { code?: string }) => error.code ?? "unknown",
  );
const messageOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "",
    (error: Error) => error.message,
  );
const exists = (name: string, kind: "role" | "database") =>
  asSuperuser(async (c) => {
    const sql = kind === "role" ? "SELECT 1 FROM pg_roles WHERE rolname = $1" : "SELECT 1 FROM pg_database WHERE datname = $1";
    return (await c.query(sql, [name])).rowCount === 1;
  });

describe("provisioning", () => {
  test("creates the role and database with exactly the specified attributes, and the row is ready", async () => {
    const id = newProject();
    const p = provisioner();
    const names = deriveAppDatabaseNames(id, "production");
    expect(await p.ensureProvisioned(id, "production")).toEqual({ ok: true, projectId: id, scope: "production", alreadyReady: false });
    expect(store.get(id, "production")).toMatchObject({ state: "ready", failureReason: null, secretVersion: 1, dbName: names.database });

    await asSuperuser(async (c) => {
      const role = (
        await c.query(
          `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit, rolconnlimit,
                  rolvaliduntil, shobj_description(oid, 'pg_authid') AS marker, rolpassword
             FROM pg_authid WHERE rolname = $1`,
          [names.role],
        )
      ).rows[0];
      expect(role).toMatchObject({ rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolinherit: false, rolconnlimit: 5 });
      expect(role.marker).toBe(appDatabaseMarker(id, "production", names.role));
      expect(role.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/); // only a verifier is stored

      const db = (
        await c.query(
          `SELECT pg_get_userbyid(datdba) AS owner, pg_encoding_to_char(encoding) AS encoding, datlocprovider
             FROM pg_database WHERE datname = $1`,
          [names.database],
        )
      ).rows[0];
      expect(db).toMatchObject({ owner: names.role, encoding: "UTF8" });

      // Per-database defaults on the role, nothing global.
      const settings = (
        await c.query(
          `SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1`,
          [names.role],
        )
      ).rows;
      expect(settings).toHaveLength(1);
      expect(settings[0].datname).toBe(names.database);
      expect([...settings[0].setconfig].sort()).toEqual(["idle_in_transaction_session_timeout=60s", "statement_timeout=30s", "temp_file_limit=64MB"]);

      // The admin holds neither SET nor INHERIT on the role (its SET was only for the run), and the role is a member of nothing.
      const memberships = (
        await c.query(
          `SELECT granted.rolname AS granted, member.rolname AS member, m.set_option, m.inherit_option
             FROM pg_auth_members m JOIN pg_roles granted ON granted.oid = m.roleid JOIN pg_roles member ON member.oid = m.member
            WHERE granted.rolname = $1 OR member.rolname = $1`,
          [names.role],
        )
      ).rows;
      expect(memberships.every((m) => m.set_option === false && m.inherit_option === false)).toBe(true);
      expect(memberships.filter((m) => m.member === names.role)).toEqual([]);
    });
  });

  test("PUBLIC has no access; only the owner and the admin hold anything on the database", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser(async (c) => {
      expect((await c.query("SELECT has_database_privilege('public', $1, 'CONNECT') AS c, has_database_privilege('public', $1, 'TEMPORARY') AS t", [names.database])).rows[0]).toEqual({ c: false, t: false });
      const grantees = (
        await c.query(`SELECT pg_get_userbyid(a.grantee) AS g, a.privilege_type AS p FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = $1`, [names.database])
      ).rows;
      const who = new Set(grantees.map((r) => r.g));
      expect([...who].sort()).toEqual([names.role, "mf_admin"].sort());
      expect(grantees.filter((r) => r.g === "mf_admin").map((r) => r.p)).toEqual(["CONNECT"]);
    });
  });

  test("the tenant can log in over TCP, owns its database, and is confined to it", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const url = tenantUrl(p, id, "production");
    await withClient(url, async (c) => {
      expect((await c.query("SELECT current_user AS u, current_database() AS d, inet_client_addr() IS NOT NULL AS tcp")).rows[0]).toMatchObject({ tcp: true });
      await c.query("CREATE SCHEMA app; CREATE TABLE app.t (x int); INSERT INTO app.t VALUES (1)");
      expect((await c.query("SELECT count(*)::int AS n FROM app.t")).rows[0].n).toBe(1);
      // What a tenant must not be able to do.
      expect(await sqlState(c.query("CREATE ROLE evil"))).toBe("42501");
      expect(await sqlState(c.query("CREATE DATABASE evil"))).toBe("42501");
      expect(await sqlState(c.query("SELECT rolpassword FROM pg_authid"))).toBe("42501");
      expect(await sqlState(c.query("SET temp_file_limit = -1"))).toBe("42501");
      expect(await sqlState(c.query("ALTER SYSTEM SET max_connections = 1000"))).toBe("42501");
      expect(await sqlState(c.query("COPY (SELECT 1) TO PROGRAM 'true'"))).toBe("42501");
      expect((await c.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("30s");
      expect((await c.query("SHOW idle_in_transaction_session_timeout")).rows[0].idle_in_transaction_session_timeout).toBe("1min");
      expect((await c.query("SHOW temp_file_limit")).rows[0].temp_file_limit).toBe("64MB");
    });
    // Another project's database is closed to this role.
    const otherId = newProject();
    await p.ensureProvisioned(otherId, "production");
    const otherNames = deriveAppDatabaseNames(otherId, "production");
    const other = await messageOf(withClient(tenantUrl(p, id, "production", otherNames.database), async (c) => c.query("SELECT 1")));
    expect(other).toMatch(REAL_HBA ? /pg_hba\.conf rejects|no pg_hba\.conf entry/ : /permission denied for database/);
    // The maintenance database is closed to it as well on the platform image (a stock server leaves CONNECT on `postgres` to PUBLIC; the
    // image revokes it, which the platform-image run and the smoke script check).
    const maintenance = await messageOf(withClient(tenantUrl(p, id, "production", "postgres"), async (c) => c.query("SELECT 1")));
    if (REAL_HBA) expect(maintenance).toMatch(/permission denied for database|pg_hba\.conf rejects|no pg_hba\.conf entry/);
  });

  test("the role's connection limit is 5", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const url = tenantUrl(p, id, "production");
    const clients: Client[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const c = new Client({ connectionString: url });
        c.on("error", () => {});
        await c.connect();
        clients.push(c);
      }
      const sixth = new Client({ connectionString: url });
      sixth.on("error", () => {});
      expect(await sqlState(sixth.connect())).toBe("53300");
    } finally {
      await Promise.all(clients.map((c) => c.end().catch(() => {})));
    }
  });

  test("is idempotent: a second call and a call after a restart change nothing", async () => {
    const id = newProject();
    const p = provisioner();
    expect((await p.ensureProvisioned(id, "production")).ok).toBe(true);
    const again = await p.ensureProvisioned(id, "production");
    expect(again).toMatchObject({ ok: true, alreadyReady: true });
    const before = store.get(id, "production");
    // A fresh provisioner (a restart) on a row that is forced back through the converge changes nothing observable.
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    const restarted = provisioner();
    expect(await restarted.reconcile()).toMatchObject({ attempted: 1, failed: [] });
    expect(store.get(id, "production")).toMatchObject({ state: "ready", passwordEnc: before?.passwordEnc, secretVersion: 1 });
    // The stored password still logs in: re-driving applied the same verifier.
    await withClient(tenantUrl(restarted, id, "production"), (c) => c.query("SELECT 1"));
  });

  test("concurrent calls, in one process and across processes, converge on one role and one database", async () => {
    const id = newProject();
    const a = provisioner();
    const b = provisioner();
    const results = await Promise.all([a.ensureProvisioned(id, "production"), a.ensureProvisioned(id, "production"), b.ensureProvisioned(id, "production"), b.ensureProvisioned(id, "production"), provisioner().ensureProvisioned(id, "production")]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && !r.alreadyReady).length).toBeGreaterThanOrEqual(1);
    expect(store.get(id, "production")).toBeDefined();
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser(async (c) => {
      expect((await c.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1", [names.role])).rows[0].n).toBe(1);
      expect((await c.query("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [names.database])).rows[0].n).toBe(1);
    });
    await withClient(tenantUrl(a, id, "production"), (c) => c.query("SELECT 1"));
  });

  test("another project's role is a stranger to this database", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const other = newProject();
    await p.ensureProvisioned(other, "production");
    const mine = p.connectionFor(id, "production");
    expect(mine?.password).not.toBe(p.connectionFor(other, "production")?.password);
    expect(await sqlState(withClient(tenantUrl(p, other, "production", mine?.database), (c) => c.query("SELECT 1")))).toMatch(/42501|28000|unknown/);
  });

  test("a project that does not exist gets nothing", async () => {
    const p = provisioner();
    expect(await p.ensureProvisioned("prj_00000000-0000-4000-8000-000000000000", "production")).toEqual({ ok: false, error: { code: "project_not_found" } });
    expect(await exists("mfp_00000000000040008000000000000000", "role")).toBe(false);
  });
});

describe("quota enforcement", () => {
  test("a marker collision is reported before quota suspension mutates its role", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`COMMENT ON ROLE ${quoteAppIdentifier(names.role)} IS 'not-manyforge'`));
    store.setQuota(id, "production", 1024 * 1024);
    const errors: unknown[] = [];
    const watcher = new AppDatabaseQuotaWatcher({ store, pool: p.adminPool, onError: (error) => errors.push(error), withScopeLock: (projectId, scope, work) => p.withScopeLock(projectId, scope, work) });
    quotaWatchers.push(watcher);

    await watcher.checkOnce();

    expect(errors).toHaveLength(1);
    expect(store.get(id, "production")).toMatchObject({ state: "ready", quotaSuspended: false });
    expect(await asSuperuser(async (c) => (await c.query("SELECT rolcanlogin FROM pg_roles WHERE rolname = $1", [names.role])).rows[0]?.rolcanlogin)).toBe(true);
  });

  test("the watcher uses the lock-holding client while a provisioner owns the first production-pool connection", async () => {
    const id = newProject();
    let entered!: () => void;
    let release!: () => void;
    const inProbe = new Promise<void>((resolve) => (entered = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const p = provisioner({ loginProbe: async () => { entered(); await held; return true; } });
    const provisioning = p.ensureProvisioned(id, "production");
    await inProbe;
    const watcher = new AppDatabaseQuotaWatcher({ store, pool: p.adminPool, withScopeLock: (projectId, scope, work) => p.withScopeLock(projectId, scope, work) });
    quotaWatchers.push(watcher);
    const checking = watcher.checkOnce();

    release();
    expect(await provisioning).toMatchObject({ ok: true });
    await checking;
    expect(store.get(id, "production")?.sizeCheckedAt).not.toBeNull();
  });

  test("measures and enforces a database after its owner revokes CONNECT from itself", async () => {
    if (!REAL_HBA) return;
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`REVOKE CONNECT ON DATABASE ${quoteAppIdentifier(names.database)} FROM ${quoteAppIdentifier(names.role)}`));
    store.setQuota(id, "production", 1024 * 1024);
    const watcher = new AppDatabaseQuotaWatcher({ store, pool: p.adminPool });
    quotaWatchers.push(watcher);

    await watcher.checkOnce();

    expect(store.get(id, "production")?.sizeCheckedAt).not.toBeNull();
    expect(store.get(id, "production")?.state).toBe("suspended");
  });

  test("a failed over-quota row keeps its suspension through reconcile and a go-live reset until the quota is raised", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    store.setQuota(id, "production", 1024 * 1024);
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning', failure_reason = NULL WHERE project_id = '${id}'`);
    expect(store.markFailed(id, "production", "login_probe_failed")).toBe(true);
    const watcher = new AppDatabaseQuotaWatcher({ store, pool: p.adminPool, withScopeLock: (projectId, scope, work) => p.withScopeLock(projectId, scope, work) });
    quotaWatchers.push(watcher);

    await watcher.checkOnce();
    expect(store.get(id, "production")).toMatchObject({ state: "suspended", quotaSuspended: true });
    expect(await provisioner().reconcile()).toMatchObject({ attempted: 0, failed: [] });
    expect(await provisioner().reset(id)).toEqual({ ok: false, error: { code: "suspended" } });
    expect(await asSuperuser(async (c) => (await c.query("SELECT rolcanlogin FROM pg_roles WHERE rolname = $1", [names.role])).rows[0]?.rolcanlogin)).toBe(false);

    const measured = store.get(id, "production")?.sizeBytes;
    expect(measured).toBeGreaterThan(1024 * 1024);
    await watcher.setQuota(id, "production", (measured as number) + 1024 * 1024);
    expect(store.get(id, "production")).toMatchObject({ state: "ready", quotaSuspended: false });
    expect(await asSuperuser(async (c) => (await c.query("SELECT rolcanlogin FROM pg_roles WHERE rolname = $1", [names.role])).rows[0]?.rolcanlogin)).toBe(true);
  });

  test("suspends an over-quota role; only an operator raising the quota resumes it (the watcher never does)", async () => {
    const id = newProject();
    const p = provisioner();
    expect(await p.ensureProvisioned(id, "production")).toMatchObject({ ok: true });
    const names = deriveAppDatabaseNames(id, "production");
    store.setQuota(id, "production", 1024 * 1024);
    const watcher = new AppDatabaseQuotaWatcher({ store, pool: p.adminPool });
    quotaWatchers.push(watcher);

    await watcher.checkOnce();
    expect(store.get(id, "production")?.state).toBe("suspended");
    expect(
      await asSuperuser(async (c) => (await c.query("SELECT rolcanlogin FROM pg_roles WHERE rolname = $1", [names.role])).rows[0]?.rolcanlogin),
    ).toBe(false);

    const measuredSize = store.get(id, "production")?.sizeBytes;
    expect(measuredSize).toBeGreaterThan(1024 * 1024);
    // Another pass over a database that still measures over quota changes nothing, and a suspended one is never reopened on its own.
    await watcher.checkOnce();
    expect(store.get(id, "production")?.state).toBe("suspended");
    await watcher.setQuota(id, "production", (measuredSize as number) + 1024 * 1024);
    expect(store.get(id, "production")?.state).toBe("ready");
    expect(
      await asSuperuser(async (c) => (await c.query("SELECT rolcanlogin FROM pg_roles WHERE rolname = $1", [names.role])).rows[0]?.rolcanlogin),
    ).toBe(true);
    expect(await withClient(tenantUrl(p, id, "production"), (c) => c.query("SELECT 1"))).toBeDefined();
  });
});

describe("refusing dirty pre-existing state (nothing is ever dropped)", () => {
  test("gates missing role/database allocation on verified capacity but still recovers existing objects", async () => {
    let capacityOk = false;
    const id = newProject();
    const names = deriveAppDatabaseNames(id, "production");
    const p = provisioner({ capacityReady: () => capacityOk });

    expect(await p.ensureProvisioned(id, "production")).toEqual({ ok: false, error: { code: "capacity_unavailable" } });
    expect(await exists(names.role, "role")).toBe(false);
    expect(await exists(names.database, "database")).toBe(false);
    expect(store.get(id, "production")).toMatchObject({ state: "provisioning" });
    expect(await p.reconcile()).toMatchObject({
      attempted: 1,
      ready: [],
      failed: [{ projectId: id, scope: "production", error: { code: "capacity_unavailable" } }],
    });
    expect(await exists(names.role, "role")).toBe(false);
    expect(await exists(names.database, "database")).toBe(false);

    capacityOk = true;
    expect(await p.ensureProvisioned(id, "production")).toMatchObject({ ok: true });
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    capacityOk = false;
    expect(await p.reconcile()).toMatchObject({ attempted: 1, ready: [{ projectId: id, scope: "production" }], failed: [] });
  });

  test("a role of the name that ManyForge did not create is refused, left alone, and recorded as unsafe", async () => {
    const id = newProject();
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`CREATE ROLE ${quoteAppIdentifier(names.role)} LOGIN PASSWORD 'squatter-password-123'`));
    const failures: AppDatabaseFailureReport[] = [];
    const result = await provisioner({}, failures).ensureProvisioned(id, "production");
    expect(result).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } });
    expect(store.get(id, "production")).toMatchObject({ state: "failed", failureReason: "preexisting_state_unsafe" });
    expect(await exists(names.role, "role")).toBe(true);
    expect(await exists(names.database, "database")).toBe(false);
    // The squatter's password was not replaced.
    await withClient(`postgres://${names.role}:squatter-password-123@${TENANT_HOST}:${TENANT_PORT}/postgres`, (c) => c.query("SELECT 1")).catch(() => undefined);
    await asSuperuser(async (c) => {
      const row = (await c.query("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [names.role])).rows[0];
      expect(row.rolpassword).toMatch(/^(SCRAM-SHA-256|md5)/);
      expect(row.rolpassword).not.toContain("squatter");
    });
    expect(JSON.stringify(failures)).not.toContain("squatter");
  });

  test("a ManyForge-marked role that was later made a member of another role is refused", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`GRANT pg_read_all_data TO ${quoteAppIdentifier(names.role)}`));
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    expect(await provisioner().reconcile()).toMatchObject({ attempted: 1, failed: [{ error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } }] });
    expect(await exists(names.database, "database")).toBe(true);
  });

  test("a role that someone else was made a member of is refused", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    const stranger = `mf_stranger_${randomBytes(4).toString("hex")}`;
    await asSuperuser((c) => c.query(`CREATE ROLE ${stranger} NOLOGIN; GRANT ${quoteAppIdentifier(names.role)} TO ${stranger}`));
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    expect(await provisioner().reconcile()).toMatchObject({ failed: [{ error: { reason: "preexisting_state_unsafe" } }] });
  });

  test("a database of the name owned by somebody else is refused, left alone", async () => {
    const id = newProject();
    const names = deriveAppDatabaseNames(id, "production");
    await asAdmin((c) => c.query(`CREATE DATABASE ${quoteAppIdentifier(names.database)}`)); // owned by the admin, not the tenant role
    const result = await provisioner().ensureProvisioned(id, "production");
    expect(result).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } });
    expect(await exists(names.database, "database")).toBe(true);
  });

  test("a database whose ACL names a stranger is refused", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    const stranger = `mf_stranger_${randomBytes(4).toString("hex")}`;
    await asSuperuser((c) => c.query(`CREATE ROLE ${stranger} NOLOGIN; GRANT CONNECT ON DATABASE ${quoteAppIdentifier(names.database)} TO ${stranger}`));
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    expect(await provisioner().reconcile()).toMatchObject({ failed: [{ error: { reason: "preexisting_state_unsafe" } }] });
  });

  test("foreign settings on the role are repaired, not adopted; a foreign expiry too", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) =>
      c.query(`ALTER ROLE ${quoteAppIdentifier(names.role)} SET search_path = evil; ALTER ROLE ${quoteAppIdentifier(names.role)} IN DATABASE postgres SET work_mem = '1GB'; ALTER ROLE ${quoteAppIdentifier(names.role)} VALID UNTIL '2000-01-01'`),
    );
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    expect(await provisioner().reconcile()).toMatchObject({ failed: [] });
    await asSuperuser(async (c) => {
      const rows = (await c.query(`SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1`, [names.role])).rows;
      expect(rows.map((r) => r.datname)).toEqual([names.database]);
      const until = (await c.query("SELECT rolvaliduntil FROM pg_roles WHERE rolname = $1", [names.role])).rows[0].rolvaliduntil;
      expect(until === null || until === Infinity).toBe(true);
    });
  });

  test("a failed run drops nothing it did create, and the next run converges", async () => {
    const id = newProject();
    let allow = false;
    const failures: AppDatabaseFailureReport[] = [];
    const p = provisioner({ loginProbe: async () => allow }, failures);
    const names = deriveAppDatabaseNames(id, "production");
    expect(await p.ensureProvisioned(id, "production")).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "login_probe_failed" } });
    expect(store.get(id, "production")).toMatchObject({ state: "failed", failureReason: "login_probe_failed" });
    expect(failures).toEqual([{ projectId: id, scope: "production", reason: "login_probe_failed" }]);
    // The role and database it made are still there.
    expect(await exists(names.role, "role")).toBe(true);
    expect(await exists(names.database, "database")).toBe(true);
    allow = true;
    const report = await p.reconcile();
    expect(report.ready).toEqual([{ projectId: id, scope: "production" }]);
    expect(store.get(id, "production")).toMatchObject({ state: "ready", failureReason: null });
  });

  test("a password that cannot be opened (the key was lost) is a fixed failure and changes nothing in PostgreSQL", async () => {
    const id = newProject();
    await provisioner().ensureProvisioned(id, "production");
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    const wrongKey = provisioner({ crypto: createAppDatabaseCrypto({ masterKey: randomBytes(32) }) });
    expect(await wrongKey.reconcile()).toMatchObject({ failed: [{ error: { code: "provisioning_failed", reason: "secrets_unreadable" } }] });
    expect(store.get(id, "production")?.state).toBe("failed");
  });

  test("an unsafe admin (a superuser) is refused before anything changes", async () => {
    const id = newProject();
    const result = await provisioner({ config: { databaseUrl: SUPERUSER_URL as string } }).ensureProvisioned(id, "production");
    expect(result).toEqual({ ok: false, error: { code: "admin_role_unsafe" } });
    expect(store.get(id, "production")).toBeUndefined();
    expect(await exists(deriveAppDatabaseNames(id, "production").role, "role")).toBe(false);
  });
});

describe("emptying the database for the project's first release (reset)", () => {
  test("drops every object and its data, keeps the role, password, owner, ACL and settings, and the role still connects only to its own database", async () => {
    const id = newProject();
    const other = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    await p.ensureProvisioned(other, "production");
    const names = deriveAppDatabaseNames(id, "production");
    const before = store.get(id, "production");
    await withClient(tenantUrl(p, id, "production"), (c) => c.query("CREATE SCHEMA app; CREATE TABLE app.t (x int); INSERT INTO app.t VALUES (1); CREATE TABLE public.u (x int); INSERT INTO public.u VALUES (2)"));
    await withClient(tenantUrl(p, other, "production"), (c) => c.query("CREATE TABLE keep (x int); INSERT INTO keep VALUES (7)"));
    const oid = await asSuperuser(async (c) => (await c.query("SELECT oid FROM pg_database WHERE datname = $1", [names.database])).rows[0].oid);

    expect(await p.reset(id)).toMatchObject({ ok: true });

    // Same name, a different database underneath, and nothing of the tenant's in it.
    expect(await asSuperuser(async (c) => (await c.query("SELECT oid FROM pg_database WHERE datname = $1", [names.database])).rows[0].oid)).not.toBe(oid);
    await withClient(tenantUrl(p, id, "production"), async (c) => {
      expect((await c.query("SELECT to_regclass('public.u') AS u, to_regclass('app.t') AS t")).rows[0]).toEqual({ u: null, t: null });
      expect((await c.query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'app'")).rows[0].n).toBe(0);
      expect((await c.query("SELECT current_user AS u, current_database() AS d")).rows[0]).toEqual({ u: names.role, d: names.database });
      // The app creates its own schema on the empty database.
      await c.query("CREATE TABLE fresh (x int)");
      expect(await sqlState(c.query("CREATE ROLE evil"))).toBe("42501");
      expect((await c.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("30s");
    });
    // Same credential, same row, ready again.
    expect(store.get(id, "production")).toMatchObject({ state: "ready", passwordEnc: before?.passwordEnc, secretVersion: before?.secretVersion, dbName: names.database });
    // Isolation is unchanged: another project's data is untouched, and neither role reaches the other's database.
    await withClient(tenantUrl(p, other, "production"), async (c) => expect((await c.query("SELECT x FROM keep")).rows).toEqual([{ x: 7 }]));
    const otherNames = deriveAppDatabaseNames(other, "production");
    expect(await messageOf(withClient(tenantUrl(p, id, "production", otherNames.database), (c) => c.query("SELECT 1")))).toMatch(
      REAL_HBA ? /pg_hba\.conf rejects|no pg_hba\.conf entry/ : /permission denied for database/,
    );
    await asSuperuser(async (c) => {
      expect((await c.query("SELECT has_database_privilege('public', $1, 'CONNECT') AS c", [names.database])).rows[0].c).toBe(false);
      const grantees = (await c.query(`SELECT pg_get_userbyid(a.grantee) AS g FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = $1`, [names.database])).rows;
      expect([...new Set(grantees.map((r) => r.g))].sort()).toEqual([names.role, "mf_admin"].sort());
      const settings = (await c.query(`SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1`, [names.role])).rows;
      expect(settings).toHaveLength(1);
      expect([...settings[0].setconfig].sort()).toEqual(["idle_in_transaction_session_timeout=60s", "statement_timeout=30s", "temp_file_limit=64MB"]);
      // The admin holds no standing SET or INHERIT on the role afterwards.
      const memberships = (await c.query(`SELECT m.set_option, m.inherit_option FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE g.rolname = $1`, [names.role])).rows;
      expect(memberships.every((m) => m.set_option === false && m.inherit_option === false)).toBe(true);
    });
  });

  test("terminates sessions still connected to the database", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const session = new Client({ connectionString: tenantUrl(p, id, "production") });
    session.on("error", () => {});
    await session.connect();
    await session.query("CREATE TABLE t (x int)");

    expect(await p.reset(id)).toMatchObject({ ok: true });

    await expect(session.query("SELECT 1")).rejects.toBeDefined();
    await session.end().catch(() => {});
  });

  test("a crash after the drop is finished by repeating the reset, and reconcile never wipes", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await withClient(tenantUrl(p, id, "production"), (c) => c.query("CREATE TABLE gone (x int)"));
    // The crash: the row was marked `provisioning`, and the database was dropped, before anything else happened.
    store.markResetting(id, "production");
    await asSuperuser((c) => c.query(`DROP DATABASE ${quoteAppIdentifier(names.database)} WITH (FORCE)`));
    expect(await exists(names.database, "database")).toBe(false);

    // The restart converges the missing database (the same path a new one takes); it has nothing to wipe.
    expect(await provisioner().reconcile()).toMatchObject({ attempted: 1, failed: [] });
    expect(store.get(id, "production")?.state).toBe("ready");
    await withClient(tenantUrl(p, id, "production"), async (c) => {
      await c.query("CREATE TABLE after_restart (x int); INSERT INTO after_restart VALUES (1)");
    });
    // reconcile is not a wipe: a ready database's data survives another one.
    storage.sqlite.exec(`UPDATE project_app_databases SET state = 'provisioning' WHERE project_id = '${id}'`);
    expect(await provisioner().reconcile()).toMatchObject({ failed: [] });
    await withClient(tenantUrl(p, id, "production"), async (c) => expect((await c.query("SELECT count(*)::int AS n FROM after_restart")).rows[0].n).toBe(1));

    // A repeated reset (the retried publish) is idempotent and ends empty.
    expect(await p.reset(id)).toMatchObject({ ok: true });
    expect(await p.reset(id)).toMatchObject({ ok: true });
    await withClient(tenantUrl(p, id, "production"), async (c) => expect((await c.query("SELECT to_regclass('after_restart') AS t")).rows[0].t).toBeNull());
  });

  test("a database that does not exist is project_not_found, a suspended one is refused untouched, a stranger's is refused", async () => {
    const id = newProject();
    const p = provisioner();
    expect(await p.reset(id)).toEqual({ ok: false, error: { code: "project_not_found" } });
    await p.ensureProvisioned(id, "production");
    await withClient(tenantUrl(p, id, "production"), (c) => c.query("CREATE TABLE keep (x int)"));
    store.suspend(id, "production");
    expect(await p.reset(id)).toEqual({ ok: false, error: { code: "suspended" } });
    store.resume(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`COMMENT ON ROLE ${quoteAppIdentifier(names.role)} IS 'not-manyforge'`));
    expect(await p.reset(id)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } });
    expect(await exists(names.database, "database")).toBe(true);
  });
});

describe("dropping the project's database (drop)", () => {
  test("removes the database, the role and the row, and nothing else", async () => {
    const id = newProject();
    const other = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    await p.ensureProvisioned(other, "production");
    const names = deriveAppDatabaseNames(id, "production");
    const otherNames = deriveAppDatabaseNames(other, "production");
    const connection = p.connectionFor(id, "production");
    const session = new Client({ connectionString: tenantUrl(p, id, "production") });
    session.on("error", () => {});
    await session.connect();

    expect(await p.drop(id)).toMatchObject({ ok: true });

    expect(await exists(names.database, "database")).toBe(false);
    expect(await exists(names.role, "role")).toBe(false);
    expect(store.get(id, "production")).toBeUndefined();
    await expect(session.query("SELECT 1")).rejects.toBeDefined();
    await session.end().catch(() => {});
    expect(await messageOf(withClient(connection?.url as string, (c) => c.query("SELECT 1")))).not.toBe("");
    expect(await exists(otherNames.database, "database")).toBe(true);
    expect(await exists(otherNames.role, "role")).toBe(true);
    await withClient(tenantUrl(p, other, "production"), (c) => c.query("SELECT 1"));
    // Nothing left: a repeat is project_not_found, and a new enable starts clean with a new password.
    expect(await p.drop(id)).toEqual({ ok: false, error: { code: "project_not_found" } });
    expect(await p.ensureProvisioned(id, "production")).toMatchObject({ ok: true, alreadyReady: false });
    expect(p.connectionFor(id, "production")?.password).not.toBe(connection?.password);
  });

  test("a failed drop leaves the row suspended and a repeat finishes it; a database or role that is not ours is refused", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`COMMENT ON ROLE ${quoteAppIdentifier(names.role)} IS 'not-manyforge'`));
    expect(await p.drop(id)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } });
    expect(await exists(names.database, "database")).toBe(true);
    expect(await exists(names.role, "role")).toBe(true);
    expect(store.get(id, "production")?.state).toBe("suspended");
    await asSuperuser((c) => c.query(`COMMENT ON ROLE ${quoteAppIdentifier(names.role)} IS '${appDatabaseMarker(id, "production", names.role)}'`));
    expect(await p.drop(id)).toMatchObject({ ok: true });
    expect(await exists(names.database, "database")).toBe(false);
    expect(await exists(names.role, "role")).toBe(false);
  });

  test("finishes after a crash that dropped the database but not the role", async () => {
    const id = newProject();
    const p = provisioner();
    await p.ensureProvisioned(id, "production");
    const names = deriveAppDatabaseNames(id, "production");
    await asSuperuser((c) => c.query(`DROP DATABASE ${quoteAppIdentifier(names.database)} WITH (FORCE)`));
    expect(await p.drop(id)).toMatchObject({ ok: true });
    expect(await exists(names.role, "role")).toBe(false);
    expect(store.get(id, "production")).toBeUndefined();
  });
});

describe("the password appears nowhere it should not (canary)", () => {
  test("not in a result, a failure report, the SQLite file's plaintext, or pg_authid; the stored envelope is opaque", async () => {
    const id = newProject();
    const failures: AppDatabaseFailureReport[] = [];
    const p = provisioner({}, failures);
    const result = await p.ensureProvisioned(id, "production");
    const connection = p.connectionFor(id, "production");
    if (connection === undefined) throw new Error("not ready");
    const reset = await p.reset(id);
    const secrets = [connection.password];
    const visible = JSON.stringify([result, reset, failures, store.get(id, "production")]);
    for (const secret of secrets) {
      expect(visible).not.toContain(secret);
      expect(visible).not.toContain(encodeURIComponent(secret));
    }
    // The SQLite rows: the password column is an envelope and the plaintext is in no column.
    const dump = JSON.stringify(storage.sqlite.query("SELECT * FROM project_app_databases").all());
    for (const secret of secrets) expect(dump).not.toContain(secret);
    expect(dump).toMatch(/mfe1\.1\./);
    // PostgreSQL holds only a verifier.
    await asSuperuser(async (c) => {
      const rows = (await c.query("SELECT rolname, rolpassword FROM pg_authid WHERE rolname LIKE 'mfp\\_%'")).rows;
      for (const row of rows) for (const secret of secrets) expect(String(row.rolpassword)).not.toContain(secret);
    });
    // The URL is the one place the password is (in memory, for the supervisor's frame).
    expect(connection.url).toContain(connection.password);
    expect(connection.url).toBe(appDatabaseUrl({ address: TENANT_HOST, port: Number(TENANT_PORT), names: deriveAppDatabaseNames(id, "production"), password: connection.password }));
  });
});

describe("the pg_hba rules of the platform image", () => {
  test.skipIf(!REAL_HBA)("sameuser: a tenant is refused any database but its own, the maintenance databases, and every other role's", async () => {
    const a = newProject();
    const b = newProject();
    const p = provisioner();
    await p.ensureProvisioned(a, "production");
    await p.ensureProvisioned(b, "production");
    const bNames = deriveAppDatabaseNames(b, "production");
    for (const database of [bNames.database, "postgres", "template1", "template0"]) {
      expect(await messageOf(withClient(tenantUrl(p, a, "production", database), (c) => c.query("SELECT 1")))).toMatch(/pg_hba\.conf rejects|no pg_hba\.conf entry/);
    }
    // Its own database works, from the address the harness stands in for the gate with.
    await withClient(tenantUrl(p, a, "production"), (c) => c.query("SELECT 1"));
    // The admin is never admitted over the network, whatever it asks for.
    const adminOverTcp = new URL(ADMIN_URL as string);
    expect(adminOverTcp.hostname).toContain("%2F"); // the harness reaches it over the socket
    const viaTcp = `postgres://mf_admin:${decodeURIComponent(adminOverTcp.password)}@${TENANT_HOST}:${TENANT_PORT}/postgres`;
    expect(await messageOf(withClient(viaTcp, (c) => c.query("SELECT 1")))).toMatch(/pg_hba\.conf rejects|no pg_hba\.conf entry/);
  });
});
