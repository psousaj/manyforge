/**
 * A dynamic artifact is never served as static files (audit M1). Whether the request is proxied is decided by the
 * `artifact_runtimes` row and by hosting being wired; the manifest is the truth about what the artifact is. If the
 * manifest has `.manyforge/runtime.json` and the request is not being proxied (hosting not wired, a restored database
 * without the row), the static path answers 503 and serves nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactStore } from "@manyforge/artifacts";
import { DeploymentStore, openStorage, PreviewStore, ReleaseStore, type Storage } from "@manyforge/storage";
import { createDynamicHosting, createPreviewAccessToken, createPreviewGateway, createProductionGateway, previewHostname, projectSiteLabel } from "./index";

const enc = new TextEncoder();
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const SITE_BASE = "sites.example.com";
const PREVIEW_BASE = "previews.example.com";
const SECRET = new Uint8Array(32).fill(5);
const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };

const DYNAMIC = {
  "server/entry.mjs": "export default 'SECRET-SERVER-CODE';",
  "client/index.html": "<h1>client</h1>",
  "index.html": "<h1>home</h1>",
  ".manyforge/runtime.json": JSON.stringify({ schema: 1, kind: "elysia", runtime: "bun-1.4.5", entry: "server/entry.mjs", health: { path: "/healthz" } }),
};
const STATIC = { "index.html": "<h1>static</h1>", "about.html": "<h1>about</h1>" };

let workDir: string;
let artifacts: ArtifactStore;
let storage: Storage;
let previews: PreviewStore;
let releases: ReleaseStore;
let projectId: string;

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-failclosed-")));
  const root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  artifacts = await openArtifactStore({ root, limits });
  storage = openStorage(":memory:");
  previews = new PreviewStore(storage.db);
  releases = new ReleaseStore(storage.db);
  projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
});
afterEach(async () => {
  storage.close();
  await rm(workDir, { recursive: true, force: true });
});

async function approvedArtifact(site: Record<string, string>) {
  const entries = Object.entries(site).map(([path, body]) => ({ path, size: enc.encode(body).length, sha256: sha(body) }));
  const { artifact } = await artifacts.commit({ projectId, manifest: { version: 1, entries }, files: Object.entries(site).map(([path, body]) => ({ path, chunks: [enc.encode(body)] })) });
  const created = previews.create({ projectId, digest: artifact.digest, ttlMs: 600_000 });
  if (!created.ok) throw new Error("preview failed");
  return { digest: artifact.digest, previewId: created.previewId, expiresAt: created.expiresAt };
}

const siteHost = () => `${projectSiteLabel(projectId)}.${SITE_BASE}`;
const noRow = createDynamicHosting({ router: { routeFor: () => { throw new Error("must not be asked"); } }, runtimes: { get: () => undefined } });

describe("production gateway", () => {
  for (const [label, dynamic] of [["hosting is not wired", undefined], ["hosting is wired but the artifact_runtimes row is missing (a restored database)", noRow]] as const) {
    test(`a live dynamic digest serves nothing when ${label}`, async () => {
      const { digest } = await approvedArtifact(DYNAMIC);
      expect(releases.publish({ projectId, digest, expectedCurrentDigest: null }).ok).toBe(true);
      const gateway = createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts, ...(dynamic !== undefined ? { dynamic } : {}) });
      for (const path of ["/", "/index.html", "/client/index.html", "/server/entry.mjs", "/missing", "/.manyforge/runtime.json"]) {
        const response = await gateway.fetch(new Request(`https://${siteHost()}${path}`));
        const body = await response.text();
        expect([path, response.status, body]).toEqual([path, 503, ""]);
        expect(body).not.toContain("SECRET-SERVER-CODE");
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    });
  }

  test("a static digest is served as before", async () => {
    const { digest } = await approvedArtifact(STATIC);
    releases.publish({ projectId, digest, expectedCurrentDigest: null });
    const gateway = createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts, dynamic: noRow });
    const response = await gateway.fetch(new Request(`https://${siteHost()}/about.html`));
    expect([response.status, await response.text()]).toEqual([200, "<h1>about</h1>"]);
  });
});

describe("preview gateway", () => {
  test("a dynamic preview serves nothing when it is not proxied", async () => {
    const { previewId, expiresAt, digest } = await approvedArtifact(DYNAMIC);
    for (const dynamic of [undefined, noRow]) {
      const gateway = createPreviewGateway({ baseDomain: PREVIEW_BASE, secret: SECRET, previews, artifacts, now: () => Date.now(), ...(dynamic !== undefined ? { dynamic } : {}) });
      const host = previewHostname(previewId, PREVIEW_BASE);
      const token = createPreviewAccessToken({ secret: SECRET, previewId, expiresAt });
      const exchange = await gateway.fetch(new Request(`https://${host}/?mf_token=${token}`));
      const cookie = (exchange.headers.get("set-cookie") ?? "").split(";")[0] as string;
      for (const path of ["/", "/client/index.html", "/server/entry.mjs"]) {
        const response = await gateway.fetch(new Request(`https://${host}${path}`, { headers: { cookie } }));
        expect([path, response.status, await response.text()]).toEqual([path, 503, ""]);
      }
      void digest;
    }
  });
});
