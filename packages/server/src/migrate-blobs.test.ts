import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobKey, manifestKey, openArtifactStore, parseArtifactManifest, type ArtifactLimits } from "@manyforge/artifacts";
import { startFakeS3, type FakeS3 } from "@manyforge/artifacts/test-support";
import { runMigrateBlobs } from "./migrate-blobs";

const limits: ArtifactLimits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const KEY_ID = "AKIATESTKEYID123456";
const SECRET = "s3cr3t-s3cr3t-s3cr3t-value";
const enc = new TextEncoder();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let dataRoot: string;
let storeRoot: string;
let fake: FakeS3;

const envFor = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: dataRoot,
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
  MANYFORGE_BLOB_STORE: "s3",
  MANYFORGE_S3_ENDPOINT: fake.endpoint,
  MANYFORGE_S3_BUCKET: "artifacts",
  MANYFORGE_S3_ACCESS_KEY_ID: KEY_ID,
  MANYFORGE_S3_SECRET_ACCESS_KEY: SECRET,
  MANYFORGE_BLOB_CACHE_BYTES: String(64 * 1024 * 1024),
  ...overrides,
});

async function run(args: string[] = [], env = envFor()) {
  const lines: string[] = [];
  const code = await runMigrateBlobs({ env, args, log: (line) => lines.push(line), limits });
  return { code, lines, text: lines.join("\n") };
}

type Files = Record<string, string>;
const SITE_A: Files = { "index.html": "<h1>a</h1>", "_astro/x.css": "body{}", "empty.txt": "" };
const SITE_B: Files = { "index.html": "<h1>a</h1>", "other.html": "<p>b</p>" }; // shares a blob with A
async function commitLocal(projectId: string, files: Files) {
  const store = await openArtifactStore({ root: storeRoot, limits });
  const manifest = { version: 1, entries: Object.entries(files).map(([path, body]) => ({ path, size: enc.encode(body).length, sha256: sha(body) })) };
  const { artifact } = await store.commit({
    projectId,
    manifest,
    files: Object.entries(files).map(([path, body]) => ({ path, chunks: body === "" ? [] : [enc.encode(body)] })),
  });
  return artifact;
}
const digestOf = (files: Files) =>
  parseArtifactManifest({ version: 1, entries: Object.entries(files).map(([path, body]) => ({ path, size: enc.encode(body).length, sha256: sha(body) })) }, limits).digest;

beforeEach(async () => {
  dataRoot = await realpath(await mkdtemp(join(tmpdir(), "manyforge-migrate-")));
  await chmod(dataRoot, 0o700);
  storeRoot = join(dataRoot, "store");
  await mkdir(storeRoot, { mode: 0o700 });
  fake = startFakeS3({ bucket: "artifacts", accessKeyId: KEY_ID, secretAccessKey: SECRET });
});
afterEach(async () => {
  await fake.stop();
  await rm(dataRoot, { recursive: true, force: true });
});

describe("migrate-blobs", () => {
  test("copies every local artifact to the bucket, verifies it, deletes nothing and says what can be removed", async () => {
    await commitLocal("proj-1", SITE_A);
    await commitLocal("proj-2", SITE_B);
    const before = await readdir(join(storeRoot, "artifacts", "proj-1", digestOf(SITE_A), "serve"));

    const { code, text } = await run();
    expect(code).toBe(0);
    expect(text).toContain("2 artifact(s): 2 migrated, 0 already in the bucket, 0 pending, 0 failed");
    expect(text).toContain("local files were NOT deleted or modified");
    expect(text).toContain(`rm -rf ${join(storeRoot, "artifacts")}/*`);

    // The bucket holds both manifests and the three distinct blobs (one shared); the local copy is untouched.
    expect(fake.objects.has(manifestKey("proj-1", digestOf(SITE_A)))).toBe(true);
    expect(fake.objects.has(manifestKey("proj-2", digestOf(SITE_B)))).toBe(true);
    const blobs = [...fake.objects.keys()].filter((key) => key.startsWith("blobs/sha256/")).sort();
    expect(blobs).toEqual([...new Set([...Object.values(SITE_A), ...Object.values(SITE_B)])].map((body) => blobKey(sha(body))).sort());
    expect(await readdir(join(storeRoot, "artifacts", "proj-1", digestOf(SITE_A), "serve"))).toEqual(before);
    expect(await readFile(join(storeRoot, "artifacts", "proj-1", digestOf(SITE_A), "serve", "index.html"), "utf8")).toBe("<h1>a</h1>");
    // The command leaves no scratch behind.
    expect((await readdir(storeRoot)).sort()).toEqual([".staging", "artifacts"]);
  });

  test("the migrated artifact is readable through a server in s3 mode (bytes verified)", async () => {
    await commitLocal("proj-1", SITE_A);
    await run();
    const { openObjectArtifactStore, S3BlobBackend } = await import("@manyforge/artifacts");
    const root = await realpath(await mkdtemp(join(tmpdir(), "manyforge-migrated-read-")));
    await chmod(root, 0o700);
    try {
      const store = await openObjectArtifactStore({
        root,
        limits,
        backend: new S3BlobBackend({ endpoint: fake.endpoint, bucket: "artifacts", region: "auto", accessKeyId: KEY_ID, secretAccessKey: SECRET }),
      });
      const descriptor = await store.lookup("proj-1", digestOf(SITE_A));
      if (descriptor === undefined) throw new Error("not migrated");
      for (const [path, body] of Object.entries(SITE_A)) {
        const entry = descriptor.manifest.entries.find((candidate) => candidate.path === path);
        if (entry === undefined) throw new Error("no entry");
        expect(await (await (await store.open(descriptor, entry)).body()).text()).toBe(body);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("is idempotent: a second run uploads nothing and reports everything as already present", async () => {
    await commitLocal("proj-1", SITE_A);
    await run();
    const writes = fake.requests.filter((line) => line.startsWith("PUT")).length;
    const second = await run();
    expect(second.code).toBe(0);
    expect(second.text).toContain("1 artifact(s): 0 migrated, 1 already in the bucket");
    expect(fake.requests.filter((line) => line.startsWith("PUT")).length).toBe(writes);
  });

  test("repairs an artifact whose blob went missing from the bucket", async () => {
    await commitLocal("proj-1", SITE_A);
    await run();
    fake.objects.delete(blobKey(sha("body{}")));
    const again = await run();
    expect(again.code).toBe(0);
    expect(again.text).toContain("1 migrated");
    expect(fake.objects.has(blobKey(sha("body{}")))).toBe(true);
  });

  test("--dry-run changes nothing and lists what would be uploaded", async () => {
    await commitLocal("proj-1", SITE_A);
    const { code, text } = await run(["--dry-run"]);
    expect(code).toBe(0);
    expect(text).toContain("dry run: 1 artifact(s): 0 migrated, 0 already in the bucket, 1 pending, 0 failed");
    expect(text).toContain("nothing was uploaded or changed");
    expect(fake.requests.some((line) => line.startsWith("PUT"))).toBe(false);
  });

  test("a damaged local artifact fails on its own and is never listed as removable; the others still migrate", async () => {
    const bad = await commitLocal("proj-1", SITE_A);
    await commitLocal("proj-2", SITE_B);
    await writeFile(join(bad.serveDirectory, "index.html"), "<h1>X</h1>"); // same size, other bytes: only a re-hash notices
    const { code, text } = await run();
    expect(code).toBe(1);
    expect(text).toContain("1 migrated");
    expect(text).toContain("1 failed");
    expect(text).toContain(`FAILED proj-1/${bad.digest}: digest-mismatch`);
    expect(text).not.toContain(`rm -rf ${join(storeRoot, "artifacts", "proj-1")}`);
    expect(text).toContain(`rm -rf ${join(storeRoot, "artifacts", "proj-2", digestOf(SITE_B))}`);
    expect(fake.objects.has(manifestKey("proj-1", bad.digest))).toBe(false);
  });

  test("an unreachable or refusing bucket fails clearly without echoing credentials", async () => {
    await commitLocal("proj-1", SITE_A);
    const wrong = await run([], envFor({ MANYFORGE_S3_SECRET_ACCESS_KEY: "another-wrong-secret-value" }));
    expect(wrong.code).toBe(2);
    expect(wrong.text).toContain("refused the credentials");
    for (const leak of ["another-wrong-secret-value", SECRET, KEY_ID]) expect(wrong.text).not.toContain(leak);
    expect(fake.objects.size).toBe(0);
  });

  test("configuration problems stop it before anything is read or written", async () => {
    await commitLocal("proj-1", SITE_A);
    const noS3 = await run([], { MANYFORGE_MODE: "static-artifact-only", MANYFORGE_DATA_ROOT: dataRoot });
    expect(noS3.code).toBe(2);
    expect(noS3.text).toContain("MANYFORGE_S3_ENDPOINT is required when MANYFORGE_BLOB_STORE=s3");
    const fsMode = await run([], envFor({ MANYFORGE_BLOB_STORE: "fs" }));
    expect(fsMode.code).toBe(2);
    expect(fsMode.text).toContain('MANYFORGE_BLOB_STORE is "fs"');
    // A one-off container needs no host names or preview secret, and MANYFORGE_BLOB_STORE may be unset.
    const minimal = envFor({ MANYFORGE_BLOB_STORE: undefined, MANYFORGE_MANAGEMENT_HOST: undefined, MANYFORGE_PREVIEW_BASE_DOMAIN: undefined, MANYFORGE_SITE_BASE_DOMAIN: undefined, MANYFORGE_PREVIEW_SECRET: undefined, MANYFORGE_LISTEN_PORT: undefined, MANYFORGE_MODE: undefined });
    expect((await run(["--dry-run"], minimal)).code).toBe(0);
    fake.requests.length = 0; // that run legitimately read the bucket
    const bad = await run([], envFor({ MANYFORGE_S3_BUCKET: "X" }));
    expect(bad.code).toBe(2);
    expect(bad.text).toContain("MANYFORGE_S3_BUCKET must be a bucket name");
    const usage = await run(["--wipe"]);
    expect(usage.code).toBe(2);
    expect(usage.text).toContain("usage:");
    await rm(storeRoot, { recursive: true });
    const noStore = await run();
    expect(noStore.code).toBe(2);
    expect(noStore.text).toContain("no filesystem artifact store");
    expect(fake.requests).toEqual([]);
  });

  test("an empty store is a clean no-op", async () => {
    await mkdir(join(storeRoot, "artifacts"), { recursive: true, mode: 0o700 });
    const { code, text } = await run();
    expect(code).toBe(0);
    expect(text).toContain("0 artifact(s)");
  });
});
