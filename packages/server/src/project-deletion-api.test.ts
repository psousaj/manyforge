/**
 * `DELETE /v1/projects/:id` (project deletion), end to end through `server.fetch`: the real server, stores, artifact store, supervisor
 * (over a fake sandbox runtime), custom domains, per-project environment, app database and Auth (over their fakes, which are
 * real stores without PostgreSQL; the real PostgreSQL side is covered by the `*.pgtest.ts` suites).
 *
 * What it promises: operator only, an explicit confirmation, 404 for a project that is unknown or already gone, a repeated call
 * that finishes an interrupted one, nothing served and nothing accepted for a deleted project, and no effect on other projects.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ProjectEnvStore } from "@manyforge/storage";
import { PROJECT_DELETION_STEPS } from "./project-deletion";
import { api, call, createProject, fakeAppDatabaseAdmin, fakeAuthAdmin, MGMT, setup, siteHost, testEnvBox, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

const DESCRIPTOR = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: [] as string[], optional: ["GREETING"] },
};
const DYNAMIC = (marker: string): Record<string, string> => ({
  "server/entry.mjs": `export default "${marker}";`,
  "client/index.html": `<h1>${marker}</h1>`,
  ".manyforge/runtime.json": JSON.stringify(DESCRIPTOR),
});
const STATIC = (marker: string): Record<string, string> => ({ "index.html": `<h1>${marker}</h1>` });
const WWW = "www.cliente.com.br";

async function start(tuning: Partial<Parameters<typeof setup>[0]> = {}): Promise<Fixture> {
  env = (await setup({
    mode: "artifact-hosting",
    hosting: { config: { maxInstances: 16, maxMemoryMiB: 8192 } },
    domains: {},
    envBox: testEnvBox(),
    authAdmin: (storage) => fakeAuthAdmin(storage),
    appDatabaseAdmin: (storage) => fakeAppDatabaseAdmin(storage),
    ...tuning,
  })) as Fixture;
  return env;
}

const rest = (e: Fixture, token: string | undefined, method: string, path: string, body?: unknown) =>
  e.hosting.settle(api(e.server, path, token, method, body));

async function upload(e: Fixture, id: string, token: string, files: Record<string, string>): Promise<string> {
  const encoded = encodeArtifactUpload(files);
  const reply = await call(e.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token));
  expect([200, 201]).toContain(reply.status);
  return encoded.digest;
}

/** A project with a published release, a preview, env values, an app database, Auth and an active custom domain. */
async function furnished(e: Fixture, files: Record<string, string>, withDomain = true) {
  const project = await createProject(e);
  const { id, token } = project;
  const digest = await upload(e, id, token, files);
  const preview = await rest(e, token, "POST", `/v1/projects/${id}/previews`, { digest, ttlSeconds: 3600 });
  expect(preview.status).toBe(201);
  const published = await rest(e, token, "POST", `/v1/projects/${id}/publish`, { digest, expectedCurrentDigest: null });
  expect(published.status).toBe(200);
  const envReply = await rest(e, token, "PATCH", `/v1/projects/${id}/env`, { scope: "production", set: { GREETING: "hello" } });
  expect([envReply.status, envReply.text]).toEqual([200, expect.any(String)]);
  expect((await api(e.server, `/v1/projects/${id}/database`, token, "POST")).status).toBe(200);
  expect((await api(e.server, `/v1/projects/${id}/auth`, token, "PUT", { enabled: true })).status).toBe(200);
  if (withDomain) {
    const added = await api(e.server, `/v1/projects/${id}/domains`, token, "POST", { hostname: WWW });
    expect(added.status).toBe(201);
    e.domains!.verifier.publish(WWW, added.json.dnsInstructions.find((i: any) => i.type === "TXT").value.replace("mf-verify=", ""));
    e.clock.now += 6_000;
    await api(e.server, `/v1/projects/${id}/domains/${WWW}/verify`, token, "POST");
    e.domains!.provider.set(WWW, "active", "active");
    e.clock.now += 6_000;
    expect((await api(e.server, `/v1/projects/${id}/domains/${WWW}/verify`, token, "POST")).json.state).toBe("active");
  }
  return { ...project, digest, previewId: preview.json.previewId as string };
}

const del = (e: Fixture, id: string, token: string | undefined, body?: unknown) => rest(e, token, "DELETE", `/v1/projects/${id}`, body);
const lifecycle = (e: Fixture, id: string) => e.storage.sqlite.query<{ a: number | null; b: number | null }, [string]>("SELECT deleting_at AS a, deleted_at AS b FROM projects WHERE id = ?").get(id);
const count = (e: Fixture, sql: string, ...args: string[]) => e.storage.sqlite.query<{ n: number }, string[]>(sql).get(...args)?.n;
const artifactDir = (e: Fixture, id: string) => join(e.storeRoot, "artifacts", id);

describe("authorization and confirmation", () => {
  test("needs an admin API token: no token and a bad token are 401, a project token is 403, and nothing is touched", async () => {
    const e = await start();
    const project = await createProject(e);
    const other = await createProject(e);
    for (const token of [undefined, "mfk_nope", "not a token"]) {
      const reply = await del(e, project.id, token, { confirm: project.id });
      expect(reply.status).toBe(401);
    }
    for (const token of [project.token, other.token]) {
      const reply = await del(e, project.id, token, { confirm: project.id });
      expect([reply.status, reply.json.error.code]).toEqual([403, "forbidden"]);
    }
    expect(lifecycle(e, project.id)).toEqual({ a: null, b: null });
  });

  test("an unknown or malformed project id is 404 project_not_found (before the confirmation is looked at)", async () => {
    const e = await start();
    for (const id of ["prj_doesnotexist", "bad%20id", "x".repeat(80)]) {
      const reply = await del(e, id, e.adminToken, { confirm: id });
      expect([reply.status, reply.json.error.code]).toEqual([404, "project_not_found"]);
    }
    expect((await del(e, "prj_doesnotexist", e.adminToken)).status).toBe(404);
  });

  test("a missing or mismatched confirm is 400 confirmation_required and deletes nothing", async () => {
    const e = await start();
    const project = await furnished(e, STATIC("keep"), false);
    const other = await createProject(e);
    for (const body of [undefined, null, {}, { confirm: "" }, { confirm: other.id }, { confirm: `${project.id} ` }, { confirm: project.id.toUpperCase() }, { confirm: 7 }, { confirm: true }]) {
      const reply = await del(e, project.id, e.adminToken, body);
      expect([reply.status, reply.json.error.code], JSON.stringify(body)).toEqual([400, "confirmation_required"]);
    }
    expect(lifecycle(e, project.id)).toEqual({ a: null, b: null });
    expect((await call(e.server, siteHost(project.id), "/")).text).toBe("<h1>keep</h1>");
    expect(existsSync(artifactDir(e, project.id))).toBe(true);
    expect(e.auth?.destroyCalls).toEqual([]);
    // an unknown member is refused like any other body, and still deletes nothing
    const extra = await del(e, project.id, e.adminToken, { confirm: project.id, force: true });
    expect(extra.status).toBe(400);
    expect(lifecycle(e, project.id)).toEqual({ a: null, b: null });
  });
});

describe("what a deletion removes", () => {
  test("204; the site, the custom domain and the preview stop serving; the instances are gone; the token is dead; the project is 404", async () => {
    const e = await start();
    const gone = await furnished(e, DYNAMIC("doomed"));
    const kept = await furnished(e, DYNAMIC("survivor"), false);
    // the dynamic release answers through the gateway before the deletion (a fake host, so only the routing is asserted)
    expect(e.hosting.world.sandboxes.size).toBeGreaterThanOrEqual(2);
    expect((await call(e.server, WWW, "/")).status).not.toBe(404);
    const databases = count(e, "SELECT count(*) AS n FROM project_app_databases");
    expect(databases).toBe(2);

    const reply = await del(e, gone.id, e.adminToken, { confirm: gone.id });
    expect([reply.status, reply.text]).toEqual([204, ""]);

    // nothing serves: the production host, the custom host and the preview
    expect([(await call(e.server, siteHost(gone.id), "/")).status, (await call(e.server, WWW, "/")).status]).toEqual([404, 404]);
    expect(e.hosting.supervisor.routeFor({ kind: "production", projectId: gone.id } as never)).toMatchObject({ ok: false });
    // every instance of the project is destroyed; the other project keeps its own
    for (const sandbox of e.hosting.world.sandboxes.values()) expect(JSON.stringify(sandbox)).not.toContain(gone.id);
    // the project's data is gone or marked
    expect(lifecycle(e, gone.id)?.b).not.toBeNull();
    expect(count(e, "SELECT count(*) AS n FROM project_app_databases WHERE project_id = ?", gone.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM project_auth WHERE project_id = ?", gone.id)).toBe(0);
    expect(e.auth?.destroyCalls).toEqual([gone.id]);
    expect(count(e, "SELECT count(*) AS n FROM project_env_values WHERE project_id = ?", gone.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM project_env_revisions WHERE project_id = ?", gone.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM project_domains WHERE project_id = ? AND state != 'removed'", gone.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM previews WHERE project_id = ? AND deleted_at IS NULL", gone.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM api_tokens WHERE project_id = ? AND revoked_at IS NULL", gone.id)).toBe(0);
    expect(existsSync(artifactDir(e, gone.id))).toBe(false);
    // the project's own token no longer authenticates, and its routes answer 404 to the operator
    expect((await api(e.server, `/v1/projects/${gone.id}/releases`, gone.token)).status).toBe(401);
    for (const [method, path] of [["GET", "releases"], ["GET", "env"], ["GET", "database"], ["GET", "auth"], ["GET", "domains"]] as const) {
      const after = await api(e.server, `/v1/projects/${gone.id}/${path}`, e.adminToken, method);
      expect([after.status, after.json.error.code], path).toEqual([404, "project_not_found"]);
    }
    // history stays (the tombstone); slugs stay reserved
    expect(count(e, "SELECT count(*) AS n FROM projects WHERE id = ?", gone.id)).toBe(1);
    expect(count(e, "SELECT count(*) AS n FROM release_history WHERE project_id = ?", gone.id)).toBeGreaterThan(0);

    // the other project is untouched
    expect(count(e, "SELECT count(*) AS n FROM project_app_databases WHERE project_id = ?", kept.id)).toBe(1);
    expect(count(e, "SELECT count(*) AS n FROM project_auth WHERE project_id = ?", kept.id)).toBe(1);
    expect(new ProjectEnvStore(e.storage.db, testEnvBox()).view(kept.id)).toBeDefined();
    expect(count(e, "SELECT count(*) AS n FROM project_env_values WHERE project_id = ?", kept.id)).toBe(1);
    expect(existsSync(artifactDir(e, kept.id))).toBe(true);
    expect((await api(e.server, `/v1/projects/${kept.id}/releases`, kept.token)).json.current.digest).toBe(kept.digest);
    expect(e.hosting.world.sandboxes.size).toBeGreaterThanOrEqual(1);
  });

  test("a static project deletes the same way; repeating after completion is 404 project_not_found", async () => {
    const e = await start();
    const project = await furnished(e, STATIC("static one"));
    expect((await call(e.server, siteHost(project.id), "/")).text).toBe("<h1>static one</h1>");
    expect((await call(e.server, WWW, "/")).text).toBe("<h1>static one</h1>");
    expect((await del(e, project.id, e.adminToken, { confirm: project.id })).status).toBe(204);
    expect([(await call(e.server, siteHost(project.id), "/")).status, (await call(e.server, WWW, "/")).status]).toEqual([404, 404]);
    const again = await del(e, project.id, e.adminToken, { confirm: project.id });
    expect([again.status, again.json.error.code]).toEqual([404, "project_not_found"]);
    // even a wrong confirmation is a 404 now: a deleted project is indistinguishable from an unknown one
    expect((await del(e, project.id, e.adminToken, { confirm: "nope" })).status).toBe(404);
  });

  test("a project with nothing optional (no env, database, Auth or domain) deletes too", async () => {
    const e = await start();
    const project = await createProject(e);
    expect((await del(e, project.id, e.adminToken, { confirm: project.id })).status).toBe(204);
    expect(e.auth?.destroyCalls).toEqual([]);
  });

  test("without Auth, app databases, env or hosting configured on the server it still deletes the project", async () => {
    env = (await setup({})) as Fixture;
    const e = env;
    const project = await createProject(e);
    const digest = await upload(e, project.id, project.token, STATIC("plain"));
    expect((await api(e.server, `/v1/projects/${project.id}/previews`, project.token, "POST", { digest, ttlSeconds: 600 })).status).toBe(201);
    expect((await api(e.server, `/v1/projects/${project.id}/publish`, project.token, "POST", { digest, expectedCurrentDigest: null })).status).toBe(200);
    expect((await call(e.server, siteHost(project.id), "/")).text).toBe("<h1>plain</h1>");
    expect((await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "DELETE", { confirm: project.id })).status).toBe(204);
    expect((await call(e.server, siteHost(project.id), "/")).status).toBe(404);
  });
});

describe("a deleted project accepts no new work", () => {
  test("publish, preview, upload, env, domains, database, Auth and token routes all refuse it, for the project token and the operator", async () => {
    const e = await start();
    const project = await furnished(e, STATIC("v1"), false);
    const digest2 = encodeArtifactUpload(STATIC("v2"));
    expect((await del(e, project.id, e.adminToken, { confirm: project.id })).status).toBe(204);
    const base = `/v1/projects/${project.id}`;
    const requests: Array<[string, string, unknown]> = [
      ["POST", "publish", { digest: project.digest, expectedCurrentDigest: null }],
      ["POST", "rollback", { toDigest: project.digest, expectedCurrentDigest: null }],
      ["POST", "previews", { digest: project.digest, ttlSeconds: 600 }],
      ["PATCH", "env", { scope: "production", set: { GREETING: "x" } }],
      ["POST", "domains", { hostname: "other.cliente.com.br" }],
      ["POST", "database", undefined],
      ["PUT", "auth", { enabled: true }],
    ];
    for (const token of [project.token, e.adminToken]) {
      for (const [method, path, body] of requests) {
        const reply = await api(e.server, `${base}/${path}`, token, method, body);
        expect([401, 404], `${method} ${path}`).toContain(reply.status);
      }
      const uploaded = await call(e.server, MGMT, `${base}/artifacts`, uploadInit(digest2, token));
      expect([401, 404]).toContain(uploaded.status);
    }
    // the store-level guards hold even for a caller that skips the route: nothing for the project is created
    expect(count(e, "SELECT count(*) AS n FROM release_history WHERE project_id = ? AND digest = ?", project.id, digest2.digest)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM previews WHERE project_id = ? AND deleted_at IS NULL", project.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM project_app_databases WHERE project_id = ?", project.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM project_auth WHERE project_id = ?", project.id)).toBe(0);
    expect(e.hosting.world.sandboxes.size).toBe(0);
    // creating a project never reuses the id
    const fresh = await createProject(e);
    expect(fresh.id).not.toBe(project.id);
  });

  test("while it is being deleted (a failed step) it is already refused and serves nothing", async () => {
    const e = await start();
    const project = await furnished(e, STATIC("live"), false);
    e.auth!.destroyFailWith = { code: "provisioning_failed", reason: "postgres_unreachable" } as never;
    const failed = await del(e, project.id, e.adminToken, { confirm: project.id });
    expect([failed.status, failed.json.error.code]).toEqual([502, "project_deletion_failed"]);
    expect(failed.json.error.details.step).toBe("auth");
    expect(lifecycle(e, project.id)?.a).not.toBeNull();
    expect(lifecycle(e, project.id)?.b).toBeNull();
    // refuses new work and serves nothing from the moment the deletion began
    expect((await call(e.server, siteHost(project.id), "/")).status).toBe(404);
    expect((await api(e.server, `/v1/projects/${project.id}/previews`, e.adminToken, "POST", { digest: project.digest, ttlSeconds: 60 })).status).toBe(404);
    expect((await api(e.server, `/v1/projects/${project.id}/releases`, project.token)).status).toBe(401);
  });
});

describe("crash safety and idempotence", () => {
  test("a failing step is 502 project_deletion_failed naming the step and a fixed reason; the same call finishes it", async () => {
    const e = await start();
    const project = await furnished(e, STATIC("x"));
    e.auth!.destroyFailWith = { code: "provisioning_failed", reason: "postgres_unreachable" } as never;
    const failed = await del(e, project.id, e.adminToken, { confirm: project.id });
    expect(failed.status).toBe(502);
    expect(failed.json.error).toMatchObject({ code: "project_deletion_failed", details: { step: "auth", reason: "auth_postgres_unreachable" } });
    // the steps before it are done and stay done
    expect(count(e, "SELECT count(*) AS n FROM project_app_databases WHERE project_id = ?", project.id)).toBe(0);
    expect(count(e, "SELECT count(*) AS n FROM project_env_values WHERE project_id = ?", project.id)).toBe(1); // the next steps did not run
    expect(count(e, "SELECT count(*) AS n FROM project_domains WHERE project_id = ? AND state != 'removed'", project.id)).toBe(0);
    e.auth!.destroyFailWith = undefined;
    const finished = await del(e, project.id, e.adminToken, { confirm: project.id });
    expect(finished.status).toBe(204);
    expect(count(e, "SELECT count(*) AS n FROM project_env_values WHERE project_id = ?", project.id)).toBe(0);
    expect(lifecycle(e, project.id)?.b).not.toBeNull();
    expect((await del(e, project.id, e.adminToken, { confirm: project.id })).status).toBe(404);
  });

  for (const stop of ["begin", ...PROJECT_DELETION_STEPS] as const) {
    test(`a crash right after "${stop}" leaves the project deleting; repeating the DELETE completes it`, async () => {
      let crashAt: string | undefined = stop;
      const e = await start({
        projectDeletionAfterStep: (step) => {
          if (step === crashAt) {
            crashAt = undefined;
            throw new Error("simulated crash");
          }
        },
      });
      const project = await furnished(e, DYNAMIC("crashy"));
      const other = await furnished(e, STATIC("other"), false);

      const crashed = await del(e, project.id, e.adminToken, { confirm: project.id });
      expect(crashed.status).toBe(500);
      expect(e.internalErrors.some((error) => String(error).includes("simulated crash"))).toBe(true);
      e.internalErrors.length = 0; // the injected failure
      expect(lifecycle(e, project.id)?.a).not.toBeNull();
      expect(lifecycle(e, project.id)?.b).toBeNull();
      expect((await call(e.server, siteHost(project.id), "/")).status).toBe(404);

      const resumed = await del(e, project.id, e.adminToken, { confirm: project.id });
      expect(resumed.status).toBe(204);
      expect(lifecycle(e, project.id)?.b).not.toBeNull();
      expect(count(e, "SELECT count(*) AS n FROM project_app_databases WHERE project_id = ?", project.id)).toBe(0);
      expect(count(e, "SELECT count(*) AS n FROM project_auth WHERE project_id = ?", project.id)).toBe(0);
      expect(count(e, "SELECT count(*) AS n FROM project_env_values WHERE project_id = ?", project.id)).toBe(0);
      expect(count(e, "SELECT count(*) AS n FROM project_domains WHERE project_id = ? AND state != 'removed'", project.id)).toBe(0);
      expect(existsSync(artifactDir(e, project.id))).toBe(false);
      expect(e.hosting.world.sandboxes.size).toBe(0);
      expect((await del(e, project.id, e.adminToken, { confirm: project.id })).status).toBe(404);
      // the bystander was never touched
      expect(count(e, "SELECT count(*) AS n FROM project_app_databases WHERE project_id = ?", other.id)).toBe(1);
      expect((await call(e.server, siteHost(other.id), "/")).text).toBe("<h1>other</h1>");
    });
  }

  test("concurrent DELETEs share one run and both answer 204", async () => {
    const e = await start();
    const project = await furnished(e, STATIC("c"), false);
    const [first, second] = await Promise.all([
      del(e, project.id, e.adminToken, { confirm: project.id }),
      del(e, project.id, e.adminToken, { confirm: project.id }),
    ]);
    expect([first.status, second.status].sort()).toEqual([204, 204].sort());
    expect(e.auth?.destroyCalls).toEqual([project.id]);
  });

  test("a deletion that outlasts the deadline is 504 project_deletion_timeout with Retry-After, keeps running, and repeating waits for it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const e = await start({ projectDeletionTimeoutMs: 20 });
    const project = await furnished(e, STATIC("slow"), false);
    const originalDestroy = e.auth!.provisioner.destroy.bind(e.auth!.provisioner);
    e.auth!.provisioner.destroy = async (id) => {
      await held;
      return originalDestroy(id);
    };
    // real time here: the deadline is a real timer and the held step never finishes in fake time
    const timedOut = await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "DELETE", { confirm: project.id });
    expect([timedOut.status, timedOut.json.error.code, timedOut.headers.get("retry-after")]).toEqual([504, "project_deletion_timeout", "5"]);
    expect(lifecycle(e, project.id)?.b).toBeNull();
    release();
    const waited = await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "DELETE", { confirm: project.id });
    expect([204, 404]).toContain(waited.status);
    expect(lifecycle(e, project.id)?.b).not.toBeNull();
  });
});
