/**
 * Site hosts end to end through `server.fetch`: the optional site slug (validation, reserved names, uniqueness, reuse), the generated
 * short id, the three hosts (slug, short id, legacy `prj-<uuid>`) serving the same release in both layouts, the answers' contract
 * (`siteUrl`, `siteSlug`, `siteShortId`, `siteUrls`), the certificate decision and the Auth origin that follows the canonical host.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { projectSiteLabel } from "@manyforge/gateway";
import { call, canonicalSiteHost, fakeAuthAdmin, FLAT_BASE, FLAT_MGMT, MGMT, SITE_BASE, setup, siteHost, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

type Layout = { readonly name: "nested" | "flat"; readonly mgmt: string; readonly base: string };
const NESTED: Layout = { name: "nested", mgmt: MGMT, base: SITE_BASE };
const FLAT: Layout = { name: "flat", mgmt: FLAT_MGMT, base: FLAT_BASE };

async function start(layout: Layout, tuning: Parameters<typeof setup>[0] = {}): Promise<Env> {
  env = await setup({ ...(layout.name === "flat" ? { layout: "flat" as const } : {}), ...tuning });
  return env;
}

const api = (e: Env, layout: Layout, path: string, token: string | undefined, method = "GET", body?: unknown) =>
  call(e.server, layout.mgmt, path, {
    method,
    ...(token !== undefined ? { token } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });

type Project = { id: string; token: string; siteUrl: string; siteSlug: string | null; siteShortId: string; siteUrls: string[] };
async function create(e: Env, layout: Layout, body?: unknown): Promise<Project> {
  const reply = await api(e, layout, "/v1/projects", e.adminToken, "POST", body);
  expect([reply.status, reply.text]).toEqual([201, expect.any(String)]);
  return reply.json as Project;
}

async function publish(e: Env, layout: Layout, project: Project, marker: string): Promise<void> {
  const encoded = encodeArtifactUpload({ "index.html": `<h1>${marker}</h1>` });
  expect((await call(e.server, layout.mgmt, `/v1/projects/${project.id}/artifacts`, uploadInit(encoded, project.token))).status).toBe(201);
  const preview = await api(e, layout, `/v1/projects/${project.id}/previews`, project.token, "POST", { digest: encoded.digest, ttlSeconds: 600 });
  expect(preview.status).toBe(201);
  const published = await api(e, layout, `/v1/projects/${project.id}/publish`, project.token, "POST", { digest: encoded.digest, expectedCurrentDigest: null });
  expect(published.status).toBe(200);
}

const code = (reply: { json: any }) => reply.json?.error?.code;

for (const layout of [NESTED, FLAT]) {
  describe(`${layout.name} layout`, () => {
    test("a project without a slug gets a short id: siteUrl is its short host, siteUrls adds the legacy one", async () => {
      const e = await start(layout);
      const project = await create(e, layout);
      expect(project.siteShortId).toMatch(/^s-[a-z0-9]{12}$/);
      expect(project.siteSlug).toBeNull();
      expect(project.siteUrl).toBe(`https://${project.siteShortId}.${layout.base}/`);
      expect(project.siteUrls).toEqual([`https://${project.siteShortId}.${layout.base}/`, `https://prj-${project.id.slice(4)}.${layout.base}/`]);
      const other = await create(e, layout);
      expect(other.siteShortId).not.toBe(project.siteShortId);
    });

    test("a slug at creation: siteUrl is the slug's, the short id and the legacy host stay in siteUrls", async () => {
      const e = await start(layout);
      const project = await create(e, layout, { slug: "Meu-Judoca" });
      expect(project.siteSlug).toBe("meu-judoca");
      expect(project.siteUrl).toBe(`https://meu-judoca.${layout.base}/`);
      expect(project.siteUrls).toEqual([
        `https://meu-judoca.${layout.base}/`,
        `https://${project.siteShortId}.${layout.base}/`,
        `https://prj-${project.id.slice(4)}.${layout.base}/`,
      ]);
    });

    test("the slug, the short id and the legacy host serve the same published release", async () => {
      const e = await start(layout);
      const project = await create(e, layout, { slug: "meu-judoca" });
      const hosts = [`meu-judoca.${layout.base}`, `${project.siteShortId}.${layout.base}`, `prj-${project.id.slice(4)}.${layout.base}`];
      for (const host of hosts) expect((await call(e.server, host, "/")).status).toBe(404); // nothing published yet
      await publish(e, layout, project, "one");
      for (const host of hosts) expect([host, (await call(e.server, host, "/")).text]).toEqual([host, "<h1>one</h1>"]);
      // the releases and publish answers carry the canonical URL
      const releases = await api(e, layout, `/v1/projects/${project.id}/releases`, project.token);
      expect(releases.json.siteUrl).toBe(`https://meu-judoca.${layout.base}/`);
    });

    test("PATCH sets, changes and clears the slug; the hosts follow at once and the legacy and short hosts never stop", async () => {
      const e = await start(layout);
      const project = await create(e, layout);
      await publish(e, layout, project, "live");
      const short = `${project.siteShortId}.${layout.base}`;
      const legacy = `prj-${project.id.slice(4)}.${layout.base}`;

      const set = await api(e, layout, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: "loja" });
      expect(set.status).toBe(200);
      expect(set.json).toMatchObject({ id: project.id, group: null, name: null, siteSlug: "loja", siteShortId: project.siteShortId, siteUrl: `https://loja.${layout.base}/` });
      expect((await call(e.server, `loja.${layout.base}`, "/")).text).toBe("<h1>live</h1>");

      const changed = await api(e, layout, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: "Loja-Nova" });
      expect(changed.json.siteSlug).toBe("loja-nova");
      expect((await call(e.server, `loja.${layout.base}`, "/")).status).toBe(404); // the old slug stops at once
      expect((await call(e.server, `loja-nova.${layout.base}`, "/")).text).toBe("<h1>live</h1>");

      const same = await api(e, layout, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: "loja-nova" }); // idempotent
      expect([same.status, same.json.siteSlug]).toEqual([200, "loja-nova"]);

      const cleared = await api(e, layout, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: null });
      expect(cleared.json).toMatchObject({ siteSlug: null, siteUrl: `https://${project.siteShortId}.${layout.base}/` });
      expect((await call(e.server, `loja-nova.${layout.base}`, "/")).status).toBe(404);
      for (const host of [short, legacy]) expect((await call(e.server, host, "/")).text).toBe("<h1>live</h1>");
    });

    test("GET /v1/projects lists the slug, the short id and every URL", async () => {
      const e = await start(layout);
      const a = await create(e, layout, { slug: "loja", name: "Loja" });
      const b = await create(e, layout);
      const listed = await api(e, layout, "/v1/projects", e.adminToken);
      const byId = Object.fromEntries((listed.json.projects as any[]).map((p) => [p.id, p]));
      expect(byId[a.id]).toMatchObject({ siteSlug: "loja", siteShortId: a.siteShortId, siteUrl: `https://loja.${layout.base}/`, siteUrls: a.siteUrls });
      expect(byId[b.id]).toMatchObject({ siteSlug: null, siteShortId: b.siteShortId, siteUrl: b.siteUrl, siteUrls: b.siteUrls });
      // a project token lists exactly its own, with the same fields
      const own = await api(e, layout, "/v1/projects", a.token);
      expect(own.json.projects).toHaveLength(1);
      expect(own.json.projects[0]).toMatchObject({ id: a.id, siteSlug: "loja" });
    });

    test("validation: 422 site_slug_invalid for a bad shape, 400 for a wrong type; nothing is created or changed", async () => {
      const e = await start(layout);
      const keep = await create(e, layout, { slug: "keep", group: "g1", name: "Keep" });
      for (const slug of ["", "-a", "a-", "a--b", "a_b", "a b", "a.b", "a/b", "x".repeat(41), "é", "a\n"]) {
        const reply = await api(e, layout, "/v1/projects", e.adminToken, "POST", { slug });
        expect([JSON.stringify(slug), reply.status, code(reply)]).toEqual([JSON.stringify(slug), 422, "site_slug_invalid"]);
        const patch = await api(e, layout, `/v1/projects/${keep.id}`, e.adminToken, "PATCH", { slug });
        expect([JSON.stringify(slug), patch.status, code(patch)]).toEqual([JSON.stringify(slug), 422, "site_slug_invalid"]);
        expect(reply.text).not.toContain("é"); // nothing of the request is echoed
      }
      for (const slug of [5, true, [], {}]) {
        expect((await api(e, layout, "/v1/projects", e.adminToken, "POST", { slug })).status).toBe(400);
        expect((await api(e, layout, `/v1/projects/${keep.id}`, e.adminToken, "PATCH", { slug })).status).toBe(400);
      }
      expect(e.storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM projects").get()?.n).toBe(1);
      expect((await api(e, layout, "/v1/projects", e.adminToken)).json.projects[0]).toMatchObject({ siteSlug: "keep", group: "g1", name: "Keep" });
    });

    test("reserved: platform names, the management host's label, s-/prj-/pv- prefixes and generated id shapes are 422 site_slug_reserved", async () => {
      const e = await start(layout);
      const keep = await create(e, layout);
      const mgmtLabel = layout.mgmt.split(".")[0] as string;
      const reserved = [
        "www", "api", "admin", "mail", "forge", "dashboard", "docs", "mcp", "auth", "data", "preview", "status",
        mgmtLabel, mgmtLabel.toUpperCase(),
        "pv-loja", "pv-0123456789abcdef0123456789abcdef", "prj-x", "prj-11111111-2222-4333-8444-555555555555", "s-loja", `s-abcdefghijkl`, keep.siteShortId,
        "abcdefghijkl", "k3m9x2q7ht5w", "0123456789abcdef0123456789abcdef",
      ];
      for (const slug of reserved) {
        const reply = await api(e, layout, "/v1/projects", e.adminToken, "POST", { slug });
        expect([slug, reply.status, code(reply)]).toEqual([slug, 422, "site_slug_reserved"]);
        const patch = await api(e, layout, `/v1/projects/${keep.id}`, e.adminToken, "PATCH", { slug });
        expect([slug, patch.status, code(patch)]).toEqual([slug, 422, "site_slug_reserved"]);
      }
      expect((await api(e, layout, "/v1/projects", e.adminToken)).json.projects).toHaveLength(1);
      // names that merely resemble them are fine
      for (const slug of ["pv", "s", "prj", "previews", "apis", "forge2", "abcdefghijk"]) {
        expect([slug, (await api(e, layout, `/v1/projects/${keep.id}`, e.adminToken, "PATCH", { slug })).status]).toEqual([slug, 200]);
      }
    });

    test("MANYFORGE_SITE_RESERVED_LABELS names are reserved too, in any case", async () => {
      const e = await start(layout, { siteReservedLabels: ["memory", "Ops"] });
      for (const slug of ["memory", "Memory", "ops", "OPS"]) {
        const reply = await api(e, layout, "/v1/projects", e.adminToken, "POST", { slug });
        expect([slug, reply.status, code(reply)]).toEqual([slug, 422, "site_slug_reserved"]);
      }
      expect((await api(e, layout, "/v1/projects", e.adminToken, "POST", { slug: "memory2" })).status).toBe(201);
    });

    test("unique across live projects, case-insensitively: 409 site_slug_taken, and a refused slug leaves the group and name untouched", async () => {
      const e = await start(layout);
      const a = await create(e, layout, { slug: "loja" });
      const b = await create(e, layout, { name: "B", group: "g" });
      for (const slug of ["loja", "LOJA", "Loja"]) {
        const patch = await api(e, layout, `/v1/projects/${b.id}`, e.adminToken, "PATCH", { slug, name: "Changed", group: "other" });
        expect([slug, patch.status, code(patch)]).toEqual([slug, 409, "site_slug_taken"]);
        const create2 = await api(e, layout, "/v1/projects", e.adminToken, "POST", { slug });
        expect([slug, create2.status, code(create2)]).toEqual([slug, 409, "site_slug_taken"]);
      }
      const listed = (await api(e, layout, "/v1/projects", e.adminToken)).json.projects as any[];
      expect(listed.find((p) => p.id === b.id)).toMatchObject({ name: "B", group: "g", siteSlug: null }); // all or nothing
      expect(listed).toHaveLength(2); // no project was created by the refused POSTs
      expect(listed.find((p) => p.id === a.id)).toMatchObject({ siteSlug: "loja" });
    });

    test("concurrent claims of one slug: exactly one project gets it", async () => {
      const e = await start(layout);
      const projects = await Promise.all([create(e, layout), create(e, layout), create(e, layout), create(e, layout)]);
      const replies = await Promise.all(projects.map((p) => api(e, layout, `/v1/projects/${p.id}`, e.adminToken, "PATCH", { slug: "corrida" })));
      expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
      expect(replies.filter((r) => r.status === 409).map(code)).toEqual(["site_slug_taken", "site_slug_taken", "site_slug_taken"]);
      const creates = await Promise.all([1, 2, 3].map(() => api(e, layout, "/v1/projects", e.adminToken, "POST", { slug: "outra" })));
      expect(creates.filter((r) => r.status === 201)).toHaveLength(1);
      expect(creates.filter((r) => r.status === 409)).toHaveLength(2);
    });

    test("a slug is free to reuse after its holder clears or changes it, and after its project is deleted", async () => {
      const e = await start(layout);
      const a = await create(e, layout, { slug: "loja" });
      await publish(e, layout, a, "A");
      const b = await create(e, layout);
      expect((await api(e, layout, `/v1/projects/${b.id}`, e.adminToken, "PATCH", { slug: "loja" })).status).toBe(409);

      // cleared
      await api(e, layout, `/v1/projects/${a.id}`, e.adminToken, "PATCH", { slug: null });
      expect((await api(e, layout, `/v1/projects/${b.id}`, e.adminToken, "PATCH", { slug: "loja" })).status).toBe(200);
      await publish(e, layout, b, "B");
      expect((await call(e.server, `loja.${layout.base}`, "/")).text).toBe("<h1>B</h1>"); // the old address now shows the new holder's site

      // deleted: the tombstone releases it
      const gone = await api(e, layout, `/v1/projects/${b.id}`, e.adminToken, "DELETE", { confirm: b.id });
      expect(gone.status).toBe(204);
      expect((await call(e.server, `loja.${layout.base}`, "/")).status).toBe(404);
      expect((await call(e.server, `${b.siteShortId}.${layout.base}`, "/")).status).toBe(404);
      const c = await create(e, layout, { slug: "loja" });
      expect(c.siteSlug).toBe("loja");
      await publish(e, layout, c, "C");
      expect((await call(e.server, `loja.${layout.base}`, "/")).text).toBe("<h1>C</h1>");
      // the deleted project's short id is never reused and never serves the new site
      expect((await call(e.server, `${b.siteShortId}.${layout.base}`, "/")).status).toBe(404);
      expect(e.storage.sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM projects WHERE site_short_id = ?").get(b.siteShortId)?.n).toBe(1);
    });

    test("only an admin may set a slug; a project token is 403 and an unknown or deleted project is 404", async () => {
      const e = await start(layout);
      const a = await create(e, layout);
      const other = await create(e, layout);
      for (const token of [a.token, other.token]) {
        const reply = await api(e, layout, `/v1/projects/${a.id}`, token, "PATCH", { slug: "loja" });
        expect([reply.status, code(reply)]).toEqual([403, "forbidden"]);
        expect((await api(e, layout, "/v1/projects", token, "POST", { slug: "loja" })).status).toBe(403);
      }
      expect((await api(e, layout, `/v1/projects/${a.id}`, undefined, "PATCH", { slug: "loja" })).status).toBe(401);
      expect((await api(e, layout, "/v1/projects/prj_unknown", e.adminToken, "PATCH", { slug: "loja" })).status).toBe(404);
      expect((await api(e, layout, `/v1/projects/${a.id}`, e.adminToken, "PATCH", {})).status).toBe(400);
      expect((await api(e, layout, `/v1/projects/${a.id}`, e.adminToken, "PATCH", { slugg: "x" })).status).toBe(400);
      await api(e, layout, `/v1/projects/${other.id}`, e.adminToken, "DELETE", { confirm: other.id });
      expect((await api(e, layout, `/v1/projects/${other.id}`, e.adminToken, "PATCH", { slug: "loja" })).status).toBe(404);
      expect((await api(e, layout, `/v1/projects/${a.id}`, e.adminToken)).status).toBe(404); // GET on the project is not a route; PATCH only
      expect(e.storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM projects WHERE site_slug IS NOT NULL").get()?.n).toBe(0);
    });

    test("an unknown label is the same empty 404 as an unknown legacy host: no existence oracle", async () => {
      const e = await start(layout);
      const project = await create(e, layout, { slug: "loja" });
      await publish(e, layout, project, "x");
      const unknownLegacy = await call(e.server, `prj-00000000-0000-4000-8000-000000000000.${layout.base}`, "/");
      for (const host of [`nobody.${layout.base}`, `s-aaaaaaaaaaaa.${layout.base}`, `loja.other.test`, `x.loja.${layout.base}`, `LOJA2.${layout.base}`]) {
        const reply = await call(e.server, host, "/");
        expect([host, reply.status, reply.text, reply.headers.get("cache-control")]).toEqual([host, 404, "", unknownLegacy.headers.get("cache-control")]);
      }
      expect([unknownLegacy.status, unknownLegacy.text]).toEqual([404, ""]);
    });

    test("a slug host is public artifact serving only: it never serves the management API", async () => {
      const e = await start(layout);
      const project = await create(e, layout, { slug: "loja" });
      await publish(e, layout, project, "x");
      for (const host of [`loja.${layout.base}`, `${project.siteShortId}.${layout.base}`]) {
        expect((await call(e.server, host, "/v1/projects", { token: e.adminToken })).status).toBe(404);
        expect((await call(e.server, host, "/", { method: "POST" })).status).toBe(405);
      }
    });

    test("TLS ask: a slug or short id host is approved only for a live project that holds it", async () => {
      const e = await start(layout);
      const project = await create(e, layout, { slug: "loja" });
      const approved = { allow: true, kind: "site" } as const;
      const decide = e.server.decideCertificate;
      expect(decide(`loja.${layout.base}`)).toEqual(approved);
      expect(decide(`LOJA.${layout.base}`)).toEqual(approved);
      expect(decide(`${project.siteShortId}.${layout.base}`)).toEqual(approved);
      expect(decide(`prj-${project.id.slice(4)}.${layout.base}`)).toEqual(approved);
      for (const name of [`nobody.${layout.base}`, `s-aaaaaaaaaaaa.${layout.base}`, `x.loja.${layout.base}`, `loja.${layout.base}:443`, `*.${layout.base}`, layout.base]) {
        expect(decide(name), name).toEqual({ allow: false });
      }
      await api(e, layout, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: null });
      expect(decide(`loja.${layout.base}`)).toEqual({ allow: false });
      expect(decide(`${project.siteShortId}.${layout.base}`)).toEqual(approved);
      await api(e, layout, `/v1/projects/${project.id}`, e.adminToken, "DELETE", { confirm: project.id });
      expect(decide(`${project.siteShortId}.${layout.base}`)).toEqual({ allow: false });
    });
  });
}

describe("the flat layout shares the base with previews and management", () => {
  test("a slug can never be another surface's host: pv-* is reserved and the management label is refused", async () => {
    const e = await start(FLAT);
    // the management host keeps working and `forge` cannot be taken as a slug
    expect((await api(e, FLAT, "/v1/projects", e.adminToken)).status).toBe(200);
    expect(code(await api(e, FLAT, "/v1/projects", e.adminToken, "POST", { slug: "forge" }))).toBe("site_slug_reserved");
    expect(code(await api(e, FLAT, "/v1/projects", e.adminToken, "POST", { slug: "pv-abc" }))).toBe("site_slug_reserved");
    // a preview host and a site host are told apart by their label alone
    const project = await create(e, FLAT, { slug: "loja" });
    await publish(e, FLAT, project, "site");
    const encoded = encodeArtifactUpload({ "index.html": "<h1>preview</h1>" });
    await call(e.server, FLAT_MGMT, `/v1/projects/${project.id}/artifacts`, uploadInit(encoded, project.token));
    const preview = await api(e, FLAT, `/v1/projects/${project.id}/previews`, project.token, "POST", { digest: encoded.digest, ttlSeconds: 600 });
    expect(preview.json.url).toMatch(new RegExp(`^https://pv-[a-z0-9]+\\.${FLAT_BASE.replaceAll(".", "\\.")}/$`));
    expect((await call(e.server, `loja.${FLAT_BASE}`, "/")).text).toBe("<h1>site</h1>");
  });
});

describe("the nested layout keeps sites and previews on separate bases", () => {
  test("`preview` as a slug is reserved and a slug host on the preview base is not a site", async () => {
    const e = await start(NESTED);
    expect(code(await api(e, NESTED, "/v1/projects", e.adminToken, "POST", { slug: "preview" }))).toBe("site_slug_reserved");
    const project = await create(e, NESTED, { slug: "loja" });
    await publish(e, NESTED, project, "site");
    expect((await call(e.server, "loja.forge-previews.example", "/")).status).toBe(404);
    expect((await call(e.server, `loja.${SITE_BASE}`, "/")).status).toBe(200);
  });
});

describe("ManyForge Auth follows the canonical site host", () => {
  test("authUrl is the short id's, then the slug's; changing the slug retires the running auth instance; clearing it goes back", async () => {
    const e = await start(NESTED, { authAdmin: (storage) => fakeAuthAdmin(storage) });
    const project = await create(e, NESTED);
    await api(e, NESTED, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: true });
    const authUrl = async () => (await api(e, NESTED, `/v1/projects/${project.id}/auth`, project.token)).json.authUrl;
    expect(await authUrl()).toBe(`https://${project.siteShortId}.${SITE_BASE}/api/auth`);
    expect(e.auth!.retired).toEqual([]);

    await api(e, NESTED, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: "loja" });
    expect(await authUrl()).toBe(`https://loja.${SITE_BASE}/api/auth`);
    expect(e.auth!.retired).toEqual([project.id]);
    await api(e, NESTED, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: "loja" }); // no change, no retire
    await api(e, NESTED, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { name: "Name only" }); // not the slug
    expect(e.auth!.retired).toEqual([project.id]);
    await api(e, NESTED, `/v1/projects/${project.id}`, e.adminToken, "PATCH", { slug: null });
    expect(await authUrl()).toBe(`https://${canonicalSiteHost(e, project.id)}/api/auth`);
    expect(e.auth!.retired).toEqual([project.id, project.id]);
  });
});

describe("the legacy host keeps working for a project created before short ids", () => {
  test("a row whose short id the migration assigned is served on it, on the slug and on the legacy host", async () => {
    const e = await start(NESTED);
    const project = await create(e, NESTED);
    await publish(e, NESTED, project, "old");
    expect(projectSiteLabel(project.id)).toBe(`prj-${project.id.slice(4)}`);
    expect((await call(e.server, siteHost(project.id), "/")).text).toBe("<h1>old</h1>");
    expect((await call(e.server, `${project.siteShortId}.${SITE_BASE}`, "/")).text).toBe("<h1>old</h1>");
  });
});
