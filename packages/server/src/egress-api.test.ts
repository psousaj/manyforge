/**
 * `PUT /v1/projects/:id/runtime/egress`, end to end through `server.fetch`: who may change a project's internet access,
 * what the request and answers look like, and that the live app is moved to the new policy behind the health gate. The
 * real supervisor over a fake sandbox runtime; the network policy itself is the KVM suites' subject.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { api, createProject, MGMT, OPERATOR_PASSWORD, setup, testMcpConfig, uploadInit, call, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const DESCRIPTOR = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: [], optional: [] },
};
const site = (marker: string): Record<string, string> => ({
  "server/entry.mjs": `export default "${marker}";`,
  ".manyforge/runtime.json": JSON.stringify(DESCRIPTOR),
});
const OPEN = "public_internet";

type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function start(tuning: Parameters<typeof setup>[0] = {}): Promise<Fixture> {
  env = (await setup({ mode: "artifact-hosting", hosting: {}, ...tuning })) as Fixture;
  return env;
}

const rest = (e: Fixture, token: string | undefined, method: string, path: string, body?: unknown) => e.hosting.settle(api(e.server, path, token, method, body));
const put = (e: Fixture, token: string | undefined, projectId: string, body: unknown) => rest(e, token, "PUT", `/v1/projects/${projectId}/runtime/egress`, body);
const runtime = async (e: Fixture, projectId: string) => (await api(e.server, `/v1/projects/${projectId}/runtime`, e.adminToken)).json;
const stored = (e: Fixture) => e.storage.sqlite.query("SELECT project_id, egress FROM project_runtime").all();
const networks = (e: Fixture) => e.hosting.world.created.map((spec) => spec.network.mode);
const egressEvents = (e: Fixture) => e.hosting.events.filter((event) => event.event === "egress_changed").map((event) => [event.detail, event.by]);

async function upload(e: Fixture, projectId: string, token: string, marker: string): Promise<string> {
  const encoded = encodeArtifactUpload(site(marker));
  expect((await call(e.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token))).status).toBe(201);
  return encoded.digest;
}

async function liveRelease(e: Fixture) {
  const { id, token } = await createProject(e);
  const digest = await upload(e, id, token, "v1");
  expect((await rest(e, token, "POST", `/v1/projects/${id}/publish`, { digest, expectedCurrentDigest: null, direct: true })).status).toBe(200);
  return { id, token, digest };
}

describe("who may change a project's internet access", () => {
  test("an admin token and the dashboard session may; a project token, another project's token and nobody may not", async () => {
    const e = await start({ mcp: await testMcpConfig() });
    const mine = await createProject(e);
    const other = await createProject(e);

    for (const [who, token] of [["own project", mine.token], ["another project", other.token]] as const) {
      const refused = await put(e, token, mine.id, { egress: OPEN });
      expect([who, refused.status, refused.json.error.code]).toEqual([who, 403, "forbidden"]);
      expect(refused.json.error.message).toMatch(/operator or a full-access grant/);
    }
    expect((await put(e, undefined, mine.id, { egress: OPEN })).status).toBe(401);
    expect((await put(e, `mfk_${"Z".repeat(43)}`, mine.id, { egress: OPEN })).status).toBe(401);
    expect((await put(e, `mfi_${"Z".repeat(43)}`, mine.id, { egress: OPEN })).status).toBe(401);
    // an unknown project is not revealed to a project token
    expect((await put(e, mine.token, "prj_00000000-0000-4000-8000-000000000000", { egress: OPEN })).status).toBe(403);
    expect(stored(e)).toEqual([]);

    const byToken = await put(e, e.adminToken, mine.id, { egress: OPEN });
    expect([byToken.status, byToken.json]).toEqual([200, { egress: OPEN, rollout: null }]);

    const origin = `https://${MGMT}`;
    const proof = { origin, "x-manyforge-dashboard": "1", "content-type": "application/json" };
    const send = (path: string, method: string, headers: Record<string, string>, body: unknown) =>
      e.server.fetch(new Request(`http://${MGMT}${path}`, { method, headers, body: JSON.stringify(body) }));
    const login = await send("/dashboard/api/session", "POST", proof, { password: OPERATOR_PASSWORD });
    const cookie = /(__Host-mf_dash=[^;]*)/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const path = `/v1/projects/${mine.id}/runtime/egress`;
    // the cookie counts only with the same-origin proof (CSRF)
    for (const headers of [{ cookie, "content-type": "application/json" }, { cookie, origin: "https://evil.example", "x-manyforge-dashboard": "1", "content-type": "application/json" }]) {
      expect((await send(path, "PUT", headers, { egress: "none" })).status).toBe(401);
    }
    expect(stored(e)).toEqual([{ project_id: mine.id, egress: OPEN }]);
    const bySession = await e.hosting.settle(send(path, "PUT", { ...proof, cookie }, { egress: "none" }));
    expect([bySession.status, await bySession.json()]).toEqual([200, { egress: "none", rollout: null }]);

    expect(egressEvents(e)).toEqual([[OPEN, "admin_token"], ["none", "operator_session"]]);
    expect(JSON.stringify(e.hosting.events)).not.toContain(e.adminToken);
  });
});

describe("the request", () => {
  test("is exactly {egress, apply?} and refused otherwise, changing nothing", async () => {
    const e = await start();
    const { id } = await createProject(e);
    for (const body of [{}, { egress: "allowlist" }, { egress: true }, { egress: null }, { egress: OPEN, apply: "yes" }, { egress: OPEN, extra: 1 }, { apply: true }, []]) {
      const reply = await put(e, e.adminToken, id, body);
      expect([JSON.stringify(body), reply.status, reply.json.error.code]).toEqual([JSON.stringify(body), 400, "invalid_request"]);
    }
    const text = await call(e.server, MGMT, `/v1/projects/${id}/runtime/egress`, { method: "PUT", token: e.adminToken, headers: { "content-type": "text/plain" }, body: OPEN });
    expect(text.status).toBe(415);
    expect(stored(e)).toEqual([]);
  });

  test("an unknown, deleting or deleted project is 404 like the sibling routes", async () => {
    const e = await start();
    const deleting = await createProject(e);
    const deleted = await createProject(e);
    e.storage.sqlite.query("UPDATE projects SET deleting_at = 1 WHERE id = ?").run(deleting.id);
    expect((await rest(e, e.adminToken, "DELETE", `/v1/projects/${deleted.id}`, { confirm: deleted.id })).status).toBe(204);
    for (const id of ["prj_00000000-0000-4000-8000-000000000000", deleting.id, deleted.id, "not%20an%20id"]) {
      const reply = await put(e, e.adminToken, id, { egress: OPEN });
      const sibling = await api(e.server, `/v1/projects/${id}/runtime`, e.adminToken);
      expect([id, reply.status, reply.json.error]).toEqual([id, sibling.status, sibling.json.error]);
      expect(reply.status).toBe(404);
    }
    expect(stored(e)).toEqual([]);
  });

  test("a server without dynamic hosting answers 503 runtime_unavailable", async () => {
    env = (await setup()) as Fixture;
    const { id } = await createProject(env);
    const reply = await api(env.server, `/v1/projects/${id}/runtime/egress`, env.adminToken, "PUT", { egress: OPEN });
    expect([reply.status, reply.json.error.code]).toEqual([503, "runtime_unavailable"]);
    expect(env.storage.sqlite.query("SELECT count(*) AS n FROM project_runtime").get()).toEqual({ n: 0 });
  });
});

describe("applying it", () => {
  test("rolls the live app into a fresh VM with the new network mode; the same value again does nothing", async () => {
    const e = await start();
    const { id, digest } = await liveRelease(e);
    expect((await runtime(e, id)).production.instance.egress).toBe("none");

    const opened = await put(e, e.adminToken, id, { egress: OPEN });
    expect([opened.status, opened.json]).toEqual([200, { egress: OPEN, rollout: { rolloutId: expect.stringMatching(/^rol_/), state: "completed" } }]);
    expect(networks(e)).toEqual(["none", OPEN]);
    const view = await runtime(e, id);
    expect(view).toMatchObject({ egress: OPEN, production: { digest, state: "ready", instance: { egress: OPEN } }, lastRollout: { kind: "recycle", state: "completed" } });
    expect(view.instances.map((i: { egress?: string }) => i.egress)).toEqual([OPEN]);
    expect((await api(e.server, "/v1/runtime", e.adminToken)).json.instances[0].egress).toBe(OPEN);

    const again = await put(e, e.adminToken, id, { egress: OPEN });
    expect([again.status, again.json]).toEqual([200, { egress: OPEN, rollout: null }]);
    expect(networks(e)).toHaveLength(2);
    expect(egressEvents(e)).toEqual([[OPEN, "admin_token"]]);
  });

  test("apply: false only stores it, and the view shows that the running VM has the old policy", async () => {
    const e = await start();
    const { id } = await liveRelease(e);
    const reply = await put(e, e.adminToken, id, { egress: OPEN, apply: false });
    expect([reply.status, reply.json]).toEqual([200, { egress: OPEN, rollout: null }]);
    expect(await runtime(e, id)).toMatchObject({ egress: OPEN, production: { instance: { egress: "none" } } });
    expect(networks(e)).toEqual(["none"]);
    // the same value with apply wanted is what rolls it out
    expect((await put(e, e.adminToken, id, { egress: OPEN })).json.rollout).toMatchObject({ state: "completed" });
    expect(networks(e)).toEqual(["none", OPEN]);
  });

  test("a failed rollout keeps the setting and the old instance, says egressUpdated, and can be retried", async () => {
    const e = await start();
    const { id, digest } = await liveRelease(e);
    await put(e, e.adminToken, id, { egress: OPEN });
    e.hosting.world.onServed = (sandboxId) => e.hosting.world.setHealth(sandboxId, 500);
    const failed = await put(e, e.adminToken, id, { egress: "none" });
    expect([failed.status, failed.json.error.code]).toEqual([409, "health_check_failed"]);
    expect(failed.json.error.details).toMatchObject({ egressUpdated: true, reason: "health_gate_failed", rolloutId: expect.stringMatching(/^rol_/) });
    expect(await runtime(e, id)).toMatchObject({ egress: "none", production: { digest, state: "ready", instance: { egress: OPEN } }, lastRollout: { state: "failed" } });

    e.hosting.world.onServed = undefined;
    const retried = await put(e, e.adminToken, id, { egress: "none" });
    expect([retried.status, retried.json.rollout.state]).toEqual([200, "completed"]);
    expect((await runtime(e, id)).production.instance.egress).toBe("none");
  });

  test("a rollout still running after the wait is 202 with its id, and finishes on its own", async () => {
    const e = await start();
    const { id } = await liveRelease(e);
    e.hosting.setRolloutWaitMs(20);
    e.hosting.world.onServed = (sandboxId) => e.hosting.world.setHealth(sandboxId, undefined);
    // not settled: the fake clock stands still, so the health gate cannot finish while the request waits
    const pending = await api(e.server, `/v1/projects/${id}/runtime/egress`, e.adminToken, "PUT", { egress: OPEN });
    expect([pending.status, pending.json]).toEqual([202, { egress: OPEN, rollout: { rolloutId: expect.stringMatching(/^rol_/), state: "starting" } }]);
    for (const sandbox of e.hosting.world.sandboxes.values()) sandbox.health = "default";
    await e.hosting.settle(e.hosting.supervisor.idle());
    for (let i = 0; i < 100 && (await runtime(e, id)).lastRollout.state !== "completed"; i++) await e.hosting.clock.advance(500);
    expect(await runtime(e, id)).toMatchObject({ lastRollout: { rolloutId: pending.json.rollout.rolloutId, state: "completed" }, production: { instance: { egress: OPEN } } });
  });

  test("queued behind another rollout it says queued, never that other rollout's id", async () => {
    const e = await start();
    const { id, token, digest } = await liveRelease(e);
    const next = await upload(e, id, token, "v2");
    e.hosting.world.onServed = (sandboxId) => e.hosting.world.setHealth(sandboxId, undefined);
    e.hosting.setRolloutWaitMs(20);
    const publishing = await api(e.server, `/v1/projects/${id}/publish`, token, "POST", { digest: next, expectedCurrentDigest: digest, direct: true });
    expect(publishing.status).toBe(202);
    const queued = await api(e.server, `/v1/projects/${id}/runtime/egress`, e.adminToken, "PUT", { egress: OPEN });
    expect([queued.status, queued.json]).toEqual([202, { egress: OPEN, rollout: { rolloutId: null, state: "queued" } }]);

    // a third caller does not pile up: the setting is stored and the refusal says so
    const refused = await api(e.server, `/v1/projects/${id}/runtime/egress`, e.adminToken, "PUT", { egress: OPEN });
    expect([refused.status, refused.json.error.code, refused.json.error.details]).toEqual([409, "rollout_in_progress", { egressUpdated: true }]);

    e.hosting.world.onServed = undefined;
    for (const sandbox of e.hosting.world.sandboxes.values()) sandbox.health = "default";
    for (let i = 0; i < 100 && (await runtime(e, id)).production.instance?.egress !== OPEN; i++) await e.hosting.clock.advance(500);
    expect(await runtime(e, id)).toMatchObject({ production: { digest: next, instance: { egress: OPEN } } });
  });

  test("a VM the runtime will not destroy is in the runtime views, also when the PUT had already answered 202", async () => {
    const e = await start();
    const { id } = await liveRelease(e);
    const world = e.hosting.world;
    const old = [...world.sandboxes.keys()][0]!;
    world.beforeDestroy = (sandboxId) => {
      world.failDestroy = sandboxId === old;
    };
    e.hosting.setRolloutWaitMs(20);
    world.onServed = (sandboxId) => world.setHealth(sandboxId, undefined);
    const pending = await api(e.server, `/v1/projects/${id}/runtime/egress`, e.adminToken, "PUT", { egress: OPEN });
    expect(pending.status).toBe(202);
    expect(await runtime(e, id)).not.toHaveProperty("egressCleanupPending");
    expect((await api(e.server, "/v1/runtime", e.adminToken)).json).not.toHaveProperty("egressCleanupPending");

    for (const sandbox of world.sandboxes.values()) sandbox.health = "default";
    for (let i = 0; i < 100 && (await runtime(e, id)).lastRollout.state !== "completed"; i++) await e.hosting.clock.advance(500);
    const view = await runtime(e, id);
    expect([view.egressCleanupPending, view.instances.map((i: { egress?: string }) => i.egress)]).toEqual([true, [OPEN]]);
    expect((await api(e.server, "/v1/runtime", e.adminToken)).json.egressCleanupPending).toEqual([id]);
    e.hosting.setRolloutWaitMs(45_000);
    expect((await put(e, e.adminToken, id, { egress: OPEN })).json).toEqual({ egress: OPEN, rollout: null, cleanupPending: true });

    world.beforeDestroy = undefined;
    world.failDestroy = false;
    await e.hosting.clock.advance(120_000);
    await e.hosting.settle(e.hosting.supervisor.idle());
    expect(world.sandboxes.has(old)).toBe(false);
    expect(await runtime(e, id)).not.toHaveProperty("egressCleanupPending");
    expect((await api(e.server, "/v1/runtime", e.adminToken)).json).not.toHaveProperty("egressCleanupPending");
  });

  test("every failure after the setting is written says egressUpdated, and an unexpected one leaks nothing", async () => {
    const e = await start();
    const { id } = await liveRelease(e);
    const supervisor = e.hosting.supervisor;
    const real = supervisor.applyEgress;
    const failures: Array<[number, string, Awaited<ReturnType<typeof real>>]> = [
      [404, "project_not_found", { ok: false, reason: "release", error: { code: "project_not_found", projectId: id } }],
      [409, "stale_current", { ok: false, reason: "release", error: { code: "stale_current", current: null } }],
      [404, "artifact_not_found", { ok: false, reason: "artifact_not_found" }],
      [503, "runtime_unavailable", { ok: false, reason: "closed" }],
    ];
    for (const [status, code, outcome] of failures) {
      supervisor.applyEgress = async () => outcome;
      const reply = await put(e, e.adminToken, id, { egress: OPEN });
      expect([reply.status, reply.json.error.code, reply.json.error.details.egressUpdated]).toEqual([status, code, true]);
    }

    const boom = new Error("/srv/manyforge/secret.db is locked");
    const pendingCheck = supervisor.egressCleanupPending;
    const breaks = [
      () => (supervisor.applyEgress = () => Promise.reject(boom)),
      () => (supervisor.applyEgress = () => { throw boom; }),
      () => (supervisor.egressCleanupPending = () => { throw boom; }),
    ];
    for (const breakIt of breaks) {
      supervisor.applyEgress = real;
      supervisor.egressCleanupPending = pendingCheck;
      breakIt();
      const reply = await put(e, e.adminToken, id, { egress: OPEN, apply: true });
      expect([reply.status, reply.json.error]).toEqual([500, { code: "internal_error", message: "internal error", details: { egressUpdated: true } }]);
      expect(e.internalErrors.splice(0)).toEqual([boom]);
    }
    supervisor.applyEgress = real;
    supervisor.egressCleanupPending = pendingCheck;
    expect(stored(e)).toEqual([{ project_id: id, egress: OPEN }]);
  });

  test("a running preview keeps its policy until restart_preview", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const digest = await upload(e, id, token, "v1");
    const preview = (await rest(e, token, "POST", `/v1/projects/${id}/previews`, { digest, ttlSeconds: 3600 })).json;
    await e.hosting.settle(e.hosting.supervisor.idle());
    expect((await put(e, e.adminToken, id, { egress: OPEN })).json).toEqual({ egress: OPEN, rollout: null });
    expect((await runtime(e, id)).instances).toMatchObject([{ kind: "preview", egress: "none" }]);

    const restarted = await rest(e, token, "POST", `/v1/projects/${id}/previews/${preview.previewId}/restart`);
    expect([restarted.status, restarted.json.instance]).toEqual([202, { state: "starting" }]);
    await e.hosting.settle(e.hosting.supervisor.idle());
    expect((await runtime(e, id)).instances).toMatchObject([{ kind: "preview", egress: OPEN }]);
    expect(networks(e)).toEqual(["none", OPEN]);
  });
});
