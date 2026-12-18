import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { projectSiteLabel } from "@manyforge/gateway";
import { createServer } from "./server";
import { call, FLAT_BASE, FLAT_MGMT, MGMT, NOW, SECRET, setup, uploadInit, type Env } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const V1 = { "index.html": "<h1>flat one</h1>", "_astro/app.aaa111.css": "body{color:red}" };
const V2 = { "index.html": "<h1>flat two</h1>", "_astro/app.bbb222.css": "body{color:blue}" };
const HEX = "0123456789abcdef0123456789abcdef";

let env: Env;
beforeEach(async () => {
  env = await setup({ layout: "flat" });
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

const api = (path: string, token: string | undefined, method = "GET", body?: unknown) =>
  call(env.server, FLAT_MGMT, path, {
    method,
    ...(token !== undefined ? { token } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });

async function upload(projectId: string, token: string, files: Record<string, string>) {
  const encoded = encodeArtifactUpload(files);
  const reply = await call(env.server, FLAT_MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token));
  expect(reply.status).toBe(201);
  return encoded.digest;
}

async function createProject() {
  const created = await api("/v1/projects", env.adminToken, "POST");
  expect(created.status).toBe(201);
  return created.json as { id: string; token: string; siteUrl: string; siteUrls: string[]; siteShortId: string };
}

async function preview(projectId: string, token: string, digest: string) {
  const made = await api(`/v1/projects/${projectId}/previews`, token, "POST", { digest, ttlSeconds: 600 });
  expect(made.status).toBe(201);
  return made.json as { previewId: string; url: string; accessUrl: string };
}

const siteHost = (id: string) => `${projectSiteLabel(id)}.${FLAT_BASE}`;

describe("flat layout: the full static flow", () => {
  test("create -> upload -> preview (token -> cookie -> page) -> publish -> rollback, all on flat hosts", async () => {
    const project = await createProject();
    const { id, token } = project;
    expect(project.siteUrl).toMatch(new RegExp(`^https://s-[a-z0-9]{12}\\.${FLAT_BASE.replaceAll(".", "\\.")}/$`));
    expect(project.siteUrls).toEqual([project.siteUrl, `https://${siteHost(id)}/`]);
    expect(siteHost(id)).toBe(`prj-${id.slice(4)}.${FLAT_BASE}`);

    const digestA = await upload(id, token, V1);
    const p = await preview(id, token, digestA);
    // Previews are a single label under the shared base.
    expect(p.url).toBe(`https://pv-${p.previewId}.${FLAT_BASE}/`);
    const access = new URL(p.accessUrl);
    expect(access.host).toBe(`pv-${p.previewId}.${FLAT_BASE}`);
    expect(access.host.slice(0, access.host.indexOf(FLAT_BASE) - 1).includes(".")).toBe(false);

    const exchange = await call(env.server, access.host, `${access.pathname}${access.search}`);
    expect(exchange.status).toBe(303);
    expect(exchange.headers.get("location")).toBe("/");
    const setCookie = exchange.headers.get("set-cookie") as string;
    expect(setCookie).not.toMatch(/domain=/i); // host-only
    const cookie = setCookie.split(";")[0] as string;
    const page = await call(env.server, access.host, "/", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(page.text).toBe("<h1>flat one</h1>");
    expect((await call(env.server, access.host, "/")).status).toBe(404); // no cookie, no token

    // Nothing is live yet.
    expect((await call(env.server, siteHost(id), "/")).status).toBe(404);
    const published = await api(`/v1/projects/${id}/publish`, token, "POST", {
      digest: digestA,
      expectedCurrentDigest: null,
    });
    expect(published.status).toBe(200);
    expect(published.json.siteUrl).toBe(project.siteUrl);
    const live = await call(env.server, siteHost(id), "/");
    expect(live.status).toBe(200);
    expect(live.text).toBe(page.text);
    expect(live.headers.get("set-cookie")).toBeNull();

    const digestB = await upload(id, token, V2);
    await preview(id, token, digestB);
    expect(
      (await api(`/v1/projects/${id}/publish`, token, "POST", { digest: digestB, expectedCurrentDigest: digestA })).status,
    ).toBe(200);
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>flat two</h1>");

    const rolled = await api(`/v1/projects/${id}/rollback`, token, "POST", {
      toDigest: digestA,
      expectedCurrentDigest: digestB,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.json.siteUrl).toBe(project.siteUrl);
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>flat one</h1>");

    const releases = await api(`/v1/projects/${id}/releases`, token);
    expect(releases.json.siteUrl).toBe(project.siteUrl);
  });
});

describe("flat layout: routing is by exact pattern only", () => {
  test("unknown labels, nested shapes, bad shapes and foreign bases are empty 404s", async () => {
    const { id } = await createProject();
    const site = siteHost(id);
    const hosts = [
      "example.com",
      FLAT_BASE,
      `unknown.${FLAT_BASE}`,
      `www.${FLAT_BASE}`,
      `${HEX}.preview.${FLAT_BASE}`, // nested preview shape
      `${HEX}.${FLAT_BASE}`, // missing pv- prefix
      `pv-a--b.${FLAT_BASE}`, // a double-hyphen slug is not a valid id
      `pv-${"a".repeat(41)}.${FLAT_BASE}`, // longer than a slug
      `pv-${HEX}.x.${FLAT_BASE}`,
      `x.pv-${HEX}.${FLAT_BASE}`,
      `prj-not-a-uuid.${FLAT_BASE}`,
      `x.${site}`,
      `${site}.evil.example`,
      `${site}.`,
      `${FLAT_MGMT}.`,
      `x.${FLAT_MGMT}`,
      `evil.${FLAT_MGMT}`,
      `${FLAT_MGMT}.evil.example`,
      `forge.example.org`,
      MGMT, // the nested-mode management host is nothing here
    ];
    for (const host of hosts) {
      const reply = await call(env.server, host, "/v1/projects", { method: "POST", token: env.adminToken });
      expect(reply.status, host).toBe(404);
      expect(reply.text, host).toBe("");
    }
  });

  test("the management API is reachable only on the management host (case and port aside)", async () => {
    const { id, token } = await createProject();
    expect((await api(`/v1/projects/${id}/releases`, token)).status).toBe(200);
    expect(
      (await call(env.server, `${FLAT_MGMT.toUpperCase()}:8443`, `/v1/projects/${id}/releases`, { token })).status,
    ).toBe(200);
    // /v1/* on site and preview hosts never reaches the API.
    const onSite = await call(env.server, siteHost(id), `/v1/projects/${id}/releases`, { token });
    expect(onSite.status).toBe(404);
    expect(onSite.json).toBeUndefined();
    const onPreview = await call(env.server, `pv-${HEX}.${FLAT_BASE}`, `/v1/projects/${id}/releases`, { token });
    expect(onPreview.status).toBe(404);
    expect(onPreview.text).toBe("");
    const post = await call(env.server, siteHost(id), "/v1/projects", { method: "POST", token: env.adminToken });
    expect(post.status).toBe(405);
  });

  test("a site host is never served as a preview or management, and a preview host never as a site", async () => {
    const { id, token } = await createProject();
    const digest = await upload(id, token, V1);
    const p = await preview(id, token, digest);
    await api(`/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest: null });

    const previewHost = `pv-${p.previewId}.${FLAT_BASE}`;
    const accessCode = new URL(p.accessUrl).searchParams.get("k") as string;
    // The preview code is meaningless on the site host: it is served as production (no cookie set,
    // the query string is not interpreted).
    const codeOnSite = await call(env.server, siteHost(id), `/?k=${accessCode}`);
    expect(codeOnSite.status).toBe(200);
    expect(codeOnSite.headers.get("set-cookie")).toBeNull();
    // The preview host does not serve the published site, and the production pointer is irrelevant to it.
    expect((await call(env.server, previewHost, "/")).status).toBe(404);
    // The preview id as a site label (and a project uuid as a preview label, an unknown slug) answers nothing.
    expect((await call(env.server, `prj-${p.previewId}.${FLAT_BASE}`, "/")).status).toBe(404);
    expect((await call(env.server, `pv-${id.slice(4)}.${FLAT_BASE}`, `/?k=${accessCode}`)).status).toBe(404);
    // Management serves no tenant content.
    expect((await call(env.server, FLAT_MGMT, "/")).json.error.code).toBe("not_found");
  });

  test("a preview access code and cookie stay bound to their own preview host", async () => {
    const { id, token } = await createProject();
    const digest = await upload(id, token, V1);
    const a = await preview(id, token, digest);
    const b = await preview(id, token, digest);
    const hostA = new URL(a.accessUrl).host;
    const hostB = new URL(b.accessUrl).host;
    const codeA = new URL(a.accessUrl).searchParams.get("k") as string;
    expect((await call(env.server, hostB, `/?k=${codeA}`)).status).toBe(404);
    const exchange = await call(env.server, hostA, `/?k=${codeA}`);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    expect((await call(env.server, hostB, "/", { headers: { cookie } })).status).toBe(404);
    expect((await call(env.server, siteHost(id), "/", { headers: { cookie } })).status).toBe(404);
    expect((await call(env.server, hostA, "/", { headers: { cookie } })).status).toBe(200);
  });

  test("/api/auth on site and preview hosts stays the usual empty 404 without auth configured", async () => {
    const { id, token } = await createProject();
    const digest = await upload(id, token, V1);
    const p = await preview(id, token, digest);
    await api(`/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest: null });
    for (const host of [siteHost(id), new URL(p.accessUrl).host]) {
      const reply = await call(env.server, host, "/api/auth/get-session");
      expect(reply.status, host).toBe(404);
      expect(reply.text, host).toBe("");
    }
    // Auth routes are management routes: only on the management host.
    const onMgmt = await api(`/v1/projects/${id}/auth`, token);
    expect(onMgmt.status).toBe(503);
    expect((await call(env.server, siteHost(id), `/v1/projects/${id}/auth`, { token })).status).toBe(404);
  });
});

describe("flat layout: certificate decisions", () => {
  test("approves exactly the flat names ManyForge serves", async () => {
    const { id, token } = await createProject();
    const digest = await upload(id, token, V1);
    const p = await preview(id, token, digest);
    const decide = env.server.decideCertificate;
    const previewHost = `pv-${p.previewId}.${FLAT_BASE}`;
    expect(decide(FLAT_MGMT)).toEqual({ allow: true, kind: "management" });
    expect(decide(siteHost(id))).toEqual({ allow: true, kind: "site" });
    expect(decide(previewHost)).toEqual({ allow: true, kind: "preview" });
    expect(decide(previewHost.toUpperCase()).allow).toBe(true);

    const refused = [
      FLAT_BASE,
      MGMT,
      `unknown.${FLAT_BASE}`,
      `prj-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.${FLAT_BASE}`, // unknown project
      `pv-${"0".repeat(32)}.${FLAT_BASE}`, // unknown preview
      `${p.previewId}.preview.${FLAT_BASE}`, // the nested shape
      `${p.previewId}.${FLAT_BASE}`,
      `pv-${p.previewId.slice(1)}.${FLAT_BASE}`,
      `pv-${"g".repeat(32)}.${FLAT_BASE}`,
      `prj-x.${FLAT_BASE}`,
      `x.${previewHost}`,
      `${previewHost}.evil.example`,
      `${previewHost}:443`,
      `${previewHost}.`,
      `${siteHost(id)}:443`,
      `x.${FLAT_MGMT}`,
      `${FLAT_MGMT}:443`,
      `*.${FLAT_BASE}`,
    ];
    for (const name of refused) expect({ name, allow: decide(name).allow }).toEqual({ name, allow: false });
  });
});

describe("flat layout: construction guards", () => {
  const build = (config: Record<string, unknown>) => () =>
    createServer({
      config: {
        mode: "static-artifact-only",
        hostLayout: "flat",
        managementHost: FLAT_MGMT,
        previewBaseDomain: FLAT_BASE,
        siteBaseDomain: FLAT_BASE,
        previewSecret: SECRET,
        ...config,
      } as never,
      storage: env.storage,
      artifacts: env.artifacts,
      clock: () => NOW,
    });

  test("accept the valid flat layout", () => {
    expect(build({})).not.toThrow();
  });

  test("reject a management host that could collide with a site or preview, or is not one label under the base", () => {
    for (const managementHost of [
      FLAT_BASE,
      `prj-x.${FLAT_BASE}`,
      `pv-x.${FLAT_BASE}`,
      `a.b.${FLAT_BASE}`,
      "forge.example.org",
    ]) {
      expect(build({ managementHost }), managementHost).toThrow(TypeError);
    }
  });

  test("reject different preview and site bases in the flat layout", () => {
    expect(build({ previewBaseDomain: `p.${FLAT_BASE}` })).toThrow(TypeError);
    expect(build({ siteBaseDomain: `s.${FLAT_BASE}` })).toThrow(TypeError);
  });
});
