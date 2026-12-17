import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactManifestError,
  ArtifactStoreError,
  openArtifactStore,
  parseArtifactManifest,
  type ArtifactFileInput,
  type ArtifactLimits,
  type ArtifactStore,
} from "./index";

const limits: ArtifactLimits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const enc = new TextEncoder();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const PROJECT = "proj-1";

let workDir: string; // disposable, owned by this test
let root: string;
let store: ArtifactStore;

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-artifacts-")));
  root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  store = await openArtifactStore({ root, limits });
});
afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const files = { "index.html": "<h1>hi</h1>", "_astro/app.css": "body{}", "empty.txt": "" };
type Files = Record<string, string>;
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
const commit = (f: Files = files, extra: Partial<Parameters<ArtifactStore["commit"]>[0]> = {}) =>
  store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: inputs(f), ...extra });
const digestOf = (f: Files) => parseArtifactManifest(manifestOf(f), limits).digest;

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

describe("commit", () => {
  test("stores matching bytes atomically and exposes a read-only descriptor", async () => {
    const result = await commit();
    expect(result.created).toBe(true);
    const { artifact } = result;
    expect(artifact.digest).toBe(digestOf(files));
    expect(artifact.serveDirectory).toBe(join(root, "artifacts", PROJECT, artifact.digest, "serve"));
    for (const [path, body] of Object.entries(files)) {
      expect(await readFile(join(artifact.serveDirectory, path), "utf8")).toBe(body);
    }
    // Internal metadata lives next to, not inside, the serve directory.
    expect((await readdir(join(root, "artifacts", PROJECT, artifact.digest))).sort()).toEqual(["manifest.json", "serve"]);
    expect(await readdir(artifact.serveDirectory)).not.toContain("manifest.json");
    expect(await stagingEntries()).toEqual([]);

    const found = await store.lookup(PROJECT, artifact.digest);
    expect(found?.digest).toBe(artifact.digest);
    expect(found?.manifest.totalBytes).toBe(artifact.manifest.totalBytes);
    expect(Object.isFrozen(found)).toBe(true);
  });

  test("lookup is project-scoped and rejects malformed identifiers", async () => {
    const { artifact } = await commit();
    expect(await store.lookup("proj-2", artifact.digest)).toBeUndefined();
    expect(await store.lookup(PROJECT, "0".repeat(64))).toBeUndefined();
    for (const bad of ["", "..", "../x", "a/b", ".staging", "a b", "x".repeat(65)]) {
      expect(await codeOf(store.lookup(bad, artifact.digest))).toBe("invalid-project-id");
      expect(await codeOf(commit(files, { projectId: bad }))).toBe("invalid-project-id");
    }
    for (const bad of ["abc", "A".repeat(64), "../".repeat(22)]) {
      expect(await codeOf(store.lookup(PROJECT, bad))).toBe("invalid-digest");
    }
  });

  test("never overwrites: identical recommit returns existing untouched", async () => {
    const first = await commit();
    const target = join(first.artifact.serveDirectory, "index.html");
    const before = await stat(target);
    const second = await commit();
    expect(second.created).toBe(false);
    expect(second.artifact.digest).toBe(first.artifact.digest);
    const after = await stat(target);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await stagingEntries()).toEqual([]);
  });

  test("recommit still verifies supplied bytes even if the artifact exists", async () => {
    await commit();
    const bad = inputs(files);
    bad[0] = { path: "index.html", chunks: [enc.encode("<h1>XX</h1>")] };
    expect(await codeOf(store.commit({ projectId: PROJECT, manifest: manifestOf(files), files: bad }))).toBe("digest-mismatch");
  });

  test("concurrent identical commits publish once and both return the same artifact", async () => {
    const results = await Promise.all([commit(), commit(), commit()]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.artifact.digest)).size).toBe(1);
    expect(await stagingEntries()).toEqual([]);
    expect(await readdir(join(root, "artifacts", PROJECT))).toEqual([digestOf(files)]);
  });

  test("same content in different projects is stored independently", async () => {
    await commit();
    const other = await store.commit({ projectId: "proj-2", manifest: manifestOf(files), files: inputs(files) });
    expect(other.created).toBe(true);
  });

  test("not visible until complete: no partial artifact while streaming", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reachedSecond!: () => void;
    const reached = new Promise<void>((r) => (reachedSecond = r));
    const f = { "a.txt": "aaaa", "b.txt": "bbbb" };
    const slow: ArtifactFileInput[] = [
      { path: "a.txt", chunks: [enc.encode("aaaa")] },
      {
        path: "b.txt",
        chunks: (async function* () {
          yield enc.encode("bb");
          reachedSecond();
          await gate;
          yield enc.encode("bb");
        })(),
      },
    ];
    const pending = store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: slow });
    await reached;
    expect(await store.lookup(PROJECT, digestOf(f))).toBeUndefined();
    expect(await lstat(join(root, "artifacts", PROJECT, digestOf(f))).catch(() => undefined)).toBeUndefined();
    expect(await stagingEntries()).toHaveLength(1);
    release();
    const result = await pending;
    expect(result.created).toBe(true);
    expect(await store.lookup(PROJECT, digestOf(f))).toBeDefined();
    expect(await stagingEntries()).toEqual([]);
  });

  test("rejects oversize without pulling further chunks and cleans staging", async () => {
    const f = { "a.txt": "abcd" };
    let pulledAfter = false;
    const chunks = (async function* () {
      yield enc.encode("abc");
      yield enc.encode("de"); // 5 > declared 4
      pulledAfter = true;
      yield enc.encode("f");
    })();
    expect(await codeOf(store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks }] }))).toBe(
      "size-mismatch",
    );
    expect(pulledAfter).toBe(false);
    expect(await stagingEntries()).toEqual([]);
    expect(await store.lookup(PROJECT, digestOf(f))).toBeUndefined();
  });

  test("rejects underflow, digest mismatch and invalid chunks", async () => {
    const f = { "a.txt": "abcd" };
    const run = (chunks: Iterable<unknown>) =>
      store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks: chunks as Iterable<Uint8Array> }] });
    expect(await codeOf(run([enc.encode("abc")]))).toBe("size-mismatch");
    expect(await codeOf(run([]))).toBe("size-mismatch");
    expect(await codeOf(run([enc.encode("abce")]))).toBe("digest-mismatch");
    expect(await codeOf(run(["abcd"]))).toBe("invalid-chunk");
    expect(await codeOf(run([new Uint16Array(2)]))).toBe("invalid-chunk");
    expect(await codeOf(run([new Uint8Array(0), enc.encode("abcd")]))).toBe("invalid-chunk");
    expect(await stagingEntries()).toEqual([]);
    expect(await readdir(join(root, "artifacts"))).toEqual([]);
  });

  test("rejects missing, duplicate and extra files", async () => {
    const all = inputs(files);
    const run = (list: ArtifactFileInput[]) => store.commit({ projectId: PROJECT, manifest: manifestOf(files), files: list });
    expect(await codeOf(run(all.slice(1)))).toBe("missing-file");
    expect(await codeOf(run([...all, all[0] as ArtifactFileInput]))).toBe("duplicate-file");
    expect(await codeOf(run([...all, { path: "extra.js", chunks: [enc.encode("x")] }]))).toBe("unexpected-file");
    expect(await codeOf(run([{ path: "./index.html", chunks: [] }, ...all]))).toBe("unexpected-file");
    expect(await codeOf(run([{ path: 5 as unknown as string, chunks: [] }]))).toBe("unexpected-file");
    expect(await codeOf(run([{ path: "index.html", chunks: 5 as unknown as Iterable<Uint8Array> }]))).toBe("invalid-input");
    expect(await stagingEntries()).toEqual([]);
    expect(await readdir(join(root, "artifacts"))).toEqual([]);
  });

  test("manifest violations are rejected before touching the filesystem", async () => {
    await expect(
      store.commit({ projectId: PROJECT, manifest: { version: 1, entries: [{ path: "../x", size: 1, sha256: sha("x") }] }, files: [] }),
    ).rejects.toThrow(/path/);
    expect(await stagingEntries()).toEqual([]);
  });

  test("cancellation mid-stream aborts, closes the source and leaves nothing", async () => {
    const controller = new AbortController();
    let closed = false;
    const f = { "a.txt": "abcdef" };
    const chunks = (async function* () {
      try {
        yield enc.encode("abc");
        controller.abort(new Error("cancelled"));
        yield enc.encode("def");
      } finally {
        closed = true;
      }
    })();
    await expect(
      store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks }], signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(closed).toBe(true);
    expect(await stagingEntries()).toEqual([]);
    expect(await store.lookup(PROJECT, digestOf(f))).toBeUndefined();
    // Already-aborted signal: nothing is even created.
    await expect(commit(files, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(await stagingEntries()).toEqual([]);
  });

  test("a failing source cleans only its own staging directory", async () => {
    await mkdir(join(root, ".staging", "foreign-residue"));
    const f = { "a.txt": "abcd" };
    const chunks = (async function* () {
      yield enc.encode("ab");
      throw new Error("boom");
    })();
    await expect(store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks }] })).rejects.toThrow("boom");
    expect(await stagingEntries()).toEqual(["foreign-residue"]);
  });

  test("snapshot: later mutation of a yielded buffer cannot change stored bytes", async () => {
    const f = { "a.txt": "abcd" };
    const buffer = enc.encode("abcd");
    const chunks = (async function* () {
      yield buffer;
      buffer.fill(0x7a);
    })();
    const { artifact } = await store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks }] });
    expect(await readFile(join(artifact.serveDirectory, "a.txt"), "utf8")).toBe("abcd");
  });
});

describe("symlink and path negatives", () => {
  test("a symlink planted at the final artifact path is never replaced or followed", async () => {
    const outside = join(workDir, "outside");
    await mkdir(outside);
    await mkdir(join(root, "artifacts", PROJECT), { recursive: true });
    await symlink(outside, join(root, "artifacts", PROJECT, digestOf(files)));
    expect(await codeOf(commit())).toBe("corrupt-store");
    expect(await codeOf(store.lookup(PROJECT, digestOf(files)))).toBe("corrupt-store");
    expect((await lstat(join(root, "artifacts", PROJECT, digestOf(files)))).isSymbolicLink()).toBe(true);
    expect(await readdir(outside)).toEqual([]);
    expect(await stagingEntries()).toEqual([]);
  });

  test("lookup rejects tampered, symlinked or missing stored files and manifests", async () => {
    const { artifact } = await commit();
    const dir = join(root, "artifacts", PROJECT, artifact.digest);
    const secret = join(workDir, "secret.txt");
    await writeFile(secret, "<h1>hi</h1>"); // same size as index.html

    await rm(join(dir, "serve", "index.html"));
    await symlink(secret, join(dir, "serve", "index.html"));
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");

    await rm(join(dir, "serve", "index.html"));
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store"); // missing

    await writeFile(join(dir, "serve", "index.html"), "short");
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store"); // wrong size

    await writeFile(join(dir, "serve", "index.html"), files["index.html"]);
    expect(await store.lookup(PROJECT, artifact.digest)).toBeDefined();

    // symlinked intermediate directory
    const realDir = join(workDir, "elsewhere");
    await rm(join(dir, "serve", "_astro"), { recursive: true });
    await mkdir(realDir);
    await writeFile(join(realDir, "app.css"), files["_astro/app.css"]);
    await symlink(realDir, join(dir, "serve", "_astro"));
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");

    // manifest tampering
    await rm(join(dir, "manifest.json"));
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");
    await writeFile(join(dir, "manifest.json"), "not json");
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");
  });

  test("lookup rejects a symlinked project directory", async () => {
    const { artifact } = await commit();
    const moved = join(workDir, "moved");
    await mkdir(moved);
    await rm(join(root, "artifacts", PROJECT), { recursive: true, force: true });
    await symlink(moved, join(root, "artifacts", PROJECT));
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");
  });

  test("nested paths from the manifest stay inside the serve directory", async () => {
    const f = { "a/b/c/d.txt": "deep", "a/b/e.txt": "e" };
    const { artifact } = await commit(f);
    expect(await readFile(join(artifact.serveDirectory, "a/b/c/d.txt"), "utf8")).toBe("deep");
  });
});

describe("openArtifactStore root validation", () => {
  const open = (r: string) => openArtifactStore({ root: r, limits });

  test("rejects symlinked, missing, file, relative, unnormalized and symlink-ancestor roots", async () => {
    const link = join(workDir, "link");
    await symlink(root, link);
    expect(await codeOf(open(link))).toBe("invalid-root");
    expect(await codeOf(open(join(link, "x")))).toBe("invalid-root");
    expect(await codeOf(open(join(workDir, "absent")))).toBe("invalid-root");
    const file = join(workDir, "file");
    await writeFile(file, "x");
    expect(await codeOf(open(file))).toBe("invalid-root");
    expect(await codeOf(open("relative/root"))).toBe("invalid-root");
    expect(await codeOf(open(`${root}/../root`))).toBe("invalid-root");
  });

  test("rejects group/world-writable roots", async () => {
    await chmod(root, 0o770);
    expect(await codeOf(open(root))).toBe("invalid-root");
    await chmod(root, 0o702);
    expect(await codeOf(open(root))).toBe("invalid-root");
  });

  test("rejects symlinked internal store directories", async () => {
    const other = join(workDir, "other");
    await mkdir(other);
    await rm(join(root, "artifacts"), { recursive: true });
    await symlink(other, join(root, "artifacts"));
    expect(await codeOf(open(root))).toBe("invalid-root");
  });

  test("invalid limits are rejected", async () => {
    await expect(openArtifactStore({ root, limits: { ...limits, maxEntries: 0 } })).rejects.toThrow();
  });
});

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("cleanup failure (permission fixture inside the disposable tree)", () => {
  // The source makes its own staging `serve` directory read-only so removing it fails with
  // EACCES, with no global mocking. Skipped when running as root (root ignores modes).
  const lockStaging = async () => {
    const [id] = await readdir(join(root, ".staging"));
    const serve = join(root, ".staging", id as string, "serve");
    await chmod(serve, 0o500);
    return serve;
  };
  const unlockAndRemove = async (serve: string) => {
    await chmod(serve, 0o700);
    await rm(join(serve, ".."), { recursive: true, force: true });
  };

  test.skipIf(isRoot)("failed cleanup after an ingestion error surfaces cleanup-failed with the original cause", async () => {
    const f = { "a.txt": "abcd" };
    let serve = "";
    const original = new Error("boom");
    const chunks = (async function* () {
      yield enc.encode("ab");
      serve = await lockStaging();
      throw original;
    })();
    let caught: unknown;
    try {
      await store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks }] });
    } catch (e) {
      caught = e;
    }
    try {
      expect(caught).toBeInstanceOf(ArtifactStoreError);
      const error = caught as ArtifactStoreError;
      expect(error.code).toBe("cleanup-failed");
      expect(error.cause).toBe(original);
      expect((error.cleanupError as { code?: string }).code).toMatch(/EACCES|EPERM/);
      expect(await readdir(join(root, ".staging"))).toHaveLength(1); // exact owned dir kept, not scanned
    } finally {
      await unlockAndRemove(serve);
    }
  });

  test.skipIf(isRoot)("a duplicate commit whose cleanup fails is an error, not created:false", async () => {
    const f = { "a.txt": "abcd" };
    await commit(f);
    let serve = "";
    const chunks = (async function* () {
      yield enc.encode("abcd");
      serve = await lockStaging();
    })();
    let caught: unknown;
    let value: unknown;
    try {
      value = await store.commit({ projectId: PROJECT, manifest: manifestOf(f), files: [{ path: "a.txt", chunks }] });
    } catch (e) {
      caught = e;
    }
    try {
      expect(value).toBeUndefined();
      const error = caught as ArtifactStoreError;
      expect(error).toBeInstanceOf(ArtifactStoreError);
      expect(error.code).toBe("cleanup-failed");
      expect(error.cause).toBe(error.cleanupError);
    } finally {
      await unlockAndRemove(serve);
    }
    expect(await store.lookup(PROJECT, digestOf(f))).toBeDefined(); // retained artifact untouched
  });
});

describe("absolute path limit (Linux PATH_MAX incl. NUL)", () => {
  const f = { "index.html": "x" };
  async function deepRoot(bytes: number): Promise<string> {
    let path = join(workDir, "deep");
    for (;;) {
      const rest = bytes - path.length;
      const segment = rest <= 256 ? rest - 1 : 200;
      if (segment < 1 || segment > 255) throw new Error("bad fixture length");
      path = `${path}/${"d".repeat(segment)}`;
      if (rest <= 256) break;
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
    expect(Buffer.byteLength(path)).toBe(bytes);
    return path;
  }
  const finalBytes = (r: string) => Buffer.byteLength(join(r, "artifacts", PROJECT, digestOf(f), "serve", "index.html"));
  const stagingBytes = (r: string) => Buffer.byteLength(join(r, ".staging", crypto.randomUUID(), "serve", "index.html"));
  const run = (s: ArtifactStore) => s.commit({ projectId: PROJECT, manifest: manifestOf(f), files: inputs(f) });

  test("staging fits but the final layout is too long: rejected before staging is created", async () => {
    const r = await deepRoot(4032);
    expect(stagingBytes(r) + 1).toBe(4096); // staging exactly fits
    expect(finalBytes(r) + 1).toBeGreaterThan(4096);
    const s = await openArtifactStore({ root: r, limits });
    expect(await codeOf(run(s))).toBe("path-too-long");
    expect(await readdir(join(r, ".staging"))).toEqual([]);
    expect(await readdir(join(r, "artifacts"))).toEqual([]);
  });

  test("NUL margin: final path of 4095 bytes fits, 4096 does not", async () => {
    const fits = await deepRoot(3996);
    expect(finalBytes(fits)).toBe(4095);
    const ok = await run(await openArtifactStore({ root: fits, limits }));
    expect(ok.created).toBe(true);
    expect(await readFile(join(ok.artifact.serveDirectory, "index.html"), "utf8")).toBe("x");
    expect(await (await openArtifactStore({ root: fits, limits })).lookup(PROJECT, digestOf(f))).toBeDefined();

    const over = await deepRoot(3997);
    expect(finalBytes(over)).toBe(4096);
    expect(await codeOf(run(await openArtifactStore({ root: over, limits })))).toBe("path-too-long");
    expect(await readdir(join(over, ".staging"))).toEqual([]);
  });
});

describe("persisted format bounds vs admission limits", () => {
  const tight: ArtifactLimits = { maxEntries: 1, maxTotalBytes: 10, maxFileBytes: 5, maxPathBytes: 5 };

  test("tighter reopen quota rejects new uploads but keeps the retained artifact readable", async () => {
    const { artifact } = await commit();
    const reopened = await openArtifactStore({ root, limits: tight });
    const found = await reopened.lookup(PROJECT, artifact.digest);
    expect(found?.digest).toBe(artifact.digest);
    expect(found?.manifest.entries).toHaveLength(3);
    await expect(reopened.commit({ projectId: PROJECT, manifest: manifestOf(files), files: inputs(files) })).rejects.toBeInstanceOf(
      ArtifactManifestError,
    );
    const other = { "z.txt": "zz" };
    await reopened.commit({ projectId: PROJECT, manifest: manifestOf(other), files: inputs(other) }); // within tight quota
    expect((await reopened.lookup(PROJECT, artifact.digest))?.digest).toBe(artifact.digest);
    expect(await stagingEntries()).toEqual([]);
  });

  test("refuses to open with admission limits above the persisted bounds", async () => {
    await expect(openArtifactStore({ root, limits: { ...limits, maxEntries: 10_001 } })).rejects.toThrow(TypeError);
    await expect(openArtifactStore({ root, limits: { ...limits, maxPathBytes: 1025 } })).rejects.toThrow(TypeError);
    await openArtifactStore({ root, limits: { ...limits, maxEntries: 10_000, maxPathBytes: 1024 } });
  });

  test("a stored manifest larger than the persisted hard cap is corrupt without being read", async () => {
    const { artifact } = await commit();
    await writeFile(join(root, "artifacts", PROJECT, artifact.digest, "manifest.json"), Buffer.alloc(22_080_065, 0x20));
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");
  });
});

describe("cancellation immediately before rename", () => {
  // A signal-shaped test fixture that counts `throwIfAborted` calls and aborts at one of them.
  function fixtureSignal(abortAt: number, onCall: (n: number) => void) {
    let calls = 0;
    const signal = {
      get aborted() {
        return false;
      },
      throwIfAborted() {
        calls += 1;
        onCall(calls);
        if (calls === abortAt) throw new Error("cancelled-before-rename");
      },
    } as unknown as AbortSignal;
    return { signal, total: () => calls };
  }

  test("the last check runs after the project directory exists and aborts without publishing", async () => {
    const dry = fixtureSignal(Number.POSITIVE_INFINITY, () => {});
    await store.commit({ projectId: "proj-dry", manifest: manifestOf(files), files: inputs(files), signal: dry.signal });
    const last = dry.total();

    const projectDirectory = join(root, "artifacts", "proj-abort");
    const finalDirectory = join(projectDirectory, digestOf(files));
    let projectExistedAtLastCheck = false;
    let finalExistedAtLastCheck = true;
    const run = fixtureSignal(last, (n) => {
      if (n === last) {
        projectExistedAtLastCheck = existsSync(projectDirectory);
        finalExistedAtLastCheck = existsSync(finalDirectory);
      }
    });
    await expect(
      store.commit({ projectId: "proj-abort", manifest: manifestOf(files), files: inputs(files), signal: run.signal }),
    ).rejects.toThrow("cancelled-before-rename");
    expect(projectExistedAtLastCheck).toBe(true); // i.e. after all setup, right before rename
    expect(finalExistedAtLastCheck).toBe(false);
    expect(await store.lookup("proj-abort", digestOf(files))).toBeUndefined();
    expect(await stagingEntries()).toEqual([]);
  });
});

describe("stored path errors", () => {
  test("a stored directory replaced by a regular file is corrupt-store (ENOTDIR translated)", async () => {
    const { artifact } = await commit();
    const serve = join(root, "artifacts", PROJECT, artifact.digest, "serve");
    await rm(join(serve, "_astro"), { recursive: true });
    await writeFile(join(serve, "_astro"), "not a directory");
    expect(await codeOf(store.lookup(PROJECT, artifact.digest))).toBe("corrupt-store");
  });

  test.skipIf(isRoot)("an unreadable stored manifest.json surfaces raw EACCES, not corrupt-store", async () => {
    const { artifact } = await commit();
    const manifestFile = join(root, "artifacts", PROJECT, artifact.digest, "manifest.json");
    await chmod(manifestFile, 0o000);
    let caught: unknown;
    try {
      await store.lookup(PROJECT, artifact.digest);
    } catch (e) {
      caught = e;
    } finally {
      await chmod(manifestFile, 0o600);
    }
    expect(caught).toBeDefined();
    expect(caught).not.toBeInstanceOf(ArtifactStoreError);
    expect((caught as { code?: string }).code).toBe("EACCES");
    expect(await store.lookup(PROJECT, artifact.digest)).toBeDefined();
  });

  test("commit classifies a symlinked or regular-file project directory as corrupt-store", async () => {
    const outside = join(workDir, "outside-project");
    await mkdir(outside);
    await symlink(outside, join(root, "artifacts", "proj-link"));
    await writeFile(join(root, "artifacts", "proj-file"), "x");
    for (const projectId of ["proj-link", "proj-file"]) {
      expect(await codeOf(store.commit({ projectId, manifest: manifestOf(files), files: inputs(files) }))).toBe("corrupt-store");
      expect(await codeOf(store.lookup(projectId, digestOf(files)))).toBe("corrupt-store");
    }
    expect(await readdir(outside)).toEqual([]);
    expect(await stagingEntries()).toEqual([]);
  });

  test.skipIf(isRoot)("operational errors (EACCES) stay distinct from corrupt-store", async () => {
    const { artifact } = await commit();
    const serve = join(root, "artifacts", PROJECT, artifact.digest, "serve");
    await chmod(serve, 0o000);
    let caught: unknown;
    try {
      await store.lookup(PROJECT, artifact.digest);
    } catch (e) {
      caught = e;
    } finally {
      await chmod(serve, 0o700);
    }
    expect(caught).toBeDefined();
    expect(caught).not.toBeInstanceOf(ArtifactStoreError);
    expect((caught as { code?: string }).code).toBe("EACCES");
  });
});

describe("removeProject", () => {
  test("removes only that project's artifacts; a repeat and an unknown project are no-ops; the other project is intact", async () => {
    const mine = await commit();
    await commit(files, { projectId: "proj-2" });
    expect(existsSync(join(root, "artifacts", PROJECT))).toBe(true);
    await store.removeProject(PROJECT);
    expect(existsSync(join(root, "artifacts", PROJECT))).toBe(false);
    expect(await store.lookup(PROJECT, mine.artifact.digest)).toBeUndefined();
    await store.removeProject(PROJECT); // nothing left: fine
    await store.removeProject("proj-never"); // never existed: fine
    expect(existsSync(join(root, "artifacts", "proj-2"))).toBe(true);
    expect((await store.lookup("proj-2", mine.artifact.digest))?.digest).toBe(mine.artifact.digest);
  });

  test("a malformed id is refused, and a symlink standing in for the project directory is corrupt and is not followed", async () => {
    await expect(store.removeProject("../escape")).rejects.toBeInstanceOf(ArtifactStoreError);
    const victim = join(workDir, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "keep.txt"), "keep");
    await symlink(victim, join(root, "artifacts", "linked"));
    await expect(store.removeProject("linked")).rejects.toBeInstanceOf(ArtifactStoreError);
    expect(await readFile(join(victim, "keep.txt"), "utf8")).toBe("keep");
  });
});
