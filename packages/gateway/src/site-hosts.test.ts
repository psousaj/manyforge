/**
 * Site hosts in the production gateway: the site slug, the site short id and the legacy `prj-<uuid>` label all serve the same live
 * release, in both host layouts; labels of nobody, of a deleted project and malformed ones are the same empty 404.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactStore } from "@manyforge/artifacts";
import { DeploymentStore, openStorage, PreviewStore, ReleaseStore, type Storage } from "@manyforge/storage";
import {
  assertFlatLayout,
  createProductionGateway,
  parseSiteHost,
  projectSiteLabel,
  projectSiteLabels,
  siteHostLabel,
  type HostLayout,
  type ProductionGateway,
} from "./index";

const enc = new TextEncoder();
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const NESTED_BASE = "sites.example.com";
const FLAT_BASE = "example.com.br";
const FLAT_MGMT = `forge.${FLAT_BASE}`;
const SITE: Record<string, string> = { "index.html": "<h1>the site</h1>", "about.html": "<h1>about</h1>" };

let workDir: string;
let artifacts: ArtifactStore;
let storage: Storage;
let store: DeploymentStore;
let releases: ReleaseStore;
let previews: PreviewStore;

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-site-hosts-")));
  const root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  artifacts = await openArtifactStore({ root, limits });
  storage = openStorage(":memory:");
  previews = new PreviewStore(storage.db);
  releases = new ReleaseStore(storage.db);
  store = new DeploymentStore(storage.db);
});
afterEach(async () => {
  storage.close();
  await rm(workDir, { recursive: true, force: true });
});

function gatewayFor(layout: HostLayout, withResolver = true): ProductionGateway {
  return createProductionGateway({
    siteBaseDomain: layout === "flat" ? FLAT_BASE : NESTED_BASE,
    layout,
    releases,
    artifacts,
    ...(layout === "flat" ? { previewBaseDomain: FLAT_BASE, managementHost: FLAT_MGMT } : {}),
    ...(withResolver ? { resolveSiteLabel: (label: string) => store.resolveSiteLabel(label) } : {}),
  });
}

async function publishSite(projectId: string, site: Record<string, string> = SITE): Promise<string> {
  const entries = Object.entries(site).map(([path, body]) => ({ path, size: enc.encode(body).length, sha256: sha(body) }));
  const { artifact } = await artifacts.commit({
    projectId,
    manifest: { version: 1, entries },
    files: Object.entries(site).map(([path, body]) => ({ path, chunks: [enc.encode(body)] })),
  });
  expect(previews.create({ projectId, digest: artifact.digest, ttlMs: 600_000 }).ok).toBe(true);
  const published = releases.publish({ projectId, digest: artifact.digest, expectedCurrentDigest: null });
  expect(published.ok).toBe(true);
  return artifact.digest;
}

const AT = "2026-01-01T00:00:00.000Z";
const get = (gateway: ProductionGateway, host: string, path = "/", init?: RequestInit) => gateway.fetch(new Request(`https://${host}${path}`, init));

for (const layout of ["nested", "flat"] as const) {
  const base = layout === "flat" ? FLAT_BASE : NESTED_BASE;
  describe(`${layout} layout`, () => {
    test("the slug, the short id and the legacy host serve the same live release", async () => {
      const project = store.createProject({ at: AT, slug: "meu-judoca" });
      await publishSite(project.id);
      const gateway = gatewayFor(layout);
      const hosts = [`meu-judoca.${base}`, `${project.siteShortId}.${base}`, `${projectSiteLabel(project.id)}.${base}`];
      for (const host of hosts) {
        const res = await get(gateway, host);
        expect([host, res.status, await res.text()]).toEqual([host, 200, "<h1>the site</h1>"]);
        const about = await get(gateway, host, "/about");
        expect([host, about.status, await about.text()]).toEqual([host, 200, "<h1>about</h1>"]);
      }
    });

    test("a publish is visible on every host at once and case and a port are ignored", async () => {
      const project = store.createProject({ at: AT, slug: "loja" });
      const gateway = gatewayFor(layout);
      const hosts = [`loja.${base}`, `${project.siteShortId}.${base}`, `${projectSiteLabel(project.id)}.${base}`];
      for (const host of hosts) expect((await get(gateway, host)).status).toBe(404); // nothing published yet
      await publishSite(project.id);
      for (const host of hosts) expect((await get(gateway, host)).status).toBe(200);
      expect((await get(gateway, `LOJA.${base.toUpperCase()}`)).status).toBe(200);
      expect((await get(gateway, `${project.siteShortId.toUpperCase()}.${base}:8443`)).status).toBe(200);
      expect((await get(gateway, `${projectSiteLabel(project.id)}.${base}`, "/", { method: "POST" })).status).toBe(405);
    });

    test("a project without a slug is served on its short id and the legacy host; the slug host is nobody's", async () => {
      const project = store.createProject({ at: AT });
      await publishSite(project.id);
      const gateway = gatewayFor(layout);
      expect((await get(gateway, `${project.siteShortId}.${base}`)).status).toBe(200);
      expect((await get(gateway, `${projectSiteLabel(project.id)}.${base}`)).status).toBe(200);
      expect((await get(gateway, `loja.${base}`)).status).toBe(404);
    });

    test("two projects never see each other's site, and a slug handed over follows its new holder", async () => {
      const a = store.createProject({ at: AT, slug: "loja" });
      const b = store.createProject({ at: AT });
      await publishSite(a.id, { "index.html": "<h1>A</h1>" });
      await publishSite(b.id, { "index.html": "<h1>B</h1>" });
      const gateway = gatewayFor(layout);
      expect(await (await get(gateway, `loja.${base}`)).text()).toBe("<h1>A</h1>");
      expect(await (await get(gateway, `${b.siteShortId}.${base}`)).text()).toBe("<h1>B</h1>");

      store.setSiteSlug(a.id, null);
      expect((await get(gateway, `loja.${base}`)).status).toBe(404); // released
      store.setSiteSlug(b.id, "loja");
      expect(await (await get(gateway, `loja.${base}`)).text()).toBe("<h1>B</h1>");
      // the old short id and legacy host of A still serve A
      expect(await (await get(gateway, `${a.siteShortId}.${base}`)).text()).toBe("<h1>A</h1>");
      expect(await (await get(gateway, `${projectSiteLabel(a.id)}.${base}`)).text()).toBe("<h1>A</h1>");
    });

    test("labels of nobody, a project being deleted and malformed hosts are all the same empty 404", async () => {
      const live = store.createProject({ at: AT, slug: "loja" });
      const gone = store.createProject({ at: AT, slug: "gone" });
      await publishSite(live.id);
      await publishSite(gone.id);
      store.beginProjectDeletion(gone.id);
      const gateway = gatewayFor(layout);
      const unknownUuid = "prj-00000000-0000-4000-8000-000000000000";
      const hosts = [
        `unknown.${base}`,
        `s-aaaaaaaaaaaa.${base}`,
        `gone.${base}`, // slug of a project being deleted
        `${gone.siteShortId}.${base}`, // short id of a project being deleted
        `${unknownUuid}.${base}`,
        `loja.other.test`,
        `x.loja.${base}`,
        `loja.${base}.`,
        base,
        `loja_.${base}`,
        `${"a".repeat(64)}.${base}`,
      ];
      const replies = await Promise.all(hosts.map(async (host) => get(gateway, host).then(async (r) => [host, r.status, await r.text(), r.headers.get("cache-control")] as const)));
      for (const [host, status, text, cache] of replies) expect([host, status, text, cache]).toEqual([host, 404, "", "no-store"]);
      // and the legacy host of the project being deleted keeps today's behaviour (it names its project by its id): it is not resolved by label
      expect((await get(gateway, `loja.${base}`)).status).toBe(200);
    });

    test("the legacy host works without a resolver, and a slug or short id host then is an empty 404", async () => {
      const project = store.createProject({ at: AT, slug: "loja" });
      await publishSite(project.id);
      const gateway = gatewayFor(layout, false);
      expect((await get(gateway, `${projectSiteLabel(project.id)}.${base}`)).status).toBe(200);
      expect((await get(gateway, `loja.${base}`)).status).toBe(404);
      expect((await get(gateway, `${project.siteShortId}.${base}`)).status).toBe(404);
    });
  });
}

describe("host helpers", () => {
  test("siteHostLabel returns exactly one DNS label under the base, case-insensitively, port stripped", () => {
    expect(siteHostLabel(`loja.${FLAT_BASE}`, FLAT_BASE)).toBe("loja");
    expect(siteHostLabel(`S-AbCdEfGhIjKl.${FLAT_BASE.toUpperCase()}:8443`, FLAT_BASE)).toBe("s-abcdefghijkl");
    for (const host of [FLAT_BASE, `.${FLAT_BASE}`, `a.b.${FLAT_BASE}`, `loja.other.test`, `loja.${FLAT_BASE}.`, `-a.${FLAT_BASE}`, `a-.${FLAT_BASE}`, `a_b.${FLAT_BASE}`, `loja.${FLAT_BASE}:99999`, `user@loja.${FLAT_BASE}`, "", `${"a".repeat(64)}.${FLAT_BASE}`]) {
      expect(siteHostLabel(host, FLAT_BASE), host).toBeUndefined();
    }
  });

  test("projectSiteLabels lists the slug, the short id and the legacy label, canonical first", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    expect(projectSiteLabels(`prj_${uuid}`, { slug: "loja", shortId: "s-abcdefghijkl" })).toEqual(["loja", "s-abcdefghijkl", `prj-${uuid}`]);
    expect(projectSiteLabels(`prj_${uuid}`, { slug: null, shortId: "s-abcdefghijkl" })).toEqual(["s-abcdefghijkl", `prj-${uuid}`]);
    // a project id that is not canonical has no legacy label
    expect(projectSiteLabels("prj_1", { slug: null, shortId: "s-abcdefghijkl" })).toEqual(["s-abcdefghijkl"]);
    expect(projectSiteLabels("prj_1", { slug: null, shortId: null })).toEqual([]);
  });

  test("parseSiteHost still names only the legacy label (a slug or short id needs a lookup)", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    expect(parseSiteHost(`prj-${uuid}.${FLAT_BASE}`, FLAT_BASE)).toBe(`prj_${uuid}`);
    expect(parseSiteHost(`loja.${FLAT_BASE}`, FLAT_BASE)).toBeUndefined();
    expect(parseSiteHost(`s-abcdefghijkl.${FLAT_BASE}`, FLAT_BASE)).toBeUndefined();
  });

  test("the flat management host may not have the shape of a site short id", () => {
    expect(assertFlatLayout(`forge.${FLAT_BASE}`, FLAT_BASE)).toBe(`forge.${FLAT_BASE}`);
    expect(() => assertFlatLayout(`s-abcdefghijkl.${FLAT_BASE}`, FLAT_BASE)).toThrow(/site short id/);
    // an ordinary label that merely starts with `s-` is allowed (slugs, not hosts, are what `s-*` is reserved from)
    expect(assertFlatLayout(`s-forge.${FLAT_BASE}`, FLAT_BASE)).toBe(`s-forge.${FLAT_BASE}`);
  });
});
