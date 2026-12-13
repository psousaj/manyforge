import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeS3, type FakeS3 } from "@manyforge/artifacts/test-support";
import { ConfigError, loadConfig, startServer } from "./index";
import { openConfiguredArtifactStore } from "./blob-store";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, encodeArtifactUpload } from "./upload-format";

const GOOD_ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
};
const KEY_ID = "0123456789abcdef0123456789abcdef";
const SECRET = "Zm9vYmFyYmF6cXV4c2VjcmV0c2VjcmV0c2VjcmV0MTIzNDU2";
const S3_ENV = {
  ...GOOD_ENV,
  MANYFORGE_BLOB_STORE: "s3",
  MANYFORGE_S3_ENDPOINT: "https://8a1dfd89d3afdcf974dc71a68dffd2b5.r2.cloudflarestorage.com",
  MANYFORGE_S3_BUCKET: "manyforge-artifacts",
  MANYFORGE_S3_ACCESS_KEY_ID: KEY_ID,
  MANYFORGE_S3_SECRET_ACCESS_KEY: SECRET,
};

function problemsOf(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("MANYFORGE_BLOB_STORE", () => {
  test("defaults to the filesystem: no blobStore in the config", () => {
    expect(loadConfig(GOOD_ENV).blobStore).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_BLOB_STORE: "fs" }).blobStore).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_BLOB_STORE: "" }).blobStore).toBeUndefined();
  });

  test("s3 mode parses endpoint, bucket, region (default auto) and the default 1 GiB cache", () => {
    const blob = loadConfig(S3_ENV).blobStore;
    expect(blob).toMatchObject({
      endpoint: "https://8a1dfd89d3afdcf974dc71a68dffd2b5.r2.cloudflarestorage.com",
      bucket: "manyforge-artifacts",
      region: "auto",
      cacheBytes: 1024 * 1024 * 1024,
    });
    expect(blob?.accessKeyId).toBe(KEY_ID);
    expect(blob?.secretAccessKey).toBe(SECRET);
    const custom = loadConfig({
      ...S3_ENV,
      MANYFORGE_S3_ENDPOINT: "https://example.r2.cloudflarestorage.com/",
      MANYFORGE_S3_REGION: "eu-west-1",
      MANYFORGE_BLOB_CACHE_BYTES: "268435456",
    }).blobStore;
    expect(custom).toMatchObject({ endpoint: "https://example.r2.cloudflarestorage.com", region: "eu-west-1", cacheBytes: 268_435_456 });
  });

  test("the credentials are not enumerable: logging or serializing the config cannot leak them", () => {
    const config = loadConfig(S3_ENV);
    for (const text of [JSON.stringify(config), JSON.stringify(config.blobStore), Bun.inspect(config), Bun.inspect(config.blobStore), String(Object.values(config.blobStore as object))]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(KEY_ID);
    }
    expect(Object.keys(config.blobStore as object).sort()).toEqual(["bucket", "cacheBytes", "endpoint", "region"]);
  });

  test("every s3 variable is required in s3 mode, by name", () => {
    for (const name of ["MANYFORGE_S3_ENDPOINT", "MANYFORGE_S3_BUCKET", "MANYFORGE_S3_ACCESS_KEY_ID", "MANYFORGE_S3_SECRET_ACCESS_KEY"]) {
      const env: Record<string, string | undefined> = { ...S3_ENV };
      delete env[name];
      expect(problemsOf(env)).toEqual([`${name} is required when MANYFORGE_BLOB_STORE=s3`]);
      env[name] = "";
      expect(problemsOf(env)).toEqual([`${name} is required when MANYFORGE_BLOB_STORE=s3`]);
    }
  });

  test("s3 settings without MANYFORGE_BLOB_STORE=s3 are refused instead of silently ignored", () => {
    expect(problemsOf({ ...GOOD_ENV, MANYFORGE_S3_BUCKET: "manyforge-artifacts" })).toEqual(["MANYFORGE_S3_BUCKET requires MANYFORGE_BLOB_STORE=s3"]);
    expect(problemsOf({ ...GOOD_ENV, MANYFORGE_BLOB_CACHE_BYTES: "100000000" })).toEqual(["MANYFORGE_BLOB_CACHE_BYTES requires MANYFORGE_BLOB_STORE=s3"]);
  });

  test("an unknown store kind and unknown MANYFORGE_S3_* names are rejected", () => {
    expect(problemsOf({ ...GOOD_ENV, MANYFORGE_BLOB_STORE: "gcs" })).toEqual(['MANYFORGE_BLOB_STORE must be "fs" (the default) or "s3"']);
    expect(problemsOf({ ...S3_ENV, MANYFORGE_S3_SECRET: "x" })).toEqual(["MANYFORGE_S3_SECRET is not a known setting"]);
    expect(problemsOf({ ...S3_ENV, MANYFORGE_S3_TOKEN: "x" })).toEqual(["MANYFORGE_S3_TOKEN is not a known setting"]);
  });

  test("invalid values are named but never echoed", () => {
    const hostile = "https://user:p4ssw0rd-hunter2@evil.example/bucket?X-Amz-Signature=deadbeef";
    const cases: Array<[string, string, string]> = [
      ["MANYFORGE_S3_ENDPOINT", hostile, "MANYFORGE_S3_ENDPOINT must be an origin"],
      ["MANYFORGE_S3_ENDPOINT", "http://r2.example.com", "MANYFORGE_S3_ENDPOINT must be an origin"],
      ["MANYFORGE_S3_ENDPOINT", "https://example.com/path", "MANYFORGE_S3_ENDPOINT must be an origin"],
      ["MANYFORGE_S3_ENDPOINT", "not a url", "MANYFORGE_S3_ENDPOINT must be an origin"],
      ["MANYFORGE_S3_BUCKET", "Bad_Bucket", "MANYFORGE_S3_BUCKET must be a bucket name"],
      ["MANYFORGE_S3_BUCKET", "a..b", "MANYFORGE_S3_BUCKET must be a bucket name"],
      ["MANYFORGE_S3_REGION", "EU WEST", "MANYFORGE_S3_REGION must be a region name"],
      ["MANYFORGE_S3_ACCESS_KEY_ID", "short", "MANYFORGE_S3_ACCESS_KEY_ID is not a valid"],
      ["MANYFORGE_S3_ACCESS_KEY_ID", "key/with/slashes/1234", "MANYFORGE_S3_ACCESS_KEY_ID is not a valid"],
      ["MANYFORGE_S3_SECRET_ACCESS_KEY", "has spaces in it secret", "MANYFORGE_S3_SECRET_ACCESS_KEY is not a valid"],
      ["MANYFORGE_S3_SECRET_ACCESS_KEY", "tiny", "MANYFORGE_S3_SECRET_ACCESS_KEY is not a valid"],
      ["MANYFORGE_BLOB_CACHE_BYTES", "1gb", "MANYFORGE_BLOB_CACHE_BYTES must be an integer"],
      ["MANYFORGE_BLOB_CACHE_BYTES", "1000", "MANYFORGE_BLOB_CACHE_BYTES must be an integer"],
      ["MANYFORGE_BLOB_CACHE_BYTES", "-5", "MANYFORGE_BLOB_CACHE_BYTES must be an integer"],
    ];
    for (const [name, value, expected] of cases) {
      const problems = problemsOf({ ...S3_ENV, [name]: value });
      expect(problems.length).toBe(1);
      expect(problems[0]).toContain(expected);
      for (const leak of [value, "p4ssw0rd", "hunter2", "deadbeef", KEY_ID, SECRET]) {
        if (leak.length > 4) expect(problems.join("\n")).not.toContain(leak);
      }
    }
    // A hostile value in the secret never appears in the thrown error text either.
    try {
      loadConfig({ ...S3_ENV, MANYFORGE_S3_SECRET_ACCESS_KEY: "bad secret with spaces" });
    } catch (error) {
      expect((error as Error).message).not.toContain("bad secret");
    }
  });

  test("http is allowed for a loopback endpoint (local S3-compatible servers) and nowhere else", () => {
    expect(loadConfig({ ...S3_ENV, MANYFORGE_S3_ENDPOINT: "http://127.0.0.1:9000" }).blobStore?.endpoint).toBe("http://127.0.0.1:9000");
    expect(loadConfig({ ...S3_ENV, MANYFORGE_S3_ENDPOINT: "http://localhost:9000" }).blobStore?.endpoint).toBe("http://localhost:9000");
    expect(problemsOf({ ...S3_ENV, MANYFORGE_S3_ENDPOINT: "http://192.168.1.10:9000" }).length).toBe(1);
  });

  test("problems of several kinds are all reported, still without values", () => {
    const problems = problemsOf({ ...S3_ENV, MANYFORGE_S3_BUCKET: "X", MANYFORGE_S3_ACCESS_KEY_ID: "k" });
    expect(problems.length).toBe(2);
    expect(problems.join("\n")).not.toContain(SECRET);
  });
});

describe("opening the configured store", () => {
  let fake: FakeS3 | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
  async function dir(): Promise<string> {
    const path = await realpath(await mkdtemp(join(tmpdir(), "manyforge-blobstore-")));
    await chmod(path, 0o700);
    dirs.push(path);
    return path;
  }
  const configFor = (endpoint: string, overrides: Record<string, string> = {}) =>
    loadConfig({
      ...S3_ENV,
      MANYFORGE_S3_ENDPOINT: endpoint,
      MANYFORGE_S3_BUCKET: "artifacts",
      MANYFORGE_S3_ACCESS_KEY_ID: "AKIATESTKEYID123456",
      MANYFORGE_S3_SECRET_ACCESS_KEY: "s3cr3t-s3cr3t-s3cr3t-value",
      MANYFORGE_BLOB_CACHE_BYTES: String(64 * 1024 * 1024),
      ...overrides,
    });
  const start = () => startFake();
  const startFake = () => (fake = startFakeS3({ bucket: "artifacts", accessKeyId: "AKIATESTKEYID123456", secretAccessKey: "s3cr3t-s3cr3t-s3cr3t-value" }));

  test("wrong credentials refuse the start with a message that names variables, not values", async () => {
    const s3 = start();
    const config = configFor(s3.endpoint, { MANYFORGE_S3_SECRET_ACCESS_KEY: "another-wrong-secret-value" });
    let message = "";
    try {
      await openConfiguredArtifactStore(config, await dir(), limits);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("refused the credentials");
    expect(message).toContain("MANYFORGE_S3_SECRET_ACCESS_KEY");
    for (const leak of ["another-wrong-secret-value", "s3cr3t-s3cr3t", "AKIATESTKEYID123456", s3.endpoint, "Signature"]) expect(message).not.toContain(leak);
  });

  test("a wrong bucket name refuses the start", async () => {
    const s3 = start();
    const config = configFor(s3.endpoint, { MANYFORGE_S3_BUCKET: "other-bucket" });
    await expect(openConfiguredArtifactStore(config, await dir(), limits)).rejects.toThrow(/bucket does not exist/);
  });

  test("an unreachable endpoint only warns: cached sites must keep serving", async () => {
    const lines: string[] = [];
    const runtime = await openConfiguredArtifactStore(configFor("http://127.0.0.1:1"), await dir(), limits, { log: (line) => lines.push(line), probeTimeoutMs: 500 });
    expect(lines.join("\n")).toContain("not reachable at startup");
    expect(lines.join("\n")).not.toContain("127.0.0.1");
    expect(runtime.description).toContain("object storage");
  });

  test("a good configuration opens the object store; a cache below the largest admissible file is refused", async () => {
    const s3 = start();
    const runtime = await openConfiguredArtifactStore(configFor(s3.endpoint), await dir(), limits);
    expect(runtime.description).not.toContain("s3cr3t");
    expect(typeof runtime.store.commit).toBe("function");
    await expect(
      openConfiguredArtifactStore(configFor(s3.endpoint), await dir(), { ...limits, maxFileBytes: 128 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 }),
    ).rejects.toThrow(TypeError);
  });

  test("startServer over a real socket stores the artifact in the bucket, not on disk", async () => {
    const s3 = start();
    const dataRoot = await dir();
    const printed: string[] = [];
    const running = await startServer({ ...configFor(s3.endpoint), dataRoot, listenPort: 0 }, { print: (text) => printed.push(text) });
    try {
      const origin = `http://127.0.0.1:${running.port}`;
      const via = (host: string, path: string, init: RequestInit = {}) =>
        fetch(`${origin}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as object), host } });
      const adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      const MGMT = "manage.forge.example";
      const created = (await (await via(MGMT, "/v1/projects", { method: "POST", headers: { authorization: `Bearer ${adminToken}` } })).json()) as { id: string; token: string };
      const encoded = encodeArtifactUpload({ "index.html": "<h1>from the bucket</h1>" });
      const up = await via(MGMT, `/v1/projects/${created.id}/artifacts`, {
        method: "POST",
        body: encoded.body,
        headers: { authorization: `Bearer ${created.token}`, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(encoded.contentLength) },
      });
      expect(up.status).toBe(201);
      expect([...s3.objects.keys()].some((key) => key.startsWith("blobs/sha256/"))).toBe(true);
      expect((await readdir(join(dataRoot, "store"))).sort()).toEqual([".staging", "blob-cache"]);
    } finally {
      await running.stop();
    }
  });
});
