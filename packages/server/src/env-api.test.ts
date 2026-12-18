/**
 * Per-project environment values (ADR 0012, block 2): `GET/PATCH /v1/projects/:id/env`. A value is write-only:
 * it never appears in a response, an error, an internal-error report or the database in the clear.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_ENV_VALUE_BYTES, ProjectEnvStore } from "@manyforge/storage";
import { api, call, createProject, MGMT, setup, testEnvBox, type Env } from "./test-support";

const CANARY = "CANARY-env-value-5b1e0d-do-not-leak";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function start(tuning: Parameters<typeof setup>[0] = {}) {
  env = await setup({ envBox: testEnvBox(), ...tuning });
  const project = await createProject(env);
  return { env, ...project };
}
const patch = (e: Env, id: string, token: string | undefined, body: unknown) => api(e.server, `/v1/projects/${id}/env`, token, "PATCH", body);
const get = (e: Env, id: string, token: string | undefined) => api(e.server, `/v1/projects/${id}/env`, token);

const EMPTY = { revision: 0, updatedAt: null, names: [], variables: [] };

describe("GET /v1/projects/:id/env", () => {
  test("a fresh project lists both scopes at revision 0", async () => {
    const { env: e, id, token } = await start();
    const reply = await get(e, id, token);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({
      scopes: [
        { scope: "preview", ...EMPTY },
        { scope: "production", ...EMPTY },
      ],
    });
    expect(reply.headers.get("cache-control")).toBe("no-store");
  });

  test("returns names, scope, revision and updatedAt, and nothing derived from a value", async () => {
    const { env: e, id, token } = await start();
    e.clock.now = 1_800_000_123_456;
    await patch(e, id, token, { scope: "production", set: { DATABASE_URL: CANARY, SENTRY_DSN: "dsn-value" } });
    const reply = await get(e, id, token);
    expect(reply.json.scopes[1]).toEqual({
      scope: "production",
      revision: 1,
      updatedAt: new Date(1_800_000_123_456).toISOString(),
      names: ["DATABASE_URL", "SENTRY_DSN"],
      variables: [{ name: "DATABASE_URL", secret: true }, { name: "SENTRY_DSN", secret: true }], // new variables are secret by default
    });
    expect(Object.keys(reply.json.scopes[1]).sort()).toEqual(["names", "revision", "scope", "updatedAt", "variables"]);
    expect(reply.text).not.toContain("CANARY");
    expect(reply.text).not.toContain("dsn-value");
    expect(reply.json.scopes[0]).toEqual({ scope: "preview", ...EMPTY });
  });
});

describe("PATCH /v1/projects/:id/env", () => {
  test("creates one revision per affected scope and answers with the new view", async () => {
    const { env: e, id, token } = await start();
    const production = await patch(e, id, token, { scope: "production", set: { A_KEY: "prod" } });
    expect(production.status).toBe(200);
    expect(production.json.updated).toEqual(["production"]);
    expect(production.json.scopes.map((s: { scope: string; revision: number }) => [s.scope, s.revision])).toEqual([["preview", 0], ["production", 1]]);

    const both = await patch(e, id, token, { scope: "both", set: { B_KEY: "x" }, unset: ["A_KEY"] });
    expect(both.json.updated).toEqual(["preview", "production"]);
    expect(both.json.scopes).toEqual([
      { scope: "preview", revision: 1, updatedAt: expect.any(String), names: ["B_KEY"], variables: [{ name: "B_KEY", secret: true }] },
      { scope: "production", revision: 2, updatedAt: expect.any(String), names: ["B_KEY"], variables: [{ name: "B_KEY", secret: true }] },
    ]);
  });

  test("preview and production hold different values for one name", async () => {
    const box = testEnvBox();
    const { env: e, id, token } = await start({ envBox: box });
    await patch(e, id, token, { scope: "production", set: { API_TOKEN: "production-credential" } });
    await patch(e, id, token, { scope: "preview", set: { API_TOKEN: "test-credential" } });
    const inspector = new ProjectEnvStore(e.storage.db, box);
    expect(inspector.values(id, "production")).toEqual({ API_TOKEN: "production-credential" });
    expect(inspector.values(id, "preview")).toEqual({ API_TOKEN: "test-credential" });
  });

  test("expectedRevision is a compare-and-set: 409 env_revision_conflict, nothing written", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { A: "1" } });
    const stale = await patch(e, id, token, { scope: "production", set: { A: CANARY }, expectedRevision: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: "env_revision_conflict", details: { scope: "production", current: 1 } });
    expect(stale.text).not.toContain("CANARY");
    expect((await get(e, id, token)).json.scopes[1].revision).toBe(1);

    const fresh = await patch(e, id, token, { scope: "production", set: { A: "2" }, expectedRevision: 1 });
    expect(fresh.status).toBe(200);
    expect(fresh.json.scopes[1].revision).toBe(2);
  });

  test("for scope both, expectedRevision names each scope; a conflict in either changes neither", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "both", set: { A: "1" } });
    await patch(e, id, token, { scope: "production", set: { A: "2" } }); // preview 1, production 2
    const conflict = await patch(e, id, token, { scope: "both", set: { B: "x" }, expectedRevision: { preview: 1, production: 1 } });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.details).toEqual({ scope: "production", current: 2 });
    expect((await get(e, id, token)).json.scopes.map((s: { revision: number }) => s.revision)).toEqual([1, 2]);
    const ok = await patch(e, id, token, { scope: "both", set: { B: "x" }, expectedRevision: { preview: 1 } }); // production not checked
    expect(ok.status).toBe(200);
    expect(ok.json.scopes.map((s: { revision: number }) => s.revision)).toEqual([2, 3]);
  });

  test("a revision number for scope both, an object for one scope, or junk are 400", async () => {
    const { env: e, id, token } = await start();
    for (const body of [
      { scope: "both", set: { A: "1" }, expectedRevision: 1 },
      { scope: "production", set: { A: "1" }, expectedRevision: { production: 1 } },
      { scope: "production", set: { A: "1" }, expectedRevision: -1 },
      { scope: "production", set: { A: "1" }, expectedRevision: 1.5 },
      { scope: "production", set: { A: "1" }, expectedRevision: "1" },
      { scope: "both", set: { A: "1" }, expectedRevision: { staging: 1 } },
      { scope: "both", set: { A: "1" }, expectedRevision: { preview: "1" } },
    ]) {
      const reply = await patch(e, id, token, body);
      expect([JSON.stringify(body), reply.status]).toEqual([JSON.stringify(body), 400]);
    }
  });

  test("unset of a name that is not set is fine; a name in both set and unset, an empty change and a bad scope are 400", async () => {
    const { env: e, id, token } = await start();
    expect((await patch(e, id, token, { scope: "production", unset: ["NEVER_SET"] })).status).toBe(200);
    for (const body of [
      { scope: "production", set: { A: "1" }, unset: ["A"] },
      { scope: "production" },
      { scope: "production", set: {}, unset: [] },
      { scope: "staging", set: { A: "1" } },
      { set: { A: "1" } },
      { scope: "production", set: { A: 1 } },
      { scope: "production", set: { A: null } },
      { scope: "production", set: ["A"] },
      { scope: "production", unset: "A" },
      { scope: "production", unset: [1] },
      { scope: "production", set: { A: "1" }, extra: true },
    ]) {
      const reply = await patch(e, id, token, body);
      expect([JSON.stringify(body), reply.status]).toEqual([JSON.stringify(body), 400]);
    }
  });

  test("invalid and reserved names, oversized and NUL values are 422 without echoing anything", async () => {
    const { env: e, id, token } = await start();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ set: { lowercase: CANARY } }, "invalid-name"],
      [{ set: { "1ST": CANARY } }, "invalid-name"],
      [{ set: { PORT: CANARY } }, "reserved-name"],
      [{ set: { HOST: CANARY } }, "reserved-name"],
      [{ set: { NODE_ENV: CANARY } }, "reserved-name"],
      [{ set: { MANYFORGE_TOKEN: CANARY } }, "reserved-name"],
      [{ unset: ["MANYFORGE_TOKEN"] }, "reserved-name"],
      [{ set: { BIG: "x".repeat(MAX_ENV_VALUE_BYTES + 1) } }, "invalid-value"],
      [{ set: { NUL: `${CANARY}\u0000` } }, "invalid-value"],
    ];
    for (const [body, reason] of cases) {
      const reply = await patch(e, id, token, { scope: "production", ...body });
      expect([JSON.stringify(body).slice(0, 60), reply.status]).toEqual([JSON.stringify(body).slice(0, 60), 422]);
      expect(reply.json.error.code).toBe("invalid_env");
      expect(reply.json.error.details).toEqual({ reason });
      for (const leaked of ["CANARY", "lowercase", "1ST", "MANYFORGE_TOKEN", "xxxxxxxx"]) expect(reply.text).not.toContain(leaked);
    }
    expect((await get(e, id, token)).json.scopes[1].revision).toBe(0);
  });

  test("a value of exactly 32 KiB is accepted, and 64 names fit while the 65th is 422 env_limit_exceeded", async () => {
    const { env: e, id, token } = await start();
    expect((await patch(e, id, token, { scope: "production", set: { BIG: "é".repeat(MAX_ENV_VALUE_BYTES / 2) } })).status).toBe(200);
    const many = Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`V${i}`, "x"]));
    expect((await patch(e, id, token, { scope: "production", set: many })).json.scopes[1].names).toHaveLength(64);
    const over = await patch(e, id, token, { scope: "production", set: { ONE_MORE: "x" } });
    expect(over.status).toBe(422);
    expect(over.json.error).toMatchObject({ code: "env_limit_exceeded", details: { scope: "production" } });
  });

  test("the body is bounded (413), must be JSON (415 / 400) and the route needs the right method", async () => {
    const { env: e, id, token } = await start();
    const huge = await patch(e, id, token, { scope: "production", set: { A: "x".repeat(3 * 1024 * 1024) } });
    expect(huge.status).toBe(413);
    const wrongType = await call(e.server, MGMT, `/v1/projects/${id}/env`, { method: "PATCH", token, body: "scope=production", headers: { "content-type": "text/plain" } });
    expect(wrongType.status).toBe(415);
    const notJson = await call(e.server, MGMT, `/v1/projects/${id}/env`, { method: "PATCH", token, body: "{nope", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(400);
    for (const method of ["PUT", "POST", "DELETE"]) {
      expect((await api(e.server, `/v1/projects/${id}/env`, token, method, { scope: "production", set: { A: "1" } })).status).toBeGreaterThanOrEqual(404);
    }
  });
});

describe("authorization", () => {
  test("no token or a bad one is 401; another project's token and an unknown project are the same 404", async () => {
    const { env: e, id, token } = await start();
    const other = await createProject(e);
    await patch(e, id, token, { scope: "production", set: { A: CANARY } });
    for (const call of [(t: string | undefined, pid: string) => get(e, pid, t), (t: string | undefined, pid: string) => patch(e, pid, t, { scope: "production", set: { A: "x" } })]) {
      expect((await call(undefined, id)).status).toBe(401);
      expect((await call("mfk_" + "x".repeat(43), id)).status).toBe(401);
      const foreign = await call(other.token, id);
      expect(foreign.status).toBe(404);
      expect(foreign.json.error.code).toBe("project_not_found");
      const unknown = await call(e.adminToken, "prj_00000000-0000-4000-8000-000000000000");
      expect(unknown.status).toBe(404);
      expect(unknown.text).toBe(foreign.text);
      expect(foreign.text).not.toContain("CANARY");
    }
    // the other project's environment is untouched and separate
    expect((await get(e, other.id, other.token)).json.scopes[1].names).toEqual([]);
    expect((await get(e, id, e.adminToken)).json.scopes[1].names).toEqual(["A"]); // admin acts on any project
  });

  test("not configured: 503 env_unavailable, after authentication and authorization", async () => {
    env = await setup(); // no envBox
    const { id, token } = await createProject(env);
    const other = await createProject(env);
    expect((await get(env, id, undefined)).status).toBe(401);
    expect((await get(env, id, other.token)).status).toBe(404);
    for (const reply of [await get(env, id, token), await patch(env, id, token, { scope: "production", set: { A: CANARY } })]) {
      expect(reply.status).toBe(503);
      expect(reply.json.error.code).toBe("env_unavailable");
      expect(reply.text).not.toContain("CANARY");
    }
  });

  test("the disabled mode does not switch the environment off (it is configuration, like auth)", async () => {
    const { env: e, id, token } = await start({ mode: "disabled" });
    expect((await patch(e, id, token, { scope: "production", set: { A: "1" } })).status).toBe(200);
  });
});

describe("a stored value that cannot be read", () => {
  test("is 503 env_unavailable and reported to the operator without any value", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { A: CANARY } });
    // simulate a lost key: the database holds values sealed with another one
    e.storage.sqlite.exec("DROP TRIGGER project_env_values_no_update");
    e.storage.sqlite.exec("UPDATE project_env_values SET value_enc = 'mfe1.1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'");
    const reply = await patch(e, id, token, { scope: "production", set: { B: "x" } });
    expect(reply.status).toBe(503);
    expect(reply.json.error.code).toBe("env_unavailable");
    expect(reply.text).not.toContain("CANARY");
    expect(e.internalErrors).toHaveLength(1);
    expect(JSON.stringify({ m: String((e.internalErrors[0] as Error).message), s: (e.internalErrors[0] as Error).stack })).not.toContain("CANARY");
    e.internalErrors.length = 0; // asserted above; the afterEach check is for unexpected ones
    // listing names still works: it never opens a value
    expect((await get(e, id, token)).status).toBe(200);
  });
});

describe("a canary value never leaves the store", () => {
  test("not in any HTTP response, internal-error report or database byte", async () => {
    const { env: e, id, token } = await start();
    const replies = [
      await patch(e, id, token, { scope: "both", set: { SECRET_ONE: CANARY, SECRET_TWO: `${CANARY}-2` } }),
      await patch(e, id, token, { scope: "production", set: { SECRET_ONE: `${CANARY}-3` }, expectedRevision: 1 }),
      await patch(e, id, token, { scope: "production", set: { SECRET_ONE: CANARY }, expectedRevision: 1 }), // conflict
      await patch(e, id, token, { scope: "production", set: { lowercase: CANARY } }), // invalid name
      await patch(e, id, token, { scope: "production", set: { SECRET_ONE: CANARY }, unset: ["SECRET_ONE"] }), // overlap
      await patch(e, id, token, { scope: "production", set: { SECRET_ONE: CANARY }, bogus: CANARY }), // unknown field
      await patch(e, id, token, { scope: "nowhere", set: { SECRET_ONE: CANARY } }), // bad scope
      await patch(e, id, "mfk_" + "z".repeat(43), { scope: "production", set: { SECRET_ONE: CANARY } }), // 401
      await get(e, id, token),
    ];
    for (const reply of replies) {
      expect(reply.text).not.toContain("CANARY");
      expect([...reply.headers.values()].join("\n")).not.toContain("CANARY");
    }
    expect(JSON.stringify(e.internalErrors)).not.toContain("CANARY");
    const file = Buffer.from(e.storage.sqlite.serialize()).toString("latin1");
    expect(file).not.toContain("CANARY");
  });
});

describe("the secret flag", () => {
  const variables = async (e: Env, id: string, token: string | undefined, scope: "preview" | "production" = "production") =>
    ((await get(e, id, token)).json.scopes as { scope: string; variables: unknown[] }[]).find((s) => s.scope === scope)?.variables;

  test("a new variable is secret; the object form makes its value visible; a secret value never is", async () => {
    const { env: e, id, token } = await start();
    const reply = await patch(e, id, token, {
      scope: "production",
      set: { API_TOKEN: CANARY, PUBLIC_URL: { value: "https://example.com", secret: false }, FLAG_X: { value: "on", secret: true } },
    });
    expect(reply.status).toBe(200);
    const expected = [
      { name: "API_TOKEN", secret: true },
      { name: "FLAG_X", secret: true },
      { name: "PUBLIC_URL", secret: false, value: "https://example.com" },
    ];
    expect(reply.json.scopes[1].variables).toEqual(expected);
    expect(reply.json.scopes[1].names).toEqual(["API_TOKEN", "FLAG_X", "PUBLIC_URL"]); // names unchanged
    expect(reply.text).not.toContain("CANARY");
    expect(await variables(e, id, token)).toEqual(expected);
    expect(await variables(e, id, token, "preview")).toEqual([]);
    expect((await get(e, id, token)).text).not.toContain("CANARY");
    expect((await get(e, id, token)).text).not.toContain('"value":"on"'); // a secret one
  });

  test("the values returned are exactly those the runtime injects", async () => {
    const box = testEnvBox();
    const { env: e, id, token } = await start({ envBox: box });
    await patch(e, id, token, { scope: "both", set: { URL_A: { value: "https://a.example", secret: false }, KEY: "k" } });
    const inspector = new ProjectEnvStore(e.storage.db, box);
    expect(inspector.values(id, "production")).toEqual({ KEY: "k", URL_A: "https://a.example" });
    const shown = (await variables(e, id, token)) as { name: string; value?: string }[];
    expect(shown.find((v) => v.name === "URL_A")?.value).toBe(inspector.values(id, "production").URL_A as string);
  });

  test("a bare string keeps the flag of an existing variable", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { A: { value: "v1", secret: false }, B: "s" } });
    const reply = await patch(e, id, token, { scope: "production", set: { A: "v2", B: "s2" } });
    expect(reply.json.scopes[1].variables).toEqual([{ name: "A", secret: false, value: "v2" }, { name: "B", secret: true }]);
  });

  test("`secret` marks an existing variable secret without a value; every flag change is a new revision", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { A: { value: "va", secret: false }, B: { value: "vb", secret: false } } });
    const marked = await patch(e, id, token, { scope: "production", secret: { A: true } });
    expect(marked.status).toBe(200);
    expect(marked.json.updated).toEqual(["production"]);
    expect(marked.json.scopes[1].revision).toBe(2);
    expect(marked.json.scopes[1].variables).toEqual([{ name: "A", secret: true }, { name: "B", secret: false, value: "vb" }]);
    expect(marked.text).not.toContain('"va"');
    // together with a set of another name, and with a compare-and-set
    const both = await patch(e, id, token, { scope: "production", set: { C: "c" }, secret: { B: true }, expectedRevision: 2 });
    expect(both.json.scopes[1].variables).toEqual([{ name: "A", secret: true }, { name: "B", secret: true }, { name: "C", secret: true }]);
    const stale = await patch(e, id, token, { scope: "production", secret: { A: true }, expectedRevision: 2 });
    expect([stale.status, stale.json.error.code, stale.json.error.details]).toEqual([409, "env_revision_conflict", { scope: "production", current: 3 }]);
  });

  test("`secret` of an unknown name is 400 invalid_request, changes nothing, and echoes no name", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { A: "1" } });
    const reply = await patch(e, id, token, { scope: "production", secret: { SOME_UNKNOWN_NAME: true } });
    expect([reply.status, reply.json.error.code]).toEqual([400, "invalid_request"]);
    expect(reply.text).not.toContain("SOME_UNKNOWN_NAME");
    // for scope both the name must exist in each scope
    const both = await patch(e, id, token, { scope: "both", secret: { A: true } });
    expect([both.status, both.json.error.code]).toEqual([400, "invalid_request"]);
    expect((await get(e, id, token)).json.scopes.map((s: { revision: number }) => s.revision)).toEqual([0, 1]);
  });

  test("`secret: {NAME: false}` is 400: a secret value is never revealed; making one visible needs the value", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { TOKEN: CANARY } });
    for (const secret of [{ TOKEN: false }, { TOKEN: "false" }, { TOKEN: 0 }, { TOKEN: null }, { TOKEN: { value: "x" } }, ["TOKEN"], "TOKEN", null]) {
      const reply = await patch(e, id, token, { scope: "production", secret });
      expect([JSON.stringify(secret), reply.status, reply.json.error.code]).toEqual([JSON.stringify(secret), 400, "invalid_request"]);
      expect(reply.text).not.toContain("CANARY");
    }
    expect(await variables(e, id, token)).toEqual([{ name: "TOKEN", secret: true }]);
    const shown = await patch(e, id, token, { scope: "production", set: { TOKEN: { value: "now-public", secret: false } } });
    expect(shown.json.scopes[1].variables).toEqual([{ name: "TOKEN", secret: false, value: "now-public" }]);
  });

  test("malformed set entries and conflicting changes are 400; a name in both set and secret is refused", async () => {
    const { env: e, id, token } = await start();
    await patch(e, id, token, { scope: "production", set: { A: "1" } });
    for (const body of [
      { scope: "production", set: { A: { value: "x" } } }, // no secret
      { scope: "production", set: { A: { secret: false } } }, // no value
      { scope: "production", set: { A: { value: "x", secret: "no" } } },
      { scope: "production", set: { A: { value: 1, secret: false } } },
      { scope: "production", set: { A: { value: "x", secret: false, extra: 1 } } },
      { scope: "production", set: { A: [] } },
      { scope: "production", set: { A: "2" }, secret: { A: true } },
      { scope: "production", unset: ["A"], secret: { A: true } },
      { scope: "production", secret: {} }, // nothing to do
    ]) {
      const reply = await patch(e, id, token, body);
      expect([JSON.stringify(body), reply.status]).toEqual([JSON.stringify(body), 400]);
    }
    // invalid names and values in the object form are the usual 422, without echoing
    const badName = await patch(e, id, token, { scope: "production", set: { lowercase: { value: CANARY, secret: false } } });
    expect([badName.status, badName.json.error.code]).toEqual([422, "invalid_env"]);
    const badValue = await patch(e, id, token, { scope: "production", set: { A: { value: `${CANARY}\u0000`, secret: false } } });
    expect([badValue.status, badValue.json.error.code]).toEqual([422, "invalid_env"]);
    const badSecretName = await patch(e, id, token, { scope: "production", secret: { PORT: true } });
    expect([badSecretName.status, badSecretName.json.error.code]).toEqual([422, "invalid_env"]);
    for (const reply of [badName, badValue, badSecretName]) expect(reply.text).not.toContain("CANARY");
    expect((await get(e, id, token)).json.scopes[1].revision).toBe(1);
  });

  test("authorization is the single route's: no token 401, another project's token 404 like the other routes, admin any project", async () => {
    const { env: e, id, token } = await start();
    const other = await createProject(e);
    await patch(e, id, token, { scope: "production", set: { URL: { value: "https://x", secret: false } } });
    expect((await get(e, id, undefined)).status).toBe(401);
    expect((await get(e, id, other.token)).status).toBe(404);
    expect((await patch(e, id, other.token, { scope: "production", secret: { URL: true } })).status).toBe(404);
    expect(await variables(e, id, e.adminToken)).toEqual([{ name: "URL", secret: false, value: "https://x" }]);
    expect(await variables(e, id, token)).toEqual([{ name: "URL", secret: false, value: "https://x" }]);
    expect(await variables(e, other.id, other.token)).toEqual([]);
  });

  test("a value is returned only on the response of an authenticated request, never cached, and never in an error", async () => {
    const { env: e, id, token } = await start();
    const reply = await patch(e, id, token, { scope: "production", set: { URL: { value: "https://visible.example", secret: false } } });
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect((await get(e, id, token)).headers.get("cache-control")).toBe("no-store");
    const unauth = await get(e, id, "mfk_" + "z".repeat(43));
    expect(unauth.status).toBe(401);
    expect(unauth.text).not.toContain("visible.example");
    const conflict = await patch(e, id, token, { scope: "production", secret: { URL: true }, expectedRevision: 0 });
    expect(conflict.status).toBe(409);
    expect(conflict.text).not.toContain("visible.example");
    expect(JSON.stringify(e.internalErrors)).not.toContain("visible.example");
  });
});
