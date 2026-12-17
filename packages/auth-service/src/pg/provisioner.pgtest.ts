/**
 * Real-PostgreSQL acceptance tests for the auth provisioner. Run with `bun run test:pg`, which
 * starts a disposable server and sets the two URLs below. Not part of the default `bun run test`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { DeploymentStore, ProjectAuthStore, openStorage, type Storage } from "@manyforge/storage";
import { ROLE_PASSWORD_COLUMN, SECRET_COLUMN } from "../columns";
import { createAuthCrypto, type AuthCrypto } from "../crypto";
import { deriveProjectNames, quoteIdentifier } from "../names";
import { AUTH_SCHEMA_VERSION, AuthProvisioner, type AuthProvisionerOptions } from "../provisioner";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

let storage: Storage;
let store: ProjectAuthStore;
let crypto: AuthCrypto;
let provisioners: AuthProvisioner[];

beforeEach(() => {
  storage = openStorage(":memory:");
  store = new ProjectAuthStore(storage.db);
  crypto = createAuthCrypto({ masterKey: randomBytes(32) });
  provisioners = [];
});
afterEach(async () => {
  await Promise.all(provisioners.map((p) => p.close()));
  storage.close();
});

function provisioner(
  databaseUrl = ADMIN_URL as string,
  extra: Pick<AuthProvisionerOptions, "schemaVersion" | "lockWaitMs"> = {},
): AuthProvisioner {
  const instance = new AuthProvisioner({
    config: { databaseUrl },
    store,
    crypto,
    onFailure: (report) => console.error(`provision failure: ${report.reason} ${report.code ?? ""}`),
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
const urlFor = (base: string, database: string) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
};
async function sqlState(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("provisioning", () => {
  test("creates roles, a private database and Better Auth tables in schema auth", async () => {
    const projectId = newProject();
    const result = await provisioner().ensureProvisioned(projectId);
    expect(result).toEqual({ ok: true, projectId, schemaVersion: AUTH_SCHEMA_VERSION, alreadyReady: false });
    expect(store.get(projectId)?.state).toBe("ready");

    const names = deriveProjectNames(projectId);
    const tables = await asSuperuser((c) =>
      withClient(urlFor(SUPERUSER_URL as string, names.database), async (db) => {
        void c;
        const { rows } = await db.query<{ table_schema: string; table_name: string }>(
          "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('auth', 'public') ORDER BY 1, 2",
        );
        return rows;
      }),
    );
    expect(tables.filter((t) => t.table_schema === "public")).toEqual([]);
    expect(tables.filter((t) => t.table_schema === "auth").map((t) => t.table_name)).toEqual(
      expect.arrayContaining(["user", "session", "account", "verification"]),
    );
  });

  test("provisioning twice is a no-op, also from a fresh instance", async () => {
    const projectId = newProject();
    const first = await provisioner().ensureProvisioned(projectId);
    const before = store.get(projectId);
    const again = await provisioner().ensureProvisioned(projectId);
    expect(first).toMatchObject({ ok: true, alreadyReady: false });
    expect(again).toMatchObject({ ok: true, alreadyReady: true });
    expect(store.get(projectId)).toEqual(before);
  });

  test("re-driving a ready project (a layout upgrade) keeps its password and login", async () => {
    const projectId = newProject();
    const p = provisioner();
    await p.ensureProvisioned(projectId);
    const connection = p.getRuntimeConnectionString(projectId) as string;
    const upgrade = provisioner(ADMIN_URL, { schemaVersion: AUTH_SCHEMA_VERSION + 1 });
    expect(await upgrade.ensureProvisioned(projectId)).toEqual({
      ok: true,
      projectId,
      schemaVersion: AUTH_SCHEMA_VERSION + 1,
      alreadyReady: false,
    });
    expect(upgrade.getRuntimeConnectionString(projectId)).toBe(connection);
    const user = await withClient(connection, async (c) => (await c.query("SELECT current_user AS u")).rows[0].u);
    expect(user).toBe(deriveProjectNames(projectId).runtimeRole);
  });

  test("concurrent calls, across instances too, produce one database and one result", async () => {
    const projectId = newProject();
    const a = provisioner();
    const b = provisioner();
    const results = await Promise.all([
      a.ensureProvisioned(projectId),
      a.ensureProvisioned(projectId),
      b.ensureProvisioned(projectId),
      b.ensureProvisioned(projectId),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    // Calls on one instance share a run; the other instance waits for the lock and finds it done.
    expect(results.filter((r) => r.ok && !r.alreadyReady)).toHaveLength(2);
    expect(results[0]).toBe(results[1] as (typeof results)[number]);
    expect(results[2]).toBe(results[3] as (typeof results)[number]);
    const names = deriveProjectNames(projectId);
    const count = await asSuperuser(async (c) => {
      const dbs = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database]);
      const roles = await c.query("SELECT 1 FROM pg_roles WHERE rolname = ANY($1)", [[names.ownerRole, names.runtimeRole]]);
      return { dbs: dbs.rowCount, roles: roles.rowCount };
    });
    expect(count).toEqual({ dbs: 1, roles: 2 });
    expect(storage.sqlite.query("SELECT count(*) AS n FROM project_auth").get()).toEqual({ n: 1 });
  });

  test("a different instance after the first drive does not redo anything", async () => {
    const projectId = newProject();
    const results = await Promise.all([provisioner().ensureProvisioned(projectId), provisioner().ensureProvisioned(projectId)]);
    expect(results.filter((r) => r.ok && !r.alreadyReady)).toHaveLength(1);
    expect(results.filter((r) => r.ok && r.alreadyReady)).toHaveLength(1);
  });
});

describe("reconcile", () => {
  test("completes a row left in provisioning after the database was created", async () => {
    const projectId = newProject();
    const names = deriveProjectNames(projectId);
    // The state of a crash right after CREATE DATABASE: intent recorded, roles and database exist.
    const intent = store.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      runtimeRole: names.runtimeRole,
      rolePasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: ROLE_PASSWORD_COLUMN }),
      secretEnc: crypto.seal(randomBytes(32).toString("hex"), { projectId, column: SECRET_COLUMN }),
      keyVersion: crypto.keyVersion,
    }));
    expect(intent).toMatchObject({ ok: true, created: true });
    await withClient(ADMIN_URL as string, async (c) => {
      await c.query(`CREATE ROLE ${quoteIdentifier(names.ownerRole)} NOLOGIN`);
      await c.query(`GRANT ${quoteIdentifier(names.ownerRole)} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await c.query(`CREATE DATABASE ${quoteIdentifier(names.database)} OWNER ${quoteIdentifier(names.ownerRole)}`);
    });
    expect(store.get(projectId)?.state).toBe("provisioning");

    const report = await provisioner().reconcile();
    expect(report).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: AUTH_SCHEMA_VERSION });
    const login = await withClient(provisioners[0]?.getRuntimeConnectionString(projectId) as string, (c) => c.query("SELECT 1"));
    expect(login.rowCount).toBe(1);
  });

  test("records a fixed failure code, then converges once the cause is gone", async () => {
    const projectId = newProject();
    const names = deriveProjectNames(projectId);
    // A foreign database already squats on the name: it is owned by the admin, not the owner role.
    await withClient(ADMIN_URL as string, (c) => c.query(`CREATE DATABASE ${quoteIdentifier(names.database)}`));

    const failures: unknown[] = [];
    const p = new AuthProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, crypto, onFailure: (r) => failures.push(r) });
    provisioners.push(p);
    const failed = await p.ensureProvisioned(projectId);
    expect(failed).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "database_failed" } });
    expect(store.get(projectId)).toMatchObject({ state: "failed", failureReason: "database_failed" });
    expect(JSON.stringify(failures)).not.toContain(names.database);

    await withClient(ADMIN_URL as string, (c) => c.query(`DROP DATABASE ${quoteIdentifier(names.database)}`));
    const report = await p.reconcile();
    expect(report.ready).toEqual([projectId]);
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null });
  });

  test("upgrades ready rows provisioned with an older schema version", async () => {
    const projectId = newProject();
    await provisioner().ensureProvisioned(projectId);
    const newer = provisioner(ADMIN_URL, { schemaVersion: AUTH_SCHEMA_VERSION + 1 });
    expect(await newer.reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: AUTH_SCHEMA_VERSION + 1 });
    expect(await newer.reconcile()).toEqual({ attempted: 0, ready: [], failed: [] });
  });

  test("a failed upgrade leaves a ready project ready and usable, and the next run converges", async () => {
    const projectId = newProject();
    const names = deriveProjectNames(projectId);
    const first = provisioner();
    await first.ensureProvisioned(projectId);
    // Someone grants a third party access to the auth schema behind our back.
    await asSuperuser((c) => c.query("CREATE ROLE mf_stranger_a NOLOGIN").catch(() => {}));
    await withClient(urlFor(SUPERUSER_URL as string, names.database), (c) => c.query("GRANT USAGE ON SCHEMA auth TO mf_stranger_a"));

    const newer = provisioner(ADMIN_URL, { schemaVersion: AUTH_SCHEMA_VERSION + 1 });
    const report = await newer.reconcile();
    expect(report.ready).toEqual([]);
    expect(report.failed).toEqual([
      { projectId, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } },
    ]);
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: AUTH_SCHEMA_VERSION });
    const connection = first.getRuntimeConnectionString(projectId) as string;
    expect((await withClient(connection, (c) => c.query("SELECT 1"))).rowCount).toBe(1);

    await withClient(urlFor(SUPERUSER_URL as string, names.database), (c) => c.query("REVOKE USAGE ON SCHEMA auth FROM mf_stranger_a"));
    expect((await newer.reconcile()).ready).toEqual([projectId]);
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: AUTH_SCHEMA_VERSION + 1 });
  });

  test("waiting for another run is bounded and a timeout does not mark the row failed", async () => {
    const projectId = newProject();
    const holder = new Client({ connectionString: ADMIN_URL as string });
    holder.on("error", () => {});
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`manyforge-auth:${projectId}`]);
      const started = Date.now();
      const result = await provisioner(ADMIN_URL, { lockWaitMs: 400 }).ensureProvisioned(projectId);
      expect(result).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "lock_timeout" } });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(store.get(projectId)).toMatchObject({ state: "provisioning", failureReason: null });
    } finally {
      await holder.end().catch(() => {});
    }
    expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
  });
});

describe("what PostgreSQL actually holds", () => {
  test("the runtime password is stored as a SCRAM-SHA-256 verifier, never in clear", async () => {
    const projectId = newProject();
    const p = provisioner();
    await p.ensureProvisioned(projectId);
    const names = deriveProjectNames(projectId);
    const row = store.get(projectId);
    const password = crypto.open(row?.rolePasswordEnc as string, { projectId, column: ROLE_PASSWORD_COLUMN, keyVersion: row?.keyVersion as number });
    const stored = await asSuperuser(async (c) =>
      (await c.query<{ rolpassword: string }>("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [names.runtimeRole])).rows[0]?.rolpassword,
    );
    expect(stored?.startsWith("SCRAM-SHA-256$4096:")).toBe(true);
    expect(stored).not.toContain(password);
    expect(JSON.stringify(storage.sqlite.query("SELECT * FROM project_auth").all())).not.toContain(password);
  });

  test("the runtime and owner roles have exactly the intended attributes", async () => {
    const projectId = newProject();
    await provisioner().ensureProvisioned(projectId);
    const names = deriveProjectNames(projectId);
    const roles = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconnlimit
             FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
          [[names.ownerRole, names.runtimeRole]],
        )
      ).rows,
    );
    const base = { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false };
    expect(roles).toEqual([
      { rolname: names.ownerRole, rolcanlogin: false, rolconnlimit: -1, ...base },
      { rolname: names.runtimeRole, rolcanlogin: true, rolconnlimit: 3, ...base },
    ]);
    const search = await asSuperuser(async (c) =>
      (await c.query("SELECT setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2", [names.runtimeRole, names.database])).rows,
    );
    expect(search).toEqual([{ setconfig: ["search_path=auth"] }]);
  });

  test("the stored encrypted password logs in, and the runtime role works only inside its own database", async () => {
    const a = newProject();
    const b = newProject();
    const p = provisioner();
    expect(await Promise.all([p.ensureProvisioned(a), p.ensureProvisioned(b)])).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    const connection = p.getRuntimeConnectionString(a) as string;
    const namesA = deriveProjectNames(a);
    const namesB = deriveProjectNames(b);

    await withClient(connection, async (c) => {
      expect((await c.query("SELECT current_user AS u, current_setting('search_path') AS sp")).rows[0]).toEqual({
        u: namesA.runtimeRole,
        sp: "auth",
      });
      // DML on Better Auth's tables works through the unqualified search_path.
      expect((await c.query('SELECT count(*)::int AS n FROM "user"')).rows[0]).toEqual({ n: 0 });
      // But no DDL anywhere: not in auth, not in public.
      expect(await sqlState(c.query("CREATE TABLE auth.evil (id int)"))).toBe("42501");
      expect(await sqlState(c.query("CREATE TABLE public.evil (id int)"))).toBe("42501");
      expect(await sqlState(c.query('DROP TABLE auth."user"'))).toBe("42501");
      expect(await sqlState(c.query(`CREATE SCHEMA evil`))).toBe("42501");
      expect(await sqlState(c.query(`CREATE ROLE evil`))).toBe("42501");
    });

    // Another project's database refuses the connection outright.
    const intoB = new URL(connection);
    intoB.pathname = `/${namesB.database}`;
    expect(await sqlState(withClient(intoB.toString(), (c) => c.query("SELECT 1")))).toBe("42501");
    // Nothing of B's is reachable with B's role name and A's password either.
    intoB.username = namesB.runtimeRole;
    expect(await sqlState(withClient(intoB.toString(), (c) => c.query("SELECT 1")))).toBe("28P01");
  });

  test("the runtime role is capped at 3 connections", async () => {
    const projectId = newProject();
    const p = provisioner();
    await p.ensureProvisioned(projectId);
    const connection = p.getRuntimeConnectionString(projectId) as string;
    const clients = Array.from({ length: 3 }, () => new Client({ connectionString: connection }));
    try {
      for (const c of clients) {
        c.on("error", () => {});
        await c.connect();
      }
      expect(await sqlState(withClient(connection, (c) => c.query("SELECT 1")))).toBe("53300");
    } finally {
      await Promise.all(clients.map((c) => c.end().catch(() => {})));
    }
  });
});

describe("admin role safety", () => {
  test("a superuser admin is refused and nothing is created", async () => {
    const projectId = newProject();
    const p = provisioner(SUPERUSER_URL as string);
    expect(await p.ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "admin_role_unsafe" } });
    expect(store.get(projectId)).toBeUndefined();
    const names = deriveProjectNames(projectId);
    const exists = await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount);
    expect(exists).toBe(0);
  });

  test("an admin with BYPASSRLS is refused", async () => {
    const password = randomBytes(16).toString("hex");
    const name = `mf_bypass_${randomBytes(4).toString("hex")}`;
    await asSuperuser((c) => c.query(`CREATE ROLE ${name} LOGIN CREATEDB CREATEROLE BYPASSRLS PASSWORD '${password}'; GRANT CONNECT ON DATABASE postgres TO ${name}`));
    const url = new URL(ADMIN_URL as string);
    url.username = name;
    url.password = password;
    expect(await provisioner(url.toString()).ensureProvisioned(newProject())).toEqual({ ok: false, error: { code: "admin_role_unsafe" } });
  });

  test("an admin lacking CREATEROLE is refused", async () => {
    const password = randomBytes(16).toString("hex");
    const name = `mf_nocr_${randomBytes(4).toString("hex")}`;
    await asSuperuser((c) => c.query(`CREATE ROLE ${name} LOGIN CREATEDB PASSWORD '${password}'; GRANT CONNECT ON DATABASE postgres TO ${name}`));
    const url = new URL(ADMIN_URL as string);
    url.username = name;
    url.password = password;
    expect(await provisioner(url.toString()).ensureProvisioned(newProject())).toEqual({ ok: false, error: { code: "admin_role_unsafe" } });
  });

  test("an unreachable server is reported without recording a row", async () => {
    const url = new URL(ADMIN_URL as string);
    url.port = "1";
    const projectId = newProject();
    expect(await provisioner(url.toString()).ensureProvisioned(projectId)).toEqual({
      ok: false,
      error: { code: "provisioning_failed", reason: "postgres_unreachable" },
    });
    expect(store.get(projectId)).toBeUndefined();
  });

  test("a non-canonical or unknown project is refused", async () => {
    const p = provisioner();
    expect(await p.ensureProvisioned("prj_not-a-uuid")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
    expect(await p.ensureProvisioned(`prj_${crypto_uuid()}`)).toEqual({ ok: false, error: { code: "project_not_found" } });
  });

  test("a disabled project is not provisioned, not re-driven, and its getters stay closed", async () => {
    const p = provisioner();
    const projectId = newProject();
    await p.ensureProvisioned(projectId);
    expect(p.getRuntimeConnectionString(projectId)).toBeDefined();
    expect(p.getProjectSecret(projectId)).toBeDefined();
    store.setEnabled(projectId, false);
    expect(await p.ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "auth_disabled" } });
    expect(await provisioner(ADMIN_URL, { schemaVersion: AUTH_SCHEMA_VERSION + 1 }).reconcile()).toEqual({
      attempted: 0,
      ready: [],
      failed: [],
    });
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    expect(p.getProjectSecret(projectId)).toBeUndefined();
    store.setEnabled(projectId, true);
    expect(p.getRuntimeConnectionString(projectId)).toBeDefined();
  });

  test("getters return nothing for rows that are not ready, or unknown", async () => {
    const p = provisioner();
    const projectId = newProject();
    const names = deriveProjectNames(projectId);
    store.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      runtimeRole: names.runtimeRole,
      rolePasswordEnc: crypto.seal("x".repeat(32), { projectId, column: ROLE_PASSWORD_COLUMN }),
      secretEnc: crypto.seal("y".repeat(32), { projectId, column: SECRET_COLUMN }),
      keyVersion: crypto.keyVersion,
    }));
    expect(store.get(projectId)?.state).toBe("provisioning");
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    expect(p.getProjectSecret(projectId)).toBeUndefined();
    store.markFailed(projectId, "roles_failed");
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    expect(p.getProjectSecret(`prj_${crypto_uuid()}`)).toBeUndefined();
  });
});

describe("admin role safety (membership and session)", () => {
  async function adminLike(setup: (client: Client, name: string) => Promise<unknown>): Promise<string> {
    const password = randomBytes(16).toString("hex");
    const name = `mf_adm_${randomBytes(4).toString("hex")}`;
    await asSuperuser(async (c) => {
      await c.query(`CREATE ROLE ${name} LOGIN CREATEDB CREATEROLE PASSWORD '${password}'; GRANT CONNECT ON DATABASE postgres TO ${name}`);
      await setup(c, name);
    });
    const url = new URL(ADMIN_URL as string);
    url.username = name;
    url.password = password;
    return url.toString();
  }
  const unsafe = { ok: false, error: { code: "admin_role_unsafe" } } as const;

  test("an admin that is a member of postgres is refused, and nothing is created", async () => {
    const url = await adminLike((c, name) => c.query(`GRANT postgres TO ${name}`));
    const projectId = newProject();
    expect(await provisioner(url).ensureProvisioned(projectId)).toEqual(unsafe);
    expect(store.get(projectId)).toBeUndefined();
    const names = deriveProjectNames(projectId);
    const exists = await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount);
    expect(exists).toBe(0);
  });

  test("indirect membership of a superuser or BYPASSRLS role is refused", async () => {
    const viaGroup = await adminLike(async (c, name) => {
      await c.query(`CREATE ROLE ${name}_g NOLOGIN`);
      await c.query(`GRANT postgres TO ${name}_g`);
      await c.query(`GRANT ${name}_g TO ${name}`);
    });
    expect(await provisioner(viaGroup).ensureProvisioned(newProject())).toEqual(unsafe);
    const viaBypass = await adminLike(async (c, name) => {
      await c.query(`CREATE ROLE ${name}_b NOLOGIN BYPASSRLS`);
      await c.query(`GRANT ${name}_b TO ${name}`);
    });
    expect(await provisioner(viaBypass).ensureProvisioned(newProject())).toEqual(unsafe);
  });

  test("membership of the host file and program roles is refused", async () => {
    for (const role of ["pg_execute_server_program", "pg_read_server_files", "pg_write_server_files"]) {
      const url = await adminLike((c, name) => c.query(`GRANT ${role} TO ${name}`));
      expect(await provisioner(url).ensureProvisioned(newProject())).toEqual(unsafe);
    }
  });

  test("an admin connected through SET ROLE (session_user differs from current_user) is refused", async () => {
    const via = await adminLike(async (c, name) => {
      await c.query(`CREATE ROLE ${name}_x NOLOGIN CREATEDB CREATEROLE`);
      await c.query(`GRANT ${name}_x TO ${name}`);
    });
    const name = new URL(via).username;
    const url = new URL(via);
    url.searchParams.set("options", `-c role=${name}_x`);
    // Sanity check: this connection really is session_user <> current_user.
    const seen = await withClient(url.toString(), async (c) => (await c.query("SELECT session_user AS s, current_user AS c")).rows[0]);
    expect(seen).toEqual({ s: name, c: `${name}_x` });
    expect(await provisioner(url.toString()).ensureProvisioned(newProject())).toEqual(unsafe);
  });
});

describe("pre-existing roles, databases and schemas", () => {
  const stranger = () => `mf_stranger_${randomBytes(4).toString("hex")}`;
  const adminSql = (work: (c: Client) => Promise<unknown>) => withClient(ADMIN_URL as string, work);
  const fixed = { ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } } as const;

  for (const [label, role] of [
    ["runtime", "runtimeRole"],
    ["owner", "ownerRole"],
  ] as const) {
    test(`a pre-existing ${label} role that is a member of another role is refused`, async () => {
      const projectId = newProject();
      const name = deriveProjectNames(projectId)[role];
      const group = stranger();
      await adminSql(async (c) => {
        await c.query(`CREATE ROLE ${group} NOLOGIN`);
        await c.query(`CREATE ROLE "${name}" ${role === "runtimeRole" ? "LOGIN" : "NOLOGIN"}`);
        await c.query(`GRANT ${group} TO "${name}"`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(fixed);
      expect(store.get(projectId)).toMatchObject({ state: "failed", failureReason: "preexisting_state_unsafe" });
    });

    test(`a pre-existing ${label} role with role-level settings is refused`, async () => {
      const projectId = newProject();
      const name = deriveProjectNames(projectId)[role];
      await adminSql(async (c) => {
        await c.query(`CREATE ROLE "${name}" ${role === "runtimeRole" ? "LOGIN" : "NOLOGIN"}`);
        await c.query(`ALTER ROLE "${name}" SET work_mem = '1GB'`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(fixed);
    });

    test(`a pre-existing ${label} role with a per-database setting other than search_path is refused`, async () => {
      const projectId = newProject();
      const name = deriveProjectNames(projectId)[role];
      await adminSql(async (c) => {
        await c.query(`CREATE ROLE "${name}" ${role === "runtimeRole" ? "LOGIN" : "NOLOGIN"}`);
        await c.query(`ALTER ROLE "${name}" IN DATABASE postgres SET work_mem = '1GB'`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(fixed);
    });

    test(`a pre-existing ${label} role with an expiry is refused`, async () => {
      const projectId = newProject();
      const name = deriveProjectNames(projectId)[role];
      await adminSql((c) =>
        c.query(`CREATE ROLE "${name}" ${role === "runtimeRole" ? "LOGIN" : "NOLOGIN"} VALID UNTIL '2999-01-01'`),
      );
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(fixed);
    });
  }

  /** What a half-finished earlier run (or a squatter) could have left: roles, database, schema. */
  async function preseed(projectId: string, work: (names: ReturnType<typeof deriveProjectNames>, other: string) => Promise<unknown>) {
    const names = deriveProjectNames(projectId);
    const other = stranger();
    await adminSql(async (c) => {
      await c.query(`CREATE ROLE ${other} NOLOGIN`);
      await c.query(`CREATE ROLE "${names.ownerRole}" NOLOGIN`);
      await c.query(`GRANT "${names.ownerRole}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await c.query(`CREATE DATABASE "${names.database}" OWNER "${names.ownerRole}" TEMPLATE template0`);
    });
    await work(names, other);
  }

  test("a database whose ACL names a third party is refused", async () => {
    const projectId = newProject();
    await preseed(projectId, (names, other) =>
      adminSql(async (c) => {
        await c.query("BEGIN");
        await c.query(`SET LOCAL ROLE "${names.ownerRole}"`);
        await c.query(`GRANT CONNECT ON DATABASE "${names.database}" TO ${other}`);
        await c.query("COMMIT");
      }),
    );
    expect(await provisioner().ensureProvisioned(projectId)).toEqual({
      ok: false,
      error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" },
    });
    expect(store.get(projectId)?.state).toBe("failed");
  });

  test("an auth schema whose ACL names a third party is refused before any migration runs", async () => {
    const projectId = newProject();
    await preseed(projectId, async (names, other) => {
      const url = new URL(ADMIN_URL as string);
      url.pathname = `/${names.database}`;
      url.searchParams.set("options", `-c role=${names.ownerRole}`);
      await withClient(url.toString(), async (c) => {
        await c.query(`CREATE SCHEMA auth AUTHORIZATION "${names.ownerRole}"`);
        await c.query(`GRANT USAGE ON SCHEMA auth TO ${other}`);
      });
    });
    expect(await provisioner().ensureProvisioned(projectId)).toEqual({
      ok: false,
      error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" },
    });
    const tables = await withClient(urlFor(SUPERUSER_URL as string, deriveProjectNames(projectId).database), async (c) =>
      (await c.query("SELECT 1 FROM information_schema.tables WHERE table_schema = 'auth'")).rowCount,
    );
    expect(tables).toBe(0);
  });

  test("a clean pre-existing owner role, database and schema are adopted", async () => {
    const projectId = newProject();
    await preseed(projectId, async (names) => {
      const url = new URL(ADMIN_URL as string);
      url.pathname = `/${names.database}`;
      url.searchParams.set("options", `-c role=${names.ownerRole}`);
      await withClient(url.toString(), (c) => c.query(`CREATE SCHEMA auth AUTHORIZATION "${names.ownerRole}"`));
    });
    expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
  });
});

describe("database template", () => {
  test("databases are created from template0 as UTF8, not from a modified template1", async () => {
    const poisoned = new Client({ connectionString: urlFor(SUPERUSER_URL as string, "template1") });
    poisoned.on("error", () => {});
    await poisoned.connect();
    try {
      await poisoned.query("CREATE TABLE public.mf_template_poison (id int)");
      const projectId = newProject();
      expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
      const names = deriveProjectNames(projectId);
      const seen = await withClient(urlFor(SUPERUSER_URL as string, names.database), async (c) => ({
        poison: (await c.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'mf_template_poison'")).rowCount,
        encoding: (await c.query("SELECT pg_encoding_to_char(encoding) AS e FROM pg_database WHERE datname = current_database()")).rows[0].e,
      }));
      expect(seen).toEqual({ poison: 0, encoding: "UTF8" });
    } finally {
      await poisoned.query("DROP TABLE IF EXISTS public.mf_template_poison").catch(() => {});
      await poisoned.end().catch(() => {});
    }
  });
});

function crypto_uuid(): string {
  return globalThis.crypto.randomUUID();
}

describe("shared hardening (the same preflight and trusted sessions as ManyForge Data)", () => {
  test("CREATE on the maintenance database's public schema for PUBLIC or another role refuses provisioning and changes nothing", async () => {
    const other = `mf_stranger_${randomBytes(4).toString("hex")}`;
    await asSuperuser((c) => c.query(`CREATE ROLE ${other} NOLOGIN`));
    for (const [grant, revoke] of [
      ["GRANT CREATE ON SCHEMA public TO PUBLIC", "REVOKE CREATE ON SCHEMA public FROM PUBLIC"],
      [`GRANT CREATE ON SCHEMA public TO ${other}`, `REVOKE CREATE ON SCHEMA public FROM ${other}`],
    ] as const) {
      const projectId = newProject();
      await asSuperuser((c) => c.query(grant));
      try {
        expect(await provisioner().ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "admin_role_unsafe" } });
        expect(store.get(projectId)).toBeUndefined();
        const names = deriveProjectNames(projectId);
        expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount)).toBe(0);
      } finally {
        await asSuperuser((c) => c.query(revoke));
      }
      expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
    }
  });

  test("an admin whose own login defaults (search_path, createrole_self_grant) and URL options are not the trusted ones provisions normally", async () => {
    const password = randomBytes(16).toString("hex");
    const name = `mf_aadm_${randomBytes(4).toString("hex")}`;
    await asSuperuser(async (c) => {
      await c.query(`CREATE ROLE ${name} LOGIN CREATEDB CREATEROLE PASSWORD '${password}'; GRANT CONNECT ON DATABASE postgres TO ${name}`);
      await c.query(`ALTER ROLE ${name} SET search_path = public, pg_temp, pg_catalog`);
      await c.query(`ALTER ROLE ${name} SET createrole_self_grant = 'inherit,set'`);
    });
    const url = new URL(ADMIN_URL as string);
    url.username = name;
    url.password = password;
    url.searchParams.set("options", "-c search_path=public");
    const projectId = newProject();
    const result = await provisioner(url.toString()).ensureProvisioned(projectId);
    expect(result).toMatchObject({ ok: true, alreadyReady: false });
    const names = deriveProjectNames(projectId);
    // Better Auth's migrations ran with the trusted path and still built their tables in schema auth.
    const tables = await asSuperuser((c) =>
      withClient(urlFor(SUPERUSER_URL as string, names.database), async (db) => {
        void c;
        return (await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'auth' ORDER BY 1")).rows.map((r) => r.table_name);
      }),
    );
    expect(tables).toEqual(expect.arrayContaining(["user", "session", "account", "verification"]));
    // The admin did not inherit (or gain SET on) the owner role it created.
    const own = await asSuperuser(async (c) =>
      (await c.query("SELECT a.inherit_option, a.set_option FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE g.rolname = $1 AND m.rolname = $2", [names.ownerRole, name])).rows,
    );
    expect(own.some((r) => r.inherit_option)).toBe(false);
  });
});

describe("destroy (project deletion)", () => {
  const existing = (names: { database: string; ownerRole: string; runtimeRole: string }) =>
    asSuperuser(async (c) => ({
      databases: (await c.query("SELECT datname FROM pg_database WHERE datname = $1", [names.database])).rowCount,
      roles: (await c.query("SELECT rolname FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1", [[names.ownerRole, names.runtimeRole]])).rows.map((r) => r.rolname as string),
    }));

  test("drops the project's database and both roles, ends sessions still in it, and touches no other project", async () => {
    const mine = newProject();
    const other = newProject();
    const p = provisioner();
    await p.ensureProvisioned(mine);
    await p.ensureProvisioned(other);
    const names = deriveProjectNames(mine);
    const otherNames = deriveProjectNames(other);
    const session = new Client({ connectionString: p.getRuntimeConnectionString(mine) as string });
    session.on("error", () => {});
    await session.connect();

    expect(await p.destroy(mine)).toEqual({ ok: true, projectId: mine, existed: true });

    expect(await existing(names)).toEqual({ databases: 0, roles: [] });
    await expect(session.query("SELECT 1")).rejects.toBeDefined();
    await session.end().catch(() => {});
    expect(store.get(mine)?.enabled).toBe(false); // the configuration row is the caller's to remove
    // the other project is untouched and still works
    expect(await existing(otherNames)).toEqual({ databases: 1, roles: [otherNames.ownerRole, otherNames.runtimeRole].sort() });
    expect(await withClient(p.getRuntimeConnectionString(other) as string, async (c) => (await c.query("SELECT current_user AS u")).rows[0].u)).toBe(otherNames.runtimeRole);
    // repeating is fine (this is how an interrupted deletion finishes)
    expect(await p.destroy(mine)).toEqual({ ok: true, projectId: mine, existed: true });
  });

  test("a project that never enabled auth has nothing to drop; a malformed id is refused", async () => {
    const project = newProject();
    expect(await provisioner().destroy(project)).toEqual({ ok: true, projectId: project, existed: false });
    expect(await provisioner().destroy("not-a-project")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
  });

  test("finishes after a crash that dropped the database and the runtime role but not the owner role", async () => {
    const project = newProject();
    const p = provisioner();
    await p.ensureProvisioned(project);
    const names = deriveProjectNames(project);
    await asSuperuser(async (c) => {
      await c.query(`DROP DATABASE ${quoteIdentifier(names.database)} WITH (FORCE)`);
      await c.query(`DROP ROLE ${quoteIdentifier(names.runtimeRole)}`);
    });
    expect(await existing(names)).toEqual({ databases: 0, roles: [names.ownerRole] });
    expect(await p.destroy(project)).toMatchObject({ ok: true, existed: true });
    expect(await existing(names)).toEqual({ databases: 0, roles: [] });
  });

  test("refuses, and drops nothing, when the database is not owned by the project's owner role or a role is privileged", async () => {
    const project = newProject();
    const p = provisioner();
    await p.ensureProvisioned(project);
    const names = deriveProjectNames(project);
    const expected = { databases: 1, roles: [names.ownerRole, names.runtimeRole].sort() };

    await asSuperuser((c) => c.query(`ALTER ROLE ${quoteIdentifier(names.runtimeRole)} CREATEDB`));
    expect(await p.destroy(project)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } });
    expect(await existing(names)).toEqual(expected);
    await asSuperuser((c) => c.query(`ALTER ROLE ${quoteIdentifier(names.runtimeRole)} NOCREATEDB`));

    const owner = await asSuperuser(async (c) => (await c.query("SELECT quote_ident(current_user) AS u")).rows[0].u as string);
    await asSuperuser((c) => c.query(`ALTER DATABASE ${quoteIdentifier(names.database)} OWNER TO ${owner}`));
    expect(await p.destroy(project)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "preexisting_state_unsafe" } });
    expect(await existing(names)).toEqual(expected);
    await asSuperuser((c) => c.query(`ALTER DATABASE ${quoteIdentifier(names.database)} OWNER TO ${quoteIdentifier(names.ownerRole)}`));

    expect(await p.destroy(project)).toMatchObject({ ok: true });
    expect(await existing(names)).toEqual({ databases: 0, roles: [] });
  });

  test("a provisioning run that starts after destroy does not recreate anything (auth is disabled)", async () => {
    const project = newProject();
    const p = provisioner();
    await p.ensureProvisioned(project);
    await p.destroy(project);
    const names = deriveProjectNames(project);
    expect(await p.ensureProvisioned(project)).toMatchObject({ ok: false, error: { code: "auth_disabled" } });
    expect(await existing(names)).toEqual({ databases: 0, roles: [] });
  });
});
