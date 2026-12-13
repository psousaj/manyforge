import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactStore } from "@manyforge/artifacts";
import { DeploymentStore, openStorage, PreviewStore, ReleaseStore, type Storage } from "@manyforge/storage";
import { createProductionGateway, parseSiteHost, projectSiteLabel, type ProductionGateway } from "./index";

const enc = new TextEncoder();
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const SITE_BASE = "sites.example.com";
const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };

const V1: Record<string, string> = {
  "index.html": "<h1>v1</h1>",
  "docs.html": "<h1>docs v1</h1>",
  "404.html": "<h1>404 v1</h1>",
  "_astro/app.aaa111.css": "body{color:red}",
};
const V2: Record<string, string> = {
  "index.html": "<h1>v2</h1>",
  "_astro/app.bbb222.css": "body{color:blue}",
};

let workDir: string;
let artifacts: ArtifactStore;
let storage: Storage;
let previews: PreviewStore;
let releases: ReleaseStore;
let projectId: string;
let gateway: ProductionGateway;

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-production-")));
  const root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  artifacts = await openArtifactStore({ root, limits });
  storage = openStorage(":memory:");
  previews = new PreviewStore(storage.db);
  releases = new ReleaseStore(storage.db);
  projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  gateway = createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts });
});
afterEach(async () => {
  storage.close();
  await rm(workDir, { recursive: true, force: true });
});

const hostOf = (id: string = projectId) => `${projectSiteLabel(id)}.${SITE_BASE}`;
const get = (path = "/", init?: RequestInit, id?: string) =>
  gateway.fetch(new Request(`https://${hostOf(id)}${path}`, init));

/** Commits an artifact and previews it, as the approval flow will. */
async function preview(site: Record<string, string>, forProject = projectId): Promise<string> {
  const entries = Object.entries(site).map(([path, body]) => ({
    path,
    size: enc.encode(body).length,
    sha256: sha(body),
  }));
  const { artifact } = await artifacts.commit({
    projectId: forProject,
    manifest: { version: 1, entries },
    files: Object.entries(site).map(([path, body]) => ({ path, chunks: [enc.encode(body)] })),
  });
  const created = previews.create({ projectId: forProject, digest: artifact.digest, ttlMs: 600_000 });
  if (!created.ok) throw new Error("preview failed");
  return artifact.digest;
}

function publish(digest: string, expected: string | null, forProject = projectId) {
  const r = releases.publish({ projectId: forProject, digest, expectedCurrentDigest: expected });
  if (!r.ok) throw new Error(`publish failed: ${JSON.stringify(r.error)}`);
}

describe("project site host mapping", () => {
  const uuid = "123e4567-e89b-42d3-a456-426614174000";
  test("maps the canonical project id one-to-one and nothing else", () => {
    expect(projectSiteLabel(`prj_${uuid}`)).toBe(`prj-${uuid}`);
    expect(parseSiteHost(`prj-${uuid}.${SITE_BASE}`, SITE_BASE)).toBe(`prj_${uuid}`);
    expect(parseSiteHost(`PRJ-${uuid.toUpperCase()}.Sites.Example.COM:8443`, SITE_BASE)).toBe(`prj_${uuid}`);
    for (const id of ["", "prj-1", `prj_${uuid.toUpperCase()}`, `PRJ_${uuid}`, `dep_${uuid}`, `prj_${uuid}x`, "prj_abc"]) {
      expect(projectSiteLabel(id)).toBeUndefined();
    }
    for (const host of [
      `prj_${uuid}.${SITE_BASE}`, // underscore is not a label
      `a.prj-${uuid}.${SITE_BASE}`,
      `prj-${uuid}.${SITE_BASE}.`,
      `prj-${uuid}.${SITE_BASE}:99999`,
      `prj-${uuid}.preview.${SITE_BASE}`,
      `prj-${uuid}.example.com`,
      `prj-${uuid}`,
      `user@prj-${uuid}.${SITE_BASE}`,
      SITE_BASE,
      "",
    ]) {
      expect(parseSiteHost(host, SITE_BASE)).toBeUndefined();
    }
  });
});

describe("serving production releases", () => {
  test("serves the published preview digest publicly, with no cookie or auth", async () => {
    const digest = await preview(V1);
    publish(digest, null);
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>v1</h1>");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-robots-tag")).toBeNull();
    // Cookies and credentials sent by the client are ignored.
    const withCreds = await get("/", { headers: { cookie: "a=b", authorization: "Bearer x" } });
    expect(withCreds.status).toBe(200);
    expect(withCreds.headers.get("set-cookie")).toBeNull();
  });

  test("a publish takes effect on the next request, and a rollback restores the earlier bytes", async () => {
    const d1 = await preview(V1);
    publish(d1, null);
    expect(await (await get("/")).text()).toBe("<h1>v1</h1>");
    expect(await (await get("/docs")).text()).toBe("<h1>docs v1</h1>");

    const d2 = await preview(V2);
    publish(d2, d1);
    expect(await (await get("/")).text()).toBe("<h1>v2</h1>");
    expect((await get("/docs")).status).toBe(404); // not in v2, no 404.html there
    expect(await (await get("/_astro/app.bbb222.css")).text()).toBe("body{color:blue}");
    expect((await get("/_astro/app.aaa111.css")).status).toBe(404);

    const back = releases.rollback({ projectId, toDigest: d1, expectedCurrentDigest: d2 });
    expect(back.ok).toBe(true);
    expect(await (await get("/")).text()).toBe("<h1>v1</h1>");
    expect(await (await get("/docs")).text()).toBe("<h1>docs v1</h1>");
    expect(await (await get("/_astro/app.aaa111.css")).text()).toBe("body{color:red}");

    // Roll forward again: still the exact same stored bytes, no rebuild involved.
    publish(d2, d1);
    expect(await (await get("/")).text()).toBe("<h1>v2</h1>");
  });

  test("a failed (stale or unpreviewed) publish leaves the live site untouched", async () => {
    const d1 = await preview(V1);
    publish(d1, null);
    expect(releases.publish({ projectId, digest: sha("never previewed"), expectedCurrentDigest: d1 }).ok).toBe(false);
    expect(releases.publish({ projectId, digest: d1, expectedCurrentDigest: null }).ok).toBe(true); // idempotent
    expect(await (await get("/")).text()).toBe("<h1>v1</h1>");
  });

  test("sends public cache headers, ETag and nosniff", async () => {
    publish(await preview(V1), null);
    const html = await get("/");
    expect(html.headers.get("cache-control")).toBe("public, no-cache");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("etag")).toBe(`"${sha(V1["index.html"] as string)}"`);

    const asset = await get("/_astro/app.aaa111.css");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(asset.headers.get("etag")).toBe(`"${sha(V1["_astro/app.aaa111.css"] as string)}"`);
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("conditional requests, HEAD and custom 404 reuse the shared serving behavior", async () => {
    publish(await preview(V1), null);
    const etag = `"${sha(V1["index.html"] as string)}"`;
    const notModified = await get("/", { headers: { "if-none-match": etag } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(notModified.headers.get("cache-control")).toBe("public, no-cache");

    const head = await get("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(enc.encode(V1["index.html"] as string).length));
    expect(await head.text()).toBe("");

    const missing = await get("/nope");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("<h1>404 v1</h1>");
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("etag")).toBeNull();
  });

  test("rejects other methods and bad paths", async () => {
    publish(await preview(V1), null);
    const post = await get("/", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    // Hand over the request target exactly as sent; `new Request` would collapse dot segments.
    const rawGet = (path: string) => {
      const request = new Request("https://placeholder.invalid/");
      Object.defineProperty(request, "url", { value: `https://${hostOf()}${path}` });
      return gateway.fetch(request);
    };
    expect((await rawGet("/a/../x")).status).toBe(400);
    expect((await rawGet("/a%2Fb")).status).toBe(400);
    expect((await rawGet("/a//b")).status).toBe(400);
    expect((await rawGet("/a%00b")).status).toBe(400);
  });

  test("does not serve files that are not in the manifest", async () => {
    const digest = await preview(V1);
    publish(digest, null);
    const descriptor = await artifacts.lookup(projectId, digest);
    await Bun.write(`${descriptor?.serveDirectory}/secret.txt`, "unlisted");
    expect((await get("/secret.txt")).status).toBe(404);
  });
});

describe("unknown hosts, projects and releases", () => {
  const empty = async (res: Response, status = 404) => {
    expect(res.status).toBe(status);
    expect(await res.text()).toBe("");
  };

  test("a project with no release is an empty 404", async () => {
    await preview(V1); // previewed but never published
    await empty(await get("/"));
  });

  test("an unknown project and unknown or foreign hosts are an empty 404", async () => {
    publish(await preview(V1), null);
    await empty(await get("/", undefined, `prj_${crypto.randomUUID()}`));
    for (const host of [
      "example.com",
      SITE_BASE,
      `${projectSiteLabel(projectId)}.other.test`,
      `x.${projectSiteLabel(projectId)}.${SITE_BASE}`,
      `${projectId}.${SITE_BASE}`,
      `${"0".repeat(32)}.preview.example.com`,
    ]) {
      await empty(await gateway.fetch(new Request(`https://${host}/`)));
    }
  });

  test("a project does not serve another project's release", async () => {
    const other = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    publish(await preview(V1), null);
    await empty(await get("/", undefined, other));
    publish(await preview(V2, other), null, other);
    expect(await (await get("/", undefined, other)).text()).toBe("<h1>v2</h1>");
    expect(await (await get("/")).text()).toBe("<h1>v1</h1>");
  });

  test("a release whose artifact is missing from the store is an empty 404, not an error", async () => {
    const digest = await preview(V1);
    publish(digest, null);
    const missing = createProductionGateway({
      siteBaseDomain: SITE_BASE,
      releases,
      artifacts: { lookup: async () => undefined, open: artifacts.open },
    });
    await empty(await missing.fetch(new Request(`https://${hostOf()}/`)));
  });

  test("internal failures return an empty 500", async () => {
    publish(await preview(V1), null);
    const broken = createProductionGateway({
      siteBaseDomain: SITE_BASE,
      releases: {
        current: () => {
          throw new Error("db down at /secret/path");
        },
      },
      artifacts,
    });
    const res = await broken.fetch(new Request(`https://${hostOf()}/`));
    await empty(res, 500);
  });
});

describe("domain separation", () => {
  const make = (extra: { previewBaseDomain?: string; managementHost?: string }) => () =>
    createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts, ...extra });

  const withPreview = (siteBaseDomain: string, previewBaseDomain: string) => () =>
    createProductionGateway({ siteBaseDomain, releases, artifacts, previewBaseDomain });

  test("rejects a site base domain equal to, an ancestor of, or under previewBaseDomain", () => {
    // previews live at <id>.preview.example.com
    for (const site of [
      "example.com", // equal
      "com", // ancestor
      "preview.example.com", // the preview domain itself
      "x.preview.example.com", // under the preview domain
      "a.b.example.com", // deep descendant
    ]) {
      expect(withPreview(site, "example.com"), site).toThrow(/siteBaseDomain/);
    }
  });

  test("rejects the sibling sites.<previewBaseDomain> even though it does not touch preview.<previewBaseDomain>", () => {
    expect(withPreview("sites.example.com", "example.com")).toThrow(/siteBaseDomain/);
    expect(withPreview("sites.eu.example.com", "eu.example.com")).toThrow(/siteBaseDomain/);
    // Not a sibling under the base: unrelated registrable domains are fine.
    expect(withPreview("sites.example.net", "example.com")).not.toThrow();
    expect(withPreview("example.org", "example.com")).not.toThrow();
  });

  test("look-alike suffixes are not overlaps", () => {
    expect(withPreview("xexample.com", "example.com")).not.toThrow();
    expect(withPreview("sites.xexample.com", "example.com")).not.toThrow();
    expect(withPreview("sites.example.com", "other.example.com")).not.toThrow();
  });

  test("rejects a site base domain overlapping the management host", () => {
    for (const host of [SITE_BASE, "admin.sites.example.com", "example.com", "com"]) {
      expect(make({ managementHost: host })).toThrow(/siteBaseDomain/);
    }
  });

  test("accepts unrelated domains and treats both guards as optional", () => {
    expect(make({})).not.toThrow();
    expect(make({ previewBaseDomain: "example.net", managementHost: "admin.example.net" })).not.toThrow();
    // Look-alike suffixes are not overlaps.
    expect(make({ managementHost: "xsites.example.com" })).not.toThrow();
    expect(make({ previewBaseDomain: "other.example.com" })).not.toThrow();
    expect(make({ previewBaseDomain: "preview-base.net" })).not.toThrow();
  });

  test("rejects malformed domains", () => {
    for (const bad of ["", "a..b", "https://sites.example.com", "sites.example.com:8080", "sites.example.com."]) {
      expect(() => createProductionGateway({ siteBaseDomain: bad, releases, artifacts })).toThrow(TypeError);
    }
    expect(make({ managementHost: "bad host" })).toThrow(TypeError);
    expect(make({ previewBaseDomain: "a..b" })).toThrow(TypeError);
  });
});
