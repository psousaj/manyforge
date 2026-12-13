import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactStore } from "@manyforge/artifacts";
import { DeploymentStore, openStorage, PreviewStore, ReleaseStore, type Storage } from "@manyforge/storage";
import {
  createPreviewAccessToken,
  createPreviewGateway,
  createProductionGateway,
  previewHostname,
  projectSiteLabel,
  type PreviewGateway,
  type ProductionGateway,
} from "./index";

const enc = new TextEncoder();
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const BASE = "example.com.br";
const MGMT = `forge.${BASE}`;
const SECRET = new Uint8Array(32).fill(5);
const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const NOW = 1_700_000_000_000;

let workDir: string;
let artifacts: ArtifactStore;
let storage: Storage;
let previews: PreviewStore;
let releases: ReleaseStore;
let projectId: string;
let previewGateway: PreviewGateway;
let siteGateway: ProductionGateway;

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-flat-")));
  const root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  artifacts = await openArtifactStore({ root, limits });
  storage = openStorage(":memory:");
  previews = new PreviewStore(storage.db, { clock: () => NOW });
  releases = new ReleaseStore(storage.db);
  projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  previewGateway = createPreviewGateway({
    baseDomain: BASE,
    layout: "flat",
    managementHost: MGMT,
    secret: SECRET,
    previews,
    artifacts,
    now: () => NOW,
  });
  siteGateway = createProductionGateway({
    siteBaseDomain: BASE,
    previewBaseDomain: BASE,
    layout: "flat",
    managementHost: MGMT,
    releases,
    artifacts,
  });
});
afterEach(async () => {
  storage.close();
  await rm(workDir, { recursive: true, force: true });
});

async function newPreview(body: string): Promise<{ id: string; digest: string }> {
  const bytes = enc.encode(body);
  const { artifact } = await artifacts.commit({
    projectId,
    manifest: { version: 1, entries: [{ path: "index.html", size: bytes.length, sha256: sha(body) }] },
    files: [{ path: "index.html", chunks: [bytes] }],
  });
  const created = previews.create({ projectId, digest: artifact.digest, ttlMs: 600_000 });
  if (!created.ok) throw new Error("preview failed");
  return { id: created.previewId, digest: artifact.digest };
}

const host = (id: string) => previewHostname(id, BASE, "flat");
const token = (id: string) => createPreviewAccessToken({ secret: SECRET, previewId: id, expiresAt: NOW + 60_000 });

describe("flat preview gateway", () => {
  test("serves pv-<hex>.<base> through the token -> host-only cookie exchange", async () => {
    const { id } = await newPreview("<h1>flat</h1>");
    const exchange = await previewGateway.fetch(new Request(`https://${host(id)}/?mf_token=${token(id)}`));
    expect(exchange.status).toBe(303);
    const setCookie = exchange.headers.get("set-cookie") as string;
    expect(setCookie).toStartWith("__Host-mf_preview=");
    // Host-only: no Domain attribute (so a cookie never leaks to a sibling label), and Path=/ Secure.
    expect(setCookie).not.toMatch(/domain=/i);
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("HttpOnly");
    const cookie = setCookie.split(";")[0] as string;
    const page = await previewGateway.fetch(new Request(`https://${host(id)}/`, { headers: { cookie } }));
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("<h1>flat</h1>");
  });

  test("a token and a cookie are bound to their own preview host", async () => {
    const a = await newPreview("<h1>a</h1>");
    const b = await newPreview("<h1>b</h1>");
    // a's token on b's host
    expect((await previewGateway.fetch(new Request(`https://${host(b.id)}/?mf_token=${token(a.id)}`))).status).toBe(404);
    // a's cookie on b's host
    const exchange = await previewGateway.fetch(new Request(`https://${host(a.id)}/?mf_token=${token(a.id)}`));
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    const onB = await previewGateway.fetch(new Request(`https://${host(b.id)}/`, { headers: { cookie } }));
    expect(onB.status).toBe(404);
    expect(await onB.text()).toBe("");
  });

  test("does not answer nested preview hosts, site hosts, the management host or the base", async () => {
    const { id } = await newPreview("<h1>x</h1>");
    const t = `?mf_token=${token(id)}`;
    for (const h of [
      `${id}.preview.${BASE}`,
      `${projectSiteLabel(projectId)}.${BASE}`,
      MGMT,
      BASE,
      `pv-${id}.other.${BASE}`,
    ]) {
      const response = await previewGateway.fetch(new Request(`https://${h}/${t}`));
      expect(response.status, h).toBe(404);
      expect(response.headers.get("set-cookie"), h).toBeNull();
    }
  });
});

describe("flat production gateway", () => {
  test("serves prj-<uuid>.<base>, not preview or management hosts", async () => {
    const { digest } = await newPreview("<h1>live</h1>");
    expect(releases.publish({ projectId, digest, expectedCurrentDigest: null }).ok).toBe(true);
    const ok = await siteGateway.fetch(new Request(`https://${projectSiteLabel(projectId)}.${BASE}/`));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("<h1>live</h1>");
    for (const h of [MGMT, BASE, `pv-${"a".repeat(32)}.${BASE}`, `${"a".repeat(32)}.preview.${BASE}`]) {
      expect((await siteGateway.fetch(new Request(`https://${h}/`))).status, h).toBe(404);
    }
  });
});

describe("flat layout construction guards", () => {
  const preview = (managementHost: string) => () =>
    createPreviewGateway({ baseDomain: BASE, layout: "flat", managementHost, secret: SECRET, previews, artifacts });
  const production = (extra: { managementHost?: string; previewBaseDomain?: string; siteBaseDomain?: string }) => () =>
    createProductionGateway({ siteBaseDomain: BASE, layout: "flat", releases, artifacts, ...extra });

  test("accept one ordinary management label under the base", () => {
    expect(preview(MGMT)).not.toThrow();
    expect(production({ managementHost: MGMT, previewBaseDomain: BASE })).not.toThrow();
  });

  test("reject the base, extra labels, foreign hosts and the prj-/pv- prefixes", () => {
    for (const bad of [BASE, `a.${MGMT}`, "forge.example.org", `prj-x.${BASE}`, `pv-x.${BASE}`]) {
      expect(preview(bad), bad).toThrow(TypeError);
      expect(production({ managementHost: bad }), bad).toThrow(TypeError);
    }
  });

  test("the site and preview base must be the same domain", () => {
    expect(production({ previewBaseDomain: `other.${BASE}` })).toThrow(TypeError);
    expect(production({ previewBaseDomain: "example.org" })).toThrow(TypeError);
  });

  test("nested guards are unchanged when no layout is given", () => {
    const nestedSite = (extra: { managementHost?: string; previewBaseDomain?: string }) => () =>
      createProductionGateway({ siteBaseDomain: BASE, releases, artifacts, ...extra });
    expect(nestedSite({ previewBaseDomain: BASE })).toThrow(/siteBaseDomain/);
    expect(nestedSite({ managementHost: MGMT })).toThrow(/siteBaseDomain/);
    expect(() =>
      createPreviewGateway({ baseDomain: BASE, managementHost: MGMT, secret: SECRET, previews, artifacts }),
    ).toThrow(/managementHost/);
  });
});
