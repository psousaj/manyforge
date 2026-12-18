/** Project names, `listProjects`, `updateProject` and `listPreviews` through the SDK client. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setup, type Env } from "@manyforge/server/test-support";
import { createClient, ManyForgeApiError, ManyForgeClientError, type ManyForgeClient } from "./index";
import { BASE_URL, inProcessFetch } from "./test-support";

let env: Env;
let admin: ManyForgeClient;
let requests: { method: string; path: string; body: string | undefined }[];
const ID = "prj_00000000-0000-4000-8000-000000000000";

beforeEach(async () => {
  env = await setup();
  requests = [];
  const base = inProcessFetch(env);
  admin = createClient({
    baseUrl: BASE_URL,
    token: env.adminToken,
    fetch: async (input, init) => {
      requests.push({ method: init?.method ?? "GET", path: new URL(input).pathname + new URL(input).search, body: typeof init?.body === "string" ? init.body : undefined });
      return base(input, init);
    },
  });
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("project names through the SDK", () => {
  test("createProject sends the trimmed name (and no body without one); both create variants read it back", async () => {
    const plain = await admin.createProject();
    expect([plain.name, requests.at(-1)?.body]).toEqual([null, undefined]);
    const named = await admin.createProject({ name: "  Clínica Vida ", group: "clinicare" });
    expect([named.name, named.group]).toEqual(["Clínica Vida", "clinicare"]);
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ group: "clinicare", name: "Clínica Vida" });
    expect((await admin.createProjectWithoutToken({ name: "Sem token" })).name).toBe("Sem token");
    expect((await admin.createProject({ name: null })).name).toBeNull();
  });

  test("a malformed name is refused locally, before any request", async () => {
    const before = requests.length;
    for (const bad of ["", "   ", "x".repeat(65), "a\u0000b", "a\nb", "a​b"]) {
      const error = (await admin.createProject({ name: bad }).catch((e: unknown) => e)) as ManyForgeClientError;
      expect([JSON.stringify(bad), error instanceof ManyForgeClientError, error.code]).toEqual([JSON.stringify(bad), true, "invalid_argument"]);
      expect(((await admin.updateProject(ID, { name: bad }).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
    }
    expect(((await admin.updateProject(ID, {}).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
    expect(((await admin.updateProject(ID, { group: "Bad" }).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
    expect(requests.length).toBe(before);
  });

  test("updateProject changes name and group together, clears with null, and keeps setProjectGroup working", async () => {
    const project = await admin.createProject({ name: "Um" });
    expect(await admin.updateProject(project.id, { name: "Dois", group: "g" })).toEqual({ id: project.id, group: "g", name: "Dois" });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ name: "Dois", group: "g" });
    expect(await admin.updateProject(project.id, { name: null })).toEqual({ id: project.id, group: "g", name: null });
    expect(await admin.setProjectGroup(project.id, null)).toEqual({ id: project.id, group: null });
    const agent = createClient({ baseUrl: BASE_URL, token: project.token, fetch: inProcessFetch(env) });
    expect(((await agent.updateProject(project.id, { name: "x" }).catch((e: unknown) => e)) as ManyForgeApiError).status).toBe(403);
    expect(((await admin.updateProject(ID, { name: "x" }).catch((e: unknown) => e)) as ManyForgeApiError).code).toBe("project_not_found");
  });
});

describe("listProjects and listPreviews", () => {
  test("listProjects pages through the live projects; a project token sees only its own", async () => {
    const created = [];
    for (let i = 0; i < 3; i++) {
      env.clock.now += 1000;
      created.push(await admin.createProject({ name: `P${i}` }));
    }
    const first = await admin.listProjects({ limit: 2 });
    expect(first.projects.map((p) => p.name)).toEqual(["P2", "P1"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(requests.at(-1)?.path).toBe("/v1/projects?limit=2");
    const second = await admin.listProjects({ limit: 2, cursor: first.nextCursor as string });
    expect([second.projects.map((p) => p.name), second.nextCursor]).toEqual([["P0"], null]);
    expect(first.projects[0]).toEqual({ id: created[2]!.id, name: "P2", group: null, createdAt: expect.any(String), siteUrl: expect.any(String), live: null });
    const agent = createClient({ baseUrl: BASE_URL, token: created[0]!.token, fetch: inProcessFetch(env) });
    expect((await agent.listProjects()).projects.map((p) => p.id)).toEqual([created[0]!.id]);
    for (const bad of [0, 201, 1.5, -1]) expect(((await admin.listProjects({ limit: bad }).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
    expect(((await admin.listProjects({ cursor: "not a cursor!" }).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
  });

  test("listProjects and listPreviews refuse a malformed answer", async () => {
    const wrong = (value: unknown) => createClient({ baseUrl: BASE_URL, token: "mfk_x", fetch: async () => json(value) });
    for (const body of [{}, { projects: {} }, { projects: [{ id: 1 }], nextCursor: null }, { projects: [], nextCursor: 5 }]) {
      expect(((await wrong(body).listProjects().catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_response");
    }
    for (const body of [{}, { previews: {} }, { previews: [{ previewId: 1 }] }]) {
      expect(((await wrong(body).listPreviews(ID).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_response");
    }
  });

  test("listPreviews returns the live previews of a project, and another project's token cannot read them", async () => {
    const project = await admin.createProject();
    const other = await admin.createProject();
    const agent = createClient({ baseUrl: BASE_URL, token: project.token, fetch: inProcessFetch(env) });
    expect(await agent.listPreviews(project.id)).toEqual([]);
    const files = { "index.html": "<h1>x</h1>" };
    const { createHash } = await import("node:crypto");
    const entries = Object.entries(files).map(([path, text]) => ({ path, size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }));
    const uploaded = await agent.uploadArtifact(project.id, { version: 1, entries }, files);
    const preview = await agent.createPreview(project.id, uploaded.digest, 3600, { slug: "loja-sdk" });
    const listed = await admin.listPreviews(project.id, { limit: 5 });
    expect(requests.at(-1)?.path).toBe(`/v1/projects/${project.id}/previews?limit=5`);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ previewId: "loja-sdk", digest: uploaded.digest, url: preview.url });
    expect(JSON.stringify(listed)).not.toContain("accessUrl");
    const crossed = (await agent.listPreviews(other.id).catch((e: unknown) => e)) as ManyForgeApiError;
    expect([crossed.status, crossed.code]).toEqual([404, "project_not_found"]);
    expect(((await admin.listPreviews(project.id, { limit: 0 }).catch((e: unknown) => e)) as ManyForgeClientError).code).toBe("invalid_argument");
  });
});
