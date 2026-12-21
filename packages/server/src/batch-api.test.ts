/**
 * The batch routes, end to end through `server.fetch`: `POST /v1/projects/batch`, `.../previews/batch`, `.../domains/batch` and
 * `.../auth/providers/batch`. Per-item results in request order, not atomic; 1 to 50 distinct items; authorization and every item's
 * outcome exactly those of the single-item routes (they share the code); the preview start rate limit applies per item.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { api, call, createProject, fakeAuthAdmin, MGMT, setup, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

type Item = { id: string; ok: boolean; error?: { code: string; message: string } };
const results = (reply: { json: any }) => reply.json.results as Item[];
const summary = (items: Item[]) => items.map((r) => [r.id, r.ok ? "ok" : r.error?.code]);
const UNKNOWN_PROJECT = "prj_00000000-0000-4000-8000-000000000000";

async function previewOf(e: Env, projectId: string, token: string, marker: string): Promise<string> {
  const encoded = encodeArtifactUpload({ "index.html": `<h1>${marker}</h1>` });
  expect((await call(e.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token))).status).toBe(201);
  const created = await api(e.server, `/v1/projects/${projectId}/previews`, token, "POST", { digest: encoded.digest, ttlSeconds: 3600 });
  expect(created.status).toBe(201);
  return created.json.previewId as string;
}

// ---------------------------------------------------------------------------------------------- shared request rules

type Route = { readonly name: string; readonly path: (id: string) => string; readonly body: (items: string[]) => Record<string, unknown>; readonly items: (n: number) => string[]; readonly scoped: boolean };
const ROUTES: readonly Route[] = [
  { name: "previews", path: (id) => `/v1/projects/${id}/previews/batch`, body: (previewIds) => ({ action: "revoke_access", previewIds }), items: (n) => Array.from({ length: n }, (_, i) => `loja-${i}`), scoped: true },
  { name: "domains", path: (id) => `/v1/projects/${id}/domains/batch`, body: (hostnames) => ({ action: "verify", hostnames }), items: (n) => Array.from({ length: n }, (_, i) => `site-${i}.cliente.com.br`), scoped: true },
  { name: "auth providers", path: (id) => `/v1/projects/${id}/auth/providers/batch`, body: (providers) => ({ action: "remove", providers }), items: (n) => Array.from({ length: n }, (_, i) => (i === 0 ? "google" : `p${i}`)), scoped: true },
  { name: "projects", path: () => "/v1/projects/batch", body: (projectIds) => ({ action: "set_group", projectIds, group: "g" }), items: (n) => Array.from({ length: n }, (_, i) => `prj_${i}`), scoped: false },
];

describe.each(ROUTES)("$name batch: the request", (route) => {
  async function start() {
    env = await setup({ domains: {}, authAdmin: (storage) => fakeAuthAdmin(storage) });
    const project = await createProject(env);
    const other = await createProject(env);
    return { e: env, project, other, path: route.path(project.id) };
  }
  const post = (e: Env, path: string, token: string | undefined, body: unknown) => api(e.server, path, token, "POST", body);

  test("needs a credential (401), and is never cached", async () => {
    const { e, path } = await start();
    for (const token of [undefined, "mfk_" + "z".repeat(43), "not a token"]) {
      const reply = await post(e, path, token, route.body(route.items(1)));
      expect([reply.status, reply.json.error.code]).toEqual([401, "unauthorized"]);
    }
    expect((await post(e, path, e.adminToken, route.body(route.items(1)))).headers.get("cache-control")).toBe("no-store");
  });

  test("1 to 50 items: none, 51, a non-list, and a non-string or empty or oversized item are 400 before anything runs", async () => {
    const { e, path } = await start();
    const key = Object.keys(route.body(["x"])).find((k) => k !== "action" && k !== "group") as string;
    const base = route.body(["x"]);
    for (const value of [[], route.items(51), "x", { 0: "x" }, null, [1], [null], [""], ["x".repeat(257)], [["x"]], undefined]) {
      const body = { ...base, [key]: value };
      const reply = await post(e, path, e.adminToken, body);
      expect([JSON.stringify(value)?.slice(0, 30), reply.status, reply.json.error.code]).toEqual([JSON.stringify(value)?.slice(0, 30), 400, "invalid_request"]);
    }
    // exactly 50 is fine
    const fifty = await post(e, path, e.adminToken, route.body(route.items(50)));
    expect(fifty.status).toBe(200);
    expect(results(fifty)).toHaveLength(50);
  });

  test("duplicates are 400 invalid_request and nothing runs", async () => {
    const { e, path } = await start();
    const [a, b] = route.items(2) as [string, string];
    for (const items of [[a, a], [a, b, a], [b, a, b]]) {
      const reply = await post(e, path, e.adminToken, route.body(items));
      expect([reply.status, reply.json.error.code]).toEqual([400, "invalid_request"]);
      expect(reply.json.error.message).toContain("duplicates");
    }
  });

  test("an unknown action or field, a missing body and a wrong media type are refused", async () => {
    const { e, path } = await start();
    const ok = route.body(route.items(1));
    for (const body of [{ ...ok, action: "explode" }, { ...ok, action: undefined }, { ...ok, action: 7 }, { ...ok, extra: true }]) {
      expect((await post(e, path, e.adminToken, body)).status).toBe(400);
    }
    expect((await call(e.server, MGMT, path, { method: "POST", token: e.adminToken, headers: { "content-type": "application/json" } })).status).toBe(400); // no body
    expect((await call(e.server, MGMT, path, { method: "POST", token: e.adminToken, body: "x", headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await call(e.server, MGMT, path, { method: "POST", token: e.adminToken, body: "{", headers: { "content-type": "application/json" } })).status).toBe(400);
  });

  test("the route accepts POST only", async () => {
    const { e, path } = await start();
    for (const method of ["GET", "PUT", "DELETE"]) {
      const reply = await api(e.server, path, e.adminToken, method);
      expect(reply.status === 404 || reply.status === 405, `${method} ${reply.status}`).toBe(true);
    }
  });
});

describe("project-scoped batch routes: authorization is the single route's", () => {
  const scoped = ROUTES.filter((r) => r.scoped);
  test.each(scoped)("$name: a foreign or unknown project is 404 project_not_found; a project token and the admin token work on their own project", async (route) => {
    env = await setup({ domains: {}, authAdmin: (storage) => fakeAuthAdmin(storage) });
    const a = await createProject(env);
    const b = await createProject(env);
    const body = route.body(route.items(2));
    for (const [id, token] of [[a.id, b.token], [UNKNOWN_PROJECT, env.adminToken], [UNKNOWN_PROJECT, a.token], ["bad id", env.adminToken]] as const) {
      const reply = await api(env.server, route.path(id), token, "POST", body);
      expect([id, reply.status, reply.json.error.code]).toEqual([id, 404, "project_not_found"]);
    }
    for (const token of [a.token, env.adminToken]) {
      const reply = await api(env.server, route.path(a.id), token, "POST", body);
      expect([reply.status, results(reply).length]).toEqual([200, 2]);
    }
  });

  test("a project deleted since is 404 like the single routes", async () => {
    env = await setup({ domains: {} });
    const a = await createProject(env);
    expect((await api(env.server, `/v1/projects/${a.id}`, env.adminToken, "DELETE", { confirm: a.id })).status).toBe(204);
    expect((await api(env.server, `/v1/projects/${a.id}/previews/batch`, env.adminToken, "POST", { action: "delete", previewIds: ["x"] })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------- previews

describe("previews batch", () => {
  test("delete: per item in request order; a foreign, a malformed and a repeated-later id fail alone, the others are deleted", async () => {
    env = await setup({});
    const e = env;
    const a = await createProject(e);
    const b = await createProject(e);
    const [p1, p2, p3] = [await previewOf(e, a.id, a.token, "1"), await previewOf(e, a.id, a.token, "2"), await previewOf(e, a.id, a.token, "3")];
    const foreign = await previewOf(e, b.id, b.token, "b");
    const reply = await api(e.server, `/v1/projects/${a.id}/previews/batch`, a.token, "POST", { action: "delete", previewIds: [p2, foreign, "not-an-id", p1, "a".repeat(32), p3] });
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.json)).toEqual(["results"]);
    expect(summary(results(reply))).toEqual([[p2, "ok"], [foreign, "preview_not_found"], ["not-an-id", "preview_not_found"], [p1, "ok"], ["a".repeat(32), "preview_not_found"], [p3, "ok"]]);
    expect(results(reply)[1]).toEqual({ id: foreign, ok: false, error: { code: "preview_not_found", message: "preview not found" } });
    for (const id of [p1, p2, p3]) expect((await api(e.server, `/v1/projects/${a.id}/previews/${id}`, a.token)).status).toBe(404);
    // B's preview was not touched by A's batch
    expect((await api(e.server, `/v1/projects/${b.id}/previews/${foreign}`, b.token)).status).toBe(200);
    // the same call a second time: every item is now not found, still a 200 (not atomic, never an all-or-nothing error)
    const again = await api(e.server, `/v1/projects/${a.id}/previews/batch`, a.token, "POST", { action: "delete", previewIds: [p1, p2] });
    expect([again.status, summary(results(again))]).toEqual([200, [[p1, "preview_not_found"], [p2, "preview_not_found"]]]);
  });

  test("an item gets the same outcome as the single route (delete, revoke_access)", async () => {
    env = await setup({});
    const e = env;
    const a = await createProject(e);
    const ids = [await previewOf(e, a.id, a.token, "1"), await previewOf(e, a.id, a.token, "2")];
    const single = await api(e.server, `/v1/projects/${a.id}/previews/${"0".repeat(32)}/revoke-access`, a.token, "POST");
    const batch = await api(e.server, `/v1/projects/${a.id}/previews/batch`, a.token, "POST", { action: "revoke_access", previewIds: ["0".repeat(32), ids[0]] });
    expect(results(batch)[0]?.error).toEqual({ code: single.json.error.code, message: single.json.error.message });
    expect(results(batch)[1]).toEqual({ id: ids[0] as string, ok: true });
    // revoking really invalidated the access code: a fresh one is minted by GET, the old link no longer works
    const url = (await api(e.server, `/v1/projects/${a.id}/previews/${ids[1]}`, a.token)).json.accessUrl as string;
    expect(url).toContain("?k=");
    const revoked = await api(e.server, `/v1/projects/${a.id}/previews/batch`, a.token, "POST", { action: "revoke_access", previewIds: [ids[1] as string] });
    expect(summary(results(revoked))).toEqual([[ids[1], "ok"]]);
    const link = new URL(url);
    const via = await call(e.server, link.host, `/${link.search}`);
    expect(via.status).not.toBe(200);
  });

  test("restart on a static-only server: every item is that route's runtime_unavailable, the batch itself is 200", async () => {
    env = await setup({});
    const e = env;
    const a = await createProject(e);
    const id = await previewOf(e, a.id, a.token, "1");
    const single = await api(e.server, `/v1/projects/${a.id}/previews/${id}/restart`, a.token, "POST");
    expect(single.status).toBe(503);
    const batch = await api(e.server, `/v1/projects/${a.id}/previews/batch`, a.token, "POST", { action: "restart", previewIds: [id, "0".repeat(32)] });
    expect(batch.status).toBe(200);
    expect(summary(results(batch))).toEqual([[id, single.json.error.code], ["0".repeat(32), single.json.error.code]]);
  });

  test("an unknown action is 400 even with valid ids", async () => {
    env = await setup({});
    const a = await createProject(env);
    for (const action of ["create", "DELETE", "revoke-access", ""]) {
      expect((await api(env.server, `/v1/projects/${a.id}/previews/batch`, a.token, "POST", { action, previewIds: ["x"] })).status).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------------------------- restart with the preview start limit

describe("previews batch restart on dynamic hosting", () => {
  const DESCRIPTOR = { schema: 1, kind: "elysia", runtime: "bun-1.4.5", entry: "server/entry.mjs", health: { path: "/healthz", timeoutSeconds: 5 }, env: { required: [] as string[], optional: [] as string[] } };
  const files = { "server/entry.mjs": 'export default "v1";', "client/index.html": "<h1>v1</h1>", ".manyforge/runtime.json": JSON.stringify(DESCRIPTOR) };

  test("the 10-starts-per-10-minutes limit is spent in request order, per item: the first items start, the rest are too_many_previews, and a repeat is `already`", async () => {
    env = await setup({ mode: "artifact-hosting", hosting: { config: { maxInstances: 16, maxMemoryMiB: 8192 } } });
    const e = env as Env & { hosting: NonNullable<Env["hosting"]> };
    const rest = <T,>(promise: Promise<T>) => e.hosting.settle(promise);
    const { id, token } = await createProject(e);
    const encoded = encodeArtifactUpload(files);
    expect((await call(e.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token))).status).toBe(201);
    const make = async () => {
      const created = await rest(api(e.server, `/v1/projects/${id}/previews`, token, "POST", { digest: encoded.digest, ttlSeconds: 172_800 }));
      expect(created.status).toBe(201);
      return created.json.previewId as string;
    };
    const first: string[] = [];
    for (let i = 0; i < 10; i++) first.push(await make());
    // a day later every instance has reached its lifetime and is paused; the start window is empty again
    // ten instances' 15 s liveness checks for a day; the last 90 minutes, which hold their lifetime end (24 h), are fully settled
    await e.hosting.clock.advanceIdle(25 * 60 * 60 * 1000, 90 * 60 * 1000);
    const extra = await make(); // one start in the new window; its instance is running
    const batch = await rest(api(e.server, `/v1/projects/${id}/previews/batch`, token, "POST", { action: "restart", previewIds: [extra, ...first] }));
    expect(batch.status).toBe(200);
    const out = results(batch);
    expect(out.map((r) => r.id)).toEqual([extra, ...first]); // request order
    expect(out[0]).toEqual({ id: extra, ok: true }); // already running: a success that spends nothing
    // 1 start was used; the first 9 paused previews take the remaining budget, the 10th is refused
    expect(out.slice(1, 10).every((r) => r.ok)).toBe(true);
    expect(out[10]).toEqual({ id: first[9] as string, ok: false, error: { code: "too_many_previews", message: expect.any(String) } });
    // the single route agrees about that preview
    const single = await rest(api(e.server, `/v1/projects/${id}/previews/${first[9]}/restart`, token, "POST"));
    expect([single.status, single.json.error.code]).toEqual([429, "too_many_previews"]);
    // another project is not limited by this one
    const other = await createProject(e);
    const otherDigest = encodeArtifactUpload({ ...files, "server/entry.mjs": 'export default "o";' });
    expect((await call(e.server, MGMT, `/v1/projects/${other.id}/artifacts`, uploadInit(otherDigest, other.token))).status).toBe(201);
    const o = await rest(api(e.server, `/v1/projects/${other.id}/previews`, other.token, "POST", { digest: otherDigest.digest, ttlSeconds: 172_800 }));
    expect([o.status, o.text]).toEqual([201, expect.any(String)]);
  });
});

// ---------------------------------------------------------------------------------------------- domains

describe("domains batch", () => {
  const domains = (id: string) => `/v1/projects/${id}/domains`;
  const tokenOf = (reply: { json: any }) => reply.json.dnsInstructions.find((i: any) => i.type === "TXT").value.replace("mf-verify=", "") as string;
  async function activate(e: Env, id: string, token: string, hostname: string) {
    const added = await api(e.server, domains(id), token, "POST", { hostname });
    expect([200, 201]).toContain(added.status);
    e.domains!.verifier.publish(hostname, tokenOf(added));
    e.clock.now += 6_000;
    await api(e.server, `${domains(id)}/${hostname}/verify`, token, "POST");
    e.domains!.provider.set(hostname, "active", "active");
    e.clock.now += 6_000;
    expect((await api(e.server, `${domains(id)}/${hostname}/verify`, token, "POST")).json.state).toBe("active");
  }

  test("without domain settings the batch is 503 domains_unavailable (after authentication), like the single routes", async () => {
    env = await setup();
    const a = await createProject(env);
    const reply = await api(env.server, `${domains(a.id)}/batch`, a.token, "POST", { action: "verify", hostnames: ["www.cliente.com.br"] });
    expect([reply.status, reply.json.error.code]).toEqual([503, "domains_unavailable"]);
    expect((await api(env.server, `${domains(a.id)}/batch`, undefined, "POST", { action: "verify", hostnames: ["www.cliente.com.br"] })).status).toBe(401);
  });

  test("verify: each host through the single verify; unknown, foreign and malformed names fail alone", async () => {
    env = await setup({ domains: {} });
    const e = env;
    const a = await createProject(e);
    const b = await createProject(e);
    for (const host of ["www.cliente.com.br", "loja.cliente.com.br"]) await api(e.server, domains(a.id), a.token, "POST", { hostname: host });
    await api(e.server, domains(b.id), b.token, "POST", { hostname: "www.outro.com.br" });
    e.clock.now += 6_000;
    const reply = await api(e.server, `${domains(a.id)}/batch`, a.token, "POST", {
      action: "verify",
      hostnames: ["loja.cliente.com.br", "www.outro.com.br", "bad host!", "WWW.CLIENTE.COM.BR", "nao.existe.com.br"],
    });
    expect(reply.status).toBe(200);
    expect(summary(results(reply))).toEqual([
      ["loja.cliente.com.br", "ok"],
      ["www.outro.com.br", "domain_not_found"], // B's domain
      ["bad host!", "domain_not_found"],
      ["WWW.CLIENTE.COM.BR", "ok"], // host names are case-insensitive
      ["nao.existe.com.br", "domain_not_found"],
    ]);
    expect((await api(e.server, `${domains(b.id)}/www.outro.com.br`, b.token)).json.state).toBe("pending_verification");
  });

  test("hostnames that differ only in case are duplicates", async () => {
    env = await setup({ domains: {} });
    const a = await createProject(env);
    const reply = await api(env.server, `${domains(a.id)}/batch`, a.token, "POST", { action: "verify", hostnames: ["www.cliente.com.br", "WWW.cliente.com.br"] });
    expect([reply.status, reply.json.error.code]).toEqual([400, "invalid_request"]);
  });

  test("remove runs in request order: the primary is refused while others exist, so the order decides (primary_in_use) and the rest still go", async () => {
    env = await setup({ domains: {} });
    const e = env;
    const { id, token } = await createProject(e);
    await activate(e, id, token, "www.cliente.com.br");
    await activate(e, id, token, "cliente.com.br");
    const first = await api(e.server, `${domains(id)}/batch`, token, "POST", { action: "remove", hostnames: ["www.cliente.com.br", "cliente.com.br", "nada.cliente.com.br"] });
    expect(summary(results(first))).toEqual([["www.cliente.com.br", "primary_in_use"], ["cliente.com.br", "ok"], ["nada.cliente.com.br", "domain_not_found"]]);
    expect(e.server.domains!.service.resolve("cliente.com.br")).toBeUndefined();
    // now the primary is alone, so it goes
    const second = await api(e.server, `${domains(id)}/batch`, token, "POST", { action: "remove", hostnames: ["www.cliente.com.br"] });
    expect(summary(results(second))).toEqual([["www.cliente.com.br", "ok"]]);
    expect(e.domains!.provider.hostnames.size).toBe(0);
    expect((await api(e.server, domains(id), token)).json.domains).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------- auth providers

describe("auth providers batch", () => {
  test("remove: configured providers go, an unconfigured one is a success (idempotent), an unsupported name fails alone", async () => {
    env = await setup({ authAdmin: (storage) => fakeAuthAdmin(storage) });
    const e = env;
    const { id, token } = await createProject(e);
    expect((await api(e.server, `/v1/projects/${id}/auth`, token, "PUT", { enabled: true })).status).toBe(200);
    for (const provider of ["google", "github"]) {
      expect((await api(e.server, `/v1/projects/${id}/auth/providers/${provider}`, token, "PUT", { clientId: "id", clientSecret: "s3cret" })).status).toBe(200);
    }
    expect((await api(e.server, `/v1/projects/${id}/auth`, token)).json.providers).toHaveLength(2);
    const reply = await api(e.server, `/v1/projects/${id}/auth/providers/batch`, token, "POST", { action: "remove", providers: ["github", "facebook", "google"] });
    expect([reply.status, summary(results(reply))]).toEqual([200, [["github", "ok"], ["facebook", "provider_not_found"], ["google", "ok"]]]);
    expect((await api(e.server, `/v1/projects/${id}/auth`, token)).json.providers).toEqual([]);
    const again = await api(e.server, `/v1/projects/${id}/auth/providers/batch`, token, "POST", { action: "remove", providers: ["google"] });
    expect(summary(results(again))).toEqual([["google", "ok"]]);
    const single = await api(e.server, `/v1/projects/${id}/auth/providers/facebook`, token, "DELETE");
    expect(results(reply)[1]?.error).toEqual({ code: single.json.error.code, message: single.json.error.message });
  });

  test("on a server without Auth every item is that route's auth error, the batch is 200; remove is the only action", async () => {
    env = await setup();
    const { id, token } = await createProject(env);
    const single = await api(env.server, `/v1/projects/${id}/auth/providers/google`, token, "DELETE");
    expect(single.status).toBeGreaterThanOrEqual(400);
    const reply = await api(env.server, `/v1/projects/${id}/auth/providers/batch`, token, "POST", { action: "remove", providers: ["google", "github"] });
    expect(reply.status).toBe(200);
    expect(summary(results(reply))).toEqual([["google", single.json.error.code], ["github", single.json.error.code]]);
    for (const action of ["add", "set", "disable"]) {
      expect((await api(env.server, `/v1/projects/${id}/auth/providers/batch`, token, "POST", { action, providers: ["google"] })).status).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------------------------- projects

describe("projects batch (set_group)", () => {
  test("admin only: a project token is 403 forbidden and changes nothing", async () => {
    env = await setup();
    const a = await createProject(env);
    const reply = await api(env.server, "/v1/projects/batch", a.token, "POST", { action: "set_group", projectIds: [a.id], group: "g" });
    expect([reply.status, reply.json.error.code]).toEqual([403, "forbidden"]);
    const single = await api(env.server, `/v1/projects/${a.id}`, a.token, "PATCH", { group: "g" });
    expect([single.status, single.json.error.code]).toEqual([403, "forbidden"]);
    expect((await api(env.server, "/v1/projects", env.adminToken)).json.projects[0].group).toBeNull();
  });

  test("sets the group of every live project in request order; unknown, malformed and deleted ids fail alone", async () => {
    env = await setup();
    const e = env;
    const [a, b, c, gone] = [await createProject(e), await createProject(e), await createProject(e), await createProject(e)];
    expect((await api(e.server, `/v1/projects/${gone.id}`, e.adminToken, "DELETE", { confirm: gone.id })).status).toBe(204);
    const reply = await api(e.server, "/v1/projects/batch", e.adminToken, "POST", { action: "set_group", projectIds: [c.id, UNKNOWN_PROJECT, a.id, "bad id", gone.id, b.id], group: "clinicare" });
    expect(reply.status).toBe(200);
    expect(summary(results(reply))).toEqual([[c.id, "ok"], [UNKNOWN_PROJECT, "project_not_found"], [a.id, "ok"], ["bad id", "project_not_found"], [gone.id, "project_not_found"], [b.id, "ok"]]);
    const groups = Object.fromEntries(((await api(e.server, "/v1/projects", e.adminToken)).json.projects as { id: string; group: string | null }[]).map((p) => [p.id, p.group]));
    expect(groups).toEqual({ [a.id]: "clinicare", [b.id]: "clinicare", [c.id]: "clinicare" });
    // the same error as the single route for an unknown project
    const single = await api(e.server, `/v1/projects/${UNKNOWN_PROJECT}`, e.adminToken, "PATCH", { group: "clinicare" });
    expect(results(reply)[1]?.error).toEqual({ code: single.json.error.code, message: single.json.error.message });
    // null clears; labels other than the group (name, slug) are untouched
    await api(e.server, `/v1/projects/${a.id}`, e.adminToken, "PATCH", { name: "Loja", slug: "loja" });
    const cleared = await api(e.server, "/v1/projects/batch", e.adminToken, "POST", { action: "set_group", projectIds: [a.id, b.id], group: null });
    expect(summary(results(cleared))).toEqual([[a.id, "ok"], [b.id, "ok"]]);
    const after = ((await api(e.server, "/v1/projects", e.adminToken)).json.projects as { id: string; group: string | null; name: string | null; siteSlug: string | null }[]).find((p) => p.id === a.id);
    expect(after).toMatchObject({ group: null, name: "Loja", siteSlug: "loja" });
  });

  test("the group must be given and valid (400 before any item runs): a bad slug, a non-string, a missing group", async () => {
    env = await setup();
    const a = await createProject(env);
    for (const body of [
      { action: "set_group", projectIds: [a.id] }, // group missing
      { action: "set_group", projectIds: [a.id], group: "Bad Group" },
      { action: "set_group", projectIds: [a.id], group: "-x" },
      { action: "set_group", projectIds: [a.id], group: 5 },
      { action: "set_group", projectIds: [a.id], group: "x".repeat(41) },
      { action: "delete", projectIds: [a.id], group: "g" }, // there is deliberately no batch delete
      { action: "set_name", projectIds: [a.id], group: "g" },
    ]) {
      const reply = await api(env.server, "/v1/projects/batch", env.adminToken, "POST", body);
      expect([JSON.stringify(body), reply.status, reply.json.error.code]).toEqual([JSON.stringify(body), 400, "invalid_request"]);
    }
    expect((await api(env.server, "/v1/projects", env.adminToken)).json.projects[0].group).toBeNull();
  });

  test("a project id literally `batch` still reaches the single PATCH route as a project id", async () => {
    env = await setup();
    const reply = await api(env.server, "/v1/projects/batch", env.adminToken, "PATCH", { group: "g" });
    expect([reply.status, reply.json.error.code]).toEqual([404, "project_not_found"]);
  });
});
