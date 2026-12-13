/**
 * Opt-in integration test (`bun run test:s3`) against a REAL S3-compatible server (SeaweedFS in a
 * disposable container, see scripts/run-s3-tests.ts): the backend contract, a multi-MiB blob, the whole
 * static flow over a real socket with `MANYFORGE_BLOB_STORE=s3`, tamper detection in the real bucket,
 * restart with a warm cache, and the migration command. Not part of `bun run test`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BlobBackendError,
  S3BlobBackend,
  blobKey,
  manifestKey,
  openArtifactStore,
  openObjectArtifactStore,
  parseArtifactManifest,
  type ArtifactLimits,
} from "@manyforge/artifacts";
import { loadConfig } from "../config";
import { runMigrateBlobs } from "../migrate-blobs";
import { startServer } from "../server";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, encodeArtifactUpload } from "../upload-format";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`run this through \`bun run test:s3\` (it starts the S3 server and sets ${name})`);
  return value;
}
const endpoint = requireEnv("MANYFORGE_TEST_S3_ENDPOINT");
const bucket = requireEnv("MANYFORGE_TEST_S3_BUCKET");
const accessKeyId = requireEnv("MANYFORGE_TEST_S3_ACCESS_KEY_ID");
const secretAccessKey = requireEnv("MANYFORGE_TEST_S3_SECRET_ACCESS_KEY");

const MIB = 1024 * 1024;
const MGMT = "manage.forge.example";
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const backend = (over: Partial<ConstructorParameters<typeof S3BlobBackend>[0]> = {}) =>
  new S3BlobBackend({ endpoint, bucket, region: "auto", accessKeyId, secretAccessKey, ...over });

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-s3real-")));
  await chmod(dir, 0o700);
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** The bucket is created by the first PUT on SeaweedFS (S3 would need CreateBucket; R2's bucket exists). */
beforeAll(async () => {
  await backend().putIfAbsent(`test-init/${randomBytes(6).toString("hex")}`, new Blob(["init"]));
});

/** An unconditional signed PUT, as a hostile or buggy writer of the bucket would do (the store never does this). */
async function overwrite(key: string, bytes: Uint8Array): Promise<void> {
  const client = new Bun.S3Client({ endpoint, bucket, region: "auto", accessKeyId, secretAccessKey });
  const response = await fetch(client.file(key).presign({ method: "PUT", expiresIn: 60 }), { method: "PUT", body: bytes });
  expect(response.status).toBe(200);
}

describe("backend contract on a real S3 server", () => {
  test("put, head, get; a second put reports `exists` and keeps the first bytes", async () => {
    const s3 = backend();
    const key = `test-contract/${randomBytes(8).toString("hex")}`;
    expect(await s3.putIfAbsent(key, new Blob(["first"]))).toBe("created");
    expect(await s3.putIfAbsent(key, new Blob(["second"]))).toBe("exists");
    const head = await s3.head(key);
    expect(head?.size).toBe(5);
    expect(head?.etag).toBe(createHash("md5").update("first").digest("hex")); // single-part ETag is the MD5
    expect(await new Response((await s3.get(key)).stream).text()).toBe("first");
  });

  test("missing objects, bad credentials and a missing bucket are told apart", async () => {
    const s3 = backend();
    expect(await s3.head("test-contract/absent")).toBeUndefined();
    await expect(s3.get("test-contract/absent")).rejects.toMatchObject({ kind: "not-found" });
    await expect(backend({ secretAccessKey: "definitely-the-wrong-secret" }).head("x/y")).rejects.toMatchObject({ kind: "denied", status: 403 });
    await expect(backend({ accessKeyId: "AKIAUNKNOWNUNKNOWN" }).head("x/y")).rejects.toMatchObject({ kind: "denied" });
    await s3.probe();
    await expect(backend({ bucket: "no-such-bucket-here" }).probe()).rejects.toBeInstanceOf(BlobBackendError);
    await expect(backend({ secretAccessKey: "definitely-the-wrong-secret" }).probe()).rejects.toMatchObject({ kind: "denied" });
  });

  test("a stalled endpoint is cut off by the deadline", async () => {
    const hole = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {} } });
    try {
      const started = Date.now();
      await expect(backend({ endpoint: `http://127.0.0.1:${hole.port}`, retries: 0 }).head("x/y", { timeoutMs: 400 })).rejects.toMatchObject({ kind: "unavailable" });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      hole.stop(true);
    }
  });
});

describe("object artifact store on a real S3 server", () => {
  const limits: ArtifactLimits = { maxEntries: 50, maxTotalBytes: 200 * MIB, maxFileBytes: 64 * MIB, maxPathBytes: 200 };

  test("a 20 MiB blob is uploaded, verified (MD5 ETag) and read back through the verifying cache", async () => {
    const root = await tempDir();
    const store = await openObjectArtifactStore({ root, limits, backend: backend() });
    const big = new Uint8Array(randomBytes(20 * MIB));
    const manifest = { version: 1, entries: [{ path: "video.bin", size: big.length, sha256: sha(big) }] };
    const chunks = Array.from({ length: 20 }, (_, i) => big.subarray(i * MIB, (i + 1) * MIB));
    const result = await store.commit({ projectId: "proj-big", manifest, files: [{ path: "video.bin", chunks }] });
    expect(result.created).toBe(true);
    const again = await store.commit({ projectId: "proj-big", manifest, files: [{ path: "video.bin", chunks }] });
    expect(again.created).toBe(false);
    const descriptor = await store.lookup("proj-big", result.artifact.digest);
    const entry = descriptor?.manifest.entries[0];
    if (descriptor === undefined || entry === undefined) throw new Error("not committed");
    const bytes = new Uint8Array(await (await (await store.open(descriptor, entry)).body()).arrayBuffer());
    expect(sha(bytes)).toBe(entry.sha256);
    // Corrupt it in the real bucket (same size): the next cold read refuses to serve it.
    const tampered = new Uint8Array(big);
    tampered[1234] = (tampered[1234] as number) ^ 0xff;
    await overwrite(blobKey(entry.sha256), tampered);
    await rm(join(root, "blob-cache"), { recursive: true });
    const cold = await openObjectArtifactStore({ root, limits, backend: backend() });
    await expect((await cold.open(descriptor, entry)).body()).rejects.toMatchObject({ code: "blob-corrupt" });
    expect(await readdir(join(root, "blob-cache"))).toEqual([".tmp"]);
  });
});

describe("the server over a real socket and a real S3 server", () => {
  const env = (dataRoot: string) => ({
    MANYFORGE_MODE: "static-artifact-only",
    MANYFORGE_DATA_ROOT: dataRoot,
    MANYFORGE_MANAGEMENT_HOST: MGMT,
    MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
    MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
    MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
    MANYFORGE_LISTEN_PORT: "8080",
    MANYFORGE_BLOB_STORE: "s3",
    MANYFORGE_S3_ENDPOINT: endpoint,
    MANYFORGE_S3_BUCKET: bucket,
    MANYFORGE_S3_ACCESS_KEY_ID: accessKeyId,
    MANYFORGE_S3_SECRET_ACCESS_KEY: secretAccessKey,
    MANYFORGE_BLOB_CACHE_BYTES: String(64 * MIB),
  });
  const unique = () => randomBytes(6).toString("hex");

  test("upload, preview, publish, rollback; cache survives a restart; tampering is a 503; migration is verified", async () => {
    const dataRoot = await tempDir();
    await mkdir(join(dataRoot, "store"), { mode: 0o700 });
    const tag = unique();
    const V1 = { "index.html": `<h1>one ${tag}</h1>`, "_astro/a.css": `body{--t:"${tag}"}`, "pic.bin": new Uint8Array(randomBytes(3 * MIB)) };
    const V2 = { ...V1, "index.html": `<h1>two ${tag}</h1>` };

    const config = () => ({ ...loadConfig(env(dataRoot)), listenPort: 0 });
    let printed: string[] = [];
    let running = await startServer(config(), { print: (text) => printed.push(text) });
    const via = (host: string, path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${running.port}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as object), host } });
    const adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
    try {
      const created = (await (await via(MGMT, "/v1/projects", { method: "POST", headers: { authorization: `Bearer ${adminToken}` } })).json()) as { id: string; token: string };
      const site = `prj-${created.id.slice(4)}.forge-sites.example`;
      const authed = { authorization: `Bearer ${created.token}` };
      const upload = async (files: Record<string, string | Uint8Array>) => {
        const encoded = encodeArtifactUpload(files);
        const reply = await via(MGMT, `/v1/projects/${created.id}/artifacts`, {
          method: "POST",
          body: encoded.body,
          headers: { ...authed, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(encoded.contentLength) },
        });
        expect(reply.status).toBe(201);
        return encoded.digest;
      };
      const json = (method: string, path: string, body: unknown) =>
        via(MGMT, path, { method, body: JSON.stringify(body), headers: { ...authed, "content-type": "application/json" } });

      const d1 = await upload(V1);
      const p1 = (await (await json("POST", `/v1/projects/${created.id}/previews`, { digest: d1, ttlSeconds: 600 })).json()) as { accessUrl: string };
      const access = new URL(p1.accessUrl);
      const exchange = await via(access.host, `${access.pathname}${access.search}`);
      expect(exchange.status).toBe(303);
      const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
      expect(await (await via(access.host, "/", { headers: { cookie } })).text()).toBe(V1["index.html"]);
      expect((await json("POST", `/v1/projects/${created.id}/publish`, { digest: d1, expectedCurrentDigest: null })).status).toBe(200);
      expect(await (await via(site, "/")).text()).toBe(V1["index.html"]);
      const pic = new Uint8Array(await (await via(site, "/pic.bin")).arrayBuffer());
      expect(sha(pic)).toBe(sha(V1["pic.bin"]));

      const d2 = await upload(V2);
      await json("POST", `/v1/projects/${created.id}/previews`, { digest: d2, ttlSeconds: 600 });
      expect((await json("POST", `/v1/projects/${created.id}/publish`, { digest: d2, expectedCurrentDigest: d1 })).status).toBe(200);
      expect(await (await via(site, "/")).text()).toBe(V2["index.html"]);
      expect((await json("POST", `/v1/projects/${created.id}/rollback`, { toDigest: d1, expectedCurrentDigest: d2 })).status).toBe(200);
      expect(await (await via(site, "/")).text()).toBe(V1["index.html"]);

      // Only scratch and cache on local disk: no artifact tree.
      expect((await readdir(join(dataRoot, "store"))).sort()).toEqual([".staging", "blob-cache"]);

      // Restart: the cache on disk is reused (no bucket round trip needed for a cached file).
      await running.stop();
      printed = [];
      running = await startServer(config(), { print: (text) => printed.push(text) });
      expect(await (await via(site, "/")).text()).toBe(V1["index.html"]);

      // Corrupt a blob in the real bucket and cold-start: 503, never the tampered bytes.
      const target = parseArtifactManifest({ version: 1, entries: Object.entries(V1).map(([path, body]) => ({ path, size: typeof body === "string" ? new TextEncoder().encode(body).length : body.length, sha256: sha(body) })) }, { maxEntries: 50, maxTotalBytes: 1e9, maxFileBytes: 1e9, maxPathBytes: 200 });
      expect(target.digest).toBe(d1);
      const css = V1["_astro/a.css"];
      const evil = new TextEncoder().encode(css.toUpperCase());
      expect(evil.length).toBe(new TextEncoder().encode(css).length);
      await overwrite(blobKey(sha(css)), evil);
      await running.stop();
      await rm(join(dataRoot, "store", "blob-cache"), { recursive: true });
      running = await startServer(config(), { print: (text) => printed.push(text) });
      const refused = await via(site, "/_astro/a.css");
      expect(refused.status).toBe(503);
      expect(await refused.text()).toBe("");
      expect(await (await via(site, "/")).text()).toBe(V1["index.html"]); // the rest of the site still serves
      expect(await readdir(join(dataRoot, "store", "blob-cache"))).not.toContain(sha(css));
    } finally {
      await running.stop();
    }
  });

  test("migrate-blobs copies a local artifact tree to the real bucket and a second run changes nothing", async () => {
    const dataRoot = await tempDir();
    const storeRoot = join(dataRoot, "store");
    await mkdir(storeRoot, { mode: 0o700 });
    const limits: ArtifactLimits = { maxEntries: 50, maxTotalBytes: 100 * MIB, maxFileBytes: 64 * MIB, maxPathBytes: 200 };
    const local = await openArtifactStore({ root: storeRoot, limits });
    const tag = unique();
    const files: Record<string, string> = { "index.html": `<p>${tag}</p>`, "sub/page.html": `<p>sub ${tag}</p>`, "empty.txt": "" };
    const manifest = { version: 1, entries: Object.entries(files).map(([path, body]) => ({ path, size: new TextEncoder().encode(body).length, sha256: sha(body) })) };
    const { artifact } = await local.commit({
      projectId: "proj-migrate",
      manifest,
      files: Object.entries(files).map(([path, body]) => ({ path, chunks: body === "" ? [] : [new TextEncoder().encode(body)] })),
    });

    const lines: string[] = [];
    const first = await runMigrateBlobs({ env: env(dataRoot), args: [], log: (line) => lines.push(line), limits });
    expect(first).toBe(0);
    expect(lines.join("\n")).toContain("1 migrated");
    const reader = await openObjectArtifactStore({ root: await tempDir(), limits, backend: backend() });
    const descriptor = await reader.lookup("proj-migrate", artifact.digest);
    expect(descriptor?.manifest.digest).toBe(artifact.digest);
    expect(await reader.verifyBlobs(descriptor as NonNullable<typeof descriptor>)).toEqual([]);
    expect(await backend().head(manifestKey("proj-migrate", artifact.digest))).toBeDefined();

    const again: string[] = [];
    expect(await runMigrateBlobs({ env: env(dataRoot), args: [], log: (line) => again.push(line), limits })).toBe(0);
    expect(again.join("\n")).toContain("1 already in the bucket");
    expect((await readdir(join(storeRoot, "artifacts", "proj-migrate", artifact.digest))).sort()).toEqual(["manifest.json", "serve"]); // untouched
  });
});
