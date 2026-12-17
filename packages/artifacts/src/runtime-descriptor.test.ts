import { envNameProblem } from "./runtime-descriptor";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DEFAULT_ARTIFACT_LIMITS, parseArtifactManifest, type ArtifactManifest } from "./manifest";
import {
  DYNAMIC_ARTIFACT_MAX_BYTES,
  RUNTIME_CATALOG,
  RUNTIME_DESCRIPTOR_MAX_BYTES,
  RUNTIME_DESCRIPTOR_PATH,
  RUNTIME_MEMORY_CEILING_MIB,
  RUNTIME_MIN_MEMORY_MIB,
  RuntimeDescriptorError,
  ensureArtifactRuntime,
  guardRuntimeDescriptor,
  hasRuntimeDescriptor,
  parseRuntimeDescriptor,
  readRuntimeDescriptor,
  type RuntimeDescriptor,
} from "./runtime-descriptor";
import { openArtifactStore, type ArtifactStore } from "./store";
import type { ArtifactFileInput } from "./store-common";

const enc = new TextEncoder();
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

const VALID = {
  schema: 1,
  kind: "astro-ssr",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz" },
};

function bytesOf(value: unknown): Uint8Array {
  return enc.encode(typeof value === "string" ? value : JSON.stringify(value));
}

function manifestOf(files: Record<string, Uint8Array | string>): ArtifactManifest {
  return parseArtifactManifest(
    {
      version: 1,
      entries: Object.entries(files).map(([path, content]) => {
        const data = typeof content === "string" ? enc.encode(content) : content;
        return { path, size: data.byteLength, sha256: sha(data) };
      }),
    },
    DEFAULT_ARTIFACT_LIMITS,
  );
}

/** What `store.commit` takes: the manifest as sent over the wire, not the parsed one. */
const wire = (manifest: ArtifactManifest) => ({
  version: 1,
  entries: manifest.entries.map((entry) => ({ path: entry.path, size: entry.size, sha256: entry.sha256 })),
});

function inputs(files: Record<string, Uint8Array | string>, chunkSize = 7): ArtifactFileInput[] {
  const manifest = manifestOf(files);
  return manifest.entries.map((entry) => {
    const content = files[entry.path] as Uint8Array | string;
    const data = typeof content === "string" ? enc.encode(content) : content;
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < data.byteLength; i += chunkSize) chunks.push(data.subarray(i, i + chunkSize));
    return { path: entry.path, chunks };
  });
}

function descriptorFiles(descriptor: unknown, extra: Record<string, string> = {}): Record<string, Uint8Array | string> {
  return {
    "server/entry.mjs": "export default {}",
    "client/index.html": "<h1>x</h1>",
    ...extra,
    [RUNTIME_DESCRIPTOR_PATH]: bytesOf(descriptor),
  };
}

function reasonOf(fn: () => unknown): { field: string; reason: string } {
  try {
    fn();
  } catch (error) {
    if (error instanceof RuntimeDescriptorError) return { field: error.field, reason: error.reason };
    throw error;
  }
  throw new Error("did not throw");
}

function parse(descriptor: unknown, extraFiles: Record<string, string> = {}) {
  const files = descriptorFiles(descriptor, extraFiles);
  return parseRuntimeDescriptor(bytesOf(descriptor), manifestOf(files));
}

describe("the runtime catalog", () => {
  test("has exactly bun-1.4.5, pinned to an immutable oven/bun digest", () => {
    expect(Object.keys(RUNTIME_CATALOG)).toEqual(["bun-1.4.5"]);
    expect(RUNTIME_CATALOG["bun-1.4.5"]?.image).toBe(
      "oven/bun@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b",
    );
    expect(Object.isFrozen(RUNTIME_CATALOG)).toBe(true);
    expect(Object.isFrozen(RUNTIME_CATALOG["bun-1.4.5"])).toBe(true);
  });

  test("the documented limits", () => {
    expect(RUNTIME_DESCRIPTOR_MAX_BYTES).toBe(16 * 1024);
    expect(DYNAMIC_ARTIFACT_MAX_BYTES).toBe(128 * 1024 * 1024);
    expect(RUNTIME_DESCRIPTOR_PATH).toBe(".manyforge/runtime.json");
  });
});

describe("parseRuntimeDescriptor", () => {
  test("accepts a minimal descriptor and fills the defaults", () => {
    const descriptor = parse(VALID);
    expect(descriptor).toEqual({
      kind: "astro-ssr",
      runtime: "bun-1.4.5",
      imageRef: RUNTIME_CATALOG["bun-1.4.5"]?.image as string,
      entry: "server/entry.mjs",
      port: 3000,
      health: { path: "/healthz", timeoutSeconds: 30 },
      env: { required: [], optional: [] },
    });
  });

  test("accepts every field", () => {
    const descriptor = parse({
      ...VALID,
      kind: "elysia",
      entry: "dist/index.cjs",
      port: 8080,
      health: { path: "/api/health", timeoutSeconds: 120 },
      env: { required: ["DATABASE_URL", "_X1"], optional: ["SENTRY_DSN"] },
    }, { "dist/index.cjs": "x" });
    expect(descriptor).toMatchObject({
      kind: "elysia",
      entry: "dist/index.cjs",
      port: 8080,
      health: { path: "/api/health", timeoutSeconds: 120 },
      env: { required: ["DATABASE_URL", "_X1"], optional: ["SENTRY_DSN"] },
    });
  });

  test("memoryMiB is optional: absent means none declared (the operator's default applies), and a valid value is kept", () => {
    expect("memoryMiB" in parse(VALID)).toBe(false);
    expect(parse({ ...VALID, memoryMiB: 128 }).memoryMiB).toBe(128);
    expect(parse({ ...VALID, memoryMiB: RUNTIME_MIN_MEMORY_MIB }).memoryMiB).toBe(96);
    expect(parse({ ...VALID, memoryMiB: RUNTIME_MEMORY_CEILING_MIB }).memoryMiB).toBe(4096);
    expect(RUNTIME_MIN_MEMORY_MIB).toBe(96);
  });

  test("the operator's bounds apply to memoryMiB: below the minimum or above the maximum is out-of-range, inside is kept", () => {
    const limits = { minMemoryMiB: 128, maxMemoryMiB: 512 };
    const check = (memoryMiB: number) => {
      const descriptor = { ...VALID, memoryMiB };
      return parseRuntimeDescriptor(bytesOf(descriptor), manifestOf(descriptorFiles(descriptor)), limits).memoryMiB;
    };
    expect(check(128)).toBe(128);
    expect(check(512)).toBe(512);
    for (const outside of [96, 127, 513, 1024, 4096]) {
      const descriptor = { ...VALID, memoryMiB: outside };
      expect(reasonOf(() => parseRuntimeDescriptor(bytesOf(descriptor), manifestOf(descriptorFiles(descriptor)), limits))).toEqual({ field: "memoryMiB", reason: "out-of-range" });
    }
    // a descriptor without a declared value is unaffected by the limits, and the limits never loosen the structural bounds
    expect("memoryMiB" in parseRuntimeDescriptor(bytesOf(VALID), manifestOf(descriptorFiles(VALID)), limits)).toBe(false);
    const wide = { minMemoryMiB: 1, maxMemoryMiB: 1_000_000 };
    for (const outside of [RUNTIME_MIN_MEMORY_MIB - 1, RUNTIME_MEMORY_CEILING_MIB + 1]) {
      const descriptor = { ...VALID, memoryMiB: outside };
      expect(reasonOf(() => parseRuntimeDescriptor(bytesOf(descriptor), manifestOf(descriptorFiles(descriptor)), wide)).reason).toBe("out-of-range");
    }
  });

  test("accepts the boundaries", () => {
    expect(parse({ ...VALID, port: 1024 }).port).toBe(1024);
    expect(parse({ ...VALID, port: 65535 }).port).toBe(65535);
    expect(parse({ ...VALID, health: { path: "/", timeoutSeconds: 5 } }).health.timeoutSeconds).toBe(5);
    const names = Array.from({ length: 64 }, (_, i) => `V${i}`);
    expect(parse({ ...VALID, env: { required: names.slice(0, 40), optional: names.slice(40) } }).env.required).toHaveLength(40);
    expect(parse({ ...VALID, env: { required: ["A".repeat(128)] } }).env.required[0]).toHaveLength(128);
    expect(parse({ ...VALID, health: { path: `/${"a".repeat(255)}` } }).health.path).toHaveLength(256);
  });

  test.each([
    ["unknown top-level key", { ...VALID, extra: 1 }, "$", "unknown-key"],
    ["unknown health key", { ...VALID, health: { path: "/", extra: 1 } }, "health", "unknown-key"],
    ["unknown env key", { ...VALID, env: { required: [], extra: [] } }, "env", "unknown-key"],
    ["a resources object", { ...VALID, resources: { memoryMiB: 256 } }, "$", "unknown-key"],
    ["a CPU key", { ...VALID, cpuCount: 2 }, "$", "unknown-key"],
    ["a disk key", { ...VALID, diskMiB: 2048 }, "$", "unknown-key"],
    ["memory below the guest floor", { ...VALID, memoryMiB: RUNTIME_MIN_MEMORY_MIB - 1 }, "memoryMiB", "out-of-range"],
    ["memory above the ceiling", { ...VALID, memoryMiB: RUNTIME_MEMORY_CEILING_MIB + 1 }, "memoryMiB", "out-of-range"],
    ["memory zero", { ...VALID, memoryMiB: 0 }, "memoryMiB", "out-of-range"],
    ["negative memory", { ...VALID, memoryMiB: -256 }, "memoryMiB", "out-of-range"],
    ["fractional memory", { ...VALID, memoryMiB: 128.5 }, "memoryMiB", "invalid"],
    ["string memory", { ...VALID, memoryMiB: "256" }, "memoryMiB", "invalid"],
    ["null memory", { ...VALID, memoryMiB: null }, "memoryMiB", "invalid"],
    ["missing schema", { ...VALID, schema: undefined }, "schema", "missing"],
    ["wrong schema", { ...VALID, schema: 2 }, "schema", "unsupported"],
    ["string schema", { ...VALID, schema: "1" }, "schema", "unsupported"],
    ["missing kind", { ...VALID, kind: undefined }, "kind", "missing"],
    ["unknown kind", { ...VALID, kind: "nextjs" }, "kind", "unsupported"],
    ["missing runtime", { ...VALID, runtime: undefined }, "runtime", "missing"],
    ["unknown alias", { ...VALID, runtime: "bun-1.4.4" }, "runtime", "unknown-alias"],
    ["an image reference as the alias", { ...VALID, runtime: "oven/bun@sha256:" + "a".repeat(64) }, "runtime", "unknown-alias"],
    ["a prototype name as the alias", { ...VALID, runtime: "constructor" }, "runtime", "unknown-alias"],
    ["missing entry", { ...VALID, entry: undefined }, "entry", "missing"],
    ["entry not in the manifest", { ...VALID, entry: "server/other.mjs" }, "entry", "not-in-manifest"],
    ["entry traversal", { ...VALID, entry: "../server/entry.mjs" }, "entry", "not-in-manifest"],
    ["entry with a dot segment", { ...VALID, entry: "./server/entry.mjs" }, "entry", "not-in-manifest"],
    ["absolute entry", { ...VALID, entry: "/server/entry.mjs" }, "entry", "not-in-manifest"],
    ["entry not a string", { ...VALID, entry: 5 }, "entry", "invalid"],
    ["entry in the platform directory", { ...VALID, entry: ".manyforge/boot.js" }, "entry", "reserved-path"],
    ["port zero", { ...VALID, port: 0 }, "port", "out-of-range"],
    ["privileged port", { ...VALID, port: 1023 }, "port", "out-of-range"],
    ["port too high", { ...VALID, port: 65536 }, "port", "out-of-range"],
    ["fractional port", { ...VALID, port: 3000.5 }, "port", "invalid"],
    ["string port", { ...VALID, port: "3000" }, "port", "invalid"],
    ["missing health", { ...VALID, health: undefined }, "health", "missing"],
    ["health not an object", { ...VALID, health: "/healthz" }, "health", "invalid"],
    ["missing health path", { ...VALID, health: {} }, "health.path", "missing"],
    ["health path without a slash", { ...VALID, health: { path: "healthz" } }, "health.path", "invalid"],
    ["health path with a query", { ...VALID, health: { path: "/h?x=1" } }, "health.path", "invalid"],
    ["health path with a fragment", { ...VALID, health: { path: "/h#x" } }, "health.path", "invalid"],
    ["health path as a URL", { ...VALID, health: { path: "http://x/h" } }, "health.path", "invalid"],
    ["health path as protocol-relative", { ...VALID, health: { path: "//evil.test/h" } }, "health.path", "invalid"],
    ["health path with a space", { ...VALID, health: { path: "/a b" } }, "health.path", "invalid"],
    ["health path with a control character", { ...VALID, health: { path: "/a\u0000b" } }, "health.path", "invalid"],
    ["health path with a backslash", { ...VALID, health: { path: "/a\\b" } }, "health.path", "invalid"],
    ["health path non-ASCII", { ...VALID, health: { path: "/é" } }, "health.path", "invalid"],
    ["health path with a dot-dot segment", { ...VALID, health: { path: "/a/../b" } }, "health.path", "invalid"],
    ["health path too long", { ...VALID, health: { path: `/${"a".repeat(256)}` } }, "health.path", "too-long"],
    ["health timeout 4", { ...VALID, health: { path: "/", timeoutSeconds: 4 } }, "health.timeoutSeconds", "out-of-range"],
    ["health timeout 121", { ...VALID, health: { path: "/", timeoutSeconds: 121 } }, "health.timeoutSeconds", "out-of-range"],
    ["fractional timeout", { ...VALID, health: { path: "/", timeoutSeconds: 5.5 } }, "health.timeoutSeconds", "invalid"],
    ["env not an object", { ...VALID, env: [] }, "env", "invalid"],
    ["env.required not an array", { ...VALID, env: { required: "A" } }, "env.required", "invalid"],
    ["env name not a string", { ...VALID, env: { required: [1] } }, "env.required[0]", "invalid-name"],
    ["lowercase env name", { ...VALID, env: { required: ["db_url"] } }, "env.required[0]", "invalid-name"],
    ["env name starting with a digit", { ...VALID, env: { optional: ["A", "1A"] } }, "env.optional[1]", "invalid-name"],
    ["env name with a dash", { ...VALID, env: { required: ["A-B"] } }, "env.required[0]", "invalid-name"],
    ["empty env name", { ...VALID, env: { required: [""] } }, "env.required[0]", "invalid-name"],
    ["env name too long", { ...VALID, env: { required: ["A".repeat(129)] } }, "env.required[0]", "invalid-name"],
    ["PORT", { ...VALID, env: { required: ["PORT"] } }, "env.required[0]", "reserved-name"],
    ["HOST", { ...VALID, env: { optional: ["HOST"] } }, "env.optional[0]", "reserved-name"],
    ["NODE_ENV", { ...VALID, env: { required: ["NODE_ENV"] } }, "env.required[0]", "reserved-name"],
    ["MANYFORGE_ prefix", { ...VALID, env: { required: ["MANYFORGE_TOKEN"] } }, "env.required[0]", "reserved-name"],
    ["PATH", { ...VALID, env: { required: ["PATH"] } }, "env.required[0]", "reserved-name"],
    ["LD_PRELOAD", { ...VALID, env: { optional: ["LD_PRELOAD"] } }, "env.optional[0]", "reserved-name"],
    ["LD_LIBRARY_PATH", { ...VALID, env: { optional: ["LD_LIBRARY_PATH"] } }, "env.optional[0]", "reserved-name"],
    ["NODE_OPTIONS", { ...VALID, env: { optional: ["NODE_OPTIONS"] } }, "env.optional[0]", "reserved-name"],
    ["BUN_ prefix", { ...VALID, env: { optional: ["BUN_CONFIG_REGISTRY"] } }, "env.optional[0]", "reserved-name"],
    ["MANYFORGE_ alone", { ...VALID, env: { required: ["MANYFORGE_"] } }, "env.required[0]", "reserved-name"],
    ["duplicate in one list", { ...VALID, env: { required: ["A", "A"] } }, "env.required[1]", "duplicate-name"],
    ["duplicate across lists", { ...VALID, env: { required: ["A"], optional: ["A"] } }, "env.optional[0]", "duplicate-name"],
    [
      "more than 64 names",
      { ...VALID, env: { required: Array.from({ length: 33 }, (_, i) => `R${i}`), optional: Array.from({ length: 32 }, (_, i) => `O${i}`) } },
      "env",
      "too-many",
    ],
  ])("rejects %s", (_name, descriptor, field, reason) => {
    const files = descriptorFiles(descriptor);
    expect(reasonOf(() => parseRuntimeDescriptor(bytesOf(descriptor), manifestOf(files)))).toEqual({ field, reason });
  });

  test("rejects a document that is not a JSON object, not UTF-8, or too big", () => {
    const manifest = manifestOf(descriptorFiles(VALID));
    for (const text of ["", "{", "null", "[]", "1", '"x"', "{}x", "﻿{}"]) {
      expect(reasonOf(() => parseRuntimeDescriptor(enc.encode(text), manifest)).field).toBe("$");
    }
    expect(reasonOf(() => parseRuntimeDescriptor(new Uint8Array([0x7b, 0xff, 0x7d]), manifest))).toEqual({ field: "$", reason: "not-utf8" });
    const big = bytesOf(JSON.stringify({ ...VALID, padding: "x".repeat(RUNTIME_DESCRIPTOR_MAX_BYTES) }));
    expect(reasonOf(() => parseRuntimeDescriptor(big, manifest))).toEqual({ field: "$", reason: "too-large" });
  });

  test("a prototype-polluting key is an unknown key, not an effect", () => {
    const text = `{"schema":1,"kind":"elysia","runtime":"bun-1.4.5","entry":"server/entry.mjs","health":{"path":"/"},"__proto__":{"x":1}}`;
    expect(reasonOf(() => parseRuntimeDescriptor(enc.encode(text), manifestOf(descriptorFiles(VALID))))).toEqual({ field: "$", reason: "unknown-key" });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  test("errors never carry tenant-supplied values", () => {
    const secret = "TENANT-SECRET-VALUE-xyz";
    for (const descriptor of [
      { ...VALID, runtime: secret },
      { ...VALID, kind: secret },
      { ...VALID, entry: secret },
      { ...VALID, [secret]: 1 },
      { ...VALID, health: { path: `/${secret} ?` } },
      { ...VALID, env: { required: [secret] } },
    ]) {
      try {
        parseRuntimeDescriptor(bytesOf(descriptor), manifestOf(descriptorFiles(VALID)));
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeDescriptorError);
        expect(String((error as Error).message)).not.toContain(secret);
        expect((error as RuntimeDescriptorError).field).not.toContain(secret);
        expect((error as RuntimeDescriptorError).reason).not.toContain(secret);
      }
    }
  });
});

describe("hasRuntimeDescriptor", () => {
  test("is true only for the exact manifest path", () => {
    expect(hasRuntimeDescriptor(manifestOf({ "a.txt": "a" }))).toBe(false);
    expect(hasRuntimeDescriptor(manifestOf({ ".manyforge/other.json": "{}" }))).toBe(false);
    expect(hasRuntimeDescriptor(manifestOf({ "x/.manyforge/runtime.json": "{}" }))).toBe(false);
    expect(hasRuntimeDescriptor(manifestOf({ [RUNTIME_DESCRIPTOR_PATH]: "{}" }))).toBe(true);
  });
});

describe("guardRuntimeDescriptor (validation while the upload streams)", () => {
  async function drain(files: AsyncIterable<ArtifactFileInput>): Promise<string[]> {
    const seen: string[] = [];
    for await (const file of files) {
      seen.push(file.path);
      for await (const _ of file.chunks) void _;
    }
    return seen;
  }

  test("a static artifact passes through untouched", async () => {
    const files = { "a.txt": "a", "b.txt": "b" };
    const guard = guardRuntimeDescriptor(manifestOf(files), inputs(files));
    expect(guard.descriptor()).toBeUndefined();
    expect(await drain(guard.files)).toEqual(["a.txt", "b.txt"]);
    expect(guard.descriptor()).toBeUndefined();
  });

  test("a valid descriptor is exposed once the stream ended, and every file is still delivered", async () => {
    const files = descriptorFiles({ ...VALID, env: { required: ["A"] } });
    const manifest = manifestOf(files);
    const guard = guardRuntimeDescriptor(manifest, inputs(files, 3));
    expect(await drain(guard.files)).toEqual(manifest.entries.map((entry) => entry.path));
    expect(guard.descriptor()).toMatchObject({ kind: "astro-ssr", env: { required: ["A"] } });
  });

  test("the upload guard applies the operator's memory bounds while the stream runs, so nothing is committed", async () => {
    const limits = { minMemoryMiB: 96, maxMemoryMiB: 512 };
    const ok = descriptorFiles({ ...VALID, memoryMiB: 512 });
    const okGuard = guardRuntimeDescriptor(manifestOf(ok), inputs(ok), limits);
    await drain(okGuard.files);
    expect(okGuard.descriptor()?.memoryMiB).toBe(512);
    const files = descriptorFiles({ ...VALID, memoryMiB: 513 }, { "zzz-last.txt": "z" });
    const delivered: string[] = [];
    const guard = guardRuntimeDescriptor(manifestOf(files), inputs(files), limits);
    const run = async () => {
      for await (const file of guard.files) {
        for await (const _ of file.chunks) void _;
        delivered.push(file.path);
      }
    };
    await expect(run()).rejects.toMatchObject({ name: "RuntimeDescriptorError", field: "memoryMiB", reason: "out-of-range" });
    expect(delivered).not.toContain("zzz-last.txt");
  });

  test("an invalid descriptor throws before the stream ends", async () => {
    const files = descriptorFiles({ ...VALID, port: 80 }, { "zzz-last.txt": "z" });
    const manifest = manifestOf(files);
    const delivered: string[] = [];
    const guard = guardRuntimeDescriptor(manifest, inputs(files));
    const run = async () => {
      for await (const file of guard.files) {
        for await (const _ of file.chunks) void _;
        delivered.push(file.path);
      }
    };
    await expect(run()).rejects.toMatchObject({ name: "RuntimeDescriptorError", field: "port", reason: "out-of-range" });
    expect(delivered).not.toContain("zzz-last.txt");
  });

  test("refuses a descriptor entry larger than 16 KiB before reading anything", () => {
    const files = { ...descriptorFiles(VALID), [RUNTIME_DESCRIPTOR_PATH]: bytesOf({ ...VALID, p: "x".repeat(RUNTIME_DESCRIPTOR_MAX_BYTES) }) };
    expect(reasonOf(() => guardRuntimeDescriptor(manifestOf(files), inputs(files)))).toEqual({ field: "$", reason: "too-large" });
  });

  test("a 16 KiB descriptor is within the limit of the file (and rejected only for its content)", () => {
    const body = JSON.stringify(VALID);
    const padded = body.slice(0, -1) + `,"x":"${"a".repeat(RUNTIME_DESCRIPTOR_MAX_BYTES - body.length - 8)}"}`;
    expect(enc.encode(padded).byteLength).toBe(RUNTIME_DESCRIPTOR_MAX_BYTES - 1);
    const files = { ...descriptorFiles(VALID), [RUNTIME_DESCRIPTOR_PATH]: padded };
    const guard = guardRuntimeDescriptor(manifestOf(files), inputs(files)); // size is fine; unknown key is found while streaming
    expect(guard.descriptor()).toBeUndefined();
  });

  test("caps a dynamic artifact at 128 MiB in total, and only a dynamic one", () => {
    const big = (sizeBytes: number): ArtifactManifest => ({
      version: 1,
      entries: [
        { path: "a.bin", size: sizeBytes, sha256: "0".repeat(64) },
        { path: RUNTIME_DESCRIPTOR_PATH, size: 10, sha256: "1".repeat(64) },
      ],
      totalBytes: sizeBytes + 10,
      digest: "2".repeat(64),
    });
    expect(reasonOf(() => guardRuntimeDescriptor(big(DYNAMIC_ARTIFACT_MAX_BYTES), []))).toEqual({
      field: "$",
      reason: "dynamic-artifact-too-large",
    });
    expect(() => guardRuntimeDescriptor(big(DYNAMIC_ARTIFACT_MAX_BYTES - 10), [])).not.toThrow();
    const staticBig: ArtifactManifest = { version: 1, entries: [{ path: "a.bin", size: DYNAMIC_ARTIFACT_MAX_BYTES + 1, sha256: "0".repeat(64) }], totalBytes: DYNAMIC_ARTIFACT_MAX_BYTES + 1, digest: "3".repeat(64) };
    expect(() => guardRuntimeDescriptor(staticBig, [])).not.toThrow();
  });
});

describe("with a real store", () => {
  let dir: string;
  let store: ArtifactStore;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "mf-runtime-desc-"));
    store = await openArtifactStore({ root: dir, limits: DEFAULT_ARTIFACT_LIMITS });
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test("an invalid descriptor commits nothing; the same bytes without it commit", async () => {
    const bad = descriptorFiles({ ...VALID, health: { path: "nope" } });
    const manifest = manifestOf(bad);
    const guard = guardRuntimeDescriptor(manifest, inputs(bad));
    await expect(store.commit({ projectId: "proj-a", manifest: wire(manifest), files: guard.files })).rejects.toMatchObject({ name: "RuntimeDescriptorError", field: "health.path" });
    expect(await store.lookup("proj-a", manifest.digest)).toBeUndefined();

    const good = descriptorFiles(VALID);
    const goodManifest = manifestOf(good);
    const ok = guardRuntimeDescriptor(goodManifest, inputs(good));
    const result = await store.commit({ projectId: "proj-a", manifest: wire(goodManifest), files: ok.files });
    expect(result.created).toBe(true);
    expect(ok.descriptor()?.entry).toBe("server/entry.mjs");
  });

  test("readRuntimeDescriptor re-parses the stored artifact, and is undefined for a static one", async () => {
    const files = descriptorFiles({ ...VALID, kind: "elysia", env: { optional: ["OPT"] } });
    const manifest = manifestOf(files);
    await store.commit({ projectId: "proj-b", manifest: wire(manifest), files: inputs(files) });
    const descriptor = (await readRuntimeDescriptor(store, "proj-b", manifest.digest)) as RuntimeDescriptor;
    expect(descriptor).toMatchObject({ kind: "elysia", env: { optional: ["OPT"] } });

    const staticFiles = { "index.html": "x" };
    const staticManifest = manifestOf(staticFiles);
    await store.commit({ projectId: "proj-b", manifest: wire(staticManifest), files: inputs(staticFiles) });
    expect(await readRuntimeDescriptor(store, "proj-b", staticManifest.digest)).toBeUndefined();
    expect(await readRuntimeDescriptor(store, "proj-b", "f".repeat(64))).toBeUndefined();
  });

  test("ensureArtifactRuntime rebuilds a missing derived row from the artifact, and does not touch an existing one", async () => {
    const files = descriptorFiles(VALID);
    const manifest = manifestOf(files);
    await store.commit({ projectId: "proj-c", manifest: wire(manifest), files: inputs(files) });
    const rows = new Map<string, RuntimeDescriptor>();
    const runtimes = {
      get: (projectId: string, digest: string) => rows.get(`${projectId}/${digest}`),
      record: (projectId: string, digest: string, descriptor: RuntimeDescriptor) => {
        rows.set(`${projectId}/${digest}`, descriptor);
        return descriptor;
      },
    };
    const first = await ensureArtifactRuntime({ artifacts: store, runtimes }, "proj-c", manifest.digest);
    expect(first?.entry).toBe("server/entry.mjs");
    expect(rows.size).toBe(1);
    rows.clear(); // a restored database without the derived row
    expect((await ensureArtifactRuntime({ artifacts: store, runtimes }, "proj-c", manifest.digest))?.entry).toBe("server/entry.mjs");
    expect(rows.size).toBe(1);
    expect(await ensureArtifactRuntime({ artifacts: store, runtimes }, "proj-c", "f".repeat(64))).toBeUndefined();
  });
});

describe("reserved environment names (audit info)", () => {
  test("the loader and runtime switches an operator or tenant must not be able to set through the environment are reserved", () => {
    for (const name of ["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "BUN_INSTALL", "BUN_OPTIONS", "BUN_CONFIG_ANYTHING", "PORT", "HOST", "NODE_ENV", "MANYFORGE_X"]) {
      expect([name, envNameProblem(name)]).toEqual([name, "reserved-name"]);
    }
    for (const name of ["PATHS", "MY_PATH", "NODE_OPTION", "BUNDLE", "DATABASE_URL", "LD_PRELOADED", "API_KEY"]) {
      expect([name, envNameProblem(name)]).toEqual([name, undefined]);
    }
  });
});
