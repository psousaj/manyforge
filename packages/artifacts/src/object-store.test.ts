import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactStoreError,
  S3BlobBackend,
  blobKey,
  manifestKey,
  openObjectArtifactStore,
  parseArtifactManifest,
  type ArtifactFileInput,
  type ArtifactLimits,
  type BlobBackend,
  type ObjectArtifactStore,
} from "./index";
import { startFakeS3, type FakeS3 } from "./fake-s3";
import { listCachedBlobs } from "./blob-cache";

const limits: ArtifactLimits = { maxEntries: 50, maxTotalBytes: 200_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const enc = new TextEncoder();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const PROJECT = "proj-1";
const SECRET = "s3cr3t-s3cr3t-s3cr3t-value";
const KEY_ID = "AKIATESTKEYID123456";

let workDir: string;
let root: string;
let fake: FakeS3;
let store: ObjectArtifactStore;
let integrity: Array<{ key: string; reason: string }>;

const s3Backend = (over: Partial<ConstructorParameters<typeof S3BlobBackend>[0]> = {}) =>
  new S3BlobBackend({
    endpoint: fake.endpoint,
    bucket: fake.bucket,
    region: "auto",
    accessKeyId: KEY_ID,
    secretAccessKey: SECRET,
    retryDelayMs: () => 1,
    retries: 1,
    ...over,
  });
const open = (over: Partial<Parameters<typeof openObjectArtifactStore>[0]> = {}) =>
  openObjectArtifactStore({
    root,
    limits,
    backend: s3Backend(),
    onIntegrityFailure: (failure) => integrity.push(failure),
    ...over,
  });

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-objstore-")));
  root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  fake = startFakeS3({ bucket: "artifacts", accessKeyId: KEY_ID, secretAccessKey: SECRET });
  integrity = [];
  store = await open();
});
afterEach(async () => {
  await fake.stop();
  await rm(workDir, { recursive: true, force: true });
});

type Files = Record<string, string>;
const files: Files = { "index.html": "<h1>hi</h1>", "_astro/app.css": "body{}", "empty.txt": "" };
const manifestOf = (f: Files) => ({
  version: 1,
  entries: Object.entries(f).map(([path, body]) => ({ path, size: enc.encode(body).length, sha256: sha(body) })),
});
const inputs = (f: Files, chunkSize = 4): ArtifactFileInput[] =>
  Object.entries(f).map(([path, body]) => {
    const bytes = enc.encode(body);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.slice(i, i + chunkSize));
    return { path, chunks };
  });
const commit = (f: Files = files, extra: Partial<Parameters<ObjectArtifactStore["commit"]>[0]> = {}, s: ObjectArtifactStore = store) =>
  s.commit({ projectId: PROJECT, manifest: manifestOf(f), files: inputs(f), ...extra });
const digestOf = (f: Files) => parseArtifactManifest(manifestOf(f), limits).digest;
const bodyOf = async (f: Files, path: string, s: ObjectArtifactStore = store) => {
  const descriptor = await s.lookup(PROJECT, digestOf(f));
  const entry = descriptor?.manifest.entries.find((candidate) => candidate.path === path);
  if (descriptor === undefined || entry === undefined) throw new Error("not committed");
  return (await (await s.open(descriptor, entry)).body()).text();
};
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ArtifactStoreError) return e.code;
    throw e;
  }
  throw new Error("expected rejection");
}
const stagingEntries = () => readdir(join(root, ".staging"));
const requests = (pattern: RegExp) => fake.requests.filter((line) => pattern.test(line));
const big = (seed: string, size: number) => seed.repeat(Math.ceil(size / seed.length)).slice(0, size);

describe("commit", () => {
  test("uploads each blob under its content address, then the manifest, and reports created", async () => {
    const result = await commit();
    expect(result.created).toBe(true);
    expect(result.artifact.digest).toBe(digestOf(files));
    expect([...fake.objects.keys()].sort()).toEqual(
      [...new Set(Object.values(files).map((body) => blobKey(sha(body))))].concat(manifestKey(PROJECT, digestOf(files))).sort(),
    );
    expect(await bodyOf(files, "index.html")).toBe("<h1>hi</h1>");
    expect(await bodyOf(files, "empty.txt")).toBe("");
    expect(await stagingEntries()).toEqual([]);
  });

  test("the commit record is written last: the manifest PUT follows every blob PUT", async () => {
    await commit();
    const puts = requests(/^PUT /);
    expect(puts.at(-1)).toContain("manifest.json");
    expect(puts.slice(0, -1).every((line) => line.includes("blobs/sha256/"))).toBe(true);
  });

  test("identical files are uploaded once; a second identical commit uploads nothing and reports created: false", async () => {
    const same: Files = { "a.txt": "same", "b/c.txt": "same", "d.txt": "different" };
    await commit(same);
    expect(requests(/^PUT blobs\//).length).toBe(2);
    const before = fake.requests.length;
    const again = await commit(same);
    expect(again.created).toBe(false);
    expect(fake.requests.slice(before).some((line) => line.startsWith("PUT"))).toBe(false);
  });

  test("manifests are per project: another project cannot see the artifact, blobs are shared", async () => {
    await commit();
    expect(await store.lookup("proj-2", digestOf(files))).toBeUndefined();
    const other = await store.commit({ projectId: "proj-2", manifest: manifestOf(files), files: inputs(files) });
    expect(other.created).toBe(true);
    expect(fake.objects.size).toBe(new Set(Object.values(files).map(sha)).size + 2);
  });

  test("rejects invalid input before anything reaches the bucket", async () => {
    const wrong: Files = { "index.html": "tampered" }; // same length as "original", other bytes
    const cases: Array<[string, () => Promise<unknown>]> = [
      ["digest-mismatch", () => store.commit({ projectId: PROJECT, manifest: manifestOf({ "index.html": "original" }), files: inputs(wrong) })],
      ["size-mismatch", () => store.commit({ projectId: PROJECT, manifest: manifestOf({ "index.html": "short" }), files: inputs({ "index.html": "much longer" }) })],
      ["missing-file", () => store.commit({ projectId: PROJECT, manifest: manifestOf(files), files: inputs(files).slice(1) })],
      ["unexpected-file", () => store.commit({ projectId: PROJECT, manifest: manifestOf({ "a.txt": "a" }), files: inputs({ "a.txt": "a", "b.txt": "b" }) })],
      ["duplicate-file", () => store.commit({ projectId: PROJECT, manifest: manifestOf({ "a.txt": "a" }), files: [...inputs({ "a.txt": "a" }), ...inputs({ "a.txt": "a" })] })],
      ["invalid-project-id", () => store.commit({ projectId: "../x", manifest: manifestOf(files), files: inputs(files) })],
    ];
    for (const [code, run] of cases) expect(await codeOf(run())).toBe(code);
    expect(fake.objects.size).toBe(0);
    expect(fake.requests).toEqual([]);
    expect(await stagingEntries()).toEqual([]);
  });

  test("a crash between the blob uploads and the manifest leaves nothing referenced, and a retry completes", async () => {
    const real = s3Backend();
    let armed = true;
    const crashing: BlobBackend = {
      head: (key, o) => real.head(key, o),
      get: (key, o) => real.get(key, o),
      probe: (o) => real.probe(o),
      putIfAbsent: async (key, body, o) => {
        if (armed && key.endsWith("manifest.json")) throw new Error("process died");
        return real.putIfAbsent(key, body, o);
      },
    };
    const first = await open({ backend: crashing });
    await expect(commit(files, {}, first)).rejects.toThrow("process died");
    // Blobs are there, but no lookup can reach them: the artifact does not exist.
    expect(fake.objects.size).toBe(new Set(Object.values(files).map(sha)).size);
    expect(await first.lookup(PROJECT, digestOf(files))).toBeUndefined();
    expect(await stagingEntries()).toEqual([]);

    armed = false;
    const before = requests(/^PUT blobs\//).length;
    const retry = await commit(files, {}, first);
    expect(retry.created).toBe(true);
    expect(requests(/^PUT blobs\//).length).toBe(before); // existing blobs are verified, not re-uploaded
    expect(await bodyOf(files, "index.html", first)).toBe("<h1>hi</h1>");
  });

  test("storage outages fail the commit as blob-unavailable and leave no artifact and no staging", async () => {
    fake.failNext(100, 503);
    expect(await codeOf(commit())).toBe("blob-unavailable");
    fake.failNext(0);
    expect(await store.lookup(PROJECT, digestOf(files))).toBeUndefined();
    expect(await stagingEntries()).toEqual([]);
  });

  test("an existing object with the wrong bytes under a content address is a conflict and is never overwritten", async () => {
    const bad = enc.encode("0123456789".slice(0, "<h1>hi</h1>".length).padEnd("<h1>hi</h1>".length, "x"));
    fake.put(blobKey(sha("<h1>hi</h1>")), bad);
    expect(await codeOf(commit())).toBe("blob-conflict");
    expect(new TextDecoder().decode(fake.objects.get(blobKey(sha("<h1>hi</h1>")))?.bytes)).toBe(new TextDecoder().decode(bad));
    expect(await store.lookup(PROJECT, digestOf(files))).toBeUndefined();
  });

  test("an existing object of the wrong size is a conflict too", async () => {
    fake.put(blobKey(sha("<h1>hi</h1>")), enc.encode("short"));
    expect(await codeOf(commit())).toBe("blob-conflict");
  });

  test("with opaque ETags (no MD5 to compare) every upload is verified by reading it back", async () => {
    await fake.stop();
    fake = startFakeS3({ bucket: "artifacts", accessKeyId: KEY_ID, secretAccessKey: SECRET, etag: "opaque" });
    store = await open();
    const result = await commit();
    expect(result.created).toBe(true);
    expect(requests(/^GET blobs\//).length).toBe(new Set(Object.values(files).map(sha)).size);
    expect(requests(/^GET .*manifest.json/).length).toBe(1);
    // And a corrupted upload is caught by that read-back.
    const wrong = { "x.txt": "payload-A" };
    fake.put(blobKey(sha("payload-A")), enc.encode("payload-B"));
    expect(await codeOf(commit(wrong))).toBe("blob-conflict");
  });

  test("a cancelled commit uploads no manifest", async () => {
    const controller = new AbortController();
    const abortAfterBlobs: BlobBackend = (() => {
      const real = s3Backend();
      return {
        head: (k, o) => real.head(k, o),
        get: (k, o) => real.get(k, o),
        probe: (o) => real.probe(o),
        putIfAbsent: async (key, body, o) => {
          const outcome = await real.putIfAbsent(key, body, o);
          if (key.startsWith("blobs/")) controller.abort(new Error("cancelled"));
          return outcome;
        },
      };
    })();
    const s = await open({ backend: abortAfterBlobs, uploadConcurrency: 1 });
    await expect(commit(files, { signal: controller.signal }, s)).rejects.toThrow();
    expect([...fake.objects.keys()].some((key) => key.endsWith("manifest.json"))).toBe(false);
    expect(await stagingEntries()).toEqual([]);
  });

  test("stale staging directories from a crashed process are removed at open, fresh and foreign ones are not", async () => {
    const stale = join(root, ".staging", "11111111-1111-4111-8111-111111111111");
    const fresh = join(root, ".staging", "22222222-2222-4222-8222-222222222222");
    const foreign = join(root, ".staging", "keep-me");
    for (const dir of [stale, fresh, foreign]) {
      await mkdir(dir);
      await writeFile(join(dir, "f"), "x");
    }
    const old = new Date(Date.now() - 3_600_000);
    await utimes(stale, old, old);
    await open();
    expect((await stagingEntries()).sort()).toEqual(["22222222-2222-4222-8222-222222222222", "keep-me"]);
  });
});

describe("lookup and open", () => {
  test("lookup validates identifiers and returns undefined for unknown artifacts", async () => {
    expect(await store.lookup(PROJECT, "0".repeat(64))).toBeUndefined();
    expect(await codeOf(store.lookup("../x", "0".repeat(64)))).toBe("invalid-project-id");
    expect(await codeOf(store.lookup(PROJECT, "NOT-HEX"))).toBe("invalid-digest");
  });

  test("a manifest object that is damaged, oversized or for another digest is blob-corrupt", async () => {
    await commit();
    const key = manifestKey(PROJECT, digestOf(files));
    fake.put(key, enc.encode("{not json"));
    expect(await codeOf(store.lookup(PROJECT, digestOf(files)))).toBe("blob-corrupt");
    const otherManifest = JSON.stringify({ version: 1, entries: manifestOf({ "other.txt": "o" }).entries });
    fake.put(key, enc.encode(otherManifest));
    expect(await codeOf(store.lookup(PROJECT, digestOf(files)))).toBe("blob-corrupt");
    expect(integrity.length).toBe(2);
  });

  test("open serves only entries of the descriptor's own manifest", async () => {
    await commit();
    const descriptor = await store.lookup(PROJECT, digestOf(files));
    if (descriptor === undefined) throw new Error("missing");
    const foreign = { path: "index.html", size: 5, sha256: sha("other") };
    expect(await codeOf(store.open(descriptor, foreign))).toBe("invalid-input");
    expect(await codeOf(store.open(descriptor, { path: "nope.txt", size: 1, sha256: sha("x") }))).toBe("invalid-input");
  });

  test("a blob is fetched once; later reads come from the local cache", async () => {
    await commit();
    await bodyOf(files, "index.html");
    const gets = requests(/^GET blobs\//).length;
    expect(await bodyOf(files, "index.html")).toBe("<h1>hi</h1>");
    expect(requests(/^GET blobs\//).length).toBe(gets);
  });

  test("HEAD-style opens never touch the bucket for the bytes", async () => {
    await commit();
    const descriptor = await store.lookup(PROJECT, digestOf(files));
    const entry = descriptor?.manifest.entries.find((candidate) => candidate.path === "index.html");
    if (descriptor === undefined || entry === undefined) throw new Error("missing");
    const before = requests(/^GET blobs\//).length;
    await store.open(descriptor, entry); // never calls body()
    expect(requests(/^GET blobs\//).length).toBe(before);
  });

  test("concurrent reads of one blob share a single fetch", async () => {
    await commit();
    const descriptor = await store.lookup(PROJECT, digestOf(files));
    const entry = descriptor?.manifest.entries.find((candidate) => candidate.path === "index.html");
    if (descriptor === undefined || entry === undefined) throw new Error("missing");
    fake.latencyMs = 50;
    const texts = await Promise.all(Array.from({ length: 10 }, async () => (await (await store.open(descriptor, entry)).body()).text()));
    expect(new Set(texts)).toEqual(new Set(["<h1>hi</h1>"]));
    expect(requests(/^GET blobs\//).length).toBe(1);
  });

  test("the cache survives a restart and drops temporary and foreign files", async () => {
    await commit();
    await bodyOf(files, "index.html");
    await mkdir(join(root, "blob-cache", ".tmp"), { recursive: true });
    await writeFile(join(root, "blob-cache", ".tmp", "partial"), "half");
    await writeFile(join(root, "blob-cache", "not-a-hash"), "junk");
    const reopened = await open();
    expect((await readdir(join(root, "blob-cache"))).sort()).toEqual([".tmp", sha("<h1>hi</h1>")]);
    expect(await readdir(join(root, "blob-cache", ".tmp"))).toEqual([]);
    const gets = requests(/^GET blobs\//).length;
    expect(await bodyOf(files, "index.html", reopened)).toBe("<h1>hi</h1>");
    expect(requests(/^GET blobs\//).length).toBe(gets);
  });

  test("a cached file altered locally is refetched, not trusted", async () => {
    await commit();
    await bodyOf(files, "index.html");
    await writeFile(join(root, "blob-cache", sha("<h1>hi</h1>")), "short");
    const gets = requests(/^GET blobs\//).length;
    expect(await bodyOf(files, "index.html")).toBe("<h1>hi</h1>");
    expect(requests(/^GET blobs\//).length).toBe(gets + 1);
  });
});

describe("verification on read", () => {
  const first = "<h1>hi</h1>";
  const entryFor = async (path = "index.html") => {
    const descriptor = await store.lookup(PROJECT, digestOf(files));
    const entry = descriptor?.manifest.entries.find((candidate) => candidate.path === path);
    if (descriptor === undefined || entry === undefined) throw new Error("missing");
    return { descriptor, entry };
  };

  test("an object with the right size but other bytes is blob-corrupt, reported, and never cached", async () => {
    await commit();
    fake.tamper(blobKey(sha(first)), enc.encode("<h1>HI</h1>"));
    const { descriptor, entry } = await entryFor();
    expect(await codeOf((await store.open(descriptor, entry)).body())).toBe("blob-corrupt");
    expect(integrity).toEqual([{ key: blobKey(sha(first)), reason: "hash" }]);
    expect(await listCachedBlobs(join(root, "blob-cache"))).toEqual([]);
    expect(store.cacheStats().cachedBytes).toBe(0);
    expect(await readdir(join(root, "blob-cache", ".tmp"))).toEqual([]);
  });

  test("a truncated, extended or missing object is blob-corrupt as well", async () => {
    await commit();
    const { descriptor, entry } = await entryFor();
    const key = blobKey(sha(first));
    for (const [bytes, reason] of [
      [enc.encode("<h1>hi"), "size"],
      [enc.encode("<h1>hi</h1> and more"), "size"],
    ] as const) {
      fake.put(key, bytes);
      expect(await codeOf((await store.open(descriptor, entry)).body())).toBe("blob-corrupt");
      expect(integrity.at(-1)).toEqual({ key, reason });
    }
    fake.objects.delete(key);
    expect(await codeOf((await store.open(descriptor, entry)).body())).toBe("blob-corrupt");
    expect(integrity.at(-1)).toEqual({ key, reason: "missing" });
    expect(await listCachedBlobs(join(root, "blob-cache"))).toEqual([]);
  });

  test("a good object is served again once the bucket is repaired", async () => {
    await commit();
    const key = blobKey(sha(first));
    fake.tamper(key, enc.encode("<h1>HI</h1>"));
    const { descriptor, entry } = await entryFor();
    await expect((await store.open(descriptor, entry)).body()).rejects.toBeInstanceOf(ArtifactStoreError);
    fake.put(key, enc.encode(first));
    expect(await (await (await store.open(descriptor, entry)).body()).text()).toBe(first);
  });

  test("an unreachable or failing bucket is blob-unavailable, never partial content", async () => {
    await commit();
    const { descriptor, entry } = await entryFor();
    fake.failNext(100, 503);
    expect(await codeOf((await store.open(descriptor, entry)).body())).toBe("blob-unavailable");
    fake.failNext(0);
    expect(await listCachedBlobs(join(root, "blob-cache"))).toEqual([]);
    expect(await (await (await store.open(descriptor, entry)).body()).text()).toBe(first);
  });

  test("a bucket that stalls is cut off by the read deadline", async () => {
    await commit();
    const quick = await open({ readTimeoutMs: () => 300, backend: s3Backend({ retries: 0 }) });
    const descriptor = await quick.lookup(PROJECT, digestOf(files));
    const entry = descriptor?.manifest.entries.find((candidate) => candidate.path === "index.html");
    if (descriptor === undefined || entry === undefined) throw new Error("missing");
    fake.hangNext(1);
    const started = Date.now();
    expect(await codeOf((await quick.open(descriptor, entry)).body())).toBe("blob-unavailable");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("bad credentials surface as blob-unavailable and never in the message", async () => {
    await commit();
    const wrongSecret = "wrong-wrong-wrong-wrong";
    const denied = await open({ backend: s3Backend({ secretAccessKey: wrongSecret }) });
    const outcomes: unknown[] = [];
    for (const run of [() => denied.lookup(PROJECT, digestOf(files)), () => commit(files, {}, denied)]) {
      try {
        await run();
      } catch (error) {
        outcomes.push(error);
      }
    }
    expect(outcomes.length).toBe(2);
    for (const error of outcomes) {
      expect((error as ArtifactStoreError).code).toBe("blob-unavailable");
      const text = JSON.stringify({ m: (error as Error).message, s: (error as Error).stack, c: String((error as Error).cause) });
      for (const secret of [SECRET, wrongSecret, KEY_ID, "Signature", "Credential"]) expect(text).not.toContain(secret);
    }
  });
});

describe("cache bounds", () => {
  // Three distinct 20 KB files in separate artifacts; the budget holds two.
  const A = big("a", 20_000);
  const B = big("b", 20_000);
  const C = big("c", 20_000);
  const BUDGET = 50_000;
  let small: ObjectArtifactStore;
  const read = async (body: string) => {
    const descriptor = await small.lookup(PROJECT, digestOf({ "f.bin": body }));
    const entry = descriptor?.manifest.entries[0];
    if (descriptor === undefined || entry === undefined) throw new Error("missing");
    return (await (await small.open(descriptor, entry)).body()).text();
  };
  beforeEach(async () => {
    small = await open({ cacheBytes: BUDGET });
    for (const body of [A, B, C]) await commit({ "f.bin": body }, {}, small);
  });

  test("least recently used blobs are evicted and the budget is never exceeded", async () => {
    await read(A);
    await read(B);
    await read(A); // A is now more recent than B
    await read(C); // evicts B, not A
    expect((await listCachedBlobs(join(root, "blob-cache"))).sort()).toEqual([sha(A), sha(C)].sort());
    expect(small.cacheStats().cachedBytes).toBe(40_000);
    const gets = requests(/^GET blobs\//).length;
    await read(A);
    await read(C);
    expect(requests(/^GET blobs\//).length).toBe(gets); // hits
    await read(B); // evicted earlier: refetched, verified again
    expect(requests(/^GET blobs\//).length).toBe(gets + 1);
    expect(small.cacheStats().cachedBytes).toBeLessThanOrEqual(BUDGET);
  });

  test("concurrent fetches wait for budget instead of exceeding it", async () => {
    fake.latencyMs = 40;
    let peak = 0;
    const watch = setInterval(() => {
      const { cachedBytes, reservedBytes } = small.cacheStats();
      peak = Math.max(peak, cachedBytes + reservedBytes);
    }, 5);
    // Six readers over a budget that holds two blobs: a waiting fetch evicts the oldest entry as soon as an
    // earlier fetch completes, and that entry's reader may not have opened its file yet. ADR 0011 documents this
    // residual race: that one read fails with ENOENT (never with wrong bytes) and the client reads again. The
    // reader below does exactly that, for that error only, so the outcome no longer depends on scheduling; every
    // assertion about the budget is unchanged.
    let retried = 0;
    const readAgainOnEviction = async (body: string): Promise<string> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await read(body);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 50) throw error;
          retried++;
        }
      }
    };
    let texts: string[];
    try {
      texts = await Promise.all([A, B, C, A, B, C].map((body) => readAgainOnEviction(body)));
    } finally {
      clearInterval(watch);
    }
    expect(texts).toEqual([A, B, C, A, B, C]);
    expect(retried).toBeLessThan(50); // a rare event, not the mechanism
    expect(peak).toBeLessThanOrEqual(BUDGET);
    const stats = small.cacheStats();
    expect(stats.reservedBytes).toBe(0);
    expect(stats.cachedBytes).toBeLessThanOrEqual(BUDGET);
  });

  test("a restart evicts an over-budget cache down to the budget, oldest first", async () => {
    for (const body of [A, B]) await read(body);
    await utimes(join(root, "blob-cache", sha(A)), new Date(1_000), new Date(1_000));
    const tight = await open({ cacheBytes: 50_000 });
    expect(tight.cacheStats().cachedBytes).toBe(40_000);
    await writeFile(join(root, "blob-cache", sha(C)), C);
    const reopened = await open({ cacheBytes: 50_000 });
    expect(reopened.cacheStats().cachedBytes).toBeLessThanOrEqual(50_000);
    expect(await listCachedBlobs(join(root, "blob-cache"))).not.toContain(sha(A));
  });

  test("a cache under the dynamic per-file limit lowers that limit to what it can serve", async () => {
    const tight = await open({ cacheBytes: 400, limits: { ...limits, maxFileBytes: 100, maxDynamicFileBytes: 1_000 } });
    const dynamic = (size: number) => ({ ".manyforge/runtime.json": "{}", server: big("x", size) });
    await expect(commit(dynamic(401), {}, tight)).rejects.toMatchObject({ code: "file-too-large" });
    expect((await commit(dynamic(400), {}, tight)).created).toBe(true);
    expect(await bodyOf(dynamic(400), "server", tight)).toHaveLength(400);
  });

  test("a budget smaller than the largest admissible file is refused", async () => {
    await expect(open({ cacheBytes: limits.maxFileBytes - 1 })).rejects.toThrow(TypeError);
  });
});

describe("verifyBlobs", () => {
  test("lists the blobs of an artifact that are missing from the bucket", async () => {
    await commit();
    const descriptor = await store.lookup(PROJECT, digestOf(files));
    if (descriptor === undefined) throw new Error("missing");
    expect(await store.verifyBlobs(descriptor)).toEqual([]);
    fake.objects.delete(blobKey(sha("body{}")));
    fake.put(blobKey(sha("<h1>hi</h1>")), enc.encode("short"));
    expect(await store.verifyBlobs(descriptor)).toEqual([blobKey(sha("<h1>hi</h1>")), blobKey(sha("body{}"))].sort());
  });
});
