import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { appendFile, link, mkdir, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeArtifactUpload } from "@manyforge/artifacts";
import { call, DEFAULT_AUTH_PROVISION_TIMEOUT_MS, fakeAuthAdmin, setup, siteHost, type Env } from "@manyforge/server/test-support";
import {
  createClient,
  DEFAULT_AUTH_ENABLE_TIMEOUT_MS,
  ManyForgeApiError,
  ManyForgeClientError,
  scanArtifactDirectory,
  type ManyForgeClient,
} from "./index";
import { BASE_URL, inProcessFetch, makeTree, type TempTree } from "./test-support";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254, 0]);
const SITE_V1 = {
  "index.html": "<h1>version one</h1>",
  "about/index.html": "<h1>about one</h1>",
  "_astro/app.aaa111.css": "body{color:red}",
  ".well-known/security.txt": "Contact: nobody",
  "logo.png": PNG,
};
const SITE_V2 = { ...SITE_V1, "index.html": "<h1>version two</h1>" };

let env: Env;
let trees: TempTree[];
let fetcher: ReturnType<typeof inProcessFetch>;
let admin: ManyForgeClient;

const tree = async (files: Record<string, string | Uint8Array>) => {
  const made = await makeTree(files);
  trees.push(made);
  return made;
};
const clientFor = (token: string) => createClient({ baseUrl: BASE_URL, token, fetch: fetcher });

beforeEach(async () => {
  env = await setup({ authAdmin: fakeAuthAdmin });
  trees = [];
  fetcher = inProcessFetch(env);
  admin = clientFor(env.adminToken);
});
/**
 * When the SDK errors the request body mid-stream, the in-process server observes that error as an
 * internal one (a real connection would just be aborted), or already have answered with its own
 * verification failure. Assert that only such errors occurred, then clear them.
 */
function expectAbortedBodies(atMost: number): void {
  expect(env.internalErrors.length).toBeLessThanOrEqual(atMost);
  for (const error of env.internalErrors) expect(error).toBeInstanceOf(ManyForgeClientError);
  env.internalErrors.length = 0;
}

afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
  await Promise.all(trees.map((t) => t.cleanup()));
});

async function expectRejects<T extends Error>(promise: Promise<unknown>, type: new (...args: never[]) => T): Promise<T> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(type);
    return error as T;
  }
  throw new Error("expected the promise to reject");
}

describe("full agent journey from a real dist directory", () => {
  test("project -> upload -> preview -> publish -> second release -> rollback -> delete preview", async () => {
    const created = await admin.createProject();
    expect(created.id).toMatch(/^prj_/);
    expect(created.token).toMatch(/^mfk_/);
    expect(created.siteUrl).toBe(`https://${created.siteShortId}.forge-sites.example/`);
    expect(created.siteSlug).toBeNull();
    expect(created.siteUrls).toEqual([`https://${created.siteShortId}.forge-sites.example/`, `https://${siteHost(created.id)}/`]);
    const agent = clientFor(created.token); // a project-scoped token is enough from here on

    const v1 = await tree(SITE_V1);
    const up1 = await agent.uploadArtifactFromDirectory(created.id, v1.dist);
    expect(up1).toEqual({ digest: encodeArtifactUpload(SITE_V1).digest, created: true, fileCount: 5, totalBytes: expect.any(Number), runtime: null });
    // The digest the SDK computed locally is the digest of the same bytes sent in memory.
    const again = await agent.uploadArtifactFromDirectory(created.id, v1.dist);
    expect(again).toMatchObject({ digest: up1.digest, created: false });

    const preview = await agent.createPreview(created.id, up1.digest, 600, { slug: "site-review" });
    expect(preview.digest).toBe(up1.digest);
    expect(preview.previewId).toBe("site-review");
    const access = new URL(preview.accessUrl);
    expect(access.searchParams.get("k")).toMatch(/^[a-z0-9]{10}$/);
    const exchange = await call(env.server, access.host, `${access.pathname}${access.search}`);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    const viaPreview = await call(env.server, access.host, "/logo.png", { headers: { cookie } });
    expect(viaPreview.status).toBe(200);
    await agent.revokePreviewAccess(created.id, preview.previewId);
    expect((await call(env.server, access.host, access.pathname + access.search)).status).toBe(404);
    const fresh = await agent.getPreview(created.id, preview.previewId);
    const renewed = new URL(fresh.accessUrl);
    expect((await call(env.server, renewed.host, renewed.pathname + renewed.search)).status).toBe(303);

    const published = await agent.publish(created.id, up1.digest, null);
    expect(published).toMatchObject({ digest: up1.digest, seq: 1, changed: true, siteUrl: created.siteUrl });
    expect((await call(env.server, siteHost(created.id), "/about/")).text).toBe("<h1>about one</h1>");

    const v2 = await tree(SITE_V2);
    const up2 = await agent.uploadArtifactFromDirectory(created.id, v2.dist);
    expect(up2.digest).not.toBe(up1.digest);
    await agent.createPreview(created.id, up2.digest, 600);
    expect(await agent.publish(created.id, up2.digest, up1.digest)).toMatchObject({ seq: 2, changed: true });
    expect((await call(env.server, siteHost(created.id), "/")).text).toBe("<h1>version two</h1>");

    const rolled = await agent.rollback(created.id, up1.digest, up2.digest);
    expect(rolled).toMatchObject({ digest: up1.digest, seq: 3, changed: true });
    expect((await call(env.server, siteHost(created.id), "/")).text).toBe("<h1>version one</h1>");

    const releases = await agent.listReleases(created.id);
    expect(releases.current).toMatchObject({ digest: up1.digest, seq: 3 });
    expect(releases.history.map((h) => [h.seq, h.action, h.digest, h.previousDigest])).toEqual([
      [3, "rollback", up1.digest, up2.digest],
      [2, "publish", up2.digest, up1.digest],
      [1, "publish", up1.digest, null],
    ]);
    expect((await agent.listReleases(created.id, { limit: 1, beforeSeq: 3 })).history.map((h) => h.seq)).toEqual([2]);

    await agent.deletePreview(created.id, preview.previewId);
    const gone = await expectRejects(agent.deletePreview(created.id, preview.previewId), ManyForgeApiError);
    expect(gone).toMatchObject({ status: 404, code: "preview_not_found" });
  });

  test("publish with direct: true goes straight to production; the default still needs a preview", async () => {
    const created = await admin.createProject();
    const agent = clientFor(created.token);
    const t1 = await tree(SITE_V1);
    const up1 = await agent.uploadArtifactFromDirectory(created.id, t1.dist);
    const refused = await expectRejects(agent.publish(created.id, up1.digest, null, { direct: false }), ManyForgeApiError);
    expect(refused).toMatchObject({ status: 409, code: "digest_not_publishable" });
    const published = await agent.publish(created.id, up1.digest, null, { direct: true });
    expect(published).toMatchObject({ digest: up1.digest, seq: 1, changed: true });
    expect((await call(env.server, siteHost(created.id), "/")).text).toBe("<h1>version one</h1>");
    const releases = await agent.listReleases(created.id);
    expect(releases.history.map((h) => [h.seq, h.action, h.source])).toEqual([[1, "publish", "direct"]]);
  });

  test("direct is validated locally and an unknown digest or foreign project stays a typed error", async () => {
    const before = fetcher.requests.length;
    await expectRejects(admin.publish("prj_x", "a".repeat(64), null, { direct: "yes" as never }), ManyForgeClientError);
    expect(fetcher.requests.length).toBe(before);
    const created = await admin.createProject();
    const agent = clientFor(created.token);
    const unknown = await expectRejects(agent.publish(created.id, "c".repeat(64), null, { direct: true }), ManyForgeApiError);
    expect(unknown).toMatchObject({ status: 404, code: "artifact_not_found" });
    const other = await admin.createProject();
    expect(await expectRejects(agent.publish(other.id, "c".repeat(64), null, { direct: true }), ManyForgeApiError)).toMatchObject({ status: 404, code: "project_not_found" });
  });

  test("uploadArtifact accepts a manifest with in-memory files and with a streaming source", async () => {
    const { id } = await admin.createProject();
    const expected = encodeArtifactUpload({ "index.html": "<p>x</p>", "a/b.txt": "bb" });
    // Build the real manifest through the scanner, then replay it from memory and from a stream.
    const t = await tree({ "index.html": "<p>x</p>", "a/b.txt": "bb" });
    const scanned = await scanArtifactDirectory(t.dist, { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 });
    expect(scanned.manifest.digest).toBe(expected.digest);
    const fromMemory = await admin.uploadArtifact(id, scanned.manifest, { "index.html": "<p>x</p>", "a/b.txt": "bb" });
    expect(fromMemory).toMatchObject({ digest: expected.digest, created: true });
    const streamed = await admin.uploadArtifact(id, scanned.manifest, scanned.source);
    expect(streamed).toMatchObject({ digest: expected.digest, created: false });
  });
});

describe("local refusal happens before anything is sent", () => {
  const sent = () => fetcher.requests.filter((r) => r.path.endsWith("/artifacts"));
  let id: string;
  beforeEach(async () => {
    id = (await admin.createProject()).id;
  });

  test("a symlinked file (even to a real file outside the directory) is refused", async () => {
    const t = await tree({ "index.html": "ok" });
    await writeFile(join(t.root, "secret.txt"), "top secret");
    await symlink(join(t.root, "secret.txt"), join(t.dist, "leak.txt"));
    const error = await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist), ManyForgeClientError);
    expect(error.code).toBe("symlink_refused");
    expect(sent()).toEqual([]);
  });

  test("a symlinked directory, a dangling symlink and a symlink root are refused", async () => {
    const t = await tree({ "index.html": "ok" });
    await mkdir(join(t.root, "outside"));
    await writeFile(join(t.root, "outside", "x.txt"), "x");
    await symlink(join(t.root, "outside"), join(t.dist, "linked-dir"));
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist), ManyForgeClientError)).code).toBe("symlink_refused");

    const t2 = await tree({ "index.html": "ok" });
    await symlink(join(t2.root, "nowhere"), join(t2.dist, "dangling"));
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t2.dist), ManyForgeClientError)).code).toBe("symlink_refused");

    const t3 = await tree({ "index.html": "ok" });
    await symlink(t3.dist, join(t3.root, "alias"));
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, join(t3.root, "alias")), ManyForgeClientError)).code).toBe("symlink_refused");
    expect(sent()).toEqual([]);
  });

  test("special files (FIFO) are refused", async () => {
    const t = await tree({ "index.html": "ok" });
    const made = Bun.spawnSync(["mkfifo", join(t.dist, "pipe")]);
    expect(made.exitCode).toBe(0);
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist), ManyForgeClientError)).code).toBe("special_file_refused");
    expect(sent()).toEqual([]);
  });

  test("missing, non-directory and empty inputs are refused", async () => {
    const t = await tree({ "index.html": "ok" });
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, join(t.root, "missing")), ManyForgeClientError)).code).toBe("invalid_directory");
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, join(t.dist, "index.html")), ManyForgeClientError)).code).toBe("invalid_directory");
    const empty = await tree({});
    await mkdir(join(empty.dist, "only-a-dir"));
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, empty.dist), ManyForgeClientError)).code).toBe("empty_artifact");
    expect(sent()).toEqual([]);
  });

  test("entry count, per-file and total size are bounded before streaming", async () => {
    const t = await tree({ "a.txt": "aaaa", "b.txt": "bbbb", "c.txt": "cccc" });
    const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 };
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist, { ...limits, maxEntries: 2 }), ManyForgeClientError)).code).toBe("too_many_entries");
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist, { ...limits, maxFileBytes: 3 }), ManyForgeClientError)).code).toBe("file_too_large");
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist, { ...limits, maxTotalBytes: 11 }), ManyForgeClientError)).code).toBe("artifact_too_large");
    expect((await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist, { ...limits, maxPathBytes: 4 }), ManyForgeClientError)).code).toBe("invalid_path");
    expect(sent()).toEqual([]);
  });

  test("only a directory with a runtime descriptor may hold a file over the static per-file limit", async () => {
    const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 3, maxPathBytes: 100, maxDynamicFileBytes: 100 };
    const fixed = await tree({ server: "x".repeat(100) });
    expect((await expectRejects(scanArtifactDirectory(fixed.dist, limits), ManyForgeClientError)).code).toBe("file_too_large");
    const dynamic = await tree({ server: "x".repeat(100), ".manyforge/runtime.json": "{}" });
    expect((await scanArtifactDirectory(dynamic.dist, limits)).manifest.entries).toHaveLength(2);
  });

  test("a non-canonical file name is refused with the manifest validator's reason", async () => {
    const t = await tree({ "index.html": "ok", "100%25.txt": "x" });
    const error = await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist), ManyForgeClientError);
    expect(error).toMatchObject({ code: "invalid_manifest", reason: "invalid-path" });
    expect(error.message).toContain("100%25.txt");
    expect(sent()).toEqual([]);
  });

  test("a file replaced or modified after the scan is detected, and nothing is stored", async () => {
    const t = await tree({ "index.html": "original", "page.html": "page" });
    const limits = { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 };
    const scanned = await scanArtifactDirectory(t.dist, limits);

    await appendFile(join(t.dist, "page.html"), "!"); // grew after hashing
    expect((await expectRejects(admin.uploadArtifact(id, scanned.manifest, scanned.source), ManyForgeClientError)).code).toBe("file_changed");

    await writeFile(join(t.dist, "page.html"), "page"); // same bytes, but the entry that follows is swapped for a symlink
    await rm(join(t.dist, "index.html"));
    await symlink(join(t.dist, "page.html"), join(t.dist, "index.html"));
    expect((await expectRejects(admin.uploadArtifact(id, scanned.manifest, scanned.source), ManyForgeClientError)).code).toMatch(/symlink_refused|file_changed/);

    expect(await readdir(join(env.storeRoot, ".staging"))).toEqual([]);
    expectAbortedBodies(2);
  });

  test("a source that disagrees with the manifest aborts the upload", async () => {
    const files = { "index.html": "right" };
    const manifest = encodeArtifactUpload(files);
    const t = await tree(files);
    const scanned = await scanArtifactDirectory(t.dist, { maxEntries: 10, maxTotalBytes: 1000, maxFileBytes: 1000, maxPathBytes: 100 });
    expect(scanned.manifest.digest).toBe(manifest.digest);
    const error = await expectRejects(admin.uploadArtifact(id, scanned.manifest, { "index.html": "wrong" }), ManyForgeClientError);
    expect(error.code).toBe("file_changed");
    expect(await readdir(join(env.storeRoot, ".staging"))).toEqual([]);
    expectAbortedBodies(1);
    // Nothing was stored under that digest.
    await expectRejects(admin.createPreview(id, manifest.digest, 60), ManyForgeApiError);
  });
});

describe("scan races fail closed", () => {
  const LIMITS = { maxEntries: 20, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 100 };

  test("a subdirectory swapped for a symlink just before it is opened is refused", async () => {
    const t = await tree({ "index.html": "ok", "sub/page.html": "page" });
    await mkdir(join(t.root, "elsewhere"));
    await writeFile(join(t.root, "elsewhere", "page.html"), "stolen");
    const error = await expectRejects(
      scanArtifactDirectory(t.dist, LIMITS, {
        onBeforeDirectoryOpen: async (path) => {
          if (path !== join(t.dist, "sub")) return;
          await rm(path, { recursive: true });
          await symlink(join(t.root, "elsewhere"), path);
        },
      }),
      ManyForgeClientError,
    );
    expect(error.code).toBe("symlink_refused");
  });

  test("a subdirectory replaced by another real directory (different inode) is detected", async () => {
    const t = await tree({ "index.html": "ok", "sub/page.html": "page" });
    const error = await expectRejects(
      scanArtifactDirectory(t.dist, LIMITS, {
        onBeforeDirectoryOpen: async (path) => {
          if (path !== join(t.dist, "sub")) return;
          await rename(path, join(t.root, "moved"));
          await mkdir(path);
          await writeFile(join(path, "page.html"), "forged");
        },
      }),
      ManyForgeClientError,
    );
    expect(error.code).toBe("file_changed");
  });

  test("a file whose parent became a symlink to a hard link of the same inode is refused (parent realpath check)", async () => {
    const t = await tree({ "index.html": "ok", "sub/page.html": "page" });
    const scanned = await scanArtifactDirectory(t.dist, LIMITS);
    await mkdir(join(t.root, "elsewhere"));
    await link(join(t.dist, "sub", "page.html"), join(t.root, "elsewhere", "page.html")); // same device and inode
    await rm(join(t.dist, "sub"), { recursive: true });
    await symlink(join(t.root, "elsewhere"), join(t.dist, "sub"));
    const { id } = await admin.createProject();
    const error = await expectRejects(admin.uploadArtifact(id, scanned.manifest, scanned.source), ManyForgeClientError);
    expect(error).toMatchObject({ code: "file_changed" });
    expect(error.message).toContain("no longer inside its directory");
    expectAbortedBodies(1);
  });

  test("filesystem failures are typed and expose only the errno", async () => {
    const t = await tree({ "index.html": "ok", "gone.html": "soon gone" });
    const missing = await expectRejects(admin.uploadArtifactFromDirectory("prj_x", join(t.root, "nope")), ManyForgeClientError);
    expect(missing).toMatchObject({ code: "invalid_directory", message: "artifact directory is not readable (ENOENT)" });
    expect(missing.message).not.toContain(t.root);

    const scanned = await scanArtifactDirectory(t.dist, LIMITS);
    await rm(join(t.dist, "gone.html"));
    const { id } = await admin.createProject();
    const vanished = await expectRejects(admin.uploadArtifact(id, scanned.manifest, scanned.source), ManyForgeClientError);
    expect(vanished).toMatchObject({ code: "file_changed", message: "an artifact file disappeared or became unreadable (ENOENT)" });
    expect(vanished.message).not.toContain(t.root);
    expectAbortedBodies(1);
  });

  test("an aborted signal stops the scan and the hashing loop", async () => {
    const t = await tree({ "a.bin": new Uint8Array(600_000).fill(1), "b.html": "b" });
    const limits = { ...LIMITS, maxTotalBytes: 1_000_000, maxFileBytes: 1_000_000 };
    const before = AbortSignal.abort();
    expect((await expectRejects(scanArtifactDirectory(t.dist, limits, { signal: before }), ManyForgeClientError)).code).toBe("aborted");

    const controller = new AbortController();
    const walking = scanArtifactDirectory(t.dist, limits, {
      signal: controller.signal,
      onBeforeDirectoryOpen: async () => controller.abort(), // fires during the walk
    });
    expect((await expectRejects(walking, ManyForgeClientError)).code).toBe("aborted");

    const hashing = new AbortController();
    const { id } = await admin.createProject();
    const promise = admin.uploadArtifactFromDirectory(id, t.dist, limits, { signal: hashing.signal });
    hashing.abort(); // before the first await resolves: the scan observes it at its next checkpoint
    expect((await expectRejects(promise, ManyForgeClientError)).code).toBe("aborted");
    const open = readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`).startsWith(t.dist);
      } catch {
        return false;
      }
    });
    expect(open).toEqual([]);
    expect(fetcher.requests.filter((r) => r.path.endsWith("/artifacts"))).toEqual([]);
  });
});

describe("streaming", () => {
  test("at most one file of the directory is open at any moment, and chunks are pulled lazily", async () => {
    if (!existsSync("/proc/self/fd")) return; // Linux-only observation
    const big = new Uint8Array(20_000).fill(7);
    const t = await tree({ "a.bin": big, "b.bin": big, "c.bin": big, "index.html": "ok" });
    const { id } = await admin.createProject();
    let maxOpen = 0;
    let chunks = 0;
    const openInDist = () =>
      readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`).startsWith(t.dist);
        } catch {
          return false;
        }
      }).length;
    const observing = createClient({
      baseUrl: BASE_URL,
      token: env.adminToken,
      fetch: async (input, init) => {
        const body = init?.body;
        if (!(body instanceof ReadableStream)) return fetcher(input, init);
        const reader = body.getReader();
        const parts: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks++;
          maxOpen = Math.max(maxOpen, openInDist());
          parts.push(value);
        }
        const { duplex: _duplex, ...rest } = init as RequestInit & { duplex?: "half" };
        return fetcher(input, { ...rest, body: new Blob(parts) });
      },
    });
    const result = await observing.uploadArtifactFromDirectory(id, t.dist, { maxEntries: 10, maxTotalBytes: 1_000_000, maxFileBytes: 100_000, maxPathBytes: 100 });
    expect(result.created).toBe(true);
    expect(chunks).toBeGreaterThan(3);
    expect(maxOpen).toBeLessThanOrEqual(1);
    expect(openInDist()).toBe(0); // everything closed afterwards
  });

  test("a response that arrives before the body is read does not leak file handles", async () => {
    if (!existsSync("/proc/self/fd")) return;
    const t = await tree({ "a.bin": new Uint8Array(600_000).fill(3), "index.html": "ok" });
    const limits = { maxEntries: 10, maxTotalBytes: 1_000_000, maxFileBytes: 1_000_000, maxPathBytes: 100 };
    const openInDist = () =>
      readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`).startsWith(t.dist);
        } catch {
          return false;
        }
      }).length;
    const reply = (status: number, code: string) =>
      new Response(JSON.stringify({ error: { code, message: "no" } }), { status, headers: status === 429 ? { "retry-after": "5" } : {} });

    // The server answers 429 while the first file's handle is open and the body stream is locked by the HTTP layer.
    let openWhenAnswered = -1;
    const busy = createClient({
      baseUrl: BASE_URL,
      token: env.adminToken,
      fetch: async (_input, init) => {
        const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
        await reader.read(); // manifest head
        await reader.read(); // first chunk of a.bin: its handle is now open
        openWhenAnswered = openInDist();
        return reply(429, "too_many_uploads");
      },
    });
    const rejected = await expectRejects(busy.uploadArtifactFromDirectory("prj_x", t.dist, limits), ManyForgeApiError);
    expect(rejected).toMatchObject({ status: 429, code: "too_many_uploads", retryAfterSeconds: 5 });
    expect(openWhenAnswered).toBe(1); // the precondition: a handle really was open
    expect(openInDist()).toBe(0);

    // A real 401 from the in-process server (it answers without reading the body).
    const stranger = clientFor("mfk_" + "Q".repeat(43));
    const { id } = await admin.createProject();
    const unauthorized = await expectRejects(stranger.uploadArtifactFromDirectory(id, t.dist, limits), ManyForgeApiError);
    expect(unauthorized).toMatchObject({ status: 401, code: "unauthorized" });
    expect(openInDist()).toBe(0);
  });

  test("a real Bun HTTP round trip streams the body with its Content-Length", async () => {
    const t = await tree(SITE_V1);
    const { id, token } = await admin.createProject();
    const listener = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      maxRequestBodySize: env.server.maxRequestBodyBytes,
      fetch(request) {
        const url = new URL(request.url);
        return env.server.fetch(new Request(`https://manage.forge.example${url.pathname}${url.search}`, request));
      },
    });
    try {
      const real = createClient({ baseUrl: `http://127.0.0.1:${listener.port}`, token });
      const result = await real.uploadArtifactFromDirectory(id, t.dist);
      expect(result).toMatchObject({ digest: encodeArtifactUpload(SITE_V1).digest, created: true, fileCount: 5 });
      expect((await real.listReleases(id)).current).toBeNull();
    } finally {
      await listener.stop(true);
    }
  });
});

describe("error mapping", () => {
  test("API error codes, status and details are carried; the token is never echoed", async () => {
    const { id, token } = await admin.createProject();
    const agent = clientFor(token);
    const t = await tree(SITE_V1);
    const up = await agent.uploadArtifactFromDirectory(id, t.dist);

    const unauthorized = await expectRejects(clientFor("mfk_" + "A".repeat(43)).listReleases(id), ManyForgeApiError);
    expect(unauthorized).toMatchObject({ status: 401, code: "unauthorized" });

    const forbidden = await expectRejects(agent.createProject(), ManyForgeApiError);
    expect(forbidden).toMatchObject({ status: 403, code: "forbidden" });

    const other = await admin.createProject();
    expect(await expectRejects(agent.listReleases(other.id), ManyForgeApiError)).toMatchObject({ status: 404, code: "project_not_found" });

    const unpublishable = await expectRejects(agent.publish(id, up.digest, null), ManyForgeApiError);
    expect(unpublishable).toMatchObject({ status: 409, code: "digest_not_publishable" });

    await agent.createPreview(id, up.digest, 60);
    await agent.publish(id, up.digest, null);
    const v2 = await tree(SITE_V2);
    const up2 = await agent.uploadArtifactFromDirectory(id, v2.dist);
    await agent.createPreview(id, up2.digest, 60);
    const stale = await expectRejects(agent.publish(id, up2.digest, null), ManyForgeApiError);
    expect(stale).toMatchObject({ status: 409, code: "stale_current", details: { current: up.digest } });
    const notFound = await expectRejects(agent.createPreview(id, "c".repeat(64), 60), ManyForgeApiError);
    expect(notFound).toMatchObject({ status: 404, code: "artifact_not_found" });
    const notPublished = await expectRejects(agent.rollback(id, up2.digest, up.digest), ManyForgeApiError);
    expect(notPublished).toMatchObject({ status: 409, code: "digest_not_published" });

    for (const error of [unauthorized, forbidden, stale, notFound]) {
      expect(JSON.stringify([error.message, error.details, error.stack])).not.toContain(token);
    }
  });

  test("server-side oversize is surfaced with its code", async () => {
    const { id } = await admin.createProject();
    const t = await tree({ "big.bin": new Uint8Array(60_000).fill(1) }); // server cap is 50 000 per file
    const error = await expectRejects(admin.uploadArtifactFromDirectory(id, t.dist), ManyForgeApiError);
    expect([413, 422]).toContain(error.status);
    expect(error.code).toMatch(/payload_too_large|artifact_too_large|invalid_manifest/);
  });

  test("429 carries Retry-After; non-JSON errors and network failures are typed", async () => {
    const make = (response: () => Response | Promise<Response>) => createClient({ baseUrl: BASE_URL, token: "mfk_secret", fetch: async () => response() });
    const busy = await expectRejects(
      make(() => new Response(JSON.stringify({ error: { code: "too_many_uploads", message: "busy" } }), { status: 429, headers: { "retry-after": "5" } })).listReleases("p1"),
      ManyForgeApiError,
    );
    expect(busy).toMatchObject({ status: 429, code: "too_many_uploads", retryAfterSeconds: 5, message: "busy" });

    const html = await expectRejects(make(() => new Response("<html>bad gateway</html>", { status: 502 })).listReleases("p1"), ManyForgeApiError);
    expect(html).toMatchObject({ status: 502, code: "unexpected_response" });

    const down = await expectRejects(
      createClient({ baseUrl: BASE_URL, token: "mfk_secret", fetch: async () => { throw new Error("connect ECONNREFUSED mfk_secret"); } }).listReleases("p1"),
      ManyForgeClientError,
    );
    expect(down.code).toBe("network_error");
    expect(down.message).not.toContain("mfk_secret");

    const garbage = await expectRejects(make(() => new Response("[]", { status: 200 })).listReleases("p1"), ManyForgeClientError);
    expect(garbage.code).toBe("invalid_response");
  });

  test("the SDK rejects bad arguments and unsafe configuration locally", async () => {
    await expectRejects(admin.listReleases("../etc"), ManyForgeClientError);
    await expectRejects(admin.createPreview("prj_x", "nothex", 60), ManyForgeClientError);
    await expectRejects(admin.createPreview("prj_x", "a".repeat(64), 0), ManyForgeClientError);
    await expectRejects(admin.publish("prj_x", "a".repeat(64), undefined as unknown as null), ManyForgeClientError);
    expect(fetcher.requests.filter((r) => r.path.startsWith("/v1/projects/")).length).toBe(0);
    for (const baseUrl of ["http://manage.example.net", "ftp://x", "not a url", "https://user:pw@x.example", "https://x.example/?q=1"]) {
      expect(() => createClient({ baseUrl, token: "t" })).toThrow(ManyForgeClientError);
    }
    expect(() => createClient({ baseUrl: "http://127.0.0.1:8080", token: "t" })).not.toThrow();
    expect(() => createClient({ baseUrl: BASE_URL, token: "" })).toThrow(ManyForgeClientError);
    expect(() => createClient({ baseUrl: BASE_URL, token: "has space" })).toThrow(ManyForgeClientError);
  });
});

describe("auth", () => {
  const SECRET_VALUE = "GOCSPX-sdk-secret-value-0123456789";

  test("enable, configure, read and remove a provider; the secret never comes back", async () => {
    const project = await admin.createProject();
    const forge = clientFor(project.token);
    const origin = `https://${project.siteShortId}.forge-sites.example`;
    expect(await forge.getAuth(project.id)).toEqual({
      enabled: false,
      state: "disabled",
      emailPassword: { enabled: true },
      providers: [],
      authUrl: `${origin}/api/auth`,
      callbackUrls: { google: `${origin}/api/auth/callback/google`, github: `${origin}/api/auth/callback/github` },
    });
    expect(await forge.setAuthEnabled(project.id, true)).toMatchObject({ enabled: true, state: "ready" });
    expect(await forge.setAuthEnabled(project.id, true)).toMatchObject({ enabled: true, state: "ready" }); // idempotent
    const configured = await forge.setAuthProvider(project.id, "google", { clientId: "c1", clientSecret: SECRET_VALUE });
    expect(configured.providers).toEqual([{ id: "google", enabled: true, clientId: "c1" }]);
    expect(JSON.stringify(configured)).not.toContain(SECRET_VALUE);
    const second = await forge.setAuthProvider(project.id, "github", { clientId: "c2", clientSecret: SECRET_VALUE, enabled: false });
    expect(second.providers.map((p) => [p.id, p.enabled])).toEqual([["github", false], ["google", true]]);
    expect(await forge.removeAuthProvider(project.id, "google")).toBeUndefined();
    expect((await forge.getAuth(project.id)).providers.map((p) => p.id)).toEqual(["github"]);
    expect(await forge.setAuthEnabled(project.id, false)).toMatchObject({ enabled: false, state: "disabled" });
  });

  test("API failures are typed ManyForgeApiErrors with their code, and never carry the secret", async () => {
    const project = await admin.createProject();
    const forge = clientFor(project.token);
    const early = await expectRejects(
      forge.setAuthProvider(project.id, "github", { clientId: "id", clientSecret: SECRET_VALUE }),
      ManyForgeApiError,
    );
    expect(early).toMatchObject({ status: 409, code: "auth_not_enabled" });
    expect(`${early.message}${JSON.stringify(early.details ?? {})}`).not.toContain(SECRET_VALUE);

    env.auth!.failWith = { code: "provisioning_failed", reason: "migration_failed" };
    const failed = await expectRejects(forge.setAuthEnabled(project.id, true), ManyForgeApiError);
    expect(failed).toMatchObject({ status: 502, code: "auth_provisioning_failed", details: { reason: "migration_failed" } });
    env.auth!.failWith = undefined;

    const other = await admin.createProject();
    expect(await expectRejects(clientFor(other.token).getAuth(project.id), ManyForgeApiError)).toMatchObject({ status: 404, code: "project_not_found" });
    expect(await expectRejects(clientFor("mfk_unknown").getAuth(project.id), ManyForgeApiError)).toMatchObject({ status: 401, code: "unauthorized" });
  });

  test("setAuthEnabled waits longer than the server's provisioning deadline, so the caller sees the typed 504", async () => {
    // The default leaves 15 s of room above the server's default deadline.
    expect(DEFAULT_AUTH_ENABLE_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_AUTH_PROVISION_TIMEOUT_MS + 15_000);
    // Scaled down: the server gives up at 600 ms; the ordinary request timeout (200 ms) is shorter
    // than that, as the 30 s default is shorter than 45 s. Enabling must still get the server's answer.
    const slow = await setup({ authAdmin: (storage) => fakeAuthAdmin(storage, { provisionTimeoutMs: 600 }) });
    try {
      const forge = createClient({ baseUrl: BASE_URL, token: slow.adminToken, fetch: inProcessFetch(slow), requestTimeoutMs: 200 });
      const project = await forge.createProject();
      const hold = slow.auth!.holdProvisioning();
      const error = await expectRejects(forge.setAuthEnabled(project.id, true), ManyForgeApiError);
      expect(error).toMatchObject({ status: 504, code: "auth_provisioning_timeout" });
      // Other calls keep the short request timeout: the same hold would make this one fail locally.
      const short = createClient({
        baseUrl: BASE_URL,
        token: slow.adminToken,
        fetch: inProcessFetch(slow),
        requestTimeoutMs: 200,
        authEnableTimeoutMs: 100,
      });
      expect(await expectRejects(short.setAuthEnabled(project.id, true), ManyForgeClientError)).toMatchObject({ code: "network_error" });
      hold.release();
      expect(await forge.setAuthEnabled(project.id, true)).toMatchObject({ enabled: true, state: "ready" }); // a repeat joins the finished run
    } finally {
      await slow.cleanup();
    }
  });

  test("an unconfigured server answers auth_unavailable", async () => {
    const plain = await setup();
    try {
      const forge = createClient({ baseUrl: BASE_URL, token: plain.adminToken, fetch: inProcessFetch(plain) });
      const project = await forge.createProject();
      expect(await expectRejects(forge.getAuth(project.id), ManyForgeApiError)).toMatchObject({ status: 503, code: "auth_unavailable" });
    } finally {
      await plain.cleanup();
    }
  });

  test("arguments are validated locally before anything is sent, without echoing the secret", async () => {
    const project = await admin.createProject();
    const before = fetcher.requests.length;
    const attempts: Promise<unknown>[] = [
      admin.setAuthEnabled(project.id, "yes" as never),
      admin.setAuthProvider(project.id, "facebook" as never, { clientId: "id", clientSecret: SECRET_VALUE }),
      admin.setAuthProvider(project.id, "google", { clientId: "", clientSecret: SECRET_VALUE }),
      admin.setAuthProvider(project.id, "google", { clientId: "id", clientSecret: `${SECRET_VALUE} with space` }),
      admin.setAuthProvider(project.id, "google", { clientId: "id", clientSecret: "s".repeat(513) }),
      admin.setAuthProvider(project.id, "google", { clientId: "id", clientSecret: SECRET_VALUE, enabled: "no" as never }),
      admin.removeAuthProvider(project.id, "gitlab" as never),
      admin.getAuth("bad id"),
    ];
    for (const attempt of attempts) {
      const error = await expectRejects(attempt, ManyForgeClientError);
      expect(error.code).toBe("invalid_argument");
      expect(error.message).not.toContain(SECRET_VALUE);
    }
    expect(fetcher.requests.length).toBe(before);
  });

  test("the server runtime view reads a null instance cap (none set) and a numeric one", async () => {
    const reply = (max: number | null) =>
      new Response(
        JSON.stringify({
          reconciled: true,
          capacity: { instances: { used: 3, max }, memoryMiB: { used: 480, max: 512 } },
          host: { memAvailableMiB: 2000, cgroupHeadroomMiB: null, freeDiskBytes: 1 },
          instances: [],
          unfinishedRollouts: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    for (const max of [null, 7]) {
      const forge = createClient({ baseUrl: BASE_URL, token: "mfk_x", fetch: async () => reply(max) });
      expect((await forge.getServerRuntime()).capacity).toEqual({ instances: { used: 3, max }, memoryMiB: { used: 480, max: 512 } });
    }
  });

  test("a malformed server reply is invalid_response", async () => {
    const forge = createClient({
      baseUrl: BASE_URL,
      token: "mfk_x",
      fetch: async () => new Response(JSON.stringify({ enabled: true, state: "weird" }), { status: 200 }),
    });
    expect(await expectRejects(forge.getAuth("prj_00000000-0000-4000-8000-000000000000"), ManyForgeClientError)).toMatchObject({ code: "invalid_response" });
  });
});
