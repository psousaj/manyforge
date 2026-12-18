import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_DATABASE_QUOTA_BYTES,
  DEFAULT_TOTAL_QUOTA_BYTES,
  deriveAppDatabaseNames,
} from "@manyforge/app-database";
import {
  FAKE_APP_DATABASE_PASSWORD,
  api,
  createProject,
  fakeAppDatabaseAdmin,
  setup,
  testEnvBox,
  type Env,
} from "./test-support";

const UNKNOWN_PROJECT = "prj_00000000-0000-4000-8000-000000000000";
const GATE = "10.250.47.2";
const DB_ROUTES: readonly [string, string, unknown?][] = [
  ["POST", "database"],
  ["GET", "database"],
];

let envs: Env[] = [];
afterEach(async () => {
  for (const env of envs) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  envs = [];
});

async function make(options: Parameters<typeof setup>[0] = {}): Promise<Env> {
  const env = await setup({
    appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage),
    envBox: testEnvBox(),
    ...options,
  });
  envs.push(env);
  return env;
}

const db = (env: Env, id: string, token: string, method = "GET", body?: unknown, suffix = "") =>
  api(env.server, `/v1/projects/${id}/database${suffix}`, token, method, body);

async function provisioned(env: Env) {
  const project = await createProject(env);
  const reply = await db(env, project.id, project.token, "POST");
  expect(reply.status).toBe(200);
  return project;
}

describe("access control", () => {
  test("every database route needs a valid token first", async () => {
    const env = await make();
    const project = await createProject(env);
    for (const [method, path, body] of DB_ROUTES) {
      for (const id of [project.id, UNKNOWN_PROJECT]) {
        for (const token of [undefined, "mfk_nope", "not a token"]) {
          const reply = await api(env.server, `/v1/projects/${id}/${path}`, token, method, body);
          expect(reply.status).toBe(401);
          expect(reply.json.error.code).toBe("unauthorized");
        }
      }
    }
  });

  test("foreign, unknown and malformed project ids are the same 404", async () => {
    const env = await make();
    const mine = await createProject(env);
    const other = await createProject(env);
    for (const [method, path, body] of DB_ROUTES) {
      const replies = [
        await api(env.server, `/v1/projects/${mine.id}/${path}`, other.token, method, body),
        await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/${path}`, other.token, method, body),
        await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/${path}`, env.adminToken, method, body),
        await api(env.server, `/v1/projects/bad%20id/${path}`, other.token, method, body),
      ];
      for (const reply of replies) {
        expect(reply.status).toBe(404);
        expect(reply.json.error.code).toBe("project_not_found");
      }
      expect(new Set(replies.map((reply) => reply.text)).size).toBe(1);
    }
    // The foreign token provisioned nothing.
    expect(env.appDatabase?.store.get(mine.id, "production")).toBeUndefined();
  });

  test("an admin token may provision any project's database", async () => {
    const env = await make();
    const project = await createProject(env);
    expect((await db(env, project.id, env.adminToken, "POST")).status).toBe(200);
    expect((await db(env, project.id, env.adminToken)).json.production.state).toBe("ready");
  });
});

describe("app databases not configured", () => {
  test("is 503 app_database_unavailable after authorization, on every route", async () => {
    const env = await setup();
    envs.push(env);
    const project = await createProject(env);
    for (const [method, path, body] of DB_ROUTES) {
      const reply = await api(env.server, `/v1/projects/${project.id}/${path}`, project.token, method, body);
      expect(reply.status).toBe(503);
      expect(reply.json.error.code).toBe("app_database_unavailable");
    }
  });
});

describe("provisioning", () => {
  test("new allocations are refused unless PostgreSQL capacity is healthy", async () => {
    const env = await make();
    const project = await createProject(env);
    (env.appDatabase as unknown as { capacityState: () => string }).capacityState = () => "pending";

    const reply = await db(env, project.id, project.token, "POST");

    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe("app_database_capacity");
    expect(reply.json.error.details.reason).toBe("postgres_connections");
    expect(env.appDatabase?.store.get(project.id, "production")).toBeUndefined();
  });

  test("DATABASE_URL reservation is atomic against a concurrent environment update", async () => {
    const env = await make();
    const project = await createProject(env);
    const hold = env.appDatabase!.holdProvisioning();
    const creating = db(env, project.id, project.token, "POST");
    await hold.entered;
    const updating = api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", {
      scope: "production",
      set: { DATABASE_URL: "postgres://tenant-owned" },
      unset: [],
    });
    hold.release();

    const [created, updated] = await Promise.all([creating, updating]);
    expect(created.status).toBe(200);
    expect(updated.status).toBe(409);
    expect(updated.json.error.code).toBe("env_name_managed");
  });

  test("a slow PostgreSQL provision for one project does not hold the global quota reservation queue", async () => {
    const env = await make();
    const first = await createProject(env);
    const second = await createProject(env);
    const original = env.appDatabase!.provisioner.ensureProvisioned.bind(env.appDatabase!.provisioner);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    env.appDatabase!.provisioner.ensureProvisioned = async (projectId, scope) => {
      if (projectId === first.id) {
        enter();
        await held;
      }
      return original(projectId, scope);
    };

    const slow = db(env, first.id, first.token, "POST");
    await entered;
    const fast = await db(env, second.id, second.token, "POST");
    expect(fast.status).toBe(200);
    release();
    expect((await slow).status).toBe(200);
  });

  test("provisions one database, idempotently, with fixed fields and a redacted URL (previews use it too)", async () => {
    const env = await make();
    const project = await createProject(env);
    const first = await db(env, project.id, project.token, "POST");
    expect(first.status).toBe(200);
    const hex = project.id.slice(4).replaceAll("-", "");
    expect(Object.keys(first.json)).toEqual(["production"]);
    const view = first.json.production;
    expect(view.name).toBe(`mfp_${hex}`);
    expect(view.state).toBe("ready");
    expect(view.url).toBe(`postgres://mfp_${hex}:****@${GATE}:5432/mfp_${hex}?sslmode=disable`);
    expect(view.quotaBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES);
    expect(view.connectionLimit).toBe(5);
    expect(view.envName).toBe("DATABASE_URL");
    expect(view.sizeBytes).toBeNull();
    expect(view).not.toHaveProperty("convergence");
    // Idempotent: a repeat returns the same view and provisions nothing new.
    const second = await db(env, project.id, project.token, "POST");
    expect(second.json).toEqual(first.json);
    expect(env.appDatabase?.store.listAll()).toHaveLength(1);

    // GET returns the same shape.
    expect((await db(env, project.id, project.token)).json).toEqual(first.json);
    // GET /env shows the managed name in both scopes once a database exists (previews get it too).
    const envList = await api(env.server, `/v1/projects/${project.id}/env`, project.token);
    expect(envList.status).toBe(200);
    expect(envList.json.scopes).toHaveLength(2);
    for (const scope of envList.json.scopes) {
      expect(scope.managed).toEqual(["DATABASE_URL"]);
      // the managed variable is listed as a secret one, with no value, and is not part of `names`
      expect(scope.variables).toEqual([{ name: "DATABASE_URL", secret: true }]);
      expect(scope.names).toEqual([]);
    }
  });

  test("create is refused at the total quota budget (409 app_database_capacity)", async () => {
    const env = await make();
    const projects = Math.floor(DEFAULT_TOTAL_QUOTA_BYTES / DEFAULT_DATABASE_QUOTA_BYTES); // 10
    for (let i = 0; i < projects; i++) {
      const project = await createProject(env);
      expect((await db(env, project.id, project.token, "POST")).status).toBe(200);
    }
    const over = await createProject(env);
    const reply = await db(env, over.id, over.token, "POST");
    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe("app_database_capacity");
    expect(reply.json.error.details.reason).toBe("total");
    // Nothing was written for the refused project.
    expect(env.appDatabase?.store.get(over.id, "production")).toBeUndefined();
  });

  test("a reserved but not yet provisioned database counts against the budget", async () => {
    const env = await make();
    const projects = Math.floor(DEFAULT_TOTAL_QUOTA_BYTES / DEFAULT_DATABASE_QUOTA_BYTES);
    for (let i = 0; i < projects - 1; i++) {
      const project = await createProject(env);
      expect((await db(env, project.id, project.token, "POST")).status).toBe(200);
    }
    const partial = await createProject(env);
    const partialNames = deriveAppDatabaseNames(partial.id, "production");
    env.appDatabase!.store.ensureIntent(partial.id, "production", () => ({
      dbName: partialNames.database,
      roleName: partialNames.role,
      passwordEnc: env.appDatabase!.crypto.seal("x".repeat(43), { projectId: partial.id, scope: "production" }),
      keyVersion: 1,
      quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES,
    }));
    const target = await createProject(env);
    const reply = await db(env, target.id, target.token, "POST");
    expect(reply.status).toBe(409);
    expect(reply.json.error.details.reason).toBe("total");
    expect(env.appDatabase!.store.get(target.id, "production")).toBeUndefined();
  });

  test("concurrent creates cannot over-allocate the shared 10 GiB budget", async () => {
    const env = await make();
    const projects = Math.floor(DEFAULT_TOTAL_QUOTA_BYTES / DEFAULT_DATABASE_QUOTA_BYTES);
    for (let i = 0; i < projects - 1; i++) {
      const project = await createProject(env);
      expect((await db(env, project.id, project.token, "POST")).status).toBe(200);
    }
    const a = await createProject(env);
    const b = await createProject(env);
    const replies = await Promise.all([db(env, a.id, a.token, "POST"), db(env, b.id, b.token, "POST")]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(env.appDatabase!.store.totals().quotaBytes).toBe(DEFAULT_TOTAL_QUOTA_BYTES);
  });

  test("only an admin can change a database quota and the updated quota is returned", async () => {
    const env = await make();
    const project = await provisioned(env);
    const projectAttempt = await db(env, project.id, project.token, "POST", { quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2 }, "/quota");
    expect(projectAttempt.status).toBe(403);
    const updated = await db(
      env,
      project.id,
      env.adminToken,
      "POST",
      { quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2 },
      "/quota",
    );
    expect(updated.status).toBe(200);
    expect(updated.json.production.quotaBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES * 2);
  });

  test("get_database reports whether the last measured size reached the 80% warning threshold", async () => {
    const env = await make();
    const project = await provisioned(env);
    env.appDatabase!.store.recordSize(project.id, "production", Math.ceil(DEFAULT_DATABASE_QUOTA_BYTES * 0.8));
    const reply = await db(env, project.id, project.token);
    expect(reply.json.production.quotaWarning).toBe(true);
    env.appDatabase!.store.recordSize(project.id, "production", Math.ceil(DEFAULT_DATABASE_QUOTA_BYTES * 0.8) - 1);
    expect((await db(env, project.id, project.token)).json.production.quotaWarning).toBe(false);
  });

  test("a failed provisioning is 502 with a fixed reason; a held run answers after release", async () => {
    const env = await make();
    const project = await createProject(env);
    env.appDatabase!.failWith = { code: "provisioning_failed", reason: "roles_failed" };
    const failed = await db(env, project.id, project.token, "POST");
    expect(failed.status).toBe(502);
    expect(failed.json.error.code).toBe("app_database_provisioning_failed");
    expect(failed.json.error.details.reason).toBe("roles_failed");

    env.appDatabase!.failWith = undefined;
    const held = env.appDatabase!.holdProvisioning();
    const pending = db(env, project.id, project.token, "POST");
    await held.entered;
    held.release();
    expect((await pending).status).toBe(200);
  });
});

describe("quota route", () => {
  test("accepts only quotaBytes; a scope or any other field is 400, and a database that does not exist is 404", async () => {
    const env = await make();
    const project = await provisioned(env);
    for (const body of [{ scope: "production", quotaBytes: 2 * DEFAULT_DATABASE_QUOTA_BYTES }, { quotaBytes: 1024 }, {}, { quotaBytes: "5" }]) {
      const reply = await db(env, project.id, env.adminToken, "POST", body, "/quota");
      expect(reply.status).toBe(400);
      expect(reply.json.error.code).toBe("invalid_request");
    }
    const bare = await createProject(env);
    expect((await db(env, bare.id, env.adminToken, "POST", { quotaBytes: 2 * DEFAULT_DATABASE_QUOTA_BYTES }, "/quota")).status).toBe(404);
  });

  test("raising it is the only way out of a quota suspension, and it never resumes by itself", async () => {
    const env = await make();
    const project = await provisioned(env);
    env.appDatabase!.store.suspend(project.id, "production");
    const suspended = await db(env, project.id, project.token);
    expect(suspended.json.production.state).toBe("suspended");
    // A retried create does not reopen it.
    const again = await db(env, project.id, project.token, "POST");
    expect(again.status).toBe(409);
    expect((await db(env, project.id, project.token)).json.production.state).toBe("suspended");
  });
});

describe("deleting the database", () => {
  test("is operator-only: no token is 401, a project token is 403, and nothing is dropped", async () => {
    const env = await make();
    const project = await provisioned(env);
    const anonymous = await api(env.server, `/v1/projects/${project.id}/database`, undefined, "DELETE");
    expect(anonymous.status).toBe(401);
    const owner = await db(env, project.id, project.token, "DELETE");
    expect(owner.status).toBe(403);
    expect(env.appDatabase!.store.get(project.id, "production")).toBeDefined();
  });

  test("drops the database and its role, frees the budget, lets the project set DATABASE_URL, and a repeat is 404", async () => {
    const env = await make();
    const project = await provisioned(env);
    const kept = await provisioned(env);

    const reply = await db(env, project.id, env.adminToken, "DELETE");

    expect(reply.status).toBe(204);
    expect(reply.text).toBe("");
    expect((await db(env, project.id, project.token)).json).toEqual({ production: null });
    expect(env.appDatabase!.store.get(project.id, "production")).toBeUndefined();
    expect(env.appDatabase!.store.totals().count).toBe(1);
    expect((await db(env, kept.id, kept.token)).json.production.state).toBe("ready");
    const set = await api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", { scope: "production", set: { DATABASE_URL: "postgres://mine" }, unset: [] });
    expect(set.status).toBe(200);
    expect((await db(env, project.id, env.adminToken, "DELETE")).status).toBe(404);
    expect((await db(env, UNKNOWN_PROJECT, env.adminToken, "DELETE")).status).toBe(404);
  });

  test("a drop that outlasts the deadline is 504 with Retry-After, and the same request finishes it", async () => {
    const env = await make({ appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage, { provisionTimeoutMs: 2 }) });
    const project = await provisioned(env);
    const original = env.appDatabase!.provisioner.drop.bind(env.appDatabase!.provisioner);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let ended!: () => void;
    const finished = new Promise<void>((resolve) => (ended = resolve));
    // The first run is cut short after the deadline (its PostgreSQL work did not finish): the row stays.
    env.appDatabase!.provisioner.drop = async () => {
      await held;
      ended();
      return { ok: false, error: { code: "provisioning_failed", reason: "postgres_unreachable" } };
    };

    const timedOut = await db(env, project.id, env.adminToken, "DELETE");
    expect(timedOut.status).toBe(504);
    expect(timedOut.json.error.code).toBe("app_database_provisioning_timeout");
    expect(timedOut.headers.get("retry-after")).toBe("5");
    release();
    await finished;
    expect(env.appDatabase!.store.get(project.id, "production")).toBeDefined();
    env.appDatabase!.provisioner.drop = original;
    expect((await db(env, project.id, env.adminToken, "DELETE")).status).toBe(204);
  });
});

describe("env name conflict", () => {
  test("the env API refuses to set or unset DATABASE_URL while a database exists (409 env_name_managed)", async () => {
    const env = await make();
    const project = await provisioned(env);
    for (const body of [
      { scope: "production", set: { DATABASE_URL: "postgres://x" }, unset: [] },
      { scope: "preview", set: { DATABASE_URL: "postgres://x" }, unset: [] },
      { scope: "production", set: {}, unset: ["DATABASE_URL"] },
    ]) {
      const reply = await api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", body);
      expect(reply.status).toBe(409);
      expect(reply.json.error.code).toBe("env_name_managed");
    }
    // Marking it secret is refused too (it is managed: there is nothing of the tenant's to mark), and nothing is written.
    const marked = await api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", { scope: "production", secret: { DATABASE_URL: true } });
    expect([marked.status, marked.json.error.code]).toEqual([409, "env_name_managed"]);
    const objectForm = await api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", { scope: "production", set: { DATABASE_URL: { value: "postgres://x", secret: false } } });
    expect([objectForm.status, objectForm.json.error.code]).toEqual([409, "env_name_managed"]);
    // Setting any other name still works.
    const ok = await api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", { scope: "production", set: { OTHER: "v" }, unset: [] });
    expect(ok.status).toBe(200);
  });

  test("creating a database is refused while DATABASE_URL is set in the env store (409 env_name_conflict)", async () => {
    const env = await make();
    const project = await createProject(env);
    const set = await api(env.server, `/v1/projects/${project.id}/env`, project.token, "PATCH", {
      scope: "production",
      set: { DATABASE_URL: "postgres://someone-else" },
      unset: [],
    });
    expect(set.status).toBe(200);
    const reply = await db(env, project.id, project.token, "POST");
    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe("env_name_conflict");
    expect(env.appDatabase?.store.get(project.id, "production")).toBeUndefined();
  });
});

describe("the password never leaks", () => {
  test("the raw password appears in no response, internal error or stored plaintext", async () => {
    const env = await make();
    const project = await provisioned(env);
    const replies = [
      await db(env, project.id, project.token, "POST"),
      await db(env, project.id, project.token),
      await api(env.server, `/v1/projects/${project.id}/env`, project.token),
    ];
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.text).not.toContain(FAKE_APP_DATABASE_PASSWORD);
    }
    // The database views show the redacted URL; the env listing names only.
    expect(replies[0]!.text).toContain("****");
    // The sealed envelope is the only place the secret exists in the control plane.
    const rows = JSON.stringify(env.storage.sqlite.query("SELECT password_enc FROM project_app_databases").all());
    expect(rows).not.toContain(FAKE_APP_DATABASE_PASSWORD);
    expect(rows).toContain("mfe1.");
    expect(JSON.stringify(env.internalErrors)).not.toContain(FAKE_APP_DATABASE_PASSWORD);
  });
});
