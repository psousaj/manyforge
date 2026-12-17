/**
 * Real-PostgreSQL acceptance test of project deletion: the real orchestrator (`deleteProject`) over the real app-database and Auth
 * provisioners and the real stores. After it, the project's app database, Auth database and every role are gone from PostgreSQL, the
 * rows that must stay stay, and a second project's databases and roles are untouched. Run with `bun run test:pg`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { AppDatabaseProvisioner, createAppDatabaseCrypto, deriveAppDatabaseNames } from "@manyforge/app-database";
import { AuthProvisioner, createAuthCrypto, deriveProjectNames } from "@manyforge/auth-service";
import { createSecretBox } from "@manyforge/secrets";
import {
  DeploymentStore,
  ENV_HKDF_INFO,
  OAuthStore,
  PreviewStore,
  ProjectAppDatabaseStore,
  ProjectAuthStore,
  ProjectEnvStore,
  TokenStore,
  openStorage,
  type Storage,
} from "@manyforge/storage";
import { deleteProject, type ProjectDeletionDeps } from "../project-deletion";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const SUPERUSER_URL = process.env.MANYFORGE_TEST_PG_SUPERUSER_URL;
const TENANT_ADDRESS = process.env.MANYFORGE_TEST_PG_TENANT_ADDRESS;
if (ADMIN_URL === undefined || SUPERUSER_URL === undefined || TENANT_ADDRESS === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL, _SUPERUSER_URL and _TENANT_ADDRESS are required; use `bun run test:pg`");
}
const [TENANT_HOST, TENANT_PORT] = TENANT_ADDRESS.split(":") as [string, string];

// DROP DATABASE forces a checkpoint, which flushes every buffer the suites that ran before this one dirtied. Paying that once here keeps
// the drops below from spending their own time on somebody else's writes (the app-database suite does the same).
beforeAll(async () => {
  await asSuperuser((c) => c.query("CHECKPOINT"));
}, 120_000);

let storage: Storage;
let closers: Array<() => Promise<void>>;
beforeEach(() => {
  storage = openStorage(":memory:");
  closers = [];
});
afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  storage.close();
});

async function asSuperuser<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: SUPERUSER_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
const present = (kind: "database" | "role", names: readonly string[]) =>
  asSuperuser(async (c) => {
    const sql = kind === "role" ? "SELECT rolname AS n FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1" : "SELECT datname AS n FROM pg_database WHERE datname = ANY($1) ORDER BY 1";
    return (await c.query(sql, [names])).rows.map((r) => r.n as string);
  });

function build() {
  const deployments = new DeploymentStore(storage.db);
  const appStore = new ProjectAppDatabaseStore(storage.db);
  const authStore = new ProjectAuthStore(storage.db);
  const env = new ProjectEnvStore(storage.db, createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO }));
  const appProvisioner = new AppDatabaseProvisioner({
    config: { databaseUrl: ADMIN_URL as string },
    store: appStore,
    crypto: createAppDatabaseCrypto({ masterKey: randomBytes(32) }),
    gate: { address: TENANT_HOST, port: Number(TENANT_PORT) },
  });
  const authProvisioner = new AuthProvisioner({
    config: { databaseUrl: ADMIN_URL as string },
    store: authStore,
    crypto: createAuthCrypto({ masterKey: randomBytes(32) }),
  });
  closers.push(() => appProvisioner.close(), () => authProvisioner.close());
  const deps: ProjectDeletionDeps = {
    projects: deployments,
    tokens: new TokenStore(storage.db),
    oauth: new OAuthStore(storage.db),
    previews: new PreviewStore(storage.db),
    appDatabase: { store: appStore, drop: (id) => appProvisioner.drop(id) },
    auth: { store: authStore, destroy: (id) => authProvisioner.destroy(id) },
    env,
  };
  const project = () => deployments.createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  return { deployments, appStore, authStore, env, appProvisioner, authProvisioner, deps, project };
}

describe("project deletion against real PostgreSQL", () => {
  test("the project's app database, Auth database and roles are gone; another project's are untouched", async () => {
    const t = build();
    const mine = t.project();
    const other = t.project();
    for (const id of [mine, other]) {
      expect(await t.appProvisioner.ensureProvisioned(id, "production")).toMatchObject({ ok: true });
      expect(await t.authProvisioner.ensureProvisioned(id)).toMatchObject({ ok: true });
      t.env.update(id, { scopes: ["production"], set: { GREETING: "hello" }, unset: [] });
    }
    const app = (id: string) => deriveAppDatabaseNames(id, "production");
    const auth = (id: string) => deriveProjectNames(id);
    const databases = (id: string) => [app(id).database, auth(id).database];
    const roles = (id: string) => [app(id).role, auth(id).ownerRole, auth(id).runtimeRole];
    expect(await present("database", databases(mine))).toHaveLength(2);
    expect(await present("role", roles(mine))).toHaveLength(3);

    expect(await deleteProject(t.deps, mine)).toEqual({ ok: true, resumed: false });

    expect(await present("database", databases(mine))).toEqual([]);
    expect(await present("role", roles(mine))).toEqual([]);
    expect(t.appStore.get(mine, "production")).toBeUndefined();
    expect(t.authStore.get(mine)).toBeUndefined();
    expect(t.deployments.projectLifecycle(mine)).toBe("deleted");
    expect(storage.sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM project_env_revisions WHERE project_id = ?").get(mine)?.n).toBe(0);

    // the other project: both databases, all three roles, its rows
    expect(await present("database", databases(other))).toEqual([...databases(other)].sort());
    expect(await present("role", roles(other))).toEqual([...roles(other)].sort());
    expect(t.appStore.get(other, "production")?.state).toBe("ready");
    expect(t.authStore.get(other)?.enabled).toBe(true);
    expect(t.deployments.projectLifecycle(other)).toBe("live");
    expect(storage.sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM project_env_revisions WHERE project_id = ?").get(other)?.n).toBe(1);

    // a repeat after completion is not_found, and nothing comes back
    expect(await deleteProject(t.deps, mine)).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await present("database", databases(mine))).toEqual([]);
  }, 120_000);

  test("a crash after the app database was dropped resumes: the repeat drops Auth and finishes", async () => {
    const t = build();
    const id = t.project();
    expect(await t.appProvisioner.ensureProvisioned(id, "production")).toMatchObject({ ok: true });
    expect(await t.authProvisioner.ensureProvisioned(id)).toMatchObject({ ok: true });
    const crashing: ProjectDeletionDeps = {
      ...t.deps,
      afterStep: (step) => {
        if (step === "database") throw new Error("simulated crash");
      },
    };
    await expect(deleteProject(crashing, id)).rejects.toThrow("simulated crash");
    expect(t.deployments.projectLifecycle(id)).toBe("deleting");
    expect(await present("database", [deriveAppDatabaseNames(id, "production").database])).toEqual([]);
    expect(await present("database", [deriveProjectNames(id).database])).toHaveLength(1); // Auth not yet touched

    expect(await deleteProject(t.deps, id)).toEqual({ ok: true, resumed: true });
    expect(await present("database", [deriveProjectNames(id).database])).toEqual([]);
    expect(await present("role", [deriveProjectNames(id).ownerRole, deriveProjectNames(id).runtimeRole])).toEqual([]);
    expect(t.deployments.projectLifecycle(id)).toBe("deleted");
  }, 120_000);

  test("a project that never had a database or Auth deletes cleanly", async () => {
    const t = build();
    const id = t.project();
    expect(await deleteProject(t.deps, id)).toEqual({ ok: true, resumed: false });
    expect(t.deployments.projectLifecycle(id)).toBe("deleted");
  });
});
