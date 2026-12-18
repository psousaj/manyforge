/**
 * Project names (migration 0028), `GET /v1/projects` and `GET /v1/projects/:id/previews` (listing, migration 0029) end to end through
 * `server.fetch`: who sees what, what is never listed, what is refused, and that a listing never mints a credential.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { api, call, createProject, MGMT, setup, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});
const start = async (tuning: Parameters<typeof setup>[0] = {}): Promise<Env> => (env = await setup(tuning));

const names = (e: Env, id: string) => e.storage.sqlite.query<{ name: string | null }, [string]>("SELECT name FROM projects WHERE id = ?").get(id)?.name;

async function upload(e: Env, id: string, token: string, marker: string): Promise<string> {
  const encoded = encodeArtifactUpload({ "index.html": `<h1>${marker}</h1>` });
  const reply = await call(e.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token));
  expect([200, 201]).toContain(reply.status);
  return encoded.digest;
}
const preview = async (e: Env, id: string, token: string, body: Record<string, unknown>) => {
  const reply = await api(e.server, `/v1/projects/${id}/previews`, token, "POST", body);
  expect(reply.status).toBe(201);
  return reply.json as { previewId: string; url: string; accessUrl: string };
};

describe("project names", () => {
  test("a name is set at creation (trimmed), read back everywhere, changed and cleared with PATCH", async () => {
    const e = await start();
    const created = await api(e.server, "/v1/projects", e.adminToken, "POST", { name: "  Clínica Vida  " });
    expect([created.status, created.json.name]).toEqual([201, "Clínica Vida"]);
    const id = created.json.id as string;
    expect(names(e, id)).toBe("Clínica Vida");
    expect((await api(e.server, "/v1/projects", e.adminToken, "POST")).json.name).toBeNull();
    const renamed = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { name: "Vida 2" });
    expect([renamed.status, renamed.json]).toMatchObject([200, { id, group: null, name: "Vida 2" }]);
    // group and name together, atomically
    const both = await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { name: "Vida 3", group: "clinicare" });
    expect(both.json).toMatchObject({ id, group: "clinicare", name: "Vida 3" });
    // changing only the group keeps the name
    expect((await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { group: null })).json).toMatchObject({ id, group: null, name: "Vida 3" });
    expect((await api(e.server, `/v1/projects/${id}`, e.adminToken, "PATCH", { name: null })).json).toMatchObject({ id, group: null, name: null });
    expect(names(e, id)).toBeNull();
  });

  test("a malformed name is a fixed 400 and changes nothing", async () => {
    const e = await start();
    const project = await createProject(e);
    await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { name: "Keep" });
    const before = e.storage.sqlite.query("SELECT count(*) AS n FROM projects").get();
    const bad = ["", "   ", "\t\n", "x".repeat(65), "a\u0000b", "a\nb", "a\u0007b", "a​b", "a b", "a‮b", 5, true, [], {}, ["a"]];
    for (const name of bad) {
      const created = await api(e.server, "/v1/projects", e.adminToken, "POST", { name });
      expect([JSON.stringify(name), created.status, created.json.error.code]).toEqual([JSON.stringify(name), 400, "invalid_request"]);
      const patched = await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { name });
      expect([JSON.stringify(name), patched.status, patched.json.error.code]).toEqual([JSON.stringify(name), 400, "invalid_request"]);
      expect(patched.text).not.toContain("Keep");
    }
    expect(e.storage.sqlite.query("SELECT count(*) AS n FROM projects").get()).toEqual(before);
    expect(names(e, project.id)).toBe("Keep");
    // 64 characters is the limit, counted in code points (not UTF-16 units)
    expect((await api(e.server, "/v1/projects", e.adminToken, "POST", { name: "x".repeat(64) })).status).toBe(201);
    expect((await api(e.server, "/v1/projects", e.adminToken, "POST", { name: "😀".repeat(64) })).status).toBe(201);
    expect((await api(e.server, "/v1/projects", e.adminToken, "POST", { name: "😀".repeat(65) })).status).toBe(400);
  });

  test("PATCH needs at least one field, refuses unknown ones, is atomic, and is admin only", async () => {
    const e = await start();
    const project = await createProject(e);
    await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { name: "Keep", group: "keep" });
    expect((await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "PATCH", {})).status).toBe(400);
    expect((await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { name: "x", other: 1 })).status).toBe(400);
    // a good name with a bad group changes neither
    expect((await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { name: "New", group: "Bad Group" })).status).toBe(400);
    expect(names(e, project.id)).toBe("Keep");
    // a project token cannot rename, not even its own project
    expect((await api(e.server, `/v1/projects/${project.id}`, project.token, "PATCH", { name: "Mine" })).status).toBe(403);
    expect((await api(e.server, `/v1/projects/${project.id}`, undefined, "PATCH", { name: "Anon" })).status).toBe(401);
    expect((await api(e.server, "/v1/projects/prj_nope", e.adminToken, "PATCH", { name: "x" })).json.error.code).toBe("project_not_found");
    expect((await api(e.server, "/v1/projects", project.token, "POST", { name: "x" })).status).toBe(403);
    expect(names(e, project.id)).toBe("Keep");
  });
});

describe("GET /v1/projects", () => {
  test("an admin lists every live project newest first with name, group, siteUrl and the live release", async () => {
    const e = await start();
    const first = await createProject(e);
    e.clock.now += 1000;
    const second = (await api(e.server, "/v1/projects", e.adminToken, "POST", { name: "Second", group: "g" })).json as { id: string; token: string };
    const digest = await upload(e, first.id, first.token, "one");
    expect((await api(e.server, `/v1/projects/${first.id}/publish`, first.token, "POST", { digest, expectedCurrentDigest: null, direct: true })).status).toBe(200);
    const listed = await api(e.server, "/v1/projects", e.adminToken);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(listed.json.nextCursor).toBeNull();
    const [a, b] = listed.json.projects;
    expect(a).toEqual({
      id: second.id,
      name: "Second",
      group: "g",
      createdAt: expect.any(String),
      siteUrl: expect.stringMatching(/^https:\/\/s-[a-z0-9]{12}\./),
      siteSlug: null,
      siteShortId: expect.stringMatching(/^s-[a-z0-9]{12}$/),
      siteUrls: [expect.stringMatching(/^https:\/\/s-/), expect.stringMatching(/^https:\/\/prj-/)],
      live: null,
    });
    expect(b).toMatchObject({ id: first.id, name: null, group: null, live: { digest, seq: 1, at: expect.any(String) } });
    expect(Object.keys(b).sort()).toEqual(["createdAt", "group", "id", "live", "name", "siteShortId", "siteSlug", "siteUrl", "siteUrls"]);
    // nothing secret in the list
    expect(listed.text).not.toContain(first.token);
    expect(listed.text).not.toContain("mfk_");
  });

  test("a project token lists exactly its own project, an unauthenticated caller nothing", async () => {
    const e = await start();
    const mine = await createProject(e);
    await createProject(e);
    const own = await api(e.server, "/v1/projects", mine.token);
    expect([own.status, own.json.projects.map((p: { id: string }) => p.id), own.json.nextCursor]).toEqual([200, [mine.id], null]);
    expect((await api(e.server, "/v1/projects", undefined)).status).toBe(401);
    expect((await api(e.server, "/v1/projects", "mfk_" + "A".repeat(43))).status).toBe(401);
  });

  test("a deleted project is not listed (for the admin or its own token), and not before it was deleted either", async () => {
    const e = await start();
    const keep = await createProject(e);
    const gone = await createProject(e);
    expect((await api(e.server, "/v1/projects", e.adminToken)).json.projects).toHaveLength(2);
    const del = await api(e.server, `/v1/projects/${gone.id}`, e.adminToken, "DELETE", { confirm: gone.id });
    expect([204, 200]).toContain(del.status);
    const listed = await api(e.server, "/v1/projects", e.adminToken);
    expect(listed.json.projects.map((p: { id: string }) => p.id)).toEqual([keep.id]);
    // the tombstone row still exists, and is still not listed
    expect(e.storage.sqlite.query("SELECT 1 FROM projects").all()).toHaveLength(2);
    // an being-deleted project is not listed either
    e.storage.sqlite.query("UPDATE projects SET deleting_at = ? WHERE id = ?").run(e.clock.now, keep.id);
    expect((await api(e.server, "/v1/projects", e.adminToken)).json.projects).toEqual([]);
  });

  test("limit and cursor page through the projects without gaps or repeats; malformed ones are a fixed 400", async () => {
    const e = await start();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      // two projects share a creation time on purpose: the id breaks the tie, so no row is skipped or repeated
      if (i % 2 === 0) e.clock.now += 1000;
      ids.push((await createProject(e)).id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const reply: any = await api(e.server, `/v1/projects?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`, e.adminToken);
      expect(reply.status).toBe(200);
      expect(reply.json.projects.length).toBeLessThanOrEqual(2);
      seen.push(...reply.json.projects.map((p: { id: string }) => p.id));
      cursor = reply.json.nextCursor;
      if (cursor === null) break;
    }
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen).size).toBe(5);
    expect((await api(e.server, "/v1/projects?limit=5", e.adminToken)).json.nextCursor).toBeNull();
    for (const bad of ["limit=0", "limit=201", "limit=-1", "limit=abc", "limit=1.5", "limit=", "cursor=!!!", "cursor=" + "A".repeat(201), "cursor=" + Buffer.from("[1,2]").toString("base64url"), "cursor=" + Buffer.from('["x","not an id"]').toString("base64url")]) {
      const reply = await api(e.server, `/v1/projects?${bad}`, e.adminToken);
      expect([bad, reply.status, reply.json?.error?.code]).toEqual([bad, 400, "invalid_request"]);
    }
    expect((await api(e.server, "/v1/projects?limit=200", e.adminToken)).status).toBe(200);
  });

  test("the default page is capped at 100", async () => {
    const e = await start();
    const insert = e.storage.sqlite.query("INSERT INTO projects (id, created_at) VALUES (?, ?)");
    for (let i = 0; i < 105; i++) insert.run(`prj_${String(i).padStart(4, "0")}`, new Date(e.clock.now + i).toISOString());
    const reply = await api(e.server, "/v1/projects", e.adminToken);
    expect(reply.json.projects).toHaveLength(100);
    expect(reply.json.nextCursor).toEqual(expect.any(String));
  });
});

describe("GET /v1/projects/:id/previews", () => {
  test("lists the live previews with ids and URLs, never an access link, and stores the id only sealed", async () => {
    const e = await start();
    const project = await createProject(e);
    const digest = await upload(e, project.id, project.token, "p");
    const generated = await preview(e, project.id, project.token, { digest, ttlSeconds: 3600 });
    e.clock.now += 1000;
    const slugged = await preview(e, project.id, project.token, { digest, ttlSeconds: 7200, slug: "loja-do-ze" });
    const listed = await api(e.server, `/v1/projects/${project.id}/previews`, project.token);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(listed.json.previews).toEqual([
      { previewId: "loja-do-ze", digest, createdAt: new Date(e.clock.now).toISOString(), expiresAt: new Date(e.clock.now + 7200_000).toISOString(), url: slugged.url, instance: { state: expect.any(String) } },
      { previewId: generated.previewId, digest, createdAt: new Date(e.clock.now - 1000).toISOString(), expiresAt: new Date(e.clock.now - 1000 + 3600_000).toISOString(), url: generated.url, instance: { state: expect.any(String) } },
    ]);
    // no credential: not an access link, not an access code
    expect(listed.text).not.toContain("accessUrl");
    expect(listed.text).not.toContain("?k=");
    expect(listed.text).not.toContain(generated.accessUrl);
    // the generated id is not in the database in the clear
    const dump = JSON.stringify(e.storage.sqlite.query("SELECT * FROM previews").all());
    expect(dump).not.toContain(generated.previewId);
    expect(dump).toContain("mfe1.");
    // the admin reads the same list, and `limit` bounds it
    expect((await api(e.server, `/v1/projects/${project.id}/previews`, e.adminToken)).json.previews).toHaveLength(2);
    expect((await api(e.server, `/v1/projects/${project.id}/previews?limit=1`, e.adminToken)).json.previews).toHaveLength(1);
    for (const bad of ["limit=0", "limit=201", "limit=x"]) expect((await api(e.server, `/v1/projects/${project.id}/previews?${bad}`, e.adminToken)).status).toBe(400);
  });

  test("an expired or deleted preview is not listed; the project's own list is empty before any", async () => {
    const e = await start();
    const project = await createProject(e);
    expect((await api(e.server, `/v1/projects/${project.id}/previews`, project.token)).json).toEqual({ previews: [] });
    const digest = await upload(e, project.id, project.token, "p");
    const short = await preview(e, project.id, project.token, { digest, ttlSeconds: 60 });
    const kept = await preview(e, project.id, project.token, { digest, ttlSeconds: 3600 });
    const removed = await preview(e, project.id, project.token, { digest, ttlSeconds: 3600 });
    expect((await api(e.server, `/v1/projects/${project.id}/previews/${removed.previewId}`, project.token, "DELETE")).status).toBe(204);
    e.clock.now += 61_000;
    const ids = (await api(e.server, `/v1/projects/${project.id}/previews`, project.token)).json.previews.map((p: { previewId: string }) => p.previewId);
    expect(ids).toEqual([kept.previewId]);
    expect(ids).not.toContain(short.previewId);
  });

  test("a preview created before migration 0029 (no sealed id, no slug) is listed with previewId, url and instance null", async () => {
    const e = await start();
    const project = await createProject(e);
    const digest = await upload(e, project.id, project.token, "p");
    const sealed = await preview(e, project.id, project.token, { digest, ttlSeconds: 3600 });
    e.clock.now += 1000;
    // exactly what a pre-0029 row looks like: the hash and nothing else
    e.storage.sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run("b".repeat(64), project.id, digest, e.clock.now, e.clock.now + 3_600_000);
    const listed = await api(e.server, `/v1/projects/${project.id}/previews`, project.token);
    expect(listed.status).toBe(200);
    expect(listed.json.previews).toEqual([
      { previewId: null, digest, createdAt: new Date(e.clock.now).toISOString(), expiresAt: new Date(e.clock.now + 3_600_000).toISOString(), url: null, instance: null },
      expect.objectContaining({ previewId: sealed.previewId, url: sealed.url }),
    ]);
  });

  test("authorized like every project route: another project's token, an unknown id and no token are refused", async () => {
    const e = await start();
    const mine = await createProject(e);
    const other = await createProject(e);
    const digest = await upload(e, other.id, other.token, "o");
    await preview(e, other.id, other.token, { digest, ttlSeconds: 3600 });
    const crossed = await api(e.server, `/v1/projects/${other.id}/previews`, mine.token);
    expect([crossed.status, crossed.json.error.code]).toEqual([404, "project_not_found"]);
    expect(crossed.text).not.toContain(digest);
    expect((await api(e.server, "/v1/projects/prj_nope/previews", e.adminToken)).status).toBe(404);
    expect((await api(e.server, "/v1/projects/not%20an%20id/previews", e.adminToken)).status).toBe(404);
    expect((await api(e.server, `/v1/projects/${other.id}/previews`, undefined)).status).toBe(401);
    // another project's previews never appear in mine
    expect((await api(e.server, `/v1/projects/${mine.id}/previews`, mine.token)).json).toEqual({ previews: [] });
  });

  test("a deleted project's previews are not listed (404)", async () => {
    const e = await start();
    const project = await createProject(e);
    const digest = await upload(e, project.id, project.token, "p");
    await preview(e, project.id, project.token, { digest, ttlSeconds: 3600 });
    expect([204, 200]).toContain((await api(e.server, `/v1/projects/${project.id}`, e.adminToken, "DELETE", { confirm: project.id })).status);
    expect((await api(e.server, `/v1/projects/${project.id}/previews`, e.adminToken)).status).toBe(404);
  });
});
