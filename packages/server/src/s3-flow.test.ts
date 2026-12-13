/**
 * The static flow with `MANYFORGE_BLOB_STORE=s3` (ADR 0011): artifacts live in an S3-compatible bucket
 * (an in-process fake here; a real server in `bun run test:s3`), the local disk only stages and caches.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { blobKey } from "@manyforge/artifacts";
import { api, call, createProject, MGMT, setupObjectStore, siteHost, uploadInit } from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const SITE_V1 = {
  "index.html": "<h1>version one</h1>",
  "about/index.html": "<h1>about one</h1>",
  "_astro/app.aaa111.css": "body{color:red}",
  "404.html": "<h1>gone</h1>",
};
const SITE_V2 = { ...SITE_V1, "index.html": "<h1>version two</h1>" };

type S3Env = Awaited<ReturnType<typeof setupObjectStore>>;
let env: S3Env;
beforeEach(async () => {
  env = await setupObjectStore();
});
afterEach(async () => {
  await env.cleanup();
});

async function upload(projectId: string, token: string, files: Record<string, string>) {
  const encoded = encodeArtifactUpload(files);
  const reply = await call(env.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token));
  return { reply, digest: encoded.digest };
}
async function previewHost(projectId: string, token: string, digest: string) {
  const reply = await api(env.server, `/v1/projects/${projectId}/previews`, token, "POST", { digest, ttlSeconds: 600 });
  expect(reply.status).toBe(201);
  const accessUrl = new URL(reply.json.accessUrl);
  const exchange = await call(env.server, accessUrl.host, `${accessUrl.pathname}${accessUrl.search}`);
  expect(exchange.status).toBe(303);
  return { host: accessUrl.host, cookie: (exchange.headers.get("set-cookie") as string).split(";")[0] as string };
}
const publish = (id: string, token: string, digest: string, expectedCurrentDigest: string | null) =>
  api(env.server, `/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest });
const cacheFiles = () => readdir(join(env.storeRoot, "blob-cache"));

describe("agent journey over object storage", () => {
  test("upload -> preview -> publish -> second release -> rollback, with no artifact files on local disk", async () => {
    const { id, token } = await createProject(env);

    const first = await upload(id, token, SITE_V1);
    expect(first.reply.status).toBe(201);
    expect((await upload(id, token, SITE_V1)).reply.status).toBe(200); // idempotent
    // Everything stateful about the artifact is in the bucket; local disk holds only scratch and cache.
    expect([...env.fake.objects.keys()].filter((key) => key.startsWith("blobs/sha256/")).length).toBe(4);
    expect(await readdir(join(env.storeRoot, ".staging"))).toEqual([]);
    expect((await readdir(env.storeRoot)).sort()).toEqual([".staging", "blob-cache"]);

    const p1 = await previewHost(id, token, first.digest);
    const viaPreview = await call(env.server, p1.host, "/", { headers: { cookie: p1.cookie } });
    expect(viaPreview.status).toBe(200);
    expect(viaPreview.text).toBe("<h1>version one</h1>");
    expect(viaPreview.headers.get("etag")).toBe(`"${sha("<h1>version one</h1>")}"`);

    expect((await call(env.server, siteHost(id), "/")).status).toBe(404); // not published yet
    expect((await publish(id, token, first.digest, null)).status).toBe(200);
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version one</h1>");
    expect((await call(env.server, siteHost(id), "/_astro/app.aaa111.css")).text).toBe("body{color:red}");
    const missing = await call(env.server, siteHost(id), "/nope");
    expect([missing.status, missing.text]).toEqual([404, "<h1>gone</h1>"]);

    const second = await upload(id, token, SITE_V2);
    expect(second.reply.status).toBe(201);
    // Only the changed file is new in the bucket: blobs are shared by content.
    expect([...env.fake.objects.keys()].filter((key) => key.startsWith("blobs/sha256/")).length).toBe(5);
    await previewHost(id, token, second.digest);
    expect((await publish(id, token, second.digest, first.digest)).status).toBe(200);
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version two</h1>");

    const rolled = await api(env.server, `/v1/projects/${id}/rollback`, token, "POST", {
      toDigest: first.digest,
      expectedCurrentDigest: second.digest,
    });
    expect(rolled.status).toBe(200);
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version one</h1>");
    expect(env.internalErrors).toEqual([]);
  });

  test("a published site is served from the local cache without touching the bucket again", async () => {
    const { id, token } = await createProject(env);
    const { digest } = await upload(id, token, SITE_V1);
    await previewHost(id, token, digest);
    await publish(id, token, digest, null);
    await call(env.server, siteHost(id), "/");
    const before = env.fake.requests.length;
    for (let i = 0; i < 3; i++) expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version one</h1>");
    expect(env.fake.requests.length).toBe(before);
  });

  test("HEAD and conditional requests are answered without fetching the file from the bucket", async () => {
    const { id, token } = await createProject(env);
    const { digest } = await upload(id, token, SITE_V1);
    await previewHost(id, token, digest);
    await publish(id, token, digest, null);
    const getsBefore = env.fake.requests.filter((line) => line.startsWith("GET blobs/")).length;
    const head = await call(env.server, siteHost(id), "/about/", { method: "HEAD" });
    expect([head.status, head.headers.get("content-length")]).toEqual([200, String("<h1>about one</h1>".length)]);
    const notModified = await call(env.server, siteHost(id), "/about/", {
      headers: { "if-none-match": `"${sha("<h1>about one</h1>")}"` },
    });
    expect(notModified.status).toBe(304);
    expect(env.fake.requests.filter((line) => line.startsWith("GET blobs/")).length).toBe(getsBefore);
  });
});

describe("serving when the bucket misbehaves", () => {
  async function published() {
    const { id, token } = await createProject(env);
    const { digest } = await upload(id, token, SITE_V1);
    await previewHost(id, token, digest);
    await publish(id, token, digest, null);
    return { id, token, digest };
  }

  test("a corrupted object is a 503, is never served and is never cached", async () => {
    const { id } = await published();
    env.fake.tamper(blobKey(sha("<h1>version one</h1>")), new TextEncoder().encode("<h1>VERSION ONE</h1>"));
    const reply = await call(env.server, siteHost(id), "/");
    expect(reply.status).toBe(503);
    expect(reply.text).toBe("");
    expect(reply.text).not.toContain("VERSION");
    expect(await cacheFiles()).not.toContain(sha("<h1>version one</h1>"));
    expect(env.integrity).toEqual([{ key: blobKey(sha("<h1>version one</h1>")), reason: "hash" }]);
    // Other files of the same release still serve.
    expect((await call(env.server, siteHost(id), "/about/")).text).toBe("<h1>about one</h1>");
  });

  test("a missing or truncated object is a 503 too", async () => {
    const { id } = await published();
    env.fake.objects.delete(blobKey(sha("<h1>version one</h1>")));
    expect((await call(env.server, siteHost(id), "/")).status).toBe(503);
    env.fake.put(blobKey(sha("<h1>about one</h1>")), new TextEncoder().encode("<h1>abo"));
    expect((await call(env.server, siteHost(id), "/about/")).status).toBe(503);
  });

  test("when the bucket is down uncached files answer 503 with Retry-After and cached ones keep serving", async () => {
    const { id } = await published();
    expect((await call(env.server, siteHost(id), "/")).status).toBe(200); // now cached
    env.fake.failNext(1000, 503);
    const down = await call(env.server, siteHost(id), "/about/");
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("5");
    expect(down.text).toBe("");
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version one</h1>");
    env.fake.failNext(0);
    expect((await call(env.server, siteHost(id), "/about/")).text).toBe("<h1>about one</h1>");
  });

  test("a stalled bucket does not hang the request", async () => {
    await env.cleanup();
    env = await setupObjectStore({ readTimeoutMs: () => 400 });
    const { id } = await published();
    env.fake.hangNext(1);
    const started = Date.now();
    expect((await call(env.server, siteHost(id), "/")).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("uploads during an outage are a typed 503, leave nothing referenced and succeed on retry", async () => {
    const { id, token } = await createProject(env);
    const encoded = encodeArtifactUpload(SITE_V1);
    env.fake.failNext(1000, 500);
    const failed = await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token));
    expect(failed.status).toBe(503);
    expect(failed.json.error.code).toBe("storage_unavailable");
    expect(failed.headers.get("retry-after")).toBe("10");
    expect(JSON.stringify(failed.json)).not.toMatch(/AKIA|s3cr3t|Signature|127\.0\.0\.1/);
    env.fake.failNext(0);
    expect((await api(env.server, `/v1/projects/${id}/previews`, token, "POST", { digest: encoded.digest, ttlSeconds: 60 })).status).toBe(404);
    expect(await readdir(join(env.storeRoot, ".staging"))).toEqual([]);
    const retried = await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token));
    expect(retried.status).toBe(201);
  });

  test("a damaged blob already in the bucket makes an upload of that content fail closed (never overwritten)", async () => {
    const { id, token } = await createProject(env);
    env.fake.put(blobKey(sha("<h1>version one</h1>")), new TextEncoder().encode("<h1>VERSION ONE</h1>"));
    const failed = await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encodeArtifactUpload(SITE_V1), token));
    expect(failed.status).toBe(503);
    expect(failed.json.error.code).toBe("storage_unavailable");
    expect(new TextDecoder().decode(env.fake.objects.get(blobKey(sha("<h1>version one</h1>")))?.bytes)).toBe("<h1>VERSION ONE</h1>");
    expect(env.internalErrors.length).toBe(1); // an integrity event is logged for the operator
    env.internalErrors.length = 0;
  });

  test("an invalid upload never reaches the bucket", async () => {
    const { id, token } = await createProject(env);
    const encoded = encodeArtifactUpload(SITE_V1);
    const body = new Uint8Array(encoded.body);
    body[body.length - 1] = (body[body.length - 1] as number) ^ 0xff; // flip a byte of the last file
    const reply = await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, uploadInit({ body, contentLength: encoded.contentLength }, token));
    expect(reply.status).toBe(422);
    expect(env.fake.requests).toEqual([]);
  });
});
