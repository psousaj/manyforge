import { afterEach, describe, expect, test } from "bun:test";
import {
  AppDatabaseQuotaWatcher,
  DEFAULT_DATABASE_QUOTA_BYTES,
  DEFAULT_TOTAL_QUOTA_BYTES,
  deriveAppDatabaseNames,
} from "@manyforge/app-database";
import {
  FAKE_APP_DATABASE_PASSWORD,
  api,
  call,
  createProject,
  fakeAppDatabaseAdmin,
  MGMT,
  setup,
  testEnvBox,
  uploadInit,
  type Env,
} from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const UNKNOWN_PROJECT = "prj_00000000-0000-4000-8000-000000000000";
const GATE = "10.250.47.2";
const DB_ROUTES: readonly [string, string, unknown?][] = [
  ["POST", "database"],
  ["GET", "database"],
  ["POST", "database/rotate", { scope: "production" }],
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

const MATRIX_RUNTIME = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: ["DATABASE_URL"], optional: [] },
};

async function startMatrixGuest(env: Env & { hosting: NonNullable<Env["hosting"]> }, projectId: string, token: string, scope: "production" | "preview") {
  const encoded = encodeArtifactUpload({
    "index.html": "<!doctype html><title>managed verifier matrix</title>",
    "server/entry.mjs": "export default {}",
    ".manyforge/runtime.json": JSON.stringify(MATRIX_RUNTIME),
  });
  const uploaded = await call(env.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token));
  expect(uploaded.status).toBe(201);
  const previewReply = await env.hosting.settle(api(env.server, `/v1/projects/${projectId}/previews`, token, "POST", {
    digest: encoded.digest,
    ttlSeconds: scope === "preview" ? 1 : 3600,
  }));
  expect(previewReply.status).toBe(201);
  const previewId = previewReply.json.previewId as string;
  if (scope === "production") {
    const published = await env.hosting.settle(api(env.server, `/v1/projects/${projectId}/publish`, token, "POST", {
      digest: encoded.digest,
      expectedCurrentDigest: null,
    }));
    expect(published.status).toBe(200);
    const removed = await env.hosting.settle(api(env.server, `/v1/projects/${projectId}/previews/${previewId}`, token, "DELETE"));
    expect(removed.status).toBe(204);
  }
  expect(env.hosting.world.sandboxes.size).toBeGreaterThan(0);
  return { previewId };
}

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
    expect(env.appDatabase?.store.list(mine.id)).toEqual([]);
  });

  test("an admin token may provision any project's database", async () => {
    const env = await make();
    const project = await createProject(env);
    expect((await db(env, project.id, env.adminToken, "POST")).status).toBe(200);
    expect((await db(env, project.id, env.adminToken)).json.production.state).toBe("ready");
  });

  test("database creation applies each verifier inside scope maintenance", async () => {
    const env = await make({ hosting: {} });
    const project = await createProject(env);
    const supervisor = env.hosting!.supervisor;
    const maintenance = supervisor.withCredentialMaintenance.bind(supervisor);
    const scopes: string[] = [];
    supervisor.withCredentialMaintenance = async (projectId, scope, operation) => {
      scopes.push(`${projectId}/${scope}`);
      return maintenance(projectId, scope, operation);
    };

    const reply = await db(env, project.id, project.token, "POST");
    expect(reply.status).toBe(200);
    expect(scopes).toEqual([`${project.id}/production`, `${project.id}/preview`]);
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
    expect(env.appDatabase?.store.list(project.id)).toEqual([]);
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

  test("provisions both scopes, idempotently, with fixed fields and a redacted URL", async () => {
    const env = await make();
    const project = await createProject(env);
    const first = await db(env, project.id, project.token, "POST");
    expect(first.status).toBe(200);
    const hex = project.id.slice(4).replaceAll("-", "");
    for (const [scope, suffix] of [["production", ""], ["preview", "_pv"]] as const) {
      const view = first.json[scope];
      expect(view.name).toBe(`mfp_${hex}${suffix}`);
      expect(view.state).toBe("ready");
      expect(view.url).toBe(`postgres://mfp_${hex}${suffix}:****@${GATE}:5432/mfp_${hex}${suffix}?sslmode=disable`);
      expect(view.quotaBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES);
      expect(view.connectionLimit).toBe(5);
      expect(view.envName).toBe("DATABASE_URL");
      expect(view.sizeBytes).toBeNull();
    }
    // Idempotent: a repeat returns the same view and provisions nothing new.
    const second = await db(env, project.id, project.token, "POST");
    expect(second.json).toEqual(first.json);
    expect(env.appDatabase?.store.list(project.id)).toHaveLength(2);

    // GET returns the same shape.
    expect((await db(env, project.id, project.token)).json).toEqual(first.json);
    // GET /env shows the managed name once a database exists.
    const envList = await api(env.server, `/v1/projects/${project.id}/env`, project.token);
    expect(envList.status).toBe(200);
    for (const scope of envList.json.scopes) expect(scope.managed).toEqual(["DATABASE_URL"]);
  });

  test("create is refused at the total quota budget (409 app_database_capacity)", async () => {
    const env = await make();
    const perProject = 2 * DEFAULT_DATABASE_QUOTA_BYTES; // two scopes
    const projects = Math.floor(DEFAULT_TOTAL_QUOTA_BYTES / perProject); // 5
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
    expect(env.appDatabase?.store.list(over.id)).toEqual([]);
  });

  test("create reserves quota for both scopes when the project has no database rows yet", async () => {
    const env = await make();
    for (let i = 0; i < 4; i++) {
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
    expect(env.appDatabase!.store.list(target.id)).toEqual([]);
  });

  test("concurrent creates cannot over-allocate the shared 10 GiB budget", async () => {
    const env = await make();
    for (let i = 0; i < 4; i++) {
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
    const projectAttempt = await db(env, project.id, project.token, "POST", { scope: "production", quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2 }, "/quota");
    expect(projectAttempt.status).toBe(403);
    const updated = await db(
      env,
      project.id,
      env.adminToken,
      "POST",
      { scope: "production", quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2 },
      "/quota",
    );
    expect(updated.status).toBe(200);
    expect(updated.json.production.quotaBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES * 2);
  });

  test("raising quota returns after the database has resumed", async () => {
    const env = await make({
      appDatabaseAdmin: (storage) => {
        const admin = fakeAppDatabaseAdmin(storage);
        return {
          ...admin,
          applyQuota: async (projectId, scope) => {
            admin.store.resume(projectId, scope);
            return admin.store.get(projectId, scope);
          },
        };
      },
    });
    const project = await provisioned(env);
    const store = env.appDatabase!.store;
    expect(store.suspend(project.id, "production")).toBe(true);

    const updated = await db(env, project.id, env.adminToken, "POST", {
      scope: "production",
      quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2,
    }, "/quota");

    expect(updated.status).toBe(200);
    expect(store.get(project.id, "production")?.quotaSuspended).toBe(false);
  });

  test("quota resume runs through supervisor credential maintenance", async () => {
    let fake!: ReturnType<typeof fakeAppDatabaseAdmin>;
    const env = await make({
      hosting: {},
      appDatabaseAdmin: (storage) => {
        fake = fakeAppDatabaseAdmin(storage);
        return {
          ...fake,
          applyQuota: async (projectId, scope) => {
            fake.store.resume(projectId, scope);
            return fake.store.get(projectId, scope);
          },
        };
      },
    });
    const project = await provisioned(env);
    fake.store.suspend(project.id, "production");
    const supervisor = env.hosting!.supervisor;
    const maintenance = supervisor.withCredentialMaintenance.bind(supervisor);
    let calls = 0;
    supervisor.withCredentialMaintenance = async (projectId, scope, operation) => {
      calls += 1;
      return maintenance(projectId, scope, operation);
    };

    const reply = await db(env, project.id, env.adminToken, "POST", {
      scope: "production",
      quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2,
    }, "/quota");

    expect(reply.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("known suspended rotation refusal is checked inside the actor before maintenance drains guests", async () => {
    const env = await make({ hosting: {} });
    const project = await provisioned(env);
    env.appDatabase!.store.suspend(project.id, "production");
    const supervisor = env.hosting!.supervisor;
    const maintenance = supervisor.withCredentialMaintenance.bind(supervisor);
    let calls = 0;
    supervisor.withCredentialMaintenance = async (projectId, scope, operation, shouldMaintain) => {
      calls += 1;
      return maintenance(projectId, scope, operation, shouldMaintain);
    };

    const reply = await db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate");
    expect(reply.status).toBe(409);
    expect(calls).toBe(1);
  });

  test("ensure refuses a known suspended database before guest maintenance drains its scope", async () => {
    const env = await make({ hosting: {} });
    const project = await provisioned(env);
    env.appDatabase!.store.suspend(project.id, "production");
    const supervisor = env.hosting!.supervisor;
    const maintenance = supervisor.withCredentialMaintenance.bind(supervisor);
    let calls = 0;
    const maintenanceChecks: boolean[] = [];
    supervisor.withCredentialMaintenance = async (projectId, scope, operation, shouldMaintain) => {
      calls += 1;
      return maintenance(projectId, scope, operation, shouldMaintain === undefined
        ? undefined
        : async () => {
            const required = await shouldMaintain();
            maintenanceChecks.push(required);
            return required;
          });
    };

    const reply = await db(env, project.id, project.token, "POST");

    expect(reply.status).toBe(409);
    expect(calls).toBe(2);
    expect(maintenanceChecks).toEqual([false, false]);
    expect(env.appDatabase!.store.get(project.id, "production")).toMatchObject({ state: "suspended", quotaSuspended: true });
  });

  test("a failed quota repair is reported, and a successful retry adopts the same durable credential version", async () => {
    let fake!: ReturnType<typeof fakeAppDatabaseAdmin>;
    let repairAttempts = 0;
    const env = await make({
      appDatabaseAdmin: (storage) => {
        fake = fakeAppDatabaseAdmin(storage);
        return {
          ...fake,
          applyQuota: async (projectId, scope) => {
            repairAttempts++;
            let row = fake.store.get(projectId, scope);
            if (row?.state === "suspended") {
              fake.store.resume(projectId, scope);
              row = fake.store.get(projectId, scope);
            }
            if (repairAttempts === 1) {
              fake.store.markFailed(projectId, scope, "login_probe_failed");
              fake.store.suspend(projectId, scope);
            } else {
              if (row?.state === "failed") fake.store.markProvisioning(projectId, scope);
              fake.store.markReady(projectId, scope);
            }
            return fake.store.get(projectId, scope);
          },
          applyQuotaWithOutcome: async (projectId, scope) => {
            const row = await (async () => {
              repairAttempts++;
              let current = fake.store.get(projectId, scope);
              if (current?.state === "suspended") {
                fake.store.resume(projectId, scope);
                current = fake.store.get(projectId, scope);
              }
              if (repairAttempts === 1) {
                fake.store.markFailed(projectId, scope, "login_probe_failed");
                fake.store.suspend(projectId, scope);
              } else {
                if (current?.state === "failed") fake.store.markProvisioning(projectId, scope);
                fake.store.markReady(projectId, scope);
              }
              return fake.store.get(projectId, scope);
            })();
            return { row, resumeAttempted: true, resumeSucceeded: repairAttempts > 1 };
          },
        };
      },
    });
    const project = await provisioned(env);
    fake.store.beginRotation(project.id, "production", {
      passwordEnc: fake.crypto.seal("repaired-password", { projectId: project.id, scope: "production" }),
      keyVersion: fake.crypto.keyVersion,
    });
    fake.store.suspend(project.id, "production");
    const desiredVersion = fake.store.get(project.id, "production")?.secretVersion;
    const body = { scope: "production", quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2 };

    const failed = await db(env, project.id, env.adminToken, "POST", body, "/quota");
    const repaired = await db(env, project.id, env.adminToken, "POST", body, "/quota");

    expect(failed.status).toBe(502);
    expect(failed.json.error.code).toBe("app_database_provisioning_failed");
    expect(repaired.status).toBe(200);
    expect(fake.store.get(project.id, "production")?.secretVersion).toBe(desiredVersion);
    expect(repairAttempts).toBe(2);
  });

  test.each([
    ["failed login probe", false, 502, "suspended"],
    ["successful login probe", true, 200, "ready"],
  ] as const)("real quota watcher + HTTP handler: %s resumes with the correct response", async (_label, succeeds, status, finalState) => {
    const versions: Record<"production" | "preview", number> = { production: 1, preview: 1 };
    let fake!: ReturnType<typeof fakeAppDatabaseAdmin>;
    const env = await setup({
      mode: "artifact-hosting",
      appDatabaseAdmin: (storage) => {
        fake = fakeAppDatabaseAdmin(storage);
        fake.onVerifierWrite = (_projectId, scope) => { versions[scope] += 1; };
        return fake;
      },
      hosting: {
        managed: {
          readiness: () => "ready",
          hasIntent: () => true,
          forScope: (_projectId, scope) => ({
            values: { DATABASE_URL: `postgres://tenant@10.250.47.2/app?scope=${scope}&credentialVersion=${versions[scope]}` },
            version: versions[scope],
            extraSecrets: {},
            privateAddresses: ["10.250.47.2"],
          }),
        },
      },
    });
    envs.push(env);
    const project = await provisioned(env);
    const hostedEnvMatchesVersion: boolean[] = [];
    env.hosting!.world.beforeServe = async (_id, request) => {
      const url = new URL(request.env?.DATABASE_URL ?? "postgres://invalid");
      const scope = url.searchParams.get("scope") as "production" | "preview";
      hostedEnvMatchesVersion.push(Number(url.searchParams.get("credentialVersion")) === versions[scope]);
    };
    await startMatrixGuest(env as Env & { hosting: NonNullable<Env["hosting"]> }, project.id, project.token, "production");
    const servesBeforeResume = env.hosting!.world.serveCalls.length;
    const admin = env.appDatabase!;
    admin.store.suspend(project.id, "production");
    let roleLogin = false;
    const row = admin.store.get(project.id, "production")!;
    const watcher = new AppDatabaseQuotaWatcher({
      store: admin.store as never,
      pool: {
        query: async (text: string) => {
          if (text.includes("shobj_description")) {
            return { rows: [{ marker: `manyforge-appdb:v1:${row.projectId}:${row.scope}:${row.roleName}`, owner: row.roleName }] };
          }
          if (text.includes("pg_database_size")) return { rows: [{ size_bytes: "1" }] };
          if (text.includes("ALTER ROLE") && text.includes("NOLOGIN")) roleLogin = false;
          else if (text.includes("ALTER ROLE") && text.includes("LOGIN")) roleLogin = true;
          if (text.includes("rolcanlogin")) return { rows: [{ rolcanlogin: roleLogin }] };
          if (text.includes("count(*)::text")) return { rows: [{ count: "0" }] };
          return { rows: [] };
        },
      } as never,
      onResumeProvisioning: async (projectId, scope) => {
        const result = await admin.provisioner.ensureProvisioned(projectId, scope);
        if (succeeds && result.ok) roleLogin = true;
        return succeeds && result.ok;
      },
      withCredentialMaintenance: (projectId, scope, operation) =>
        env.hosting!.supervisor.withCredentialMaintenance(projectId, scope, operation),
    });
    admin.applyQuotaWithOutcome = (projectId, scope) => watcher.applyQuotaWithOutcome(projectId, scope);
    Object.assign(admin, { quotaApplyUsesMaintenance: true });
    const writes: string[] = [];
    admin.onVerifierWrite = (projectId, scope) => {
      writes.push(`${projectId}/${scope}`);
      versions[scope] += 1;
    };
    if (!succeeds) admin.failWith = { code: "provisioning_failed", reason: "login_probe_failed" };

    const response = await env.hosting!.settle(db(env, project.id, env.adminToken, "POST", {
      scope: "production",
      quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2,
    }, "/quota"));

    try {
      expect(succeeds ? [200, 202] : [status]).toContain(response.status);
      expect(admin.store.get(project.id, "production")?.state).toBe(finalState);
      expect(admin.store.get(project.id, "production")?.quotaSuspended).toBe(!succeeds);
      expect(roleLogin).toBe(succeeds);
      expect(writes).toEqual(succeeds ? [`${project.id}/production`] : []);
      if (succeeds) {
        for (let attempt = 0; attempt < 20 && env.hosting!.world.serveCalls.length <= servesBeforeResume; attempt++) {
          await env.hosting!.clock.advance(500);
        }
        expect(env.hosting!.world.serveCalls.length).toBeGreaterThan(servesBeforeResume);
        expect(hostedEnvMatchesVersion.every(Boolean)).toBe(true);
        expect(new URL(env.hosting!.world.serveCalls.at(-1)!.request.env!.DATABASE_URL!).searchParams.get("credentialVersion"))
          .toBe(String(versions.production));
      }
    } finally {
      await watcher.close();
    }
  });

  test("a repaired database with incomplete workload adoption returns a convergence response and later polls ready", async () => {
    const env = await make({ hosting: {} });
    const project = await provisioned(env);
    env.hosting!.supervisor.converge = async () => ({ converged: false });

    const response = await db(env, project.id, env.adminToken, "POST", {
      scope: "production",
      quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2,
    }, "/quota");

    expect(response.status).toBe(202);
    expect(response.json.state).toBe("converging");
    expect(response.headers.get("retry-after")).toBe("5");
    const status = env.hosting!.supervisor.status.bind(env.hosting!.supervisor);
    env.hosting!.supervisor.status = () => ({
      ...status(),
      instances: [{
        id: "rin_database_adopted",
        projectId: project.id,
        kind: "production",
        digest: "a".repeat(64),
        status: "ready",
        envRevision: 0,
        managedVersion: env.appDatabase!.store.get(project.id, "production")!.secretVersion,
        recentExits: 0,
        expiresAt: Date.now() + 60_000,
        lastUsedAt: Date.now(),
      }],
    });
    const polled = await db(env, project.id, project.token);
    expect(polled.status).toBe(200);
    expect(polled.json.production.convergence).toBe("converged");
  });

  test("get_database reports whether the last measured size reached the 80% warning threshold", async () => {
    const env = await make();
    const project = await provisioned(env);
    env.appDatabase!.store.recordSize(project.id, "production", Math.ceil(DEFAULT_DATABASE_QUOTA_BYTES * 0.8));
    env.appDatabase!.store.recordSize(project.id, "preview", Math.ceil(DEFAULT_DATABASE_QUOTA_BYTES * 0.8) - 1);
    const reply = await db(env, project.id, project.token);
    expect(reply.json.production.quotaWarning).toBe(true);
    expect(reply.json.preview.quotaWarning).toBe(false);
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

  test("reports a distinct disk-floor capacity reason when allocation is refused", async () => {
    const env = await make();
    const project = await createProject(env);
    env.appDatabase!.failWith = { code: "disk_capacity_unavailable" };
    const reply = await db(env, project.id, project.token, "POST");
    expect(reply.status).toBe(409);
    expect(reply.json.error).toMatchObject({ code: "app_database_capacity", details: { reason: "disk_floor" } });
  });

  test("reports the physical data-volume floor separately at database reservation", async () => {
    const floor = 3 * 1024 ** 3;
    const env = await make({
      appDatabaseAdmin: (storage) => ({
        ...fakeAppDatabaseAdmin(storage),
        diskCapacity: () => ({ freeBytes: floor - 1, floorBytes: floor }),
      }),
    });
    const project = await createProject(env);

    const reply = await db(env, project.id, project.token, "POST");

    expect(reply.status).toBe(409);
    expect(reply.json.error).toMatchObject({ code: "app_database_capacity", details: { reason: "disk_floor" } });
  });

  test("reports measured aggregate database usage separately from the physical floor", async () => {
    const env = await make();
    const existing = await provisioned(env);
    env.appDatabase!.store.recordSize(existing.id, "production", 9 * 1024 ** 3);
    const next = await createProject(env);

    const reply = await db(env, next.id, next.token, "POST");

    expect(reply.status).toBe(409);
    expect(reply.json.error).toMatchObject({ code: "app_database_capacity", details: { reason: "measured_usage" } });
  });
});

describe("rotation", () => {
  test("runs the PostgreSQL rotation through supervisor credential maintenance", async () => {
    const env = await make({ hosting: {} });
    const project = await provisioned(env);
    const supervisor = env.hosting!.supervisor;
    const maintenance = supervisor.withCredentialMaintenance.bind(supervisor);
    let calls = 0;
    supervisor.withCredentialMaintenance = async (projectId, scope, operation) => {
      calls += 1;
      return maintenance(projectId, scope, operation);
    };

    const reply = await db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate");

    expect(reply.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("a rotation that times out continues into workload convergence when the database intent commits", async () => {
    const env = await make({
      appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage, { provisionTimeoutMs: 2 }),
      hosting: {},
    });
    const project = await provisioned(env);
    const original = env.appDatabase!.provisioner.rotate.bind(env.appDatabase!.provisioner);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    env.appDatabase!.provisioner.rotate = async (...args) => {
      await hold;
      return original(...args);
    };
    let finishAdoption!: () => void;
    const adoption = new Promise<void>((resolve) => (finishAdoption = resolve));
    let adopted = 0;
    env.hosting!.supervisor.converge = async () => {
      adopted += 1;
      finishAdoption();
      return { converged: true };
    };

    const rotating = db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate");
    const timedOut = await rotating;
    expect(timedOut.status).toBe(504);
    expect(timedOut.json.error.code).toBe("app_database_provisioning_timeout");
    expect(timedOut.headers.get("retry-after")).toBe("5");
    // The rotation keeps running after the deadline. Repeating it would rotate a second time (the
    // password is replaced again and workloads restart), so the only safe instruction is read-only polling.
    expect(timedOut.json.error.message).toMatch(/still running/i);
    expect(timedOut.json.error.message).toMatch(/do not rotate again/i);
    expect(timedOut.json.error.message).toMatch(/GET \/v1\/projects\/:id\/database/);
    expect(timedOut.json.error.message).not.toMatch(/repeat/i);
    release();
    await adoption;
    expect(adopted).toBe(1);
  });

  test("does not report rotation success until production has converged to the rotated credential", async () => {
    const env = await make({ hosting: {} });
    const project = await provisioned(env);
    let enter!: () => void;
    let finish!: (outcome: { converged: boolean }) => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const held = new Promise<{ converged: boolean }>((resolve) => (finish = resolve));
    env.hosting!.supervisor.converge = async () => {
      enter();
      return held;
    };
    let settled = false;
    const rotating = db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate").then((reply) => {
      settled = true;
      return reply;
    });

    await entered;
    expect(settled).toBe(false);
    finish({ converged: true });
    expect((await rotating).status).toBe(200);
  });

  test("reports a pending convergence after rotation instead of a false failure or success", async () => {
    const env = await make({ hosting: {} });
    const project = await provisioned(env);
    env.hosting!.supervisor.converge = async () => ({ converged: false });

    const reply = await db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate");

    expect(reply.status).toBe(202);
    expect(reply.json.state).toBe("converging");
    expect(reply.headers.get("retry-after")).toBe("5");
    // Per-scope provisioning state stays `ready`; workload convergence is the separate signal the client polls.
    expect(reply.json.production.state).toBe("ready");
    expect(reply.json.production.convergence).toBe("not_running");
    expect(reply.json.production.measurementStale).toBe(true);
    expect(env.appDatabase!.store.get(project.id, "production")!.secretVersion).toBe(2);
    const status = await db(env, project.id, project.token);
    expect(status.status).toBe(200);
    expect(status.json.production.convergence).toBe("not_running");
  });

  test("rotates one scope, bumps secret_version, and returns the same fixed view", async () => {
    const env = await make();
    const project = await provisioned(env);
    const before = env.appDatabase!.store.get(project.id, "production")!.secretVersion;
    const reply = await db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate");
    expect(reply.status).toBe(200);
    expect(reply.json.production.state).toBe("ready");
    expect(env.appDatabase!.store.get(project.id, "production")!.secretVersion).toBe(before + 1);
    // The preview scope was not touched.
    expect(env.appDatabase!.store.get(project.id, "preview")!.secretVersion).toBe(before);
  });

  test("an invalid scope is 400", async () => {
    const env = await make();
    const project = await provisioned(env);
    for (const scope of ["staging", "", null, 5]) {
      const reply = await db(env, project.id, project.token, "POST", { scope }, "/rotate");
      expect(reply.status).toBe(400);
      expect(reply.json.error.code).toBe("invalid_request");
    }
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
    expect(env.appDatabase?.store.list(project.id)).toEqual([]);
  });
});

describe("the password never leaks", () => {
  test("the raw password appears in no response, internal error or stored plaintext", async () => {
    const env = await make();
    const project = await provisioned(env);
    const replies = [
      await db(env, project.id, project.token, "POST"),
      await db(env, project.id, project.token),
      await db(env, project.id, project.token, "POST", { scope: "production" }, "/rotate"),
      await api(env.server, `/v1/projects/${project.id}/env`, project.token),
    ];
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.text).not.toContain(FAKE_APP_DATABASE_PASSWORD);
    }
    // The database views show the redacted URL; the env listing names only.
    expect(replies[0]!.text).toContain("****");
    expect(replies[2]!.text).toContain("****");
    // The sealed envelope is the only place the secret exists in the control plane.
    const rows = JSON.stringify(env.storage.sqlite.query("SELECT password_enc FROM project_app_databases").all());
    expect(rows).not.toContain(FAKE_APP_DATABASE_PASSWORD);
    expect(rows).toContain("mfe1.");
    expect(JSON.stringify(env.internalErrors)).not.toContain(FAKE_APP_DATABASE_PASSWORD);
  });
});
