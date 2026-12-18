/**
 * Project groups (migration 0027) end to end through `server.fetch`: setting, changing and clearing the label, who may, what is
 * refused, where it is read back, and the per-group usage of the admin runtime view with instances of different guest memory and a
 * project that has no instance. A group is only a label: nothing here may change how a project is served or authorized.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { api, call, createProject, MGMT, setup, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const DESCRIPTOR = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: [] as string[], optional: [] as string[] },
};
const dynamic = (marker: string, memoryMiB?: number): Record<string, string> => ({
  "server/entry.mjs": `export default "${marker}";`,
  ".manyforge/runtime.json": JSON.stringify(memoryMiB === undefined ? DESCRIPTOR : { ...DESCRIPTOR, memoryMiB }),
});
const staticSite = (marker: string): Record<string, string> => ({ "index.html": `<h1>${marker}</h1>` });

type Fixture = Env & { readonly hosting: NonNullable<Env["hosting"]> };
let env: Fixture | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function start(): Promise<Fixture> {
  // No instance cap and plenty of guest memory: the point here is the accounting, not admission.
  env = (await setup({ mode: "artifact-hosting", hosting: { config: { maxInstances: undefined, maxMemoryMiB: 4096 } } })) as Fixture;
  return env;
}

const rest = (e: Fixture, token: string | undefined, method: string, path: string, body?: unknown) => e.hosting.settle(api(e.server, path, token, method, body));
const projectRows = (e: Fixture) => e.storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM projects").get()?.n;
const groupOf = (e: Fixture, id: string) => e.storage.sqlite.query<{ g: string | null }, [string]>("SELECT group_label AS g FROM projects WHERE id = ?").get(id)?.g;

/** Creates a project (optionally grouped) and publishes `files` to production directly; returns its id and token. */
async function release(e: Fixture, files: Record<string, string>, group?: string | null) {
  const created = await rest(e, e.adminToken, "POST", "/v1/projects", group === undefined ? undefined : { group });
  expect(created.status).toBe(201);
  const { id, token } = created.json as { id: string; token: string };
  const encoded = encodeArtifactUpload(files);
  const uploaded = await call(e.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token));
  expect(uploaded.status).toBe(201);
  const published = await rest(e, token, "POST", `/v1/projects/${id}/publish`, { digest: encoded.digest, expectedCurrentDigest: null, direct: true });
  expect(published.status).toBe(200);
  return { id, token, digest: encoded.digest };
}

describe("creating a project with a group", () => {
  test("no body, an empty group and a group: the answer always carries group (null when none)", async () => {
    const e = await start();
    const none = await api(e.server, "/v1/projects", e.adminToken, "POST");
    expect([none.status, none.json.group]).toEqual([201, null]);
    expect(Object.keys(none.json).sort()).toEqual(["createdAt", "group", "id", "name", "siteShortId", "siteSlug", "siteUrl", "siteUrls", "token"]);
    const nulled = await api(e.server, "/v1/projects", e.adminToken, "POST", { group: null });
    expect([nulled.status, nulled.json.group]).toEqual([201, null]);
    const grouped = await api(e.server, "/v1/projects", e.adminToken, "POST", { group: "clinicare" });
    expect([grouped.status, grouped.json.group]).toEqual([201, "clinicare"]);
    expect(groupOf(e, grouped.json.id)).toBe("clinicare");
    expect(groupOf(e, none.json.id)).toBeNull();
    // an explicitly empty body (Content-Length: 0), as some HTTP clients send for a bare POST, is also "no body"
    const empty = await call(e.server, MGMT, "/v1/projects", { method: "POST", token: e.adminToken, body: "", headers: { "content-length": "0" } });
    expect([empty.status, empty.json.group]).toEqual([201, null]);
    // an empty JSON object is also "no group"
    expect((await api(e.server, "/v1/projects", e.adminToken, "POST", {})).json.group).toBeNull();
  });

  test("a malformed group is a fixed 400 and creates nothing", async () => {
    const e = await start();
    const before = projectRows(e);
    for (const bad of ["", "Clinicare", "-a", "a-", "a_b", "a b", "a.b", "x".repeat(41), "é", 5, true, [], {}, ["a"]]) {
      const reply = await api(e.server, "/v1/projects", e.adminToken, "POST", { group: bad });
      expect([JSON.stringify(bad), reply.status, reply.json.error.code]).toEqual([JSON.stringify(bad), 400, "invalid_request"]);
      expect(reply.text).not.toContain("clinicare");
    }
    const unknown = await api(e.server, "/v1/projects", e.adminToken, "POST", { group: "ok", extra: 1 });
    expect([unknown.status, unknown.json.error.code]).toEqual([400, "invalid_request"]);
    const text = await call(e.server, MGMT, "/v1/projects", { method: "POST", token: e.adminToken, body: "group=x", headers: { "content-type": "text/plain" } });
    expect([text.status, text.json.error.code]).toEqual([415, "unsupported_media_type"]);
    const broken = await call(e.server, MGMT, "/v1/projects", { method: "POST", token: e.adminToken, body: "{", headers: { "content-type": "application/json" } });
    expect([broken.status, broken.json.error.code]).toEqual([400, "invalid_json"]);
    expect(projectRows(e)).toBe(before);
    expect(await api(e.server, "/v1/projects", e.adminToken, "POST", { group: "x".repeat(40) })).toMatchObject({ status: 201 }); // the longest
  });

  test("a project token cannot create (403) and an anonymous caller gets 401, before the body is looked at", async () => {
    const e = await start();
    const { token } = await createProject(e);
    const before = projectRows(e);
    expect((await api(e.server, "/v1/projects", token, "POST", { group: "clinicare" })).status).toBe(403);
    expect((await api(e.server, "/v1/projects", token, "POST", { group: "BAD" })).status).toBe(403);
    expect((await api(e.server, "/v1/projects", undefined, "POST", { group: "clinicare" })).status).toBe(401);
    expect(projectRows(e)).toBe(before);
  });
});

describe("PATCH /v1/projects/:id", () => {
  test("sets, changes and clears the group; the answer and the runtime view agree", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const set = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "clinicare" });
    expect([set.status, set.json]).toMatchObject([200, { id, group: "clinicare", name: null, siteSlug: null }]);
    expect(groupOf(e, id)).toBe("clinicare");
    expect((await api(e.server, `/v1/projects/${id}/runtime`, token)).json.group).toBe("clinicare");
    const again = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "clinicare" }); // idempotent
    expect([again.status, again.json.group]).toEqual([200, "clinicare"]);
    expect((await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "other" })).json.group).toBe("other");
    const cleared = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: null });
    expect([cleared.status, cleared.json]).toMatchObject([200, { id, group: null, name: null }]);
    expect(groupOf(e, id)).toBeNull();
    expect((await api(e.server, `/v1/projects/${id}/runtime`, token)).json.group).toBeNull();
  });

  test("only an admin credential may; a project token (even its own project's) is 403 and nothing changes", async () => {
    const e = await start();
    const { id, token } = await createProject(e);
    const other = await createProject(e);
    await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "keep" });
    for (const who of [token, other.token]) {
      const reply = await api(e.server, `/v1/projects/${id}`, who, "PATCH", { group: "taken" });
      expect([reply.status, reply.json.error.code]).toEqual([403, "forbidden"]);
    }
    expect((await api(e.server, `/v1/projects/${id}`, undefined, "PATCH", { group: "x" })).status).toBe(401);
    expect((await api(e.server, `/v1/projects/${id}`, "mfk_" + "x".repeat(43), "PATCH", { group: "x" })).status).toBe(401);
    expect(groupOf(e, id)).toBe("keep");
  });

  test("a missing, malformed or extra field is a fixed 400 and changes nothing", async () => {
    const e = await start();
    const { id } = await createProject(e);
    await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "keep" });
    const bodies: unknown[] = [{}, { group: "" }, { group: "Bad" }, { group: "-a" }, { group: 3 }, { group: "x".repeat(41) }, { group: "ok", other: 1 }, { other: 1 }, []];
    for (const body of bodies) {
      const reply = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", body);
      expect([JSON.stringify(body), reply.status, reply.json.error.code]).toEqual([JSON.stringify(body), 400, "invalid_request"]);
    }
    const noBody = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH");
    expect([noBody.status, noBody.json.error.code]).toEqual([415, "unsupported_media_type"]);
    expect(groupOf(e, id)).toBe("keep");
  });

  test("an unknown, malformed or deleted project is 404 project_not_found", async () => {
    const e = await start();
    const { id } = await createProject(e);
    for (const bad of ["prj_00000000-0000-4000-8000-000000000000", "..%2Fx", "x".repeat(65)]) {
      const reply = await api(e.server, `/v1/projects/${bad}`, e.adminToken, "PATCH", { group: "x" });
      expect([bad, reply.status, reply.json.error.code]).toEqual([bad, 404, "project_not_found"]);
    }
    await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "before" });
    const deleted = await rest(e, e.adminToken, "DELETE", `/v1/projects/${id}`, { confirm: id });
    expect(deleted.status).toBe(204);
    const after = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "after" });
    expect([after.status, after.json.error.code]).toEqual([404, "project_not_found"]);
    expect(groupOf(e, id)).toBe("before"); // the tombstone is untouched
  });

  test("a project that is being deleted refuses the change like every other route", async () => {
    const e = await start();
    const { id } = await createProject(e);
    e.storage.sqlite.exec(`UPDATE projects SET deleting_at = 1 WHERE id = '${id}'`);
    const reply = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: "x" });
    expect([reply.status, reply.json.error.code]).toEqual([404, "project_not_found"]);
    expect(groupOf(e, id)).toBeNull();
  });

  test("the group changes nothing else: the project token still reaches only its own project", async () => {
    const e = await start();
    const a = await createProject(e);
    const b = await createProject(e);
    for (const p of [a, b]) await api(e.server, `/v1/projects/${p.id}`, e.adminToken, "PATCH", { group: "same" });
    expect((await api(e.server, `/v1/projects/${a.id}/releases`, a.token)).status).toBe(200);
    expect((await api(e.server, `/v1/projects/${b.id}/releases`, a.token)).json.error.code).toBe("project_not_found");
    expect((await api(e.server, "/v1/runtime", a.token)).status).toBe(403);
  });
});

describe("reading the group and its usage", () => {
  test("a project without a group reads null everywhere and the server view has no groups", async () => {
    const e = await start();
    const { id, token } = await release(e, dynamic("v1"));
    expect((await api(e.server, `/v1/projects/${id}/runtime`, token)).json.group).toBeNull();
    const admin = await api(e.server, "/v1/runtime", e.adminToken);
    expect(admin.json.groups).toEqual([]);
    expect(admin.json.instances.length).toBeGreaterThanOrEqual(1);
    for (const instance of admin.json.instances) expect(instance.group).toBeNull();
  });

  test("per group: its projects (a static-only one at zero), the instances holding a guest VM and each instance's own memory", async () => {
    const e = await start();
    const small = await release(e, dynamic("small", 128), "clinicare"); //          128 MiB declared
    const standard = await release(e, dynamic("standard"), "clinicare"); //         the operator's default (256)
    const large = await release(e, dynamic("large", 512), "clinicare"); //          512 MiB declared
    const staticOnly = await release(e, staticSite("landing"), "clinicare"); //     no instance
    const lonely = await release(e, staticSite("alone"), "solo"); //                a group of one static project
    const outsider = await release(e, dynamic("outsider", 192)); //                 not grouped: not summarised
    const other = await release(e, dynamic("other", 160), "labs");

    const admin = await api(e.server, "/v1/runtime", e.adminToken);
    expect(admin.status).toBe(200);
    const memberIds = [small.id, standard.id, large.id, staticOnly.id].sort();
    expect(admin.json.groups).toEqual([
      { group: "clinicare", projectIds: memberIds, instances: 3, memoryMiB: 128 + 256 + 512 },
      { group: "labs", projectIds: [other.id], instances: 1, memoryMiB: 160 },
      { group: "solo", projectIds: [lonely.id], instances: 0, memoryMiB: 0 },
    ]);
    // the sum is what the capacity view charges for the same instances (the outsider's 192 is the rest)
    expect(admin.json.capacity.memoryMiB.used).toBe(128 + 256 + 512 + 160 + 192);
    const byProject = new Map<string, string | null>(admin.json.instances.map((i: { projectId: string; group: string | null }) => [i.projectId, i.group]));
    expect(byProject.get(small.id)).toBe("clinicare");
    expect(byProject.get(outsider.id)).toBeNull();
    expect(byProject.has(staticOnly.id)).toBe(false);

    // a preview's instance counts for its project's group, at its own size
    const preview = await rest(e, standard.token, "POST", `/v1/projects/${standard.id}/previews`, { digest: standard.digest, ttlSeconds: 3600 });
    expect(preview.status).toBe(201);
    const withPreview = (await api(e.server, "/v1/runtime", e.adminToken)).json.groups.find((g: { group: string }) => g.group === "clinicare");
    expect(withPreview).toMatchObject({ instances: 4, memoryMiB: 128 + 256 + 256 + 512 });

    // each project's own view carries its group
    expect((await api(e.server, `/v1/projects/${large.id}/runtime`, large.token)).json.group).toBe("clinicare");
    expect((await api(e.server, `/v1/projects/${outsider.id}/runtime`, outsider.token)).json.group).toBeNull();

    // moving a project between groups and clearing one is reflected at once
    expect((await api(e.server, `/v1/projects/${large.id}`, e.adminToken, "PATCH", { group: "labs" })).status).toBe(200);
    expect((await api(e.server, `/v1/projects/${staticOnly.id}`, e.adminToken, "PATCH", { group: null })).status).toBe(200);
    const moved = (await api(e.server, "/v1/runtime", e.adminToken)).json.groups;
    expect(moved).toEqual([
      { group: "clinicare", projectIds: [small.id, standard.id].sort(), instances: 3, memoryMiB: 128 + 256 + 256 },
      { group: "labs", projectIds: [large.id, other.id].sort(), instances: 2, memoryMiB: 512 + 160 },
      { group: "solo", projectIds: [lonely.id], instances: 0, memoryMiB: 0 },
    ]);
  });

  test("a project that is deleted leaves its group and its instances are gone", async () => {
    const e = await start();
    const a = await release(e, dynamic("a", 128), "g");
    const b = await release(e, dynamic("b", 192), "g");
    expect((await rest(e, e.adminToken, "DELETE", `/v1/projects/${a.id}`, { confirm: a.id })).status).toBe(204);
    expect((await api(e.server, "/v1/runtime", e.adminToken)).json.groups).toEqual([{ group: "g", projectIds: [b.id], instances: 1, memoryMiB: 192 }]);
  });
});
