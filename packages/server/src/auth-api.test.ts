import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { providerSecretColumn, createAuthCrypto, type ProvisionError } from "@manyforge/auth-service";
import { AUTH_PROVIDERS } from "@manyforge/storage";
import { api, call, canonicalSiteHost, createProject, fakeAuthAdmin, FAKE_AUTH_KEY, MGMT, setup, SITE_BASE, siteHost, type Env } from "./test-support";

const SECRET_VALUE = "GOCSPX-super-secret-value-0123456789";
const UNKNOWN_PROJECT = "prj_00000000-0000-4000-8000-000000000000";
const ROUTES: readonly [string, string, unknown?][] = [
  ["GET", "auth"],
  ["PUT", "auth", { enabled: true }],
  ["PUT", "auth/providers/google", { clientId: "id", clientSecret: "secret" }],
  ["DELETE", "auth/providers/google"],
];

let envs: Env[] = [];
afterEach(async () => {
  for (const env of envs) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  envs = [];
});

async function make(options: Parameters<typeof setup>[0] & { timeoutMs?: number } = {}): Promise<Env> {
  const { timeoutMs, ...rest } = options;
  const env = await setup({
    authAdmin: (storage) => fakeAuthAdmin(storage, timeoutMs !== undefined ? { provisionTimeoutMs: timeoutMs } : {}),
    ...rest,
  });
  envs.push(env);
  return env;
}

const auth = (env: Env, id: string, token: string, method = "GET", body?: unknown, suffix = "") =>
  api(env.server, `/v1/projects/${id}/auth${suffix}`, token, method, body);

async function enabled(env: Env) {
  const project = await createProject(env);
  const reply = await auth(env, project.id, project.token, "PUT", { enabled: true });
  expect(reply.status).toBe(200);
  return project;
}

describe("access control", () => {
  test("every auth route needs a valid token before anything else", async () => {
    const env = await make();
    const project = await createProject(env);
    for (const [method, path, body] of ROUTES) {
      for (const id of [project.id, UNKNOWN_PROJECT]) {
        for (const token of [undefined, "mfk_nope", "not a token"]) {
          const reply = await api(env.server, `/v1/projects/${id}/${path}`, token, method, body);
          expect(reply.status).toBe(401);
          expect(reply.json.error.code).toBe("unauthorized");
        }
      }
    }
  });

  test("foreign, unknown and malformed project ids are the same 404 (no existence oracle)", async () => {
    const env = await make();
    const mine = await enabled(env);
    const other = await createProject(env);
    for (const [method, path, body] of ROUTES) {
      const replies = [
        await api(env.server, `/v1/projects/${mine.id}/${path}`, other.token, method, body), // exists, not scoped
        await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/${path}`, other.token, method, body), // unknown
        await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/${path}`, env.adminToken, method, body), // unknown to admin
        await api(env.server, `/v1/projects/bad%20id/${path}`, other.token, method, body), // malformed
      ];
      for (const reply of replies) {
        expect(reply.status).toBe(404);
        expect(reply.json.error.code).toBe("project_not_found");
      }
      expect(new Set(replies.map((reply) => reply.text)).size).toBe(1);
    }
    // The foreign token changed nothing of mine.
    expect((await auth(env, mine.id, mine.token)).json.enabled).toBe(true);
    expect(env.auth?.store.listProviders(mine.id)).toEqual([]);
  });

  test("only canonical prj_ ids can use auth", async () => {
    const env = await make();
    // Ids the storage layer would accept as plain project ids but that have no site host.
    for (const id of ["PRJ_00000000-0000-4000-8000-000000000000", "prj_0000", "legacy-project"]) {
      for (const [method, path, body] of ROUTES) {
        const reply = await api(env.server, `/v1/projects/${id}/${path}`, env.adminToken, method, body);
        expect(reply.status).toBe(404);
        expect(reply.json.error.code).toBe("project_not_found");
      }
    }
    expect(env.auth?.provisionCalls).toEqual([]);
  });

  test("an admin token may configure any project's auth", async () => {
    const env = await make();
    const project = await createProject(env);
    expect((await auth(env, project.id, env.adminToken, "PUT", { enabled: true })).status).toBe(200);
    expect((await auth(env, project.id, env.adminToken)).json.state).toBe("ready");
  });

  test("responses are never cached", async () => {
    const env = await make();
    const project = await enabled(env);
    for (const reply of [
      await auth(env, project.id, project.token),
      await auth(env, project.id, project.token, "PUT", { enabled: true }),
      await auth(env, project.id, project.token, "DELETE", undefined, "/providers/github"),
      await auth(env, project.id, project.token, "PUT", { nope: 1 }),
    ]) {
      expect(reply.headers.get("cache-control")).toBe("no-store");
    }
  });
});

describe("auth not configured on this server", () => {
  test("is 503 auth_unavailable after authentication and authorization, on every route", async () => {
    const env = await setup();
    envs.push(env);
    const project = await createProject(env);
    for (const [method, path, body] of ROUTES) {
      const reply = await api(env.server, `/v1/projects/${project.id}/${path}`, project.token, method, body);
      expect(reply.status).toBe(503);
      expect(reply.json.error.code).toBe("auth_unavailable");
      expect((await api(env.server, `/v1/projects/${project.id}/${path}`, undefined, method, body)).status).toBe(401);
      expect((await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/${path}`, project.token, method, body)).status).toBe(404);
    }
  });
});

describe("GET /v1/projects/:id/auth", () => {
  test("a project that never enabled auth is disabled, with the endpoints it would use", async () => {
    const env = await make();
    const project = await createProject(env);
    const origin = `https://${canonicalSiteHost(env, project.id)}`;
    const reply = await auth(env, project.id, project.token);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({
      enabled: false,
      state: "disabled",
      emailPassword: { enabled: true },
      providers: [],
      authUrl: `${origin}/api/auth`,
      callbackUrls: {
        google: `${origin}/api/auth/callback/google`,
        github: `${origin}/api/auth/callback/github`,
      },
    });
    expect(origin.endsWith(`.${SITE_BASE}`)).toBe(true);
    expect(env.auth?.store.get(project.id)).toBeUndefined(); // reading never creates state
  });

  test("shows provider ids and client ids, never a secret or an encrypted value", async () => {
    const env = await make();
    const project = await enabled(env);
    await auth(env, project.id, project.token, "PUT", { clientId: "g-client", clientSecret: SECRET_VALUE }, "/providers/google");
    await auth(env, project.id, project.token, "PUT", { clientId: "h-client", clientSecret: SECRET_VALUE, enabled: false }, "/providers/github");
    const reply = await auth(env, project.id, project.token);
    expect(reply.json.providers).toEqual([
      { id: "github", enabled: false, clientId: "h-client" },
      { id: "google", enabled: true, clientId: "g-client" },
    ]);
    expect(reply.text).not.toContain(SECRET_VALUE);
    expect(reply.text).not.toContain("mfe1");
    expect(reply.text).not.toContain("secret");
  });

  test("reports a failed provisioning by its fixed reason code, and a retry clears it", async () => {
    const env = await make();
    const project = await createProject(env);
    env.auth!.failWith = { code: "provisioning_failed", reason: "database_failed" };
    expect((await auth(env, project.id, project.token, "PUT", { enabled: true })).status).toBe(502);
    // The real provisioner records `failed` on the row once it exists; so does the double.
    expect((await auth(env, project.id, project.token)).json).toMatchObject({
      enabled: true,
      state: "failed",
      failureReason: "database_failed",
    });
    env.auth!.failWith = undefined;
    const retried = await auth(env, project.id, project.token, "PUT", { enabled: true });
    expect(retried.status).toBe(200);
    expect(retried.json.state).toBe("ready");
    expect(retried.json.failureReason).toBeUndefined();
  });
});

describe("PUT /v1/projects/:id/auth", () => {
  test("enabling provisions the project and is idempotent", async () => {
    const env = await make();
    const project = await createProject(env);
    const first = await auth(env, project.id, project.token, "PUT", { enabled: true });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ enabled: true, state: "ready", emailPassword: { enabled: true }, providers: [] });
    const row = env.auth!.store.get(project.id);
    const again = await auth(env, project.id, project.token, "PUT", { enabled: true });
    expect(again.status).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(env.auth!.store.get(project.id)).toEqual(row); // nothing re-created, no version bump
    expect(env.auth!.provisionCalls).toEqual([project.id, project.id]);
  });

  test("disabling keeps everything, bumps the config version and retires the instance", async () => {
    const env = await make();
    const project = await enabled(env);
    await auth(env, project.id, project.token, "PUT", { clientId: "g", clientSecret: SECRET_VALUE }, "/providers/google");
    const before = env.auth!.store.get(project.id)!;
    const off = await auth(env, project.id, project.token, "PUT", { enabled: false });
    expect(off.status).toBe(200);
    expect(off.json).toMatchObject({ enabled: false, state: "disabled" });
    expect(off.json.providers).toEqual([{ id: "google", enabled: true, clientId: "g" }]); // nothing dropped
    const after = env.auth!.store.get(project.id)!;
    expect(after).toMatchObject({ enabled: false, dbName: before.dbName, state: "ready" });
    expect(after.configVersion).toBe(before.configVersion + 1);
    expect(env.auth!.retired).toEqual([project.id]);
    // Disabling again changes nothing.
    await auth(env, project.id, project.token, "PUT", { enabled: false });
    expect(env.auth!.store.get(project.id)!.configVersion).toBe(after.configVersion);
    expect(env.auth!.retired).toEqual([project.id]);
  });

  test("disabling a project that never had auth creates nothing", async () => {
    const env = await make();
    const project = await createProject(env);
    const reply = await auth(env, project.id, project.token, "PUT", { enabled: false });
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ enabled: false, state: "disabled" });
    expect(env.auth!.store.get(project.id)).toBeUndefined();
    expect(env.auth!.provisionCalls).toEqual([]);
  });

  test("re-enabling converges to the same database and bumps the version", async () => {
    const env = await make();
    const project = await enabled(env);
    const first = env.auth!.store.get(project.id)!;
    await auth(env, project.id, project.token, "PUT", { enabled: false });
    const again = await auth(env, project.id, project.token, "PUT", { enabled: true });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ enabled: true, state: "ready" });
    const row = env.auth!.store.get(project.id)!;
    expect(row).toMatchObject({ enabled: true, dbName: first.dbName, secretEnc: first.secretEnc, rolePasswordEnc: first.rolePasswordEnc });
    expect(row.configVersion).toBe(first.configVersion + 2);
  });

  test("concurrent enables answer the same and leave one row", async () => {
    const env = await make();
    const project = await createProject(env);
    const replies = await Promise.all(Array.from({ length: 8 }, () => auth(env, project.id, project.token, "PUT", { enabled: true })));
    expect(replies.map((reply) => reply.status)).toEqual(Array(8).fill(200));
    expect(new Set(replies.map((reply) => reply.text)).size).toBe(1);
    expect(env.storage.sqlite.query("SELECT count(*) AS n FROM project_auth").get()).toEqual({ n: 1 });
  });

  test("provisioning failures are 502 auth_provisioning_failed with the fixed reason only", async () => {
    const env = await make();
    const project = await createProject(env);
    const cases: [ProvisionError, string][] = [
      [{ code: "provisioning_failed", reason: "database_failed" }, "database_failed"],
      [{ code: "provisioning_failed", reason: "postgres_unreachable" }, "postgres_unreachable"],
      [{ code: "admin_role_unsafe" }, "admin_role_unsafe"],
      [{ code: "postgres_unsupported" }, "postgres_unsupported"],
    ];
    for (const [failure, reason] of cases) {
      env.auth!.failWith = failure;
      const reply = await auth(env, project.id, project.token, "PUT", { enabled: true });
      expect(reply.status).toBe(502);
      expect(reply.json).toEqual({
        error: { code: "auth_provisioning_failed", message: "auth provisioning failed", details: { reason } },
      });
    }
    // A failure after the row exists is recorded; one before it (preflight) is not.
    expect(env.auth!.store.get(project.id)).toMatchObject({ state: "failed", failureReason: "database_failed" });
    env.auth!.failWith = undefined;
    expect((await auth(env, project.id, project.token, "PUT", { enabled: true })).status).toBe(200);
  });

  test("a preflight-style failure leaves no row", async () => {
    const env = await make();
    const project = await createProject(env);
    for (const failure of [{ code: "admin_role_unsafe" }, { code: "provisioning_failed", reason: "postgres_unreachable" }] as const) {
      env.auth!.failWith = failure;
      expect((await auth(env, project.id, project.token, "PUT", { enabled: true })).status).toBe(502);
      expect(env.auth!.store.get(project.id)).toBeUndefined();
    }
  });

  test("a provisioning that outlasts the deadline is 504, keeps running, and a repeat joins it", async () => {
    const env = await make({ timeoutMs: 50 });
    const project = await createProject(env);
    const hold = env.auth!.holdProvisioning();
    const started = Date.now();
    const reply = await auth(env, project.id, project.token, "PUT", { enabled: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(reply.status).toBe(504);
    expect(reply.json.error.code).toBe("auth_provisioning_timeout");
    expect(reply.headers.get("retry-after")).toBe("5");
    // Still running: a repeat is another 504 (single-flight), not a second provisioning.
    expect((await auth(env, project.id, project.token, "PUT", { enabled: true })).status).toBe(504);
    hold.release();
    const done = await auth(env, project.id, project.token, "PUT", { enabled: true });
    expect(done.status).toBe(200);
    expect(done.json.state).toBe("ready");
    expect(env.storage.sqlite.query("SELECT count(*) AS n FROM project_auth").get()).toEqual({ n: 1 });
  });

  describe("enable and disable racing each other", () => {
    test("a disable during the first enable waits for it, so the end state is disabled (no lost disable)", async () => {
      const env = await make();
      const project = await createProject(env);
      const hold = env.auth!.holdProvisioning();
      const enabling = auth(env, project.id, project.token, "PUT", { enabled: true });
      await hold.entered; // the run is past its quick checks and has not created the row yet
      expect(env.auth!.store.get(project.id)).toBeUndefined();
      let disableSettled = false;
      const disabling = auth(env, project.id, project.token, "PUT", { enabled: false }).then((reply) => {
        disableSettled = true;
        return reply;
      });
      await Bun.sleep(50);
      expect(disableSettled).toBe(false); // it is waiting for the run, not racing it
      hold.release();
      expect((await enabling).status).toBe(200);
      const off = await disabling;
      expect(off.status).toBe(200);
      expect(off.json).toMatchObject({ enabled: false, state: "disabled" });
      expect(env.auth!.store.get(project.id)).toMatchObject({ enabled: false });
      expect(env.auth!.retired).toEqual([project.id]);
      expect((await auth(env, project.id, project.token)).json.enabled).toBe(false);
    });

    test("a disable that cannot wait out the first enable is a 504 and changes nothing", async () => {
      const env = await make({ timeoutMs: 80 });
      const project = await createProject(env);
      const hold = env.auth!.holdProvisioning();
      const enabling = auth(env, project.id, project.token, "PUT", { enabled: true });
      await hold.entered;
      const disabling = await auth(env, project.id, project.token, "PUT", { enabled: false });
      expect(disabling.status).toBe(504);
      expect(disabling.json.error.code).toBe("auth_provisioning_timeout");
      expect((await enabling).status).toBe(504);
      hold.release();
      // The enable finished after both gave up: the project is enabled, and a retried disable works.
      await Bun.sleep(20);
      expect(env.auth!.store.get(project.id)).toMatchObject({ enabled: true, state: "ready" });
      expect((await auth(env, project.id, project.token, "PUT", { enabled: false })).json.enabled).toBe(false);
    });

    test("a disable that fails the first enable leaves no row and a later disable is a no-op", async () => {
      const env = await make();
      const project = await createProject(env);
      env.auth!.failWith = { code: "admin_role_unsafe" };
      const hold = env.auth!.holdProvisioning();
      const enabling = auth(env, project.id, project.token, "PUT", { enabled: true });
      await hold.entered;
      const disabling = auth(env, project.id, project.token, "PUT", { enabled: false });
      hold.release();
      expect((await enabling).status).toBe(502);
      expect((await disabling).status).toBe(200);
      expect(env.auth!.store.get(project.id)).toBeUndefined();
    });

    test("a disable that lands while an existing row is being driven answers 409 auth_conflict to the enable", async () => {
      const env = await make();
      const project = await createProject(env);
      env.auth!.failWith = { code: "provisioning_failed", reason: "database_failed" };
      await auth(env, project.id, project.token, "PUT", { enabled: true }); // leaves a failed row
      env.auth!.failWith = undefined;
      const hold = env.auth!.holdProvisioning();
      const enabling = auth(env, project.id, project.token, "PUT", { enabled: true });
      await hold.entered;
      // The row exists, so the disable need not wait: it flips the flag at once.
      expect((await auth(env, project.id, project.token, "PUT", { enabled: false })).json.enabled).toBe(false);
      hold.release();
      const reply = await enabling;
      expect(reply.status).toBe(409);
      expect(reply.json.error.code).toBe("auth_conflict");
      expect(env.auth!.store.get(project.id)).toMatchObject({ enabled: false });
    });

    test("an enable that sees auth_disabled but finds the row enabled again drives it once more instead of a 409", async () => {
      const env = await make();
      const project = await createProject(env);
      env.auth!.failWith = { code: "provisioning_failed", reason: "database_failed" };
      await auth(env, project.id, project.token, "PUT", { enabled: true });
      env.auth!.failWith = undefined;
      const hold = env.auth!.holdProvisioning();
      const callsBefore = env.auth!.provisionCalls.length;
      const enabling = auth(env, project.id, project.token, "PUT", { enabled: true });
      await hold.entered;
      await auth(env, project.id, project.token, "PUT", { enabled: false });
      // A re-enable lands right between the run's "disabled" answer and the route reading the row.
      env.auth!.onDisabledResult = () => {
        env.auth!.onDisabledResult = undefined;
        env.auth!.store.setEnabled(project.id, true);
      };
      hold.release();
      const reply = await enabling;
      expect(reply.status).toBe(200);
      expect(reply.json).toMatchObject({ enabled: true, state: "ready" });
      expect(env.auth!.provisionCalls.length - callsBefore).toBe(2);
    });
  });

  test("is strict: unknown fields, wrong types, a wrong content type and a missing body are rejected", async () => {
    const env = await make();
    const project = await createProject(env);
    const bodies: unknown[] = [{}, { enabled: "true" }, { enabled: 1 }, { enabled: null }, { enabled: true, extra: 1 }, [], "x", 3];
    for (const body of bodies) {
      const reply = await auth(env, project.id, project.token, "PUT", body);
      expect(reply.status).toBe(400);
      expect(reply.json.error.code).toBe("invalid_request");
    }
    const headers = { authorization: `Bearer ${project.token}` };
    const url = `/v1/projects/${project.id}/auth`;
    expect((await call(env.server, MGMT, url, { method: "PUT", headers: { ...headers, "content-type": "text/plain" }, body: '{"enabled":true}' })).status).toBe(415);
    expect((await call(env.server, MGMT, url, { method: "PUT", headers })).status).toBe(415);
    expect((await call(env.server, MGMT, url, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: "{not json" })).json.error.code).toBe("invalid_json");
    expect((await call(env.server, MGMT, url, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ enabled: true, pad: "x".repeat(20_000) }) })).status).toBe(413);
    expect(env.auth!.provisionCalls).toEqual([]);
  });

  test("is not blocked by MANYFORGE_MODE=disabled", async () => {
    const env = await make({ mode: "disabled" });
    const project = await createProject(env);
    expect((await auth(env, project.id, project.token, "PUT", { enabled: true })).status).toBe(200);
    expect(
      (await auth(env, project.id, project.token, "PUT", { clientId: "id", clientSecret: "secret" }, "/providers/github")).status,
    ).toBe(200);
    expect((await auth(env, project.id, project.token, "DELETE", undefined, "/providers/github")).status).toBe(204);
    expect((await auth(env, project.id, project.token, "PUT", { enabled: false })).status).toBe(200);
  });
});

describe("providers", () => {
  const put = (env: Env, project: { id: string; token: string }, provider: string, body: unknown) =>
    auth(env, project.id, project.token, "PUT", body, `/providers/${provider}`);

  test("require auth to be enabled", async () => {
    const env = await make();
    const project = await createProject(env);
    const never = await put(env, project, "google", { clientId: "id", clientSecret: SECRET_VALUE });
    expect(never.status).toBe(409);
    expect(never.json.error.code).toBe("auth_not_enabled");
    await auth(env, project.id, project.token, "PUT", { enabled: true });
    await auth(env, project.id, project.token, "PUT", { enabled: false });
    const off = await put(env, project, "google", { clientId: "id", clientSecret: SECRET_VALUE });
    expect(off.status).toBe(409);
    expect(off.json.error.code).toBe("auth_not_enabled");
    expect(off.text).not.toContain(SECRET_VALUE);
    expect(env.auth!.store.listProviders(project.id)).toEqual([]);
  });

  test("the secret is write-only: sealed with the provider's AAD, never in a response", async () => {
    const env = await make();
    const project = await enabled(env);
    const versionBefore = env.auth!.store.get(project.id)!.configVersion;
    const reply = await put(env, project, "google", { clientId: "g-client", clientSecret: SECRET_VALUE });
    expect(reply.status).toBe(200);
    expect(reply.json.providers).toEqual([{ id: "google", enabled: true, clientId: "g-client" }]);
    expect(reply.text).not.toContain(SECRET_VALUE);
    expect(env.auth!.store.get(project.id)!.configVersion).toBe(versionBefore + 1);

    const [stored] = env.auth!.store.listProviders(project.id);
    expect(stored?.clientSecretEnc).toMatch(/^mfe1\.1\./);
    expect(stored?.clientSecretEnc).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(env.storage.sqlite.query("SELECT * FROM project_auth_providers").all())).not.toContain(SECRET_VALUE);

    const crypto = createAuthCrypto({ masterKey: FAKE_AUTH_KEY });
    const context = { projectId: project.id, column: providerSecretColumn("google"), keyVersion: 1 };
    expect(crypto.open(stored!.clientSecretEnc, context)).toBe(SECRET_VALUE);
    expect(() => crypto.open(stored!.clientSecretEnc, { ...context, column: providerSecretColumn("github") })).toThrow();
    expect(() => crypto.open(stored!.clientSecretEnc, { ...context, projectId: UNKNOWN_PROJECT })).toThrow();
  });

  test("replacing credentials and toggling enabled bump the version each time", async () => {
    const env = await make();
    const project = await enabled(env);
    const base = env.auth!.store.get(project.id)!.configVersion;
    await put(env, project, "github", { clientId: "one", clientSecret: "s1" });
    const second = await put(env, project, "github", { clientId: "two", clientSecret: "s2", enabled: false });
    expect(second.json.providers).toEqual([{ id: "github", enabled: false, clientId: "two" }]);
    expect(env.auth!.store.get(project.id)!.configVersion).toBe(base + 2);
  });

  test("is strict and bounded, and validation errors never echo the secret", async () => {
    const env = await make();
    const project = await enabled(env);
    const bad: unknown[] = [
      {},
      { clientId: "id" },
      { clientSecret: SECRET_VALUE },
      { clientId: "id", clientSecret: SECRET_VALUE, extra: true },
      { clientId: "id", clientSecret: SECRET_VALUE, enabled: "yes" },
      { clientId: 5, clientSecret: SECRET_VALUE },
      { clientId: "id", clientSecret: 5 },
      { clientId: "", clientSecret: SECRET_VALUE },
      { clientId: "id", clientSecret: "" },
      { clientId: "has space", clientSecret: SECRET_VALUE },
      { clientId: "id", clientSecret: `${SECRET_VALUE} with space` },
      { clientId: "id", clientSecret: `${SECRET_VALUE}\n` },
      { clientId: "x".repeat(257), clientSecret: SECRET_VALUE },
      { clientId: "id", clientSecret: "s".repeat(513) },
      { clientId: "id", clientSecret: `${SECRET_VALUE}é` },
    ];
    for (const body of bad) {
      const reply = await put(env, project, "google", body);
      expect(reply.status).toBe(400);
      expect(reply.json.error.code).toBe("invalid_request");
      expect(reply.text).not.toContain(SECRET_VALUE);
    }
    expect((await put(env, project, "google", { clientId: "x".repeat(256), clientSecret: "s".repeat(512) })).status).toBe(200);
    expect(env.auth!.store.listProviders(project.id)).toHaveLength(1);
  });

  test("only google and github exist", async () => {
    const env = await make();
    const project = await enabled(env);
    expect([...AUTH_PROVIDERS]).toEqual(["google", "github"]);
    for (const provider of ["facebook", "Google", "google%2Fx", "GITHUB"]) {
      const reply = await put(env, project, provider, { clientId: "id", clientSecret: SECRET_VALUE });
      expect(reply.status).toBe(404);
      expect(reply.json.error.code).toBe("provider_not_found");
      expect(reply.text).not.toContain(SECRET_VALUE);
      expect((await auth(env, project.id, project.token, "DELETE", undefined, `/providers/${provider}`)).status).toBe(404);
    }
    expect(env.auth!.store.listProviders(project.id)).toEqual([]);
  });

  test("DELETE removes the credentials, bumps the version once and is idempotent", async () => {
    const env = await make();
    const project = await enabled(env);
    await put(env, project, "google", { clientId: "id", clientSecret: SECRET_VALUE });
    await put(env, project, "github", { clientId: "id2", clientSecret: SECRET_VALUE });
    const before = env.auth!.store.get(project.id)!.configVersion;
    const removed = await auth(env, project.id, project.token, "DELETE", undefined, "/providers/google");
    expect(removed.status).toBe(204);
    expect(removed.text).toBe("");
    expect(env.auth!.store.get(project.id)!.configVersion).toBe(before + 1);
    expect(env.auth!.store.listProviders(project.id).map((p) => p.provider)).toEqual(["github"]);
    expect((await auth(env, project.id, project.token, "DELETE", undefined, "/providers/google")).status).toBe(204);
    expect(env.auth!.store.get(project.id)!.configVersion).toBe(before + 1);
  });

  test("another project's token can neither read, set nor remove a provider", async () => {
    const env = await make();
    const mine = await enabled(env);
    const other = await enabled(env);
    await put(env, mine, "google", { clientId: "mine", clientSecret: SECRET_VALUE });
    const attempts = [
      await put(env, { id: mine.id, token: other.token }, "google", { clientId: "evil", clientSecret: "x" }),
      await auth(env, mine.id, other.token, "DELETE", undefined, "/providers/google"),
      await auth(env, mine.id, other.token),
    ];
    for (const attempt of attempts) expect(attempt.status).toBe(404);
    expect(env.auth!.store.listProviders(mine.id).map((p) => p.clientId)).toEqual(["mine"]);
    expect(env.auth!.store.listProviders(other.id)).toEqual([]);
  });

  test("nothing the server prints or records contains the secret", async () => {
    const env = await make();
    const project = await enabled(env);
    const output: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((name) =>
      spyOn(console, name).mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" "))),
    );
    try {
      await put(env, project, "google", { clientId: "id", clientSecret: SECRET_VALUE });
      await put(env, project, "google", { clientId: "id", clientSecret: SECRET_VALUE, extra: 1 });
      await put(env, project, "nope", { clientId: "id", clientSecret: SECRET_VALUE });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(output.join("\n")).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(env.internalErrors)).not.toContain(SECRET_VALUE);
  });
});
