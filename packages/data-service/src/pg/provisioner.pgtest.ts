/**
 * Real-PostgreSQL acceptance tests for the data provisioner (ADR 0009, Block 1). Run with
 * `bun run test:pg`, which starts a disposable server and sets the two URLs below. Not part of the
 * default `bun run test`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import {
  AuthProvisioner,
  ROLE_PASSWORD_COLUMN,
  SECRET_COLUMN,
  createAuthCrypto,
  deriveProjectNames,
  type AuthCrypto,
} from "@manyforge/auth-service";
import { DeploymentStore, ProjectAuthStore, ProjectDataStore, openStorage, type Storage } from "@manyforge/storage";
import { APP_PASSWORD_COLUMN, RT_PASSWORD_COLUMN } from "../columns";
import { deriveDataNames, quoteIdentifier } from "../names";
import { DATA_SCHEMA_VERSION, DataProvisioner, type DataProvisionFailureReason, type DataProvisionerOptions } from "../provisioner";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_SUPERUSER_URL are required; use `bun run test:pg`");
}

let storage: Storage;
let authStore: ProjectAuthStore;
let store: ProjectDataStore;
let crypto: AuthCrypto;
let provisioners: DataProvisioner[];
let authProvisioners: AuthProvisioner[];

beforeEach(() => {
  storage = openStorage(":memory:");
  authStore = new ProjectAuthStore(storage.db);
  store = new ProjectDataStore(storage.db);
  crypto = createAuthCrypto({ masterKey: randomBytes(32) });
  provisioners = [];
  authProvisioners = [];
});
afterEach(async () => {
  await Promise.all([...provisioners, ...authProvisioners].map((p) => p.close()));
  storage.close();
});

function provisioner(
  databaseUrl = ADMIN_URL as string,
  extra: Pick<DataProvisionerOptions, "schemaVersion" | "lockWaitMs"> = {},
): DataProvisioner {
  const instance = new DataProvisioner({
    config: { databaseUrl },
    store,
    authStore,
    crypto,
    onFailure: (report) => console.error(`data provision failure: ${report.reason} ${report.code ?? ""}`),
    ...extra,
  });
  provisioners.push(instance);
  return instance;
}

const createProject = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;

/** Marks the project's auth `ready` in the control plane only (no auth database), enough for data's gate. */
function markAuthReady(projectId: string): void {
  const names = deriveProjectNames(projectId);
  authStore.ensureIntent(projectId, () => ({
    dbName: names.database,
    ownerRole: names.ownerRole,
    runtimeRole: names.runtimeRole,
    rolePasswordEnc: crypto.seal("x".repeat(32), { projectId, column: ROLE_PASSWORD_COLUMN }),
    secretEnc: crypto.seal("y".repeat(32), { projectId, column: SECRET_COLUMN }),
    keyVersion: crypto.keyVersion,
  }));
  authStore.markReady(projectId, 1);
}
/** A project whose auth is enabled and ready, so data may be provisioned. */
function newProject(): string {
  const id = createProject();
  markAuthReady(id);
  return id;
}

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
/** A superuser connection to the project's own database (to inspect it, or to tamper with it). */
const inProject = <T>(names: { database: string }, work: (client: Client) => Promise<T>) =>
  withClient(urlFor(SUPERUSER_URL as string, names.database), work);
const adminSql = <T>(work: (client: Client) => Promise<T>) => withClient(ADMIN_URL as string, work);

async function sqlState(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}
const stranger = () => `mf_stranger_${randomBytes(4).toString("hex")}`;
const fixed = (reason: DataProvisionFailureReason) => ({ ok: false, error: { code: "provisioning_failed", reason } }) as const;
const unsafe = fixed("preexisting_state_unsafe");

/** The provenance marker ManyForge puts on every role it creates (the role's comment). */
const marker = (projectId: string, role: string) => `manyforge-data:v1:${projectId}:${role}`;
/** A role with ManyForge's marker, created the way the provisioner creates it (role and comment in one transaction). */
async function createManagedRole(c: Client, projectId: string, role: string, definition: string): Promise<void> {
  await c.query("BEGIN");
  await c.query(`CREATE ROLE "${role}" ${definition}`);
  await c.query(`COMMENT ON ROLE "${role}" IS '${marker(projectId, role)}'`);
  await c.query("COMMIT");
}

describe("provisioning", () => {
  test("creates the database, five roles and the platform objects, and records a ready row", async () => {
    const projectId = newProject();
    const result = await provisioner().ensureProvisioned(projectId);
    expect(result).toEqual({ ok: true, projectId, schemaVersion: DATA_SCHEMA_VERSION, alreadyReady: false });
    expect(store.get(projectId)).toMatchObject({ state: "ready", enabled: true, schemaVersion: DATA_SCHEMA_VERSION, failureReason: null });

    const names = deriveDataNames(projectId);
    const seen = await asSuperuser(async (c) => ({
      database: (
        await c.query("SELECT pg_get_userbyid(datdba) AS owner, pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = $1", [names.database])
      ).rows,
      roles: (await c.query("SELECT rolname FROM pg_roles WHERE rolname LIKE $1 ORDER BY rolname", [`${names.database}%`])).rows.map((r) => r.rolname),
    }));
    expect(seen.database).toEqual([{ owner: names.ownerRole, enc: "UTF8" }]);
    expect(seen.roles).toEqual(
      [names.ownerRole, names.appRole, names.anonRole, names.userRole, names.runtimeRole].sort(),
    );
    const objects = await inProject(names, async (c) => ({
      schemas: (await c.query("SELECT nspname FROM pg_namespace WHERE nspname IN ('public', 'auth', 'manyforge') ORDER BY 1")).rows.map((r) => r.nspname),
      tables: (await c.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('public', 'auth', 'manyforge') ORDER BY 1, 2")).rows,
      functions: (await c.query("SELECT n.nspname || '.' || p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('auth', 'manyforge') ORDER BY 1")).rows.map((r) => r.f),
    }));
    expect(objects.schemas).toEqual(["auth", "manyforge", "public"]);
    expect(objects.tables).toEqual([{ table_schema: "manyforge", table_name: "migrations" }]);
    expect(objects.functions).toEqual(["auth.role", "auth.uid", "manyforge.apply"]);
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

  test("concurrent calls, across instances too, produce one database and one set of roles", async () => {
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
    const names = deriveDataNames(projectId);
    const count = await asSuperuser(async (c) => ({
      dbs: (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount,
      roles: (await c.query("SELECT 1 FROM pg_roles WHERE rolname LIKE $1", [`${names.database}_%`])).rowCount,
    }));
    expect(count).toEqual({ dbs: 1, roles: 5 });
    expect(storage.sqlite.query("SELECT count(*) AS n FROM project_data").get()).toEqual({ n: 1 });
    // The two callers ended with usable credentials from the one row.
    const rt = a.getRuntimeConnectionString(projectId) as string;
    expect(b.getRuntimeConnectionString(projectId)).toBe(rt);
    expect((await withClient(rt, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
  });

  test("several projects at once on one instance all converge, and the provisioner never holds more than its two admin connections", async () => {
    const ids = [newProject(), newProject(), newProject()];
    const p = provisioner();
    let peak = 0;
    let running = true;
    const sampler = withClient(SUPERUSER_URL as string, async (c) => {
      while (running) {
        const { rows } = await c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'manyforge-data-provisioner'");
        peak = Math.max(peak, rows[0].n);
        await Bun.sleep(5);
      }
    });
    const results = await Promise.all(ids.map((id) => p.ensureProvisioned(id)));
    running = false;
    await sampler;
    expect(results.every((r) => r.ok && !r.alreadyReady)).toBe(true);
    expect(peak).toBeGreaterThanOrEqual(1);
    // Runs are serialised: the lock session plus one login to the project database. That is the "2 admin" in the startup budget.
    expect(peak).toBeLessThanOrEqual(2);
  });

  test("data and auth databases for one project are different databases with disjoint roles", async () => {
    const projectId = createProject();
    const auth = new AuthProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store: authStore, crypto });
    authProvisioners.push(auth);
    expect(await auth.ensureProvisioned(projectId)).toMatchObject({ ok: true });
    expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
    const data = deriveDataNames(projectId);
    const authNames = deriveProjectNames(projectId);
    const databases = await asSuperuser(async (c) =>
      (await c.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[data.database, authNames.database]])).rows.map((r) => r.datname),
    );
    expect(databases).toEqual([authNames.database, data.database].sort());
  });
});

describe("data depends on auth", () => {
  test("is refused, changing nothing, while the project has no auth row", async () => {
    const projectId = createProject();
    const p = provisioner();
    expect(await p.ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "auth_not_ready" } });
    expect(store.get(projectId)).toBeUndefined();
    const names = deriveDataNames(projectId);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount)).toBe(0);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_roles WHERE rolname LIKE $1", [`${names.database}%`])).rowCount)).toBe(0);
  });

  test("is refused while auth is still provisioning or failed, and while it is disabled", async () => {
    const p = provisioner();
    const projectId = createProject();
    const names = deriveProjectNames(projectId);
    authStore.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      runtimeRole: names.runtimeRole,
      rolePasswordEnc: crypto.seal("x".repeat(32), { projectId, column: ROLE_PASSWORD_COLUMN }),
      secretEnc: crypto.seal("y".repeat(32), { projectId, column: SECRET_COLUMN }),
      keyVersion: crypto.keyVersion,
    }));
    const refused = { ok: false, error: { code: "auth_not_ready" } } as const;
    expect(authStore.get(projectId)?.state).toBe("provisioning");
    expect(await p.ensureProvisioned(projectId)).toEqual(refused);
    authStore.markFailed(projectId, "roles_failed");
    expect(await p.ensureProvisioned(projectId)).toEqual(refused);
    authStore.markProvisioning(projectId);
    authStore.markReady(projectId, 1);
    authStore.setEnabled(projectId, false);
    expect(await p.ensureProvisioned(projectId)).toEqual(refused);
    expect(store.get(projectId)).toBeUndefined();
    // Once auth is enabled and ready, data provisions.
    authStore.setEnabled(projectId, true);
    expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
  });

  test("a data project whose auth is later disabled is neither re-provisioned nor reconciled", async () => {
    const projectId = newProject();
    const p = provisioner();
    await p.ensureProvisioned(projectId);
    authStore.setEnabled(projectId, false);
    expect(await p.ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "auth_not_ready" } });
    const newer = provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 });
    expect(await newer.reconcile()).toEqual({
      attempted: 1,
      ready: [],
      failed: [{ projectId, error: { code: "auth_not_ready" } }],
    });
    // Nothing was recorded as a failure: the row stays ready, at the old version.
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: DATA_SCHEMA_VERSION });
  });

  test("a non-canonical project is refused before anything else", async () => {
    const p = provisioner();
    expect(await p.ensureProvisioned("prj_not-a-uuid")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
    expect(await p.ensureProvisioned(`prj_${globalThis.crypto.randomUUID()}`)).toEqual({ ok: false, error: { code: "auth_not_ready" } });
  });
});

describe("admin role safety (shared with auth)", () => {
  const refused = { ok: false, error: { code: "admin_role_unsafe" } } as const;

  async function adminLike(setup: (client: Client, name: string) => Promise<unknown>, attributes = "CREATEDB CREATEROLE"): Promise<string> {
    const password = randomBytes(16).toString("hex");
    const name = `mf_dadm_${randomBytes(4).toString("hex")}`;
    await asSuperuser(async (c) => {
      await c.query(`CREATE ROLE ${name} LOGIN ${attributes} PASSWORD '${password}'`);
      await setup(c, name);
    });
    const url = new URL(ADMIN_URL as string);
    url.username = name;
    url.password = password;
    return url.toString();
  }
  async function expectNothingCreated(projectId: string) {
    expect(store.get(projectId)).toBeUndefined();
    const names = deriveDataNames(projectId);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount)).toBe(0);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_roles WHERE rolname LIKE $1", [`${names.database}%`])).rowCount)).toBe(0);
  }

  test("a superuser admin is refused and nothing is created", async () => {
    const projectId = newProject();
    expect(await provisioner(SUPERUSER_URL as string).ensureProvisioned(projectId)).toEqual(refused);
    await expectNothingCreated(projectId);
  });

  test("an admin with BYPASSRLS, or without CREATEROLE, is refused", async () => {
    const bypass = await adminLike(async () => {}, "CREATEDB CREATEROLE BYPASSRLS");
    const noCreateRole = await adminLike(async () => {}, "CREATEDB");
    for (const url of [bypass, noCreateRole]) {
      const projectId = newProject();
      expect(await provisioner(url).ensureProvisioned(projectId)).toEqual(refused);
      await expectNothingCreated(projectId);
    }
  });

  test("membership of postgres (directly or through a group) or of a host-file role is refused", async () => {
    const direct = await adminLike((c, name) => c.query(`GRANT postgres TO ${name}`));
    const viaGroup = await adminLike(async (c, name) => {
      await c.query(`CREATE ROLE ${name}_g NOLOGIN`);
      await c.query(`GRANT postgres TO ${name}_g`);
      await c.query(`GRANT ${name}_g TO ${name}`);
    });
    const host = await adminLike((c, name) => c.query(`GRANT pg_read_server_files TO ${name}`));
    for (const url of [direct, viaGroup, host]) {
      const projectId = newProject();
      expect(await provisioner(url).ensureProvisioned(projectId)).toEqual(refused);
      await expectNothingCreated(projectId);
    }
  });

  test("an admin connected through SET ROLE is refused", async () => {
    const via = await adminLike(async (c, name) => {
      await c.query(`CREATE ROLE ${name}_x NOLOGIN CREATEDB CREATEROLE`);
      await c.query(`GRANT ${name}_x TO ${name}`);
    });
    const url = new URL(via);
    url.searchParams.set("options", `-c role=${url.username}_x`);
    const projectId = newProject();
    expect(await provisioner(url.toString()).ensureProvisioned(projectId)).toEqual(refused);
    await expectNothingCreated(projectId);
  });

  test("an unreachable server is reported without recording a row", async () => {
    const url = new URL(ADMIN_URL as string);
    url.port = "1";
    const projectId = newProject();
    expect(await provisioner(url.toString()).ensureProvisioned(projectId)).toEqual(fixed("postgres_unreachable"));
    expect(store.get(projectId)).toBeUndefined();
  });
});

describe("what PostgreSQL holds after provisioning (catalog checks)", () => {
  let projectId: string;
  let names: ReturnType<typeof deriveDataNames>;
  let p: DataProvisioner;
  beforeEach(async () => {
    projectId = newProject();
    names = deriveDataNames(projectId);
    p = provisioner();
    expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
  });
  const all = () => [names.ownerRole, names.appRole, names.anonRole, names.userRole, names.runtimeRole];

  test("every role has exactly the intended attributes and connection limit", async () => {
    const roles = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconnlimit, rolvaliduntil, rolconfig
             FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
          [all()],
        )
      ).rows,
    );
    const base = { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolvaliduntil: null, rolconfig: null };
    const expected = [
      { rolname: names.ownerRole, rolcanlogin: false, rolconnlimit: -1 },
      { rolname: names.appRole, rolcanlogin: true, rolconnlimit: 2 },
      { rolname: names.anonRole, rolcanlogin: false, rolconnlimit: -1 },
      { rolname: names.userRole, rolcanlogin: false, rolconnlimit: -1 },
      { rolname: names.runtimeRole, rolcanlogin: true, rolconnlimit: 3 },
    ]
      .map((role) => ({ ...role, ...base }))
      .sort((a, b) => a.rolname.localeCompare(b.rolname));
    expect(roles).toEqual(expected);
  });

  test("memberships: _rt and _app in _anon and _user with SET and no INHERIT; the admin may SET _own and _app only", async () => {
    const rows = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT g.rolname AS role, m.rolname AS member, a.inherit_option AS inherit, a.set_option AS set, a.admin_option AS admin
             FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
            WHERE g.rolname = ANY($1) OR m.rolname = ANY($1)
            ORDER BY 1, 2, 3, 4, 5`,
          [all()],
        )
      ).rows as { role: string; member: string; inherit: boolean; set: boolean; admin: boolean }[],
    );
    const adminName = new URL(ADMIN_URL as string).username;
    const byOthers = rows.filter((r) => r.member !== adminName);
    expect(byOthers).toEqual(
      [names.anonRole, names.userRole].flatMap((role) =>
        [names.appRole, names.runtimeRole].map((member) => ({ role, member, inherit: false, set: true, admin: false })),
      ).sort((a, b) => a.role.localeCompare(b.role) || a.member.localeCompare(b.member)),
    );
    const byAdmin = rows.filter((r) => r.member === adminName);
    // Nobody inherits through the admin, and only _own and _app can be switched to.
    expect(byAdmin.some((r) => r.inherit)).toBe(false);
    expect(new Set(byAdmin.filter((r) => r.set).map((r) => r.role))).toEqual(new Set([names.ownerRole, names.appRole]));
    // No role is a member of _own, and nobody but the admin holds _app or _own.
    expect(rows.some((r) => r.role === names.ownerRole && r.member !== adminName)).toBe(false);
    expect(rows.some((r) => r.role === names.appRole && r.member !== adminName)).toBe(false);
    expect(rows.some((r) => r.member === names.ownerRole)).toBe(false);
  });

  test("per-database settings exist only for _app and _rt (search_path = public); no role-level settings", async () => {
    const settings = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT r.rolname, d.datname, s.setconfig
             FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase
            WHERE r.rolname = ANY($1) ORDER BY 1`,
          [all()],
        )
      ).rows,
    );
    expect(settings).toEqual(
      [names.appRole, names.runtimeRole].sort().map((rolname) => ({ rolname, datname: names.database, setconfig: ["search_path=public"] })),
    );
  });

  test("database ACL: CONNECT for _rt, _app and the admin only; nobody else, not PUBLIC; no CREATE or TEMP for any non-owner", async () => {
    const adminName = new URL(ADMIN_URL as string).username;
    const rows = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type AS priv
             FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = $1 AND a.grantee <> d.datdba ORDER BY 1, 2`,
          [names.database],
        )
      ).rows,
    );
    expect(rows).toEqual(
      [names.appRole, names.runtimeRole, adminName].sort().map((grantee) => ({ grantee, priv: "CONNECT" })),
    );
    const privileges = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT r.rolname,
                  has_database_privilege(r.rolname, $2::name, 'CREATE') AS can_create,
                  has_database_privilege(r.rolname, $2::name, 'TEMPORARY') AS can_temp,
                  has_database_privilege(r.rolname, $2::name, 'CONNECT') AS can_connect
             FROM pg_roles r WHERE r.rolname = ANY($1) ORDER BY 1`,
          [[names.appRole, names.runtimeRole, names.anonRole, names.userRole, adminName], names.database],
        )
      ).rows,
    );
    for (const row of privileges) {
      expect(row.can_create).toBe(false);
      expect(row.can_temp).toBe(false);
      expect(row.can_connect).toBe([names.appRole, names.runtimeRole, adminName].includes(row.rolname));
    }
  });

  test("schemas: public stays with its owner and opens to _app (USAGE, CREATE) and the request roles (USAGE); auth and manyforge belong to _own", async () => {
    await inProject(names, async (c) => {
      const { rows } = await c.query(
        `SELECT n.nspname AS schema, pg_get_userbyid(n.nspowner) AS owner,
                CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
                array_agg(a.privilege_type ORDER BY a.privilege_type) AS privs
           FROM pg_namespace n, aclexplode(n.nspacl) a
          WHERE n.nspname IN ('public', 'auth', 'manyforge') AND a.grantee <> n.nspowner
          GROUP BY 1, 2, 3 ORDER BY 1, 3`,
      );
      const entry = (schema: string, grantee: string, privs: string[]) => ({ schema, owner: schema === "public" ? "pg_database_owner" : names.ownerRole, grantee, privs });
      expect(rows).toEqual(
        [
          entry("auth", names.anonRole, ["USAGE"]),
          entry("auth", names.appRole, ["USAGE"]),
          entry("auth", names.userRole, ["USAGE"]),
          entry("manyforge", names.appRole, ["USAGE"]),
          entry("public", names.anonRole, ["USAGE"]),
          entry("public", names.appRole, ["CREATE", "USAGE"]),
          entry("public", names.userRole, ["USAGE"]),
        ].sort((a, b) => a.schema.localeCompare(b.schema) || a.grantee.localeCompare(b.grantee)),
      );
      // _app is not the owner of public, and so cannot grant it onward.
      const grantOption = await c.query(
        `SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'public' AND a.is_grantable AND a.grantee <> n.nspowner`,
      );
      expect(grantOption.rowCount).toBe(0);
    });
  });

  test("auth.uid() and auth.role(): SECURITY INVOKER, STABLE, owned by _own, executable by _anon, _user and _app only", async () => {
    await inProject(names, async (c) => {
      const { rows } = await c.query(
        `SELECT p.proname, p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner) AS owner, pg_get_function_result(p.oid) AS result,
                l.lanname,
                (SELECT array_agg((CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END)::text ORDER BY a.grantee)
                   FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grantees
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
          WHERE n.nspname = 'auth' ORDER BY 1`,
      );
      expect(rows.map((r) => r.proname)).toEqual(["role", "uid"]);
      for (const row of rows) {
        expect(row).toMatchObject({ prosecdef: false, provolatile: "s", owner: names.ownerRole, result: "text", lanname: "sql" });
        expect(new Set(row.grantees)).toEqual(new Set([names.appRole, names.anonRole, names.userRole]));
      }
      for (const role of [names.anonRole, names.userRole, names.appRole]) {
        for (const fn of ["auth.uid()", "auth.role()"]) {
          expect((await c.query("SELECT has_function_privilege($1::name, $2::regprocedure, 'EXECUTE') AS ok", [role, fn])).rows[0].ok).toBe(true);
        }
      }
      expect((await c.query("SELECT has_function_privilege($1::name, 'auth.uid()'::regprocedure, 'EXECUTE') AS ok", [names.runtimeRole])).rows[0].ok).toBe(false);
      const body = (await c.query("SELECT pg_get_functiondef('auth.uid()'::regprocedure) AS def")).rows[0].def as string;
      expect(body).toContain("NULLIF(pg_catalog.current_setting('manyforge.uid', true), '')");
      const roleBody = (await c.query("SELECT pg_get_functiondef('auth.role()'::regprocedure) AS def")).rows[0].def as string;
      expect(roleBody).toContain("pg_catalog.current_setting('manyforge.role', true)");
    });
  });

  test("manyforge.apply: plpgsql, SECURITY INVOKER, owned by _own, executable by _app only", async () => {
    await inProject(names, async (c) => {
      const row = (
        await c.query(
          `SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner, l.lanname,
                  (SELECT array_agg((CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END)::text) FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS grantees,
                  pg_get_function_arguments(p.oid) AS args
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
            WHERE n.nspname = 'manyforge' AND p.proname = 'apply'`,
        )
      ).rows[0];
      expect(row).toEqual({ prosecdef: false, owner: names.ownerRole, lanname: "plpgsql", grantees: [names.appRole], args: "sql text" });
      for (const role of [names.anonRole, names.userRole, names.runtimeRole, new URL(ADMIN_URL as string).username]) {
        expect((await c.query("SELECT has_function_privilege($1::name, 'manyforge.apply(text)'::regprocedure, 'EXECUTE') AS ok", [role])).rows[0].ok).toBe(false);
      }
      expect((await c.query("SELECT has_function_privilege($1::name, 'manyforge.apply(text)'::regprocedure, 'EXECUTE') AS ok", [names.appRole])).rows[0].ok).toBe(true);
    });
  });

  test("the migrations ledger: RLS enabled and forced, owned by _own, _app has SELECT and INSERT only, two policies", async () => {
    await inProject(names, async (c) => {
      const table = (
        await c.query(
          `SELECT pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
             FROM pg_class c WHERE c.oid = 'manyforge.migrations'::regclass`,
        )
      ).rows[0];
      expect(table).toEqual({ owner: names.ownerRole, rls: true, forced: true });
      const columns = (
        await c.query(
          `SELECT column_name, data_type, is_nullable, column_default, is_identity, identity_generation
             FROM information_schema.columns WHERE table_schema = 'manyforge' AND table_name = 'migrations' ORDER BY ordinal_position`,
        )
      ).rows;
      expect(columns.map((col) => [col.column_name, col.data_type, col.is_nullable])).toEqual([
        ["id", "text", "NO"],
        ["checksum", "bytea", "NO"],
        ["applied_at", "timestamp with time zone", "NO"],
        ["seq", "bigint", "NO"],
      ]);
      expect(columns[2]?.column_default).toBe("now()");
      expect(columns[3]).toMatchObject({ is_identity: "YES", identity_generation: "ALWAYS" });
      expect((await c.query("SELECT i.indisprimary FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = 'manyforge.migrations'::regclass AND a.attname = 'id'")).rows[0]).toEqual({ indisprimary: true });
      const privs = (
        await c.query(
          `SELECT pg_get_userbyid(a.grantee) AS grantee, array_agg(a.privilege_type ORDER BY a.privilege_type) AS privs
             FROM pg_class cl, aclexplode(cl.relacl) a WHERE cl.oid = 'manyforge.migrations'::regclass AND a.grantee <> cl.relowner GROUP BY 1`,
        )
      ).rows;
      expect(privs).toEqual([{ grantee: names.appRole, privs: ["INSERT", "SELECT"] }]);
      const policies = (await c.query("SELECT polname, polcmd, polpermissive FROM pg_policy WHERE polrelid = 'manyforge.migrations'::regclass ORDER BY 1")).rows;
      expect(policies).toEqual([
        { polname: "migrations_app_insert", polcmd: "a", polpermissive: true },
        { polname: "migrations_app_select", polcmd: "r", polpermissive: true },
      ]);
    });
  });

  test("_rt holds no privilege of its own: no table, sequence, function or schema right anywhere", async () => {
    // Give the database something agent-made to hold privileges on, so the check covers more than our own objects.
    const app = p.getAppConnectionString(projectId) as string;
    await withClient(app, (c) => c.query("CREATE TABLE public.things (id serial PRIMARY KEY, body text)"));
    await inProject(names, async (c) => {
      const tables = await c.query(
        `SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'auth', 'manyforge') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND (has_any_column_privilege($1::name, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
                 OR has_table_privilege($1::name, c.oid, 'DELETE, TRUNCATE, TRIGGER'))`,
        [names.runtimeRole],
      );
      expect(tables.rows).toEqual([]);
      const sequences = await c.query(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'S'
            AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($1::name, c.oid, 'USAGE, SELECT, UPDATE') ELSE false END`,
        [names.runtimeRole],
      );
      expect(sequences.rows).toEqual([]);
      const schemas = await c.query(
        `SELECT nspname FROM pg_namespace WHERE nspname IN ('public', 'auth', 'manyforge') AND has_schema_privilege($1::name, oid, 'USAGE, CREATE')`,
        [names.runtimeRole],
      );
      expect(schemas.rows).toEqual([]);
      const functions = await c.query(
        `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('auth', 'manyforge') AND has_function_privilege($1::name, p.oid, 'EXECUTE')`,
        [names.runtimeRole],
      );
      expect(functions.rows).toEqual([]);
    });
    // ... and a bare _rt login cannot even see the objects.
    await withClient(p.getRuntimeConnectionString(projectId) as string, async (c) => {
      expect(await sqlState(c.query("SELECT 1 FROM public.things"))).toBe("42501");
      expect(await sqlState(c.query("SELECT 1 FROM manyforge.migrations"))).toBe("42501");
      expect(await sqlState(c.query("SELECT auth.uid()"))).toBe("42501");
      expect(await sqlState(c.query("CREATE TABLE public.evil (id int)"))).toBe("42501");
    });
  });

  test("default privileges: what _app creates in public gets DML (never TRUNCATE, REFERENCES, TRIGGER) for _anon and _user, and sequence USAGE, SELECT", async () => {
    const app = p.getAppConnectionString(projectId) as string;
    await withClient(app, (c) => c.query("CREATE TABLE public.notes (id serial PRIMARY KEY, body text)"));
    await inProject(names, async (c) => {
      const acl = async (oidSql: string) =>
        (
          await c.query(
            `SELECT pg_get_userbyid(a.grantee) AS grantee, array_agg(a.privilege_type ORDER BY a.privilege_type) AS privs
               FROM pg_class cl, aclexplode(cl.relacl) a WHERE cl.oid = ${oidSql}::regclass AND a.grantee <> cl.relowner GROUP BY 1 ORDER BY 1`,
          )
        ).rows;
      const dml = ["DELETE", "INSERT", "SELECT", "UPDATE"];
      expect(await acl("'public.notes'")).toEqual(
        [names.anonRole, names.userRole].sort().map((grantee) => ({ grantee, privs: dml })),
      );
      expect(await acl("'public.notes_id_seq'")).toEqual(
        [names.anonRole, names.userRole].sort().map((grantee) => ({ grantee, privs: ["SELECT", "USAGE"] })),
      );
      for (const role of [names.anonRole, names.userRole]) {
        const row = (
          await c.query(
            `SELECT has_table_privilege($1::name, 'public.notes'::regclass, 'SELECT') AS s, has_table_privilege($1::name, 'public.notes'::regclass, 'INSERT') AS i,
                    has_table_privilege($1::name, 'public.notes'::regclass, 'UPDATE') AS u, has_table_privilege($1::name, 'public.notes'::regclass, 'DELETE') AS d,
                    has_table_privilege($1::name, 'public.notes'::regclass, 'TRUNCATE') AS t, has_table_privilege($1::name, 'public.notes'::regclass, 'REFERENCES') AS r,
                    has_table_privilege($1::name, 'public.notes'::regclass, 'TRIGGER') AS g`,
            [role],
          )
        ).rows[0];
        expect(row).toEqual({ s: true, i: true, u: true, d: true, t: false, r: false, g: false });
      }
      const defaults = (
        await c.query(
          `SELECT d.defaclobjtype AS kind, pg_get_userbyid(a.grantee) AS grantee, array_agg(a.privilege_type ORDER BY a.privilege_type) AS privs
             FROM pg_default_acl d, aclexplode(d.defaclacl) a
            WHERE pg_get_userbyid(d.defaclrole) = $1 AND a.grantee <> d.defaclrole GROUP BY 1, 2 ORDER BY 1, 2`,
          [names.appRole],
        )
      ).rows;
      expect(defaults).toEqual(
        [
          ...[names.anonRole, names.userRole].sort().map((grantee) => ({ kind: "S", grantee, privs: ["SELECT", "USAGE"] })),
          ...[names.anonRole, names.userRole].sort().map((grantee) => ({ kind: "r", grantee, privs: dml })),
        ],
      );
    });
  });
});

describe("logging in and what each login can do", () => {
  let projectId: string;
  let names: ReturnType<typeof deriveDataNames>;
  let p: DataProvisioner;
  let app: string;
  let rt: string;
  beforeEach(async () => {
    projectId = newProject();
    names = deriveDataNames(projectId);
    p = provisioner();
    expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
    app = p.getAppConnectionString(projectId) as string;
    rt = p.getRuntimeConnectionString(projectId) as string;
  });

  test("the stored encrypted passwords decrypt and log in; PostgreSQL holds only SCRAM verifiers", async () => {
    const row = store.get(projectId);
    const appPassword = crypto.open(row?.appPasswordEnc as string, { projectId, column: APP_PASSWORD_COLUMN, keyVersion: row?.keyVersion as number });
    const rtPassword = crypto.open(row?.rtPasswordEnc as string, { projectId, column: RT_PASSWORD_COLUMN, keyVersion: row?.keyVersion as number });
    expect(appPassword).not.toBe(rtPassword);
    expect(new URL(app).password).toBe(appPassword);
    expect(new URL(rt).password).toBe(rtPassword);
    for (const [url, role] of [[app, names.appRole], [rt, names.runtimeRole]] as const) {
      const seen = await withClient(url, async (c) => (await c.query("SELECT current_user AS u, session_user AS s, current_database() AS d, current_setting('search_path') AS sp")).rows[0]);
      expect(seen).toEqual({ u: role, s: role, d: names.database, sp: "public" });
    }
    const stored = await asSuperuser(async (c) =>
      (await c.query<{ rolname: string; rolpassword: string }>("SELECT rolname, rolpassword FROM pg_authid WHERE rolname = ANY($1)", [[names.appRole, names.runtimeRole]])).rows,
    );
    for (const { rolpassword } of stored) {
      expect(rolpassword.startsWith("SCRAM-SHA-256$4096:")).toBe(true);
      expect(rolpassword).not.toContain(appPassword);
      expect(rolpassword).not.toContain(rtPassword);
    }
    const bytes = JSON.stringify(storage.sqlite.query("SELECT * FROM project_data").all());
    expect(bytes).not.toContain(appPassword);
    expect(bytes).not.toContain(rtPassword);
    // The two passwords are sealed under different labels: neither opens as the other.
    expect(() => crypto.open(row?.appPasswordEnc as string, { projectId, column: RT_PASSWORD_COLUMN, keyVersion: 1 })).toThrow();
  });

  test("a wrong password and the other role's password are refused", async () => {
    const wrong = new URL(app);
    wrong.password = new URL(rt).password;
    expect(await sqlState(withClient(wrong.toString(), (c) => c.query("SELECT 1")))).toBe("28P01");
  });

  test("RESET ROLE on an _app login stays _app; _app can switch to the request roles but never to _own", async () => {
    await withClient(app, async (c) => {
      await c.query("RESET ROLE");
      expect((await c.query("SELECT current_user AS u")).rows[0].u).toBe(names.appRole);
      await c.query(`SET ROLE ${quoteIdentifier(names.anonRole)}`);
      expect((await c.query("SELECT current_user AS u, session_user AS s")).rows[0]).toEqual({ u: names.anonRole, s: names.appRole });
      await c.query("RESET ROLE");
      expect((await c.query("SELECT current_user AS u")).rows[0].u).toBe(names.appRole);
      expect(await sqlState(c.query(`SET ROLE ${quoteIdentifier(names.ownerRole)}`))).toBe("42501");
      expect(await sqlState(c.query("SET ROLE postgres"))).toBe("42501");
      expect((await c.query("SELECT current_user AS u")).rows[0].u).toBe(names.appRole);
    });
  });

  test("_app cannot CREATE EXTENSION, CREATE SCHEMA or create temporary tables, nor create in auth or manyforge", async () => {
    await withClient(app, async (c) => {
      expect(await sqlState(c.query("CREATE EXTENSION pg_trgm"))).toBe("42501");
      expect(await sqlState(c.query("CREATE SCHEMA mine"))).toBe("42501");
      expect(await sqlState(c.query("CREATE TEMP TABLE scratch (id int)"))).toBe("42501");
      expect(await sqlState(c.query("CREATE TEMPORARY TABLE scratch (id int)"))).toBe("42501");
      expect(await sqlState(c.query("CREATE TABLE auth.mine (id int)"))).toBe("42501");
      expect(await sqlState(c.query("CREATE TABLE manyforge.mine (id int)"))).toBe("42501");
      expect(await sqlState(c.query("CREATE FUNCTION auth.uid2() RETURNS int LANGUAGE sql AS 'SELECT 1'"))).toBe("42501");
      expect(await sqlState(c.query("CREATE ROLE sneaky"))).toBe("42501");
      expect(await sqlState(c.query("CREATE DATABASE sneaky"))).toBe("42501");
      // Nor can it change a managed role's provenance marker or credentials.
      expect(await sqlState(c.query(`COMMENT ON ROLE ${quoteIdentifier(names.runtimeRole)} IS 'forged'`))).toBe("42501");
      expect(await sqlState(c.query(`ALTER ROLE ${quoteIdentifier(names.runtimeRole)} PASSWORD 'x'`))).toBe("42501");
      // (A role may change its OWN settings and password: that is PostgreSQL's ordinary self-service, covered by recoverCredentials below.)
      expect(await sqlState(c.query(`ALTER SCHEMA public OWNER TO ${quoteIdentifier(names.appRole)}`))).toBe("42501");
      expect(await sqlState(c.query("DROP SCHEMA public CASCADE"))).toBe("42501");
      // Without the grant option a GRANT only warns; what matters is that it changed nothing (checked below).
      await c.query("GRANT CREATE ON SCHEMA public TO PUBLIC");
    });
    // _app cannot hand out access to anything it does not own.
    await inProject(names, async (c) => {
      const anyone = await c.query("SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'public' AND a.grantee = 0");
      expect(anyone.rowCount).toBe(0);
      const onward = await c.query("SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'public' AND a.grantee <> n.nspowner AND pg_get_userbyid(a.grantee) <> ALL ($1::text[])", [[names.appRole, names.anonRole, names.userRole]]);
      expect(onward.rowCount).toBe(0);
    });
  });

  test("_app can create tables in public; _anon and _user get DML on them automatically, and cannot truncate", async () => {
    await withClient(app, async (c) => {
      await c.query("CREATE TABLE public.todos (id serial PRIMARY KEY, user_id text NOT NULL DEFAULT auth.uid(), title text NOT NULL)");
      await c.query("ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY");
      await c.query("ALTER TABLE public.todos FORCE ROW LEVEL SECURITY");
      await c.query("CREATE POLICY own_rows ON public.todos FOR ALL TO " + quoteIdentifier(names.userRole) + " USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()))");
    });
    // The way Block 2 uses it: a bare _rt connection opts into a request role per transaction.
    await withClient(rt, async (c) => {
      const asUser = async (uid: string, work: () => Promise<void>) => {
        await c.query("BEGIN");
        try {
          await c.query(`SET LOCAL ROLE ${quoteIdentifier(names.userRole)}`);
          await c.query("SELECT set_config('manyforge.uid', $1, true), set_config('manyforge.role', 'authenticated', true)", [uid]);
          await work();
        } finally {
          await c.query("ROLLBACK");
        }
      };
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE ${quoteIdentifier(names.userRole)}`);
      await c.query("SELECT set_config('manyforge.uid', 'alice', true)");
      expect((await c.query("INSERT INTO public.todos (title) VALUES ('a') RETURNING user_id, id")).rows[0]).toMatchObject({ user_id: "alice" });
      // A row for someone else violates the WITH CHECK policy.
      await c.query("SAVEPOINT s");
      expect(await sqlState(c.query("INSERT INTO public.todos (user_id, title) VALUES ('bob', 'sneaky')"))).toBe("42501");
      await c.query("ROLLBACK TO s");
      await c.query("COMMIT");

      await asUser("alice", async () => {
        expect((await c.query("SELECT title FROM public.todos")).rows).toEqual([{ title: "a" }]);
      });
      await asUser("bob", async () => {
        expect((await c.query("SELECT title FROM public.todos")).rows).toEqual([]);
        expect((await c.query("DELETE FROM public.todos")).rowCount).toBe(0);
      });
      // TRUNCATE is never granted, and neither is anything outside DML.
      await asUser("alice", async () => {
        expect(await sqlState(c.query("TRUNCATE public.todos"))).toBe("42501");
      });
      // The anonymous role has DML privileges on the table, but no policy admits it: default deny.
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE ${quoteIdentifier(names.anonRole)}`);
      expect((await c.query("SELECT title FROM public.todos")).rows).toEqual([]);
      expect(await sqlState(c.query("INSERT INTO public.todos (user_id, title) VALUES ('x', 'y')"))).toBe("42501");
      await c.query("ROLLBACK");
      // Back on the bare login nothing is visible.
      expect(await sqlState(c.query("SELECT 1 FROM public.todos"))).toBe("42501");
    });
  });

  test("auth.uid() and auth.role() are NULL when unset (or empty) and read the transaction-local setting", async () => {
    await withClient(app, async (c) => {
      expect((await c.query("SELECT auth.uid() AS uid, auth.role() AS role")).rows[0]).toEqual({ uid: null, role: null });
      await c.query("BEGIN");
      await c.query("SELECT set_config('manyforge.uid', 'user-1', true), set_config('manyforge.role', 'authenticated', true)");
      expect((await c.query("SELECT auth.uid() AS uid, auth.role() AS role")).rows[0]).toEqual({ uid: "user-1", role: "authenticated" });
      await c.query("COMMIT");
      // set_config(..., true) is transaction-local: nothing leaks to the next transaction on the same connection.
      expect((await c.query("SELECT auth.uid() AS uid, auth.role() AS role")).rows[0]).toEqual({ uid: null, role: null });
      // An empty value (what a reset custom setting reads as) is NULL, not an empty-string identity.
      await c.query("BEGIN");
      await c.query("SELECT set_config('manyforge.uid', '', true)");
      expect((await c.query("SELECT auth.uid() AS uid")).rows[0]).toEqual({ uid: null });
      await c.query("ROLLBACK");
    });
    // Same through the request roles of a bare _rt connection.
    await withClient(rt, async (c) => {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE ${quoteIdentifier(names.anonRole)}`);
      expect((await c.query("SELECT auth.uid() AS uid")).rows[0]).toEqual({ uid: null });
      await c.query("SELECT set_config('manyforge.uid', 'u2', true)");
      expect((await c.query("SELECT auth.uid() AS uid")).rows[0]).toEqual({ uid: "u2" });
      await c.query("ROLLBACK");
    });
  });

  test("the ledger is append-only for _app: SELECT and INSERT work, UPDATE, DELETE and TRUNCATE are denied, and so is changing it", async () => {
    await withClient(app, async (c) => {
      await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001_init', '\\x01'), ('0002_more', '\\x02')");
      const rows = (await c.query("SELECT id, encode(checksum, 'hex') AS sum, seq::int AS seq, applied_at IS NOT NULL AS stamped FROM manyforge.migrations ORDER BY seq")).rows;
      expect(rows).toEqual([
        { id: "0001_init", sum: "01", seq: 1, stamped: true },
        { id: "0002_more", sum: "02", seq: 2, stamped: true },
      ]);
      expect(await sqlState(c.query("UPDATE manyforge.migrations SET checksum = '\\x03'"))).toBe("42501");
      expect(await sqlState(c.query("DELETE FROM manyforge.migrations"))).toBe("42501");
      expect(await sqlState(c.query("TRUNCATE manyforge.migrations"))).toBe("42501");
      expect(await sqlState(c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001_init', '\\x09')"))).toBe("23505");
      expect(await sqlState(c.query("INSERT INTO manyforge.migrations (id, checksum, seq) VALUES ('0003', '\\x03', 99)"))).toBe("428C9");
      // The ledger itself is not _app's to alter, or to strip of its protections.
      expect(await sqlState(c.query("ALTER TABLE manyforge.migrations DISABLE ROW LEVEL SECURITY"))).toBe("42501");
      expect(await sqlState(c.query("ALTER TABLE manyforge.migrations NO FORCE ROW LEVEL SECURITY"))).toBe("42501");
      expect(await sqlState(c.query("DROP POLICY migrations_app_insert ON manyforge.migrations"))).toBe("42501");
      expect(await sqlState(c.query("DROP TABLE manyforge.migrations"))).toBe("42501");
      await c.query("GRANT UPDATE, DELETE ON manyforge.migrations TO PUBLIC"); // only a warning: no grant option
      expect((await c.query("SELECT count(*)::int AS n FROM manyforge.migrations")).rows[0].n).toBe(2);
    });
    await inProject(names, async (c) => {
      const grants = await c.query("SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'manyforge.migrations'::regclass AND a.grantee <> c.relowner AND (a.grantee = 0 OR a.privilege_type NOT IN ('SELECT', 'INSERT'))");
      expect(grants.rowCount).toBe(0);
    });
    // Nobody else can touch it.
    await withClient(rt, async (c) => {
      expect(await sqlState(c.query("SELECT 1 FROM manyforge.migrations"))).toBe("42501");
      for (const statement of ["SELECT 1 FROM manyforge.migrations", "INSERT INTO manyforge.migrations (id, checksum) VALUES ('x', '\\x00')"]) {
        for (const role of [names.userRole, names.anonRole]) {
          await c.query("BEGIN");
          await c.query(`SET LOCAL ROLE ${quoteIdentifier(role)}`);
          expect(await sqlState(c.query(statement))).toBe("42501");
          await c.query("ROLLBACK");
        }
      }
    });
  });

  test("manyforge.apply is executable only by _app, runs SQL as the caller, and cannot end the transaction", async () => {
    await withClient(app, async (c) => {
      await c.query("SELECT manyforge.apply('CREATE TABLE public.applied (id int)')");
      expect((await c.query("SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'public.applied'::regclass")).rows[0].owner).toBe(names.appRole);
      // SECURITY INVOKER: it cannot do more than _app itself can.
      expect(await sqlState(c.query("SELECT manyforge.apply('CREATE SCHEMA sneaky')"))).toBe("42501");
      expect(await sqlState(c.query("SELECT manyforge.apply('CREATE TABLE manyforge.sneaky (id int)')"))).toBe("42501");
      expect(await sqlState(c.query("SELECT manyforge.apply('UPDATE manyforge.migrations SET checksum = checksum')"))).toBe("42501");
      // It cannot end the surrounding transaction, so a migration cannot commit its way out of the post-check.
      await c.query("BEGIN");
      await c.query("SELECT manyforge.apply('CREATE TABLE public.inside (id int)')");
      // PL/pgSQL refuses transaction control in EXECUTE (0A000 feature_not_supported on PostgreSQL 17.x).
      for (const control of ["COMMIT", "ROLLBACK", "END", "ABORT"]) {
        await c.query("SAVEPOINT before_control");
        expect(await sqlState(c.query(`SELECT manyforge.apply('${control}')`))).toBe("0A000");
        await c.query("ROLLBACK TO before_control");
      }
      // The transaction is still the caller's, with the earlier work in it, and the caller can still roll it back.
      expect((await c.query("SELECT to_regclass('public.inside') IS NOT NULL AS t")).rows[0].t).toBe(true);
      await c.query("ROLLBACK");
      expect((await c.query("SELECT to_regclass('public.inside') AS t")).rows[0].t).toBeNull();
    });
    await withClient(rt, async (c) => {
      expect(await sqlState(c.query("SELECT manyforge.apply('SELECT 1')"))).toBe("42501");
      for (const role of [names.anonRole, names.userRole]) {
        await c.query("BEGIN");
        await c.query(`SET LOCAL ROLE ${quoteIdentifier(role)}`);
        expect(await sqlState(c.query("SELECT manyforge.apply('SELECT 1')"))).toBe("42501");
        await c.query("ROLLBACK");
      }
    });
  });

  test("_rt may switch to _anon and _user, but not to _app, _own or any other role", async () => {
    await withClient(rt, async (c) => {
      for (const role of [names.anonRole, names.userRole]) {
        await c.query("BEGIN");
        await c.query(`SET LOCAL ROLE ${quoteIdentifier(role)}`);
        expect((await c.query("SELECT current_user AS u, session_user AS s")).rows[0]).toEqual({ u: role, s: names.runtimeRole });
        await c.query("ROLLBACK");
      }
      for (const forbidden of [quoteIdentifier(names.appRole), quoteIdentifier(names.ownerRole), "postgres", new URL(ADMIN_URL as string).username]) {
        expect(await sqlState(c.query(`SET ROLE ${forbidden}`))).toBe("42501");
      }
      expect((await c.query("SELECT current_user AS u")).rows[0].u).toBe(names.runtimeRole);
    });
  });

  test("_rt is capped at 3 connections and _app at 2", async () => {
    for (const [url, limit] of [[rt, 3], [app, 2]] as const) {
      const clients = Array.from({ length: limit }, () => new Client({ connectionString: url }));
      try {
        for (const c of clients) {
          c.on("error", () => {});
          await c.connect();
        }
        expect(await sqlState(withClient(url, (c) => c.query("SELECT 1")))).toBe("53300");
      } finally {
        await Promise.all(clients.map((c) => c.end().catch(() => {})));
      }
    }
  });

  test("_rt and _app can connect to nothing but their own database: not the project's auth database, not another project's data", async () => {
    // A project with a real auth database (mfa_<h>) next to its data database, and a second data project.
    const both = createProject();
    const auth = new AuthProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store: authStore, crypto });
    authProvisioners.push(auth);
    expect(await auth.ensureProvisioned(both)).toMatchObject({ ok: true, alreadyReady: false });
    const mine = provisioner();
    expect(await mine.ensureProvisioned(both)).toMatchObject({ ok: true });
    const other = newProject();
    expect(await provisioner().ensureProvisioned(other)).toMatchObject({ ok: true });
    const authName = deriveProjectNames(both).database;
    const otherNames = deriveDataNames(other);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [authName])).rowCount)).toBe(1);
    for (const url of [mine.getAppConnectionString(both) as string, mine.getRuntimeConnectionString(both) as string]) {
      for (const database of [authName, otherNames.database]) {
        const into = new URL(url);
        into.pathname = `/${database}`;
        expect(await sqlState(withClient(into.toString(), (c) => c.query("SELECT 1")))).toBe("42501");
      }
    }
    // The other project's role names with this project's passwords fail authentication.
    const spoof = new URL(mine.getRuntimeConnectionString(both) as string);
    spoof.pathname = `/${otherNames.database}`;
    spoof.username = otherNames.runtimeRole;
    expect(await sqlState(withClient(spoof.toString(), (c) => c.query("SELECT 1")))).toBe("28P01");
    // And the other direction: the auth runtime role cannot enter the data database.
    const authRuntime = auth.getRuntimeConnectionString(both) as string;
    const intoData = new URL(authRuntime);
    intoData.pathname = `/${deriveDataNames(both).database}`;
    expect(await sqlState(withClient(intoData.toString(), (c) => c.query("SELECT 1")))).toBe("42501");
  });

  test("the admin keeps its way in: it can connect to the database and SET ROLE _own", async () => {
    await withClient(urlFor(ADMIN_URL as string, names.database), async (c) => {
      await c.query(`SET ROLE ${quoteIdentifier(names.ownerRole)}`);
      expect((await c.query("SELECT current_user AS u")).rows[0].u).toBe(names.ownerRole);
    });
  });
});

describe("pre-existing roles, databases and objects", () => {
  const roleKeys = ["ownerRole", "appRole", "anonRole", "userRole", "runtimeRole"] as const;
  const loginRole = (key: (typeof roleKeys)[number]) => (key === "appRole" || key === "runtimeRole" ? "LOGIN" : "NOLOGIN");

  for (const key of roleKeys) {
    test(`an unmarked ${key}, even a clean one, is never adopted, and nothing else is created`, async () => {
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      await adminSql((c) => c.query(`CREATE ROLE "${names[key]}" ${loginRole(key)}`));
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
      expect(store.get(projectId)).toMatchObject({ state: "failed", failureReason: "preexisting_state_unsafe" });
      expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount)).toBe(0);
      // The role was left exactly as found: no password was set on it.
      const stored = await asSuperuser(async (c) => (await c.query("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [names[key]])).rows[0]);
      expect(stored.rolpassword).toBeNull();
    });

    test(`a role whose marker names another project or another role is not ours`, async () => {
      const projectId = newProject();
      const other = createProject();
      const names = deriveDataNames(projectId);
      await adminSql(async (c) => {
        await c.query(`CREATE ROLE "${names[key]}" ${loginRole(key)}`);
        await c.query(`COMMENT ON ROLE "${names[key]}" IS '${marker(other, names[key])}'`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
    });

    test(`a managed ${key} that is a member of another role is refused`, async () => {
      const projectId = newProject();
      const name = deriveDataNames(projectId)[key];
      const group = stranger();
      await adminSql(async (c) => {
        await c.query(`CREATE ROLE ${group} NOLOGIN`);
        await createManagedRole(c, projectId, name, loginRole(key));
        await c.query(`GRANT ${group} TO "${name}"`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
      expect(store.get(projectId)).toMatchObject({ state: "failed", failureReason: "preexisting_state_unsafe" });
    });

    test(`a managed ${key} that was granted to another role is refused`, async () => {
      const projectId = newProject();
      const name = deriveDataNames(projectId)[key];
      const member = stranger();
      await adminSql(async (c) => {
        await createManagedRole(c, projectId, name, loginRole(key));
        await c.query(`CREATE ROLE ${member} NOLOGIN`);
        await c.query(`GRANT "${name}" TO ${member}`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
    });

    test(`a managed ${key} that was granted to another role WITH ADMIN OPTION is refused`, async () => {
      const projectId = newProject();
      const name = deriveDataNames(projectId)[key];
      const member = stranger();
      await adminSql(async (c) => {
        await createManagedRole(c, projectId, name, loginRole(key));
        await c.query(`CREATE ROLE ${member} NOLOGIN`);
        await c.query(`GRANT "${name}" TO ${member} WITH ADMIN OPTION`);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
    });

    const isLogin = key === "appRole" || key === "runtimeRole";
    const isRequest = key === "anonRole" || key === "userRole";
    const expectation = isLogin
      ? "repaired (known managed login role)"
      : isRequest
        ? "settings repaired, an expiry refused (request role)"
        : "refused (the owner role fails closed)";
    test(`a managed ${key} with role-level settings, an expiry or foreign per-database settings: ${expectation}`, async () => {
      type Variant = {
        readonly label: string;
        readonly kind: "setting" | "expiry";
        readonly sql: (role: string, database: string) => string;
        readonly needsDatabase: boolean;
      };
      const variants: Variant[] = [
        { label: "role setting", kind: "setting", sql: (n) => `ALTER ROLE "${n}" SET work_mem = '1GB'`, needsDatabase: false },
        { label: "global search_path equal to ours", kind: "setting", sql: (n) => `ALTER ROLE "${n}" SET search_path = public`, needsDatabase: false },
        { label: "expiry", kind: "expiry", sql: (n) => `ALTER ROLE "${n}" VALID UNTIL '2999-01-01'`, needsDatabase: false },
        { label: "other database", kind: "setting", sql: (n) => `ALTER ROLE "${n}" IN DATABASE postgres SET work_mem = '1GB'`, needsDatabase: false },
        // In this project's database the login roles keep only search_path = public; _own, _anon and _user keep nothing.
        { label: "wrong search_path here", kind: "setting", sql: (n, d) => `ALTER ROLE "${n}" IN DATABASE "${d}" SET search_path = auth`, needsDatabase: true },
        { label: "the login roles' search_path here", kind: "setting", sql: (n, d) => `ALTER ROLE "${n}" IN DATABASE "${d}" SET search_path = public`, needsDatabase: true },
      ];
      for (const variant of variants) {
        const projectId = newProject();
        const names = deriveDataNames(projectId);
        await adminSql(async (c) => {
          await createManagedRole(c, projectId, names[key], loginRole(key));
          if (!variant.needsDatabase) return;
          // A setting may only name a database that exists: pre-seed one owned by the project's (managed) owner role.
          if (key !== "ownerRole") await createManagedRole(c, projectId, names.ownerRole, "NOLOGIN");
          await c.query(`GRANT "${names.ownerRole}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
          await c.query(`CREATE DATABASE "${names.database}" OWNER "${names.ownerRole}" TEMPLATE template0`);
        });
        await adminSql((c) => c.query(variant.sql(names[key], names.database)));
        const p = provisioner();
        const repaired = isLogin || (isRequest && variant.kind === "setting");
        if (!repaired) {
          expect(await p.ensureProvisioned(projectId), `${key}: ${variant.label}`).toEqual(unsafe);
          continue;
        }
        expect(await p.ensureProvisioned(projectId), `${key}: ${variant.label}`).toMatchObject({ ok: true });
        const seen = await asSuperuser(async (c) => ({
          settings: (await c.query("SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1", [names[key]])).rows,
          expiry: (await c.query("SELECT rolvaliduntil FROM pg_roles WHERE rolname = $1", [names[key]])).rows[0].rolvaliduntil,
        }));
        // Login roles keep exactly their own search_path in this database; a request role keeps no setting at all.
        expect(seen.settings, `${key}: ${variant.label}`).toEqual(isLogin ? [{ datname: names.database, setconfig: ["search_path=public"] }] : []);
        expect(seen.expiry === null || String(seen.expiry) === "Infinity").toBe(true);
        if (isLogin) {
          // The stored password was (re)applied: the login works.
          const url = key === "appRole" ? p.getAppConnectionString(projectId) : p.getRuntimeConnectionString(projectId);
          expect((await withClient(url as string, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
        }
      }
    });
  }

  test("a managed role with attributes the admin may change is converged to the required ones", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    await adminSql((c) => createManagedRole(c, projectId, names.anonRole, "NOLOGIN CREATEDB CREATEROLE CONNECTION LIMIT 7"));
    expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
    const role = await asSuperuser(async (c) => (await c.query("SELECT rolcreatedb, rolcreaterole, rolconnlimit FROM pg_roles WHERE rolname = $1", [names.anonRole])).rows[0]);
    expect(role).toEqual({ rolcreatedb: false, rolcreaterole: false, rolconnlimit: -1 });
  });

  test("a role with an attribute the admin cannot change (BYPASSRLS, REPLICATION, SUPERUSER) is refused: unmarked as unknown, marked as a failed convergence", async () => {
    for (const attributes of ["NOLOGIN BYPASSRLS", "NOLOGIN REPLICATION", "NOLOGIN SUPERUSER"]) {
      // Unmarked (created by a superuser, nobody's marker): never adopted.
      const unknown = newProject();
      const unknownNames = deriveDataNames(unknown);
      await asSuperuser((c) => c.query(`CREATE ROLE "${unknownNames.userRole}" ${attributes}`));
      expect(await provisioner().ensureProvisioned(unknown)).toEqual(unsafe);
      // Marked, but the admin neither administers it nor may touch those attributes.
      const marked = newProject();
      const names = deriveDataNames(marked);
      await asSuperuser(async (c) => {
        await c.query(`CREATE ROLE "${names.userRole}" ${attributes}`);
        await c.query(`COMMENT ON ROLE "${names.userRole}" IS '${marker(marked, names.userRole)}'`);
      });
      expect(await provisioner().ensureProvisioned(marked)).toEqual(fixed("roles_failed"));
      expect(store.get(marked)).toMatchObject({ state: "failed", failureReason: "roles_failed" });
      expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount)).toBe(0); // it never got as far as a database
    }
  });

  /** What a half-finished earlier run (or a squatter) could have left: the owner role and the database. */
  async function preseed(projectId: string, work: (names: ReturnType<typeof deriveDataNames>, other: string) => Promise<unknown>) {
    const names = deriveDataNames(projectId);
    const other = stranger();
    await adminSql(async (c) => {
      await c.query(`CREATE ROLE ${other} NOLOGIN`);
      await createManagedRole(c, projectId, names.ownerRole, "NOLOGIN");
      await c.query(`GRANT "${names.ownerRole}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await c.query(`CREATE DATABASE "${names.database}" OWNER "${names.ownerRole}" TEMPLATE template0`);
    });
    await work(names, other);
  }

  test("a database whose ACL names a third party is refused, and the failed run changed nothing inside it", async () => {
    const projectId = newProject();
    await preseed(projectId, (names, other) =>
      adminSql(async (c) => {
        await c.query("BEGIN");
        await c.query(`SET LOCAL ROLE "${names.ownerRole}"`);
        await c.query(`GRANT CONNECT ON DATABASE "${names.database}" TO ${other}`);
        await c.query("COMMIT");
      }),
    );
    expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
    expect(store.get(projectId)?.state).toBe("failed");
    // The run stopped at the database grants (rolled back as a whole), so nothing was built inside the database,
    // and the database is left CLOSED to connections: it never accepted anyone while its ACLs were unsettled.
    const names = deriveDataNames(projectId);
    expect(await asSuperuser(async (c) => (await c.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [names.database])).rows[0])).toEqual({ datallowconn: false });
    expect(await sqlState(withClient(urlFor(ADMIN_URL as string, names.database), (c) => c.query("SELECT 1")))).toBe("55000"); // object_not_in_prerequisite_state: the database does not allow connections
  });

  test("a database ACL that gave _app CREATE or TEMP is converged back to CONNECT only", async () => {
    const projectId = newProject();
    await preseed(projectId, async (names) => {
      // _app does not exist yet; create it as ManyForge would, then over-grant it.
      await adminSql(async (c) => {
        await createManagedRole(c, projectId, names.appRole, "LOGIN CONNECTION LIMIT 2");
        await c.query("BEGIN");
        await c.query(`SET LOCAL ROLE "${names.ownerRole}"`);
        await c.query(`GRANT CREATE, TEMP, CONNECT ON DATABASE "${names.database}" TO "${names.appRole}"`);
        await c.query("COMMIT");
      });
    });
    expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
    const names = deriveDataNames(projectId);
    const row = await asSuperuser(async (c) =>
      (await c.query("SELECT has_database_privilege($1::name, $2::name, 'CREATE') AS c, has_database_privilege($1::name, $2::name, 'TEMP') AS t, has_database_privilege($1::name, $2::name, 'CONNECT') AS n", [names.appRole, names.database])).rows[0],
    );
    expect(row).toEqual({ c: false, t: false, n: true });
  });

  test("a public schema, auth schema or ledger with a third party in its ACL is refused and rolled back as a whole", async () => {
    for (const grant of [
      (other: string) => `GRANT USAGE ON SCHEMA public TO ${other}`,
      (other: string) => `GRANT CREATE ON SCHEMA public TO ${other}`,
    ]) {
      const projectId = newProject();
      await preseed(projectId, (names, other) => inProject(names, (c) => c.query(grant(other))));
      expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
      const names = deriveDataNames(projectId);
      // Nothing of the platform SQL stayed behind: it all ran in one transaction.
      const left = await inProject(names, async (c) =>
        (await c.query("SELECT nspname FROM pg_namespace WHERE nspname IN ('auth', 'manyforge')")).rowCount,
      );
      expect(left).toBe(0);
    }
    const projectId = newProject();
    await preseed(projectId, (names, other) =>
      inProject(names, async (c) => {
        await c.query(`CREATE SCHEMA auth AUTHORIZATION "${names.ownerRole}"`);
        await c.query(`GRANT USAGE ON SCHEMA auth TO ${other}`);
      }),
    );
    expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
  });

  test("a database owned by the project's managed owner role, with a clean auth schema, is adopted", async () => {
    const projectId = newProject();
    await preseed(projectId, (names) =>
      inProject(names, (c) => c.query(`CREATE SCHEMA auth AUTHORIZATION "${names.ownerRole}"`)),
    );
    const p = provisioner();
    expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
    // The adopted objects carry exactly what a fresh run gives them: the helper works for _app.
    const uid = await withClient(p.getAppConnectionString(projectId) as string, async (c) => (await c.query("SELECT auth.uid() AS uid")).rows[0]);
    expect(uid).toEqual({ uid: null });
  });

  test("a third party granted on the ledger, on a helper function, or given a policy is refused until removed", async () => {
    await refusedThenRepaired(
      (c, _n, other) => c.query(`GRANT SELECT ON manyforge.migrations TO ${other}`),
      (c, _n, other) => c.query(`REVOKE SELECT ON manyforge.migrations FROM ${other}`),
    );
    await refusedThenRepaired(
      (c, _n, other) => c.query(`GRANT EXECUTE ON FUNCTION auth.uid() TO ${other}`),
      (c, _n, other) => c.query(`REVOKE EXECUTE ON FUNCTION auth.uid() FROM ${other}`),
    );
    await refusedThenRepaired(
      (c, _n, other) => c.query(`GRANT EXECUTE ON FUNCTION manyforge.apply(text) TO ${other}`),
      (c, _n, other) => c.query(`REVOKE EXECUTE ON FUNCTION manyforge.apply(text) FROM ${other}`),
    );
    await refusedThenRepaired(
      (c) => c.query("CREATE POLICY evil ON manyforge.migrations FOR SELECT TO PUBLIC USING (true)"),
      (c) => c.query("DROP POLICY evil ON manyforge.migrations"),
    );
    await refusedThenRepaired(
      (c, _n, other) => c.query(`GRANT USAGE ON SCHEMA manyforge TO ${other}`),
      (c, _n, other) => c.query(`REVOKE USAGE ON SCHEMA manyforge FROM ${other}`),
    );
  });

  test("a default privilege that names a third party, or grants TRUNCATE, is refused until removed", async () => {
    await refusedThenRepaired(
      (c, names, other) => c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${names.appRole}" IN SCHEMA public GRANT SELECT ON TABLES TO ${other}`),
      (c, names, other) => c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${names.appRole}" IN SCHEMA public REVOKE SELECT ON TABLES FROM ${other}`),
    );
    await refusedThenRepaired(
      // A default for every schema, granting more than DML to a request role.
      (c, names) => c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${names.appRole}" GRANT TRUNCATE ON TABLES TO "${names.anonRole}"`),
      (c, names) => c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${names.appRole}" REVOKE TRUNCATE ON TABLES FROM "${names.anonRole}"`),
    );
  });

  test("the owner role altered behind our back (a role setting), or a membership of any managed role, is refused on the next run", async () => {
    await refusedThenRepaired(
      (c, names) => c.query(`ALTER ROLE "${names.ownerRole}" SET work_mem = '1GB'`),
      (c, names) => c.query(`ALTER ROLE "${names.ownerRole}" RESET work_mem`),
    );
    await refusedThenRepaired(
      (c, names, other) => c.query(`GRANT ${other} TO "${names.runtimeRole}"`),
      (c, names, other) => c.query(`REVOKE ${other} FROM "${names.runtimeRole}"`),
    );
    await refusedThenRepaired(
      (c, names, other) => c.query(`GRANT "${names.appRole}" TO ${other}`),
      (c, names, other) => c.query(`REVOKE "${names.appRole}" FROM ${other}`),
    );
  });

  test("a membership granted by someone else with INHERIT cannot be converged by the admin and is refused until removed", async () => {
    await refusedThenRepaired(
      async (c, names) => {
        // A superuser's grant is a separate row from the admin's (a different grantor), and inherits.
        await c.query(`GRANT "${names.anonRole}" TO "${names.runtimeRole}" WITH INHERIT TRUE`);
        const bare = (await c.query("SELECT pg_has_role($1::name, $2::name, 'USAGE') AS inherits", [names.runtimeRole, names.anonRole])).rows[0];
        expect(bare.inherits).toBe(true); // the drift is real: _rt would hold _anon's privileges without opting in
      },
      async (c, names) => {
        await c.query(`REVOKE "${names.anonRole}" FROM "${names.runtimeRole}" GRANTED BY postgres`);
        const after = (await c.query("SELECT pg_has_role($1::name, $2::name, 'USAGE') AS inherits, pg_has_role($1::name, $2::name, 'SET') AS can_set", [names.runtimeRole, names.anonRole])).rows[0];
        expect(after).toEqual({ inherits: false, can_set: true });
      },
    );
  });
});

describe("reconcile", () => {
  test("completes a row left in provisioning with nothing yet created", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    // The intent row is written first, so a crash right after it leaves exactly this.
    expect(
      store.ensureIntent(projectId, () => ({
        dbName: names.database,
        ownerRole: names.ownerRole,
        appRole: names.appRole,
        anonRole: names.anonRole,
        userRole: names.userRole,
        runtimeRole: names.runtimeRole,
        appPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: APP_PASSWORD_COLUMN }),
        rtPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: RT_PASSWORD_COLUMN }),
        keyVersion: crypto.keyVersion,
      })),
    ).toMatchObject({ ok: true, created: true });
    const p = provisioner();
    expect(await p.reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: DATA_SCHEMA_VERSION });
    expect((await withClient(p.getAppConnectionString(projectId) as string, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
  });

  test("completes a row left after the roles and the database were created", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    store.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      appRole: names.appRole,
      anonRole: names.anonRole,
      userRole: names.userRole,
      runtimeRole: names.runtimeRole,
      appPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: APP_PASSWORD_COLUMN }),
      rtPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: RT_PASSWORD_COLUMN }),
      keyVersion: crypto.keyVersion,
    }));
    await adminSql(async (c) => {
      await createManagedRole(c, projectId, names.ownerRole, "NOLOGIN");
      await c.query(`GRANT "${names.ownerRole}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await c.query(`CREATE DATABASE "${names.database}" OWNER "${names.ownerRole}"`);
    });
    expect(store.get(projectId)?.state).toBe("provisioning");
    expect(await provisioner().reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
  });

  test("records a fixed failure code, then converges once the cause is gone", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    // A foreign database already squats on the name: it is owned by the admin, not the owner role.
    await adminSql((c) => c.query(`CREATE DATABASE "${names.database}"`));
    const failures: unknown[] = [];
    const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, onFailure: (r) => failures.push(r) });
    provisioners.push(p);
    expect(await p.ensureProvisioned(projectId)).toEqual(fixed("database_failed"));
    expect(store.get(projectId)).toMatchObject({ state: "failed", failureReason: "database_failed" });
    expect(JSON.stringify(failures)).not.toContain(names.database);
    // The failed run already created the owner role; handing the database to it removes the cause. (Not DROP DATABASE:
    // that waits for a forced checkpoint, which is slow once the suite has created many databases.)
    await adminSql((c) => c.query(`ALTER DATABASE "${names.database}" OWNER TO "${names.ownerRole}"`));
    expect((await p.reconcile()).ready).toEqual([projectId]);
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null });
  });

  test("upgrades ready rows provisioned with an older schema version, keeping their passwords", async () => {
    const projectId = newProject();
    const first = provisioner();
    await first.ensureProvisioned(projectId);
    const app = first.getAppConnectionString(projectId);
    const rt = first.getRuntimeConnectionString(projectId);
    const newer = provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 });
    expect(await newer.reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: DATA_SCHEMA_VERSION + 1 });
    expect(newer.getAppConnectionString(projectId)).toBe(app as string);
    expect(newer.getRuntimeConnectionString(projectId)).toBe(rt as string);
    expect(await newer.reconcile()).toEqual({ attempted: 0, ready: [], failed: [] });
    // Logins still work after the re-drive (the verifiers were re-applied, same passwords).
    for (const url of [app, rt]) expect((await withClient(url as string, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
  });

  test("re-driving keeps data: rows an agent wrote survive an upgrade run", async () => {
    const projectId = newProject();
    const first = provisioner();
    await first.ensureProvisioned(projectId);
    await withClient(first.getAppConnectionString(projectId) as string, async (c) => {
      await c.query("CREATE TABLE public.kept (id int)");
      await c.query("INSERT INTO public.kept VALUES (1), (2)");
      await c.query("INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001', '\\x01')");
    });
    await provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 }).reconcile();
    await withClient(first.getAppConnectionString(projectId) as string, async (c) => {
      expect((await c.query("SELECT count(*)::int AS n FROM public.kept")).rows[0].n).toBe(2);
      expect((await c.query("SELECT count(*)::int AS n FROM manyforge.migrations")).rows[0].n).toBe(1);
      // The default privileges are still in place for what _app made before.
      expect((await c.query("SELECT has_table_privilege($1::name, 'public.kept'::regclass, 'SELECT') AS ok", [deriveDataNames(projectId).userRole])).rows[0].ok).toBe(true);
    });
  });

  test("waiting for another run is bounded and a timeout does not mark the row failed", async () => {
    const projectId = newProject();
    const holder = new Client({ connectionString: ADMIN_URL as string });
    holder.on("error", () => {});
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`manyforge-data:${projectId}`]);
      const started = Date.now();
      const result = await provisioner(ADMIN_URL, { lockWaitMs: 400 }).ensureProvisioned(projectId);
      expect(result).toEqual(fixed("lock_timeout"));
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(store.get(projectId)).toMatchObject({ state: "provisioning", failureReason: null });
    } finally {
      await holder.end().catch(() => {});
    }
    expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
  });

  test("the auth provisioner's lock does not block data (separate lock keys)", async () => {
    const projectId = newProject();
    const holder = new Client({ connectionString: ADMIN_URL as string });
    holder.on("error", () => {});
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`manyforge-auth:${projectId}`]);
      expect(await provisioner(ADMIN_URL, { lockWaitMs: 400 }).ensureProvisioned(projectId)).toMatchObject({ ok: true });
    } finally {
      await holder.end().catch(() => {});
    }
  });
});

describe("getters and the enabled flag", () => {
  test("both getters return nothing unless the row is enabled and ready", async () => {
    const p = provisioner();
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    store.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      appRole: names.appRole,
      anonRole: names.anonRole,
      userRole: names.userRole,
      runtimeRole: names.runtimeRole,
      appPasswordEnc: crypto.seal("x".repeat(32), { projectId, column: APP_PASSWORD_COLUMN }),
      rtPasswordEnc: crypto.seal("y".repeat(32), { projectId, column: RT_PASSWORD_COLUMN }),
      keyVersion: crypto.keyVersion,
    }));
    expect(store.get(projectId)?.state).toBe("provisioning");
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    expect(p.getAppConnectionString(projectId)).toBeUndefined();
    store.markFailed(projectId, "roles_failed");
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    expect(p.getAppConnectionString(projectId)).toBeUndefined();
    expect(p.getRuntimeConnectionString(`prj_${globalThis.crypto.randomUUID()}`)).toBeUndefined();
  });

  test("a disabled project is not provisioned, not re-driven, and its getters stay closed; enabling restores the same credentials", async () => {
    const p = provisioner();
    const projectId = newProject();
    await p.ensureProvisioned(projectId);
    const rt = p.getRuntimeConnectionString(projectId);
    const app = p.getAppConnectionString(projectId);
    expect(rt).toBeDefined();
    expect(app).toBeDefined();
    store.setEnabled(projectId, false);
    expect(await p.ensureProvisioned(projectId)).toEqual({ ok: false, error: { code: "data_disabled" } });
    expect(await provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 }).reconcile()).toEqual({ attempted: 0, ready: [], failed: [] });
    expect(p.getRuntimeConnectionString(projectId)).toBeUndefined();
    expect(p.getAppConnectionString(projectId)).toBeUndefined();
    // Disabling dropped nothing.
    const names = deriveDataNames(projectId);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [names.database])).rowCount)).toBe(1);
    store.setEnabled(projectId, true);
    expect(p.getRuntimeConnectionString(projectId)).toBe(rt as string);
    expect(p.getAppConnectionString(projectId)).toBe(app as string);
  });

  test("a row from a different key cannot be opened: the failure is a fixed code", async () => {
    const projectId = newProject();
    await provisioner().ensureProvisioned(projectId);
    const otherKey = new DataProvisioner({
      config: { databaseUrl: ADMIN_URL as string },
      store,
      authStore,
      crypto: createAuthCrypto({ masterKey: randomBytes(32) }),
      schemaVersion: DATA_SCHEMA_VERSION + 1,
    });
    provisioners.push(otherKey);
    expect(await otherKey.reconcile()).toEqual({ attempted: 1, ready: [], failed: [{ projectId, error: fixed("secrets_unreadable").error }] });
    expect(store.get(projectId)?.state).toBe("ready"); // a ready row is never flipped by a failed run
  });
});

describe("database template", () => {
  test("databases are created from template0 as UTF8, not from a modified template1", async () => {
    const poisoned = new Client({ connectionString: urlFor(SUPERUSER_URL as string, "template1") });
    poisoned.on("error", () => {});
    await poisoned.connect();
    try {
      await poisoned.query("CREATE TABLE public.mf_data_template_poison (id int)");
      const projectId = newProject();
      expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
      const names = deriveDataNames(projectId);
      const seen = await inProject(names, async (c) => ({
        poison: (await c.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'mf_data_template_poison'")).rowCount,
        encoding: (await c.query("SELECT pg_encoding_to_char(encoding) AS e FROM pg_database WHERE datname = current_database()")).rows[0].e,
      }));
      expect(seen).toEqual({ poison: 0, encoding: "UTF8" });
    } finally {
      await poisoned.query("DROP TABLE IF EXISTS public.mf_data_template_poison").catch(() => {});
      await poisoned.end().catch(() => {});
    }
  });
});

/** Break something in an already-ready project, show the next upgrade run refuses it (staying ready), then repair and converge. */
async function refusedThenRepaired(
  breakIt: (c: Client, names: ReturnType<typeof deriveDataNames>, other: string) => Promise<unknown>,
  repair: (c: Client, names: ReturnType<typeof deriveDataNames>, other: string) => Promise<unknown>,
) {
  const projectId = newProject();
  const names = deriveDataNames(projectId);
  const first = provisioner();
  await first.ensureProvisioned(projectId);
  const other = stranger();
  await asSuperuser((c) => c.query(`CREATE ROLE ${other} NOLOGIN`));
  await inProject(names, (c) => breakIt(c, names, other));
  const newer = provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 });
  const report = await newer.reconcile();
  expect(report.ready).toEqual([]);
  expect(report.failed).toEqual([{ projectId, error: unsafe.error }]);
  // A failed upgrade leaves the last-known-good state usable.
  expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: DATA_SCHEMA_VERSION });
  expect((await withClient(first.getRuntimeConnectionString(projectId) as string, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
  await inProject(names, (c) => repair(c, names, other));
  expect((await newer.reconcile()).ready).toEqual([projectId]);
  expect(store.get(projectId)).toMatchObject({ state: "ready", schemaVersion: DATA_SCHEMA_VERSION + 1 });
}


/** An admin-like role (CREATEDB, CREATEROLE, nothing else) with the given login defaults; returns its URL. */
async function configuredAdmin(settings: readonly string[]): Promise<{ readonly url: string; readonly name: string }> {
  const password = randomBytes(16).toString("hex");
  const name = `mf_hadm_${randomBytes(4).toString("hex")}`;
  await asSuperuser(async (c) => {
    await c.query(`CREATE ROLE ${name} LOGIN CREATEDB CREATEROLE PASSWORD '${password}'`);
    for (const setting of settings) await c.query(`ALTER ROLE ${name} SET ${setting}`);
  });
  const url = new URL(ADMIN_URL as string);
  url.username = name;
  url.password = password;
  return { url: url.toString(), name };
}

describe("hardening: trusted sessions, maintenance schema, memberships", () => {
  test("provisioning works, and is unchanged, for an admin whose own login defaults and URL options are not the trusted ones", async () => {
    const { url } = await configuredAdmin(["search_path = public, pg_temp, pg_catalog", "createrole_self_grant = 'inherit,set'"]);
    const withOptions = new URL(url);
    withOptions.searchParams.set("options", "-c search_path=public");
    const projectId = newProject();
    const result = await provisioner(withOptions.toString()).ensureProvisioned(projectId);
    expect(result).toMatchObject({ ok: true, alreadyReady: false });
    const names = deriveDataNames(projectId);
    // Same shape as with the ordinary admin: the memberships the admin holds are exactly the two SET ones, none inheriting.
    const adminName = new URL(url).username;
    const rows = await asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT g.rolname AS role, a.inherit_option AS inherit, a.set_option AS set, a.admin_option AS admin
             FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
            WHERE m.rolname = $1 AND g.rolname LIKE $2 ORDER BY 1`,
          [adminName, `${names.database}_%`],
        )
      ).rows,
    );
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.some((r) => r.inherit)).toBe(false);
    expect(new Set(rows.filter((r) => r.set).map((r) => r.role))).toEqual(new Set([names.ownerRole, names.appRole]));
    expect(rows.every((r) => r.admin || r.set)).toBe(true);
  });

  test("an admin membership with INHERIT, or with SET on a role it should not switch to, or any ADMIN OPTION held by another role, is refused until removed", async () => {
    const adminName = new URL(ADMIN_URL as string).username;
    // A superuser's grant lands on the row the role's creator was given by the bootstrap superuser (same grantor),
    // which is exactly where `createrole_self_grant` writes: flipping an option there is what an old setting left behind.
    await refusedThenRepaired(
      (c, names) => c.query(`GRANT "${names.ownerRole}" TO ${adminName} WITH INHERIT TRUE`),
      (c, names) => c.query(`GRANT "${names.ownerRole}" TO ${adminName} WITH INHERIT FALSE`),
    );
    await refusedThenRepaired(
      (c, names) => c.query(`GRANT "${names.runtimeRole}" TO ${adminName} WITH SET TRUE`),
      (c, names) => c.query(`GRANT "${names.runtimeRole}" TO ${adminName} WITH SET FALSE`),
    );
    await refusedThenRepaired(
      (c, names) => c.query(`GRANT "${names.anonRole}" TO "${names.runtimeRole}" WITH ADMIN OPTION`),
      (c, names) => c.query(`REVOKE "${names.anonRole}" FROM "${names.runtimeRole}" GRANTED BY postgres`),
    );
  });

  test("an unauthorized ADMIN OPTION on a role of the project, given to a stranger, is refused", async () => {
    await refusedThenRepaired(
      (c, names, other) => c.query(`GRANT "${names.userRole}" TO ${other} WITH ADMIN OPTION`),
      (c, names, other) => c.query(`REVOKE "${names.userRole}" FROM ${other} GRANTED BY postgres`),
    );
  });

  test("an unexpected owner of schema public is refused, and the original owner is accepted again", async () => {
    await refusedThenRepaired(
      (c, _names, other) => c.query(`ALTER SCHEMA public OWNER TO ${other}`),
      (c) => c.query("ALTER SCHEMA public OWNER TO pg_database_owner"),
    );
  });

  describe("maintenance database schema privileges", () => {
    const refused = { ok: false, error: { code: "admin_role_unsafe" } } as const;
    /** Applies `grant` in the maintenance database (where the admin connects), always restoring it. */
    async function inMaintenance(grant: string, revoke: string, work: () => Promise<void>) {
      await asSuperuser((c) => c.query(grant));
      try {
        await work();
      } finally {
        await asSuperuser((c) => c.query(revoke));
      }
    }

    test("CREATE on public for PUBLIC refuses provisioning, creating and recording nothing; revoking it restores service", async () => {
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      await inMaintenance("GRANT CREATE ON SCHEMA public TO PUBLIC", "REVOKE CREATE ON SCHEMA public FROM PUBLIC", async () => {
        expect(await provisioner().ensureProvisioned(projectId)).toEqual(refused);
        expect(store.get(projectId)).toBeUndefined();
        expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_roles WHERE rolname LIKE $1", [`${names.database}%`])).rowCount)).toBe(0);
      });
      expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
    });

    test("CREATE on public for any other role refuses too; the admin's own CREATE does not", async () => {
      const projectId = newProject();
      const other = stranger();
      await asSuperuser((c) => c.query(`CREATE ROLE ${other} NOLOGIN`));
      await inMaintenance(`GRANT CREATE ON SCHEMA public TO ${other}`, `REVOKE CREATE ON SCHEMA public FROM ${other}`, async () => {
        expect(await provisioner().ensureProvisioned(projectId)).toEqual(refused);
      });
      const adminName = new URL(ADMIN_URL as string).username;
      await inMaintenance(`GRANT CREATE ON SCHEMA public TO ${adminName}`, `REVOKE CREATE ON SCHEMA public FROM ${adminName}`, async () => {
        expect(await provisioner().ensureProvisioned(projectId)).toMatchObject({ ok: true });
      });
    });
  });
});

describe("hardening: ordering, recovery and crash safety", () => {
  test("a project whose auth is disabled while its run waits in the queue is refused before any intent row is written", async () => {
    const first = newProject();
    const second = newProject();
    const holder = new Client({ connectionString: ADMIN_URL as string });
    holder.on("error", () => {});
    await holder.connect();
    const p = provisioner(ADMIN_URL, { lockWaitMs: 15_000 });
    try {
      await holder.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1::text, 0::int8))", [`manyforge-data:${first}`]);
      const runFirst = p.ensureProvisioned(first); // takes the queue, then waits on the lock
      const runSecond = p.ensureProvisioned(second); // already past the auth check, queued behind it
      await Bun.sleep(300);
      authStore.setEnabled(second, false);
      await holder.end(); // releases the lock: the first run proceeds, then the second gets its turn
      expect(await runFirst).toMatchObject({ ok: true });
      expect(await runSecond).toEqual({ ok: false, error: { code: "auth_not_ready" } });
    } finally {
      await holder.end().catch(() => {});
    }
    expect(store.get(second)).toBeUndefined();
    const names = deriveDataNames(second);
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_roles WHERE rolname LIKE $1", [`${names.database}%`])).rowCount)).toBe(0);
  });

  test("a crash after the database was created closed and before its ACLs were committed is recovered; the database opens only at the end", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    store.ensureIntent(projectId, () => ({
      dbName: names.database,
      ownerRole: names.ownerRole,
      appRole: names.appRole,
      anonRole: names.anonRole,
      userRole: names.userRole,
      runtimeRole: names.runtimeRole,
      appPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: APP_PASSWORD_COLUMN }),
      rtPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: RT_PASSWORD_COLUMN }),
      keyVersion: crypto.keyVersion,
    }));
    // What the first run leaves if it dies right after CREATE DATABASE: managed owner role, database created closed, default ACL.
    await adminSql(async (c) => {
      await createManagedRole(c, projectId, names.ownerRole, "NOLOGIN");
      await c.query(`GRANT "${names.ownerRole}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await c.query(`CREATE DATABASE "${names.database}" OWNER "${names.ownerRole}" TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false`);
    });
    const before = await asSuperuser(async (c) => (await c.query("SELECT datallowconn, datacl FROM pg_database WHERE datname = $1", [names.database])).rows[0]);
    expect(before.datallowconn).toBe(false);
    expect(before.datacl).toBeNull(); // the default ACL: PUBLIC could connect if it were open
    expect(await provisioner().reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    const after = await asSuperuser(async (c) => (await c.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [names.database])).rows[0]);
    expect(after).toEqual({ datallowconn: true });
    expect(await asSuperuser(async (c) => (await c.query("SELECT 1 FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = $1 AND a.grantee = 0", [names.database])).rowCount)).toBe(0);
  });

  test("a database that was left open before the project's first successful run is closed again before its ACLs are touched", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    const other = stranger();
    await asSuperuser((c) => c.query(`CREATE ROLE ${other} NOLOGIN`));
    // Open, with a stranger in its ACL (the refusal below leaves it as found, but closed).
    await adminSql(async (c) => {
      await createManagedRole(c, projectId, names.ownerRole, "NOLOGIN");
      await c.query(`GRANT "${names.ownerRole}" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
      await c.query(`CREATE DATABASE "${names.database}" OWNER "${names.ownerRole}" TEMPLATE template0`);
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE "${names.ownerRole}"`);
      await c.query(`GRANT CONNECT ON DATABASE "${names.database}" TO ${other}`);
      await c.query("COMMIT");
    });
    expect(await asSuperuser(async (c) => (await c.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [names.database])).rows[0])).toEqual({ datallowconn: true });
    expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
    expect(await asSuperuser(async (c) => (await c.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [names.database])).rows[0])).toEqual({ datallowconn: false });
  });

  test("an upgrade run on a ready project never closes its database", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    const first = provisioner();
    await first.ensureProvisioned(projectId);
    const watcher = new Client({ connectionString: SUPERUSER_URL as string });
    watcher.on("error", () => {});
    await watcher.connect();
    let closedSeen = false;
    let running = true;
    const sampling = (async () => {
      while (running) {
        const { rows } = await watcher.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [names.database]);
        if (rows[0]?.datallowconn === false) closedSeen = true;
        await Bun.sleep(3);
      }
    })();
    try {
      expect(await provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 }).reconcile()).toMatchObject({ ready: [projectId] });
    } finally {
      running = false;
      await sampling;
      await watcher.end().catch(() => {});
    }
    expect(closedSeen).toBe(false);
  });

  describe("recoverCredentials", () => {
    const stale = (names: ReturnType<typeof deriveDataNames>) =>
      asSuperuser(async (c) => {
        await c.query(`ALTER ROLE "${names.runtimeRole}" PASSWORD 'rotated-outside-manyforge-0123456789'`);
        await c.query(`ALTER ROLE "${names.appRole}" SET work_mem = '1GB'`);
        await c.query(`ALTER ROLE "${names.appRole}" IN DATABASE "${names.database}" SET search_path = auth`);
      });

    test("re-applies the stored passwords and repairs foreign settings of the managed login roles, then verifies both logins", async () => {
      let clock = 1_000_000;
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, recoveryCooldownMs: 60_000, now: () => clock });
      provisioners.push(p);
      await p.ensureProvisioned(projectId);
      const rt = p.getRuntimeConnectionString(projectId) as string;
      await stale(names);
      expect(await sqlState(withClient(rt, (c) => c.query("SELECT 1")))).toBe("28P01"); // the stored credential is stale
      // Not a layout upgrade, so reconcile leaves the ready row alone ...
      expect(await p.reconcile()).toEqual({ attempted: 0, ready: [], failed: [] });
      // ... and recovery repairs it.
      expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true, alreadyReady: false });
      expect((await withClient(rt, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
      expect((await withClient(p.getAppConnectionString(projectId) as string, (c) => c.query("SELECT current_setting('search_path') AS sp"))).rows[0].sp).toBe("public");
      const settings = await asSuperuser(async (c) =>
        (await c.query("SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1", [names.appRole])).rows,
      );
      expect(settings).toEqual([{ datname: names.database, setconfig: ["search_path=public"] }]);
      expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null });
    });

    test("repairs what _app did to itself: a role may change its own password and settings, so the stored credential goes stale from inside", async () => {
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, recoveryCooldownMs: 0 });
      provisioners.push(p);
      await p.ensureProvisioned(projectId);
      const app = p.getAppConnectionString(projectId) as string;
      await withClient(app, async (c) => {
        await c.query(`ALTER ROLE ${quoteIdentifier(names.appRole)} SET work_mem = '1GB'`);
        await c.query(`ALTER ROLE ${quoteIdentifier(names.appRole)} IN DATABASE ${quoteIdentifier(names.database)} SET search_path = auth`);
        await c.query(`ALTER ROLE ${quoteIdentifier(names.appRole)} PASSWORD 'changed-by-the-role-itself-0123456789'`);
      });
      expect(await sqlState(withClient(app, (c) => c.query("SELECT 1")))).toBe("28P01");
      expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
      await withClient(app, async (c) => {
        expect((await c.query("SELECT current_setting('search_path') AS sp, current_setting('work_mem') AS wm")).rows[0].sp).toBe("public");
      });
      const settings = await asSuperuser(async (c) =>
        (await c.query("SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1", [names.appRole])).rows,
      );
      expect(settings).toEqual([{ datname: names.database, setconfig: ["search_path=public"] }]);
    });

    test("is bounded: one run per project per cooldown, and a throttled call touches nothing", async () => {
      let clock = 5_000_000;
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, recoveryCooldownMs: 60_000, now: () => clock });
      provisioners.push(p);
      await p.ensureProvisioned(projectId);
      expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
      await stale(names);
      expect(await p.recoverCredentials(projectId)).toEqual({ ok: false, error: { code: "recovery_throttled" } });
      expect(await sqlState(withClient(p.getRuntimeConnectionString(projectId) as string, (c) => c.query("SELECT 1")))).toBe("28P01"); // untouched
      clock += 59_999;
      expect(await p.recoverCredentials(projectId)).toEqual({ ok: false, error: { code: "recovery_throttled" } });
      clock += 1;
      expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
      expect((await withClient(p.getRuntimeConnectionString(projectId) as string, (c) => c.query("SELECT 1"))).rowCount).toBe(1);
      // Another project has its own cooldown.
      const other = newProject();
      await p.ensureProvisioned(other);
      expect(await p.recoverCredentials(other)).toMatchObject({ ok: true });
    });

    test("never adopts a role of unknown provenance, even when asked to recover: refused, row still ready", async () => {
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, recoveryCooldownMs: 0 });
      provisioners.push(p);
      await p.ensureProvisioned(projectId);
      const before = await asSuperuser(async (c) => (await c.query("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [names.runtimeRole])).rows[0].rolpassword);
      await asSuperuser((c) => c.query(`COMMENT ON ROLE "${names.runtimeRole}" IS 'not ours'`));
      expect(await p.recoverCredentials(projectId)).toEqual(unsafe);
      expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null });
      // Its password was not touched.
      expect(await asSuperuser(async (c) => (await c.query("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [names.runtimeRole])).rows[0].rolpassword)).toBe(before);
      await asSuperuser((c) => c.query(`COMMENT ON ROLE "${names.runtimeRole}" IS '${marker(projectId, names.runtimeRole)}'`));
      expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
    });

    test("states it cannot recover: an unreadable stored secret, a disabled project, auth not ready, unknown or not-yet-ready rows", async () => {
      const projectId = newProject();
      const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, recoveryCooldownMs: 0 });
      provisioners.push(p);
      expect(await p.recoverCredentials("prj_not-a-uuid")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
      expect(await p.recoverCredentials(createProject())).toEqual({ ok: false, error: { code: "auth_not_ready" } });
      const noData = newProject();
      expect(await p.recoverCredentials(noData)).toEqual({ ok: false, error: { code: "project_not_found" } });
      await p.ensureProvisioned(projectId);
      const otherKey = new DataProvisioner({
        config: { databaseUrl: ADMIN_URL as string },
        store,
        authStore,
        crypto: createAuthCrypto({ masterKey: randomBytes(32) }),
        recoveryCooldownMs: 0,
      });
      provisioners.push(otherKey);
      expect(await otherKey.recoverCredentials(projectId)).toEqual(fixed("secrets_unreadable"));
      expect(store.get(projectId)?.state).toBe("ready");
      store.setEnabled(projectId, false);
      expect(await p.recoverCredentials(projectId)).toEqual({ ok: false, error: { code: "data_disabled" } });
      store.setEnabled(projectId, true);
      authStore.setEnabled(projectId, false);
      expect(await p.recoverCredentials(projectId)).toEqual({ ok: false, error: { code: "auth_not_ready" } });
    });

    test("a row that is not ready is provisioned instead, without a cooldown", async () => {
      const projectId = newProject();
      const names = deriveDataNames(projectId);
      store.ensureIntent(projectId, () => ({
        dbName: names.database,
        ownerRole: names.ownerRole,
        appRole: names.appRole,
        anonRole: names.anonRole,
        userRole: names.userRole,
        runtimeRole: names.runtimeRole,
        appPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: APP_PASSWORD_COLUMN }),
        rtPasswordEnc: crypto.seal(randomBytes(32).toString("base64url"), { projectId, column: RT_PASSWORD_COLUMN }),
        keyVersion: crypto.keyVersion,
      }));
      const p = provisioner();
      expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true, alreadyReady: false });
      expect(store.get(projectId)?.state).toBe("ready");
    });
  });

  test("a normal re-drive with ordinary tenant objects (tables, RLS, sequences, views, functions) keeps them and their privileges", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    const first = provisioner();
    await first.ensureProvisioned(projectId);
    const app = first.getAppConnectionString(projectId) as string;
    await withClient(app, (c) =>
      c.query(`
        CREATE TABLE public.accounts (id serial PRIMARY KEY, user_id text NOT NULL DEFAULT auth.uid(), name text NOT NULL);
        ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.accounts FORCE ROW LEVEL SECURITY;
        CREATE POLICY own ON public.accounts FOR ALL TO "${names.userRole}" USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));
        CREATE INDEX accounts_name ON public.accounts (name);
        CREATE VIEW public.account_names AS SELECT id, name FROM public.accounts;
        CREATE FUNCTION public.shout(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT upper(t) $$;
        CREATE TABLE public.notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text);
        INSERT INTO public.notes (body) VALUES ('kept');
        INSERT INTO manyforge.migrations (id, checksum) VALUES ('0001_accounts', '\\x0a');
      `),
    );
    const snapshot = () =>
      asSuperuser(async () => {}).then(() =>
        inProject(names, async (c) => ({
          acl: (await c.query("SELECT c.relname, c.relacl::text AS acl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'S', 'v') ORDER BY 1")).rows,
          policies: (await c.query("SELECT polname FROM pg_policy ORDER BY 1")).rows,
          ledger: (await c.query("SELECT id FROM manyforge.migrations ORDER BY seq")).rows,
          notes: (await c.query("SELECT body FROM public.notes")).rows,
        })),
      );
    const before = await snapshot();
    const newer = provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 });
    expect(await newer.reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    expect(await snapshot()).toEqual(before);
    // The request path still works through the same objects.
    await withClient(first.getRuntimeConnectionString(projectId) as string, async (c) => {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE "${names.userRole}"`);
      await c.query("SELECT set_config('manyforge.uid', 'u1', true)");
      await c.query("INSERT INTO public.accounts (name) VALUES ('a')");
      expect((await c.query("SELECT public.shout(name) AS s FROM public.accounts")).rows).toEqual([{ s: "A" }]);
      await c.query("ROLLBACK");
    });
    // A second layout bump is equally uneventful, and recovery on top of it too.
    expect(await provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 2 }).reconcile()).toMatchObject({ ready: [projectId] });
    expect(await snapshot()).toEqual(before);
  });
});

describe("request-role settings drift (benign configuration drift, seeded with the admin fixture)", () => {
  type Names = ReturnType<typeof deriveDataNames>;
  const requestRolesOf = (names: Names) => [names.anonRole, names.userRole];
  /** The kind of leftovers a deployment tool or an operator might apply to every role of a database. */
  const seedDrift = (names: Names) =>
    adminSql(async (c) => {
      for (const role of requestRolesOf(names)) {
        await c.query(`ALTER ROLE "${role}" SET work_mem = '64MB'`);
        await c.query(`ALTER ROLE "${role}" IN DATABASE "${names.database}" SET search_path = public`); // the login roles' own value
        await c.query(`ALTER ROLE "${role}" IN DATABASE postgres SET statement_timeout = '30s'`);
      }
    });
  const settingsOf = (roles: readonly string[]) =>
    asSuperuser(async (c) =>
      (
        await c.query(
          `SELECT r.rolname, d.datname, s.setconfig
             FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase
            WHERE r.rolname = ANY($1) ORDER BY 1, 2 NULLS FIRST`,
          [roles],
        )
      ).rows,
    );
  const loginSettings = (names: Names) =>
    [names.appRole, names.runtimeRole].sort().map((rolname) => ({ rolname, datname: names.database, setconfig: ["search_path=public"] }));

  async function readyProject() {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    const p = new DataProvisioner({ config: { databaseUrl: ADMIN_URL as string }, store, authStore, crypto, recoveryCooldownMs: 0 });
    provisioners.push(p);
    expect(await p.ensureProvisioned(projectId)).toMatchObject({ ok: true });
    return { projectId, names, p };
  }
  /** The request path still works afterwards: `_rt` opts into `_user` with a transaction-local identity. */
  async function requestPathWorks(p: DataProvisioner, projectId: string, names: Names) {
    await withClient(p.getRuntimeConnectionString(projectId) as string, async (c) => {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE ${quoteIdentifier(names.userRole)}`);
      await c.query("SELECT set_config('manyforge.uid', 'u1', true)");
      expect((await c.query("SELECT auth.uid() AS uid")).rows[0]).toEqual({ uid: "u1" });
      await c.query("ROLLBACK");
    });
  }

  test("an upgrade run removes every global and per-database setting of _anon and _user, and keeps the login roles' search_path", async () => {
    const { projectId, names, p } = await readyProject();
    await seedDrift(names);
    expect((await settingsOf(requestRolesOf(names))).length).toBe(6);
    const newer = provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 });
    expect(await newer.reconcile()).toEqual({ attempted: 1, ready: [projectId], failed: [] });
    expect(await settingsOf(requestRolesOf(names))).toEqual([]);
    expect(await settingsOf([names.appRole, names.runtimeRole])).toEqual(loginSettings(names));
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: DATA_SCHEMA_VERSION + 1 });
    await requestPathWorks(p, projectId, names);
  });

  test("recovery removes the same settings on a ready row at the current version, where reconcile does nothing", async () => {
    const { projectId, names, p } = await readyProject();
    await seedDrift(names);
    expect(await p.reconcile()).toEqual({ attempted: 0, ready: [], failed: [] });
    expect((await settingsOf(requestRolesOf(names))).length).toBe(6);
    expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
    expect(await settingsOf(requestRolesOf(names))).toEqual([]);
    expect(await settingsOf([names.appRole, names.runtimeRole])).toEqual(loginSettings(names));
    await requestPathWorks(p, projectId, names);
    // A repeat is a no-op: nothing left to repair.
    expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
    expect(await settingsOf(requestRolesOf(names))).toEqual([]);
  });

  test("the request roles' repair leaves their NOLOGIN, expiry-free and attribute requirements exactly as they were", async () => {
    const { projectId, names, p } = await readyProject();
    await seedDrift(names);
    expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
    const roles = await asSuperuser(async (c) =>
      (await c.query("SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconnlimit, rolvaliduntil FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1", [requestRolesOf(names)])).rows,
    );
    for (const role of roles) {
      expect(role).toMatchObject({ rolcanlogin: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolconnlimit: -1 });
      expect(role.rolvaliduntil).toBeNull();
    }
  });

  test("a finite expiry on a request role is still refused (never repaired), settings alongside it are left in place", async () => {
    const { projectId, names, p } = await readyProject();
    await seedDrift(names);
    await adminSql((c) => c.query(`ALTER ROLE "${names.userRole}" VALID UNTIL '2999-01-01'`));
    expect(await p.recoverCredentials(projectId)).toEqual(unsafe);
    expect((await settingsOf(requestRolesOf(names))).length).toBe(6); // nothing was repaired: the refusal came first
    expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null });
    await adminSql((c) => c.query(`ALTER ROLE "${names.userRole}" VALID UNTIL 'infinity'`));
    expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
    expect(await settingsOf(requestRolesOf(names))).toEqual([]);
  });

  test("_own stays fail-closed: any setting on it is refused by an upgrade and by recovery, and is never repaired", async () => {
    const { projectId, names, p } = await readyProject();
    await seedDrift(names); // benign drift on the request roles too: it must stay untouched while _own is refused
    for (const sql of [
      `ALTER ROLE "${names.ownerRole}" SET work_mem = '64MB'`,
      `ALTER ROLE "${names.ownerRole}" IN DATABASE "${names.database}" SET search_path = public`,
      `ALTER ROLE "${names.ownerRole}" IN DATABASE postgres SET statement_timeout = '30s'`,
    ]) {
      await adminSql((c) => c.query(sql));
      expect(await p.recoverCredentials(projectId)).toEqual(unsafe);
      const newer = provisioner(ADMIN_URL, { schemaVersion: DATA_SCHEMA_VERSION + 1 });
      expect(await newer.reconcile()).toEqual({ attempted: 1, ready: [], failed: [{ projectId, error: unsafe.error }] });
      expect(await settingsOf([names.ownerRole])).not.toEqual([]); // still there
      expect((await settingsOf(requestRolesOf(names))).length).toBe(6); // the refusal came before any repair
      expect(store.get(projectId)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: DATA_SCHEMA_VERSION });
      await adminSql((c) => c.query(`ALTER ROLE "${names.ownerRole}" RESET ALL`));
      await adminSql((c) => c.query(`ALTER ROLE "${names.ownerRole}" IN DATABASE "${names.database}" RESET ALL`));
      await adminSql((c) => c.query(`ALTER ROLE "${names.ownerRole}" IN DATABASE postgres RESET ALL`));
      expect(await settingsOf([names.ownerRole])).toEqual([]);
    }
    expect(await p.recoverCredentials(projectId)).toMatchObject({ ok: true });
    expect(await settingsOf(requestRolesOf(names))).toEqual([]);
  });

  test("repair comes after provenance and membership validation: a stranger's membership, or a missing marker, leaves the settings untouched", async () => {
    // Membership: a marked request role granted to another role is refused before anything is repaired.
    const first = await readyProject();
    await seedDrift(first.names);
    const other = stranger();
    await adminSql(async (c) => {
      await c.query(`CREATE ROLE ${other} NOLOGIN`);
      await c.query(`GRANT "${first.names.anonRole}" TO ${other}`);
    });
    expect(await first.p.recoverCredentials(first.projectId)).toEqual(unsafe);
    expect((await settingsOf(requestRolesOf(first.names))).length).toBe(6);
    await adminSql((c) => c.query(`REVOKE "${first.names.anonRole}" FROM ${other}`));
    expect(await first.p.recoverCredentials(first.projectId)).toMatchObject({ ok: true });
    expect(await settingsOf(requestRolesOf(first.names))).toEqual([]);

    // Provenance: a request role whose marker was removed is a stranger; its settings are not touched, and it is not adopted.
    const second = await readyProject();
    await seedDrift(second.names);
    await adminSql((c) => c.query(`COMMENT ON ROLE "${second.names.userRole}" IS NULL`));
    expect(await second.p.recoverCredentials(second.projectId)).toEqual(unsafe);
    expect((await settingsOf(requestRolesOf(second.names))).length).toBe(6);
  });

  test("an unmarked request role with settings is refused and its settings are never repaired", async () => {
    const projectId = newProject();
    const names = deriveDataNames(projectId);
    await adminSql(async (c) => {
      await c.query(`CREATE ROLE "${names.anonRole}" NOLOGIN`);
      await c.query(`ALTER ROLE "${names.anonRole}" SET work_mem = '64MB'`);
    });
    expect(await provisioner().ensureProvisioned(projectId)).toEqual(unsafe);
    expect(await settingsOf([names.anonRole])).toEqual([{ rolname: names.anonRole, datname: null, setconfig: ["work_mem=64MB"] }]);
  });
});
