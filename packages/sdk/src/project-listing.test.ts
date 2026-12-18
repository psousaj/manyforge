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
    expect(await admin.updateProject(project.id, { name: "Dois", group: "g" })).toMatchObject({ id: project.id, group: "g", name: "Dois", siteSlug: null });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ name: "Dois", group: "g" });
    expect(await admin.updateProject(project.id, { name: null })).toMatchObject({ id: project.id, group: "g", name: null });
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
    expect(first.projects[0]).toMatchObject({ id: created[2]!.id, name: "P2", group: null, createdAt: expect.any(String), siteUrl: expect.any(String), siteSlug: null, live: null });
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

describe("site slugs through the SDK", () => {
  test("createProject sends the slug (and nothing without one) and reads every site host back", async () => {
    const plain = await admin.createProject();
    expect(requests.at(-1)?.body).toBeUndefined();
    expect([plain.siteSlug, plain.siteShortId]).toEqual([null, expect.stringMatching(/^s-[a-z0-9]{12}$/)]);
    const slugged = await admin.createProject({ slug: "Meu-Judoca", name: "Judoca" });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ name: "Judoca", slug: "Meu-Judoca" });
    expect(slugged.siteSlug).toBe("meu-judoca");
    expect(slugged.siteUrl).toBe("https://meu-judoca.forge-sites.example/");
    expect(slugged.siteUrls).toEqual([
      "https://meu-judoca.forge-sites.example/",
      `https://${slugged.siteShortId}.forge-sites.example/`,
      `https://prj-${slugged.id.slice(4)}.forge-sites.example/`,
    ]);
    const tokenless = await admin.createProjectWithoutToken({ slug: "sem-token" });
    expect([tokenless.siteSlug, tokenless.siteUrl]).toEqual(["sem-token", "https://sem-token.forge-sites.example/"]);
    expect((await admin.createProject({ slug: null })).siteSlug).toBeNull();
  });

  test("updateProject sets, changes and clears the slug together with the labels, and answers the hosts", async () => {
    const project = await admin.createProject({ name: "Um" });
    const set = await admin.updateProject(project.id, { slug: "loja", name: "Dois" });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ slug: "loja", name: "Dois" });
    expect(set).toMatchObject({ id: project.id, name: "Dois", siteSlug: "loja", siteShortId: project.siteShortId, siteUrl: "https://loja.forge-sites.example/" });
    expect(set.siteUrls[0]).toBe("https://loja.forge-sites.example/");
    const cleared = await admin.updateProject(project.id, { slug: null });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ slug: null });
    expect([cleared.siteSlug, cleared.siteUrl]).toEqual([null, `https://${project.siteShortId}.forge-sites.example/`]);
    const listed = (await admin.listProjects()).projects.find((p) => p.id === project.id);
    expect(listed).toMatchObject({ siteSlug: null, siteShortId: project.siteShortId, siteUrl: cleared.siteUrl, siteUrls: cleared.siteUrls });
  });

  test("a malformed slug is refused locally, before any request; a refused one carries the server's code", async () => {
    const before = requests.length;
    for (const bad of ["", "-a", "a-", "a--b", "a_b", "a b", "x".repeat(41), "é"]) {
      expect(((await admin.createProject({ slug: bad }).catch((e: unknown) => e)) as ManyForgeClientError).code, bad).toBe("invalid_argument");
      expect(((await admin.updateProject(ID, { slug: bad }).catch((e: unknown) => e)) as ManyForgeClientError).code, bad).toBe("invalid_argument");
    }
    expect(requests.length).toBe(before);

    const a = await admin.createProject({ slug: "loja" });
    for (const [slug, code, status] of [["loja", "site_slug_taken", 409], ["www", "site_slug_reserved", 422], ["s-abcdefghijkl", "site_slug_reserved", 422]] as const) {
      const error = (await admin.createProject({ slug }).catch((e: unknown) => e)) as ManyForgeApiError;
      expect([slug, error instanceof ManyForgeApiError, error.status, error.code]).toEqual([slug, true, status, code]);
    }
    const other = await admin.createProject();
    const taken = (await admin.updateProject(other.id, { slug: "LOJA" }).catch((e: unknown) => e)) as ManyForgeApiError;
    expect([taken.status, taken.code]).toEqual([409, "site_slug_taken"]);
    expect(a.siteSlug).toBe("loja");
  });

  test("a server that predates short site ids reads as null and []", async () => {
    const old = createClient({
      baseUrl: BASE_URL,
      token: "mfk_x",
      fetch: async () => json({ id: ID, token: "mfk_t", createdAt: "x", siteUrl: `https://prj-x.example/`, group: null }),
    });
    const created = await old.createProject();
    expect([created.siteSlug, created.siteShortId, created.siteUrls]).toEqual([null, null, []]);
  });
});

describe("batch calls through the SDK", () => {
  test("batchSetGroup sends the action and ids, reads per-item results in order, and is admin only", async () => {
    const [a, b] = [await admin.createProject(), await admin.createProject()];
    const out = await admin.batchSetGroup([b.id, ID, a.id], "clinicare");
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ action: "set_group", projectIds: [b.id, ID, a.id], group: "clinicare" });
    expect(requests.at(-1)?.path).toBe("/v1/projects/batch");
    expect(out.results).toEqual([
      { id: b.id, ok: true },
      { id: ID, ok: false, error: { code: "project_not_found", message: expect.any(String) } },
      { id: a.id, ok: true },
    ]);
    expect((await admin.batchSetGroup([a.id], null)).results).toEqual([{ id: a.id, ok: true }]);
    expect(JSON.parse(requests.at(-1)?.body ?? "{}").group).toBeNull();
    const asProject = createClient({ baseUrl: BASE_URL, token: a.token as string, fetch: inProcessFetch(env) });
    const refused = (await asProject.batchSetGroup([a.id], "g").catch((e: unknown) => e)) as ManyForgeApiError;
    expect([refused.status, refused.code]).toEqual([403, "forbidden"]);
  });

  test("batchPreviews, batchDomains and batchRemoveAuthProviders hit their routes with their bodies", async () => {
    const project = await admin.createProject();
    const none = "0".repeat(32);
    const previews = await admin.batchPreviews(project.id, "delete", [none, "loja-x"]);
    expect(requests.at(-1)).toMatchObject({ method: "POST", path: `/v1/projects/${project.id}/previews/batch` });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ action: "delete", previewIds: [none, "loja-x"] });
    expect(previews.results.map((r) => [r.id, r.ok, r.error?.code])).toEqual([[none, false, "preview_not_found"], ["loja-x", false, "preview_not_found"]]);
    // domains and auth are not configured on this test server: the whole call answers the single routes' error
    const domains = (await admin.batchDomains(project.id, "verify", ["a.example.com"]).catch((e: unknown) => e)) as ManyForgeApiError;
    expect(requests.at(-1)?.path).toBe(`/v1/projects/${project.id}/domains/batch`);
    expect([domains.status, domains.code]).toEqual([503, "domains_unavailable"]);
    const providers = await admin.batchRemoveAuthProviders(project.id, ["google"]);
    expect(requests.at(-1)?.path).toBe(`/v1/projects/${project.id}/auth/providers/batch`);
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ action: "remove", providers: ["google"] });
    expect(providers.results).toHaveLength(1);
  });

  test("a malformed batch is refused locally, before any request: none, more than 50, duplicates, bad actions, bad items", async () => {
    const project = await admin.createProject();
    const before = requests.length;
    const refuse = async (run: () => Promise<unknown>) => ((await run().catch((e: unknown) => e)) as ManyForgeClientError).code;
    const many = Array.from({ length: 51 }, (_, i) => `p${i}`);
    expect(await refuse(() => admin.batchPreviews(project.id, "delete", []))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchPreviews(project.id, "delete", many))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchPreviews(project.id, "delete", ["a", "a"]))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchPreviews(project.id, "explode" as never, ["a"]))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchPreviews(project.id, "delete", [1 as never]))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchDomains(project.id, "verify", ["A.example.com", "a.EXAMPLE.com"]))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchDomains(project.id, "add" as never, ["a.example.com"]))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchSetGroup([], "g"))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchSetGroup([ID], "Bad Group"))).toBe("invalid_argument");
    expect(await refuse(() => admin.batchRemoveAuthProviders(project.id, []))).toBe("invalid_argument");
    expect(requests.length).toBe(before);
    // 50 is the most
    const fifty = Array.from({ length: 50 }, (_, i) => `p${i}`);
    expect((await admin.batchRemoveAuthProviders(project.id, fifty)).results).toHaveLength(50);
  });

  test("an answer that is not the batch shape is invalid_response", async () => {
    const odd = createClient({ baseUrl: BASE_URL, token: "mfk_x", fetch: async () => json({ results: [{ id: "x", ok: false }] }) });
    const error = (await odd.batchSetGroup([ID], "g").catch((e: unknown) => e)) as ManyForgeClientError;
    expect(error.code).toBe("invalid_response");
  });
});
