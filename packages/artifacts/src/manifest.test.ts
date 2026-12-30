import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  ArtifactManifestError,
  DEFAULT_ARTIFACT_LIMITS,
  DYNAMIC_ARTIFACT_MAX_BYTES,
  parseArtifactManifest,
  validateArtifactPath,
  verifyArtifactContent,
  type ArtifactLimits,
} from "./index";

const limits: ArtifactLimits = {
  maxEntries: 100,
  maxTotalBytes: 1_000_000,
  maxFileBytes: 500_000,
  maxPathBytes: 200,
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const entry = (path: string, size = 3, sha256 = sha("abc")) => ({ path, size, sha256 });
const manifest = (...entries: unknown[]) => ({ version: 1, entries });

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof ArtifactManifestError) return e.code;
    throw e;
  }
  return undefined;
}
const parse = (input: unknown, l: ArtifactLimits = limits) => parseArtifactManifest(input, l);
const parseWith = parseArtifactManifest;

describe("parseArtifactManifest", () => {
  test("accepts normal Astro output, sorts by byte order and freezes the result", () => {
    const m = parse(
      manifest(
        entry("index.html"),
        entry("_astro/index.a1B2-c3_d4.css"),
        entry("assets/img/logo.min.v2.svg"),
        entry("favicon.svg"),
        entry("about/index.html"),
      ),
    );
    expect(m.entries.map((e) => e.path)).toEqual([
      "_astro/index.a1B2-c3_d4.css",
      "about/index.html",
      "assets/img/logo.min.v2.svg",
      "favicon.svg",
      "index.html",
    ]);
    expect(m.totalBytes).toBe(15);
    expect(m.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(m)).toBe(true);
    expect(Object.isFrozen(m.entries)).toBe(true);
    expect(Object.isFrozen(m.entries[0])).toBe(true);
  });

  test("orders by UTF-8 bytes, not UTF-16 units, and keeps '-' before '/' siblings", () => {
    const m = parse(manifest(entry("\u{1F600}.txt"), entry("～.txt"), entry("a/b"), entry("a-b")));
    expect(m.entries.map((e) => e.path)).toEqual(["a-b", "a/b", "～.txt", "\u{1F600}.txt"]);
  });

  test("digest is independent of input order and does not alias the input", () => {
    const a = entry("a.html", 1, sha("a"));
    const b = entry("b.css", 2, sha("bb"));
    const input = manifest(a, b);
    const m1 = parse(input);
    const m2 = parse(manifest(b, a));
    expect(m1.digest).toBe(m2.digest);
    (input.entries[0] as { size: number }).size = 99;
    expect(m1.entries.find((e) => e.path === "a.html")?.size).toBe(1);
  });

  test("fixed v1 canonical digest vector", () => {
    // Serialization (computed independently with printf + sha256sum, then hard-coded):
    //   "manyforge-artifact-manifest\nv1\n"
    //   "<sha256(\"\")> 0 _astro/a-b_c.1.css\n"
    //   "<sha256(\"hello\")> 5 index.html\n"
    const m = parse(
      manifest(
        entry("index.html", 5, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"),
        entry("_astro/a-b_c.1.css", 0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
      ),
    );
    expect(m.digest).toBe("5cc5e58bbc21840a5e3235321c9d40d5d85ef0df7e2ef6edf958daec15621232");
  });

  test("digest changes with path, size, content hash and set of files", () => {
    const base = parse(manifest(entry("a.html"))).digest;
    expect(parse(manifest(entry("b.html"))).digest).not.toBe(base);
    expect(parse(manifest(entry("a.html", 4))).digest).not.toBe(base);
    expect(parse(manifest(entry("a.html", 3, sha("abd")))).digest).not.toBe(base);
    expect(parse(manifest(entry("a.html"), entry("b.html"))).digest).not.toBe(base);
  });

  test("serialization is unambiguous across path/size boundaries", () => {
    const h = sha("x");
    expect(parse(manifest(entry("a 1", 2, h))).digest).not.toBe(
      parse(manifest(entry("a", 12, h))).digest,
    );
  });

  test.each([
    ["absolute", "/etc/passwd"],
    ["trailing slash", "dir/"],
    ["empty segment", "a//b"],
    ["dot segment", "./a.html"],
    ["inner dot", "a/./b"],
    ["traversal", "../a.html"],
    ["inner traversal", "a/../../b"],
    ["backslash", "a\\b.html"],
    ["NUL", "a\u0000b"],
    ["newline", "a\nb"],
    ["DEL", "a\u007fb"],
    ["C1 control", "a\u0085b"],
    ["encoded slash", "a%2fb"],
    ["encoded dot", "%2e%2e/a"],
    ["encoded percent", "a%25b"],
    ["lone surrogate", "a\uD800b"],
    ["non-NFC", "é.html"],
    ["empty", ""],
  ])("rejects %s path", (_n, path) => {
    expect(codeOf(() => parse(manifest(entry(path))))).toBe("invalid-path");
  });

  test("allows a lone percent sign that is not an encoding, and unicode NFC names", () => {
    expect(() => parse(manifest(entry("50%.txt"), entry("café.html")))).not.toThrow();
  });

  test("rejects non-string paths", () => {
    for (const p of [1, null, undefined, {}, ["a"]]) {
      expect(codeOf(() => parse(manifest({ path: p, size: 1, sha256: sha("a") })))).toBe(
        "invalid-path",
      );
    }
  });

  test("rejects too-long paths and segments", () => {
    expect(codeOf(() => parse(manifest(entry("a".repeat(201)))))).toBe("path-too-long");
    expect(codeOf(() => parse(manifest(entry("é".repeat(101)))))).toBe("path-too-long");
    const wide = { ...limits, maxPathBytes: 1000 };
    expect(codeOf(() => parse(manifest(entry("a".repeat(256))), wide))).toBe("path-too-long");
    expect(() => parse(manifest(entry("a".repeat(255))), wide)).not.toThrow();
  });

  test("rejects duplicates and file/directory conflicts", () => {
    expect(codeOf(() => parse(manifest(entry("a"), entry("a"))))).toBe("duplicate-path");
    expect(codeOf(() => parse(manifest(entry("a"), entry("a-b"), entry("a/b"))))).toBe(
      "path-conflict",
    );
    expect(codeOf(() => parse(manifest(entry("x/y/z"), entry("x/y"))))).toBe("path-conflict");
  });

  test("rejects invalid sizes", () => {
    for (const size of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "3", null, 2 ** 64]) {
      expect(codeOf(() => parse(manifest({ path: "a", size, sha256: sha("a") })))).toBe(
        "invalid-size",
      );
    }
  });

  test("enforces per-file, total and entry-count limits", () => {
    expect(codeOf(() => parse(manifest(entry("a", 500_001))))).toBe("file-too-large");
    expect(() => parse(manifest(entry("a", 500_000)))).not.toThrow();
    expect(
      codeOf(() => parse(manifest(entry("a", 500_000), entry("b", 500_000), entry("c", 1)))),
    ).toBe("total-too-large");
    const tight = { ...limits, maxEntries: 2 };
    expect(codeOf(() => parse(manifest(entry("a"), entry("b"), entry("c")), tight))).toBe(
      "too-many-entries",
    );
  });

  test("a huge declared array is rejected before any entry is read", () => {
    let touched = false;
    const entries = new Array(10_000_000);
    Object.defineProperty(entries, 0, {
      get() {
        touched = true;
        return entry("a");
      },
    });
    expect(codeOf(() => parse({ version: 1, entries }))).toBe("too-many-entries");
    expect(touched).toBe(false);
  });

  test.each([
    ["uppercase", "A".repeat(64)],
    ["short", "ab"],
    ["long", "a".repeat(65)],
    ["non-hex", "g".repeat(64)],
    ["prefixed", `sha256:${"a".repeat(64)}`],
    ["number", 5],
  ])("rejects %s digest", (_n, sha256) => {
    expect(codeOf(() => parse(manifest({ path: "a", size: 1, sha256 })))).toBe("invalid-digest");
  });

  test("rejects malformed shapes", () => {
    const e = entry("a");
    const cases: [unknown, string][] = [
      [null, "invalid-shape"],
      ["x", "invalid-shape"],
      [[], "invalid-shape"],
      [{ version: 1 }, "invalid-shape"],
      [{ version: 1, entries: [e], extra: 1 }, "invalid-shape"],
      [{ version: 1, entries: "nope" }, "invalid-shape"],
      [{ version: 1, entries: { length: 1, 0: e } }, "invalid-shape"],
      [{ version: 2, entries: [e] }, "unsupported-version"],
      [{ version: "1", entries: [e] }, "unsupported-version"],
      [manifest(), "empty-manifest"],
      [manifest(null), "invalid-shape"],
      [manifest("a"), "invalid-shape"],
      [manifest([e]), "invalid-shape"],
      [manifest({ ...e, extra: true }), "invalid-shape"],
      [manifest({ path: "a", size: 1 }), "invalid-shape"],
      [manifest(Object.assign(Object.create({ path: "a" }), { size: 1, sha256: sha("a") })), "invalid-shape"],
      [{ version: 1, entries: [e, , e] }, "invalid-shape"],
    ];
    for (const [input, code] of cases) expect(codeOf(() => parse(input))).toBe(code);
  });

  test("rejects accessors and symbol keys without running getters", () => {
    let ran = false;
    const hostile = {
      get path() {
        ran = true;
        return "a";
      },
      size: 1,
      sha256: sha("a"),
    };
    expect(codeOf(() => parse(manifest(hostile)))).toBe("invalid-shape");
    expect(ran).toBe(false);
    expect(codeOf(() => parse({ ...entry("a"), [Symbol("x")]: 1 }))).toBe("invalid-shape");
    expect(
      codeOf(() => parse(manifest({ ...entry("a"), [Symbol("x")]: 1 }))),
    ).toBe("invalid-shape");
  });

  test("rejects a __proto__ own key as an unexpected field", () => {
    const input = JSON.parse('{"version":1,"entries":[],"__proto__":{"x":1}}');
    expect(codeOf(() => parse(input))).toBe("invalid-shape");
  });

  test("rejects invalid limits", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, "1"]) {
      expect(codeOf(() => parse(manifest(entry("a")), { ...limits, maxEntries: bad as number }))).toBe(
        "invalid-limits",
      );
      expect(codeOf(() => parse(manifest(entry("a")), { ...limits, maxPathBytes: bad as number }))).toBe(
        "invalid-limits",
      );
    }
    expect(codeOf(() => parseWith(manifest(entry("a")), undefined as unknown as ArtifactLimits))).toBe(
      "invalid-limits",
    );
  });

  test("error messages do not echo untrusted values", () => {
    try {
      parse(manifest(entry("../SECRET\nINJECT")));
    } catch (e) {
      expect((e as Error).message).not.toContain("SECRET");
      expect((e as ArtifactManifestError).index).toBe(0);
      return;
    }
    throw new Error("expected throw");
  });
});

describe("verifyArtifactContent", () => {
  const bytes = new TextEncoder().encode("hello world");
  const e = { path: "a", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };

  test("accepts matching content across chunks (sync and async)", async () => {
    expect(await verifyArtifactContent(e, [bytes.slice(0, 4), bytes.slice(4)])).toEqual({ ok: true });
    async function* gen() {
      yield bytes.slice(0, 1);
      yield bytes.slice(1);
    }
    expect(await verifyArtifactContent(e, gen())).toEqual({ ok: true });
  });

  test("verifies empty files", async () => {
    const empty = { path: "e", size: 0, sha256: sha("") };
    expect(await verifyArtifactContent(empty, [])).toEqual({ ok: true });
  });

  test("detects short, long and wrong content", async () => {
    expect(await verifyArtifactContent(e, [bytes.slice(0, 3)])).toEqual({ ok: false, reason: "size-mismatch" });
    expect(await verifyArtifactContent(e, [bytes, new Uint8Array(1)])).toEqual({
      ok: false,
      reason: "size-mismatch",
    });
    const wrong = bytes.slice();
    wrong[0] = 0;
    expect(await verifyArtifactContent(e, [wrong])).toEqual({ ok: false, reason: "digest-mismatch" });
  });

  test("stops reading once more bytes than declared arrive", async () => {
    let pulled = 0;
    async function* gen() {
      for (let i = 0; i < 1000; i++) {
        pulled++;
        yield new Uint8Array(bytes.length);
      }
    }
    expect(await verifyArtifactContent(e, gen())).toEqual({ ok: false, reason: "size-mismatch" });
    expect(pulled).toBe(2);
  });

  test("expected size and digest are snapshotted before iteration", async () => {
    const mutable = { ...e };
    async function* gen() {
      yield bytes.slice(0, 5);
      // Attacker/caller mutates the entry mid-stream to match tampered content.
      mutable.size = 3;
      mutable.sha256 = sha("tampered");
      yield bytes.slice(5);
    }
    expect(await verifyArtifactContent(mutable, gen())).toEqual({ ok: true });

    const mutable2 = { ...e };
    const wrong = bytes.slice();
    wrong[0] = 0;
    async function* gen2() {
      mutable2.sha256 = createHash("sha256").update(wrong).digest("hex");
      yield wrong;
    }
    expect(await verifyArtifactContent(mutable2, gen2())).toEqual({
      ok: false,
      reason: "digest-mismatch",
    });
  });

  test("uses intrinsic byte length even if the chunk overrides byteLength", async () => {
    const small = bytes.slice();
    Object.defineProperty(small, "byteLength", { value: 1 });
    expect(await verifyArtifactContent(e, [small])).toEqual({ ok: true });

    const big = new Uint8Array(bytes.length + 5);
    Object.defineProperty(big, "byteLength", { value: 0 });
    expect(await verifyArtifactContent(e, [big])).toEqual({ ok: false, reason: "size-mismatch" });
  });

  test("an oversized chunk stops the stream without another pull", async () => {
    let pulled = 0;
    const big = new Uint8Array(bytes.length + 1);
    Object.defineProperty(big, "byteLength", { value: 0 });
    async function* gen() {
      pulled++;
      yield big;
      pulled++;
      yield bytes;
    }
    expect(await verifyArtifactContent(e, gen())).toEqual({ ok: false, reason: "size-mismatch" });
    expect(pulled).toBe(1);
  });

  test("rejects typed-array lookalikes and other typed arrays", async () => {
    const fake = Object.setPrototypeOf({ byteLength: 11 }, Uint8Array.prototype) as Uint8Array;
    expect(await verifyArtifactContent(e, [fake])).toEqual({ ok: false, reason: "invalid-chunk" });
    expect(await verifyArtifactContent(e, [new Uint16Array(4)] as unknown as Uint8Array[])).toEqual({
      ok: false,
      reason: "invalid-chunk",
    });
    expect(await verifyArtifactContent(e, [null] as unknown as Uint8Array[])).toEqual({
      ok: false,
      reason: "invalid-chunk",
    });
  });

  test("rejects non-byte chunks", async () => {
    expect(await verifyArtifactContent(e, ["hello world" as unknown as Uint8Array])).toEqual({
      ok: false,
      reason: "invalid-chunk",
    });
  });
});

describe("validateArtifactPath", () => {
  const corpus: unknown[] = [
    "index.html",
    "_astro/index.a1B2-c3_d4.css",
    "assets/img/logo.min.v2.svg",
    "50%.txt",
    "café.html",
    "a".repeat(200),
    "a".repeat(201),
    "é".repeat(101),
    "/etc/passwd",
    "dir/",
    "a//b",
    "./a.html",
    "a/./b",
    "../a.html",
    "a/../../b",
    "a\\b.html",
    "a\u0000b",
    "a\nb",
    "a\u007fb",
    "a\u0085b",
    "a%2fb",
    "%2e%2e/a",
    "a%25b",
    "a\uD800b",
    "é.html",
    "",
    1,
    null,
    undefined,
    {},
    ["a"],
  ];
  const wide = { ...limits, maxPathBytes: 1000 };

  test("agrees with parseArtifactManifest on every path in the manifest corpus", () => {
    for (const l of [limits, wide]) {
      for (const path of [...corpus, "a".repeat(255), "a".repeat(256)]) {
        const viaManifest = codeOf(() => parse(manifest({ path, size: 1, sha256: sha("a") }), l));
        const viaPath = codeOf(() => validateArtifactPath(path, l));
        expect(viaPath).toBe(viaManifest);
      }
    }
  });

  test("returns the path unchanged and has no entry index in its message", () => {
    expect(validateArtifactPath("a/b.html", limits)).toBe("a/b.html");
    try {
      validateArtifactPath("../x", limits);
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ArtifactManifestError);
      expect((e as ArtifactManifestError).index).toBeUndefined();
      expect((e as ArtifactManifestError).message).not.toContain("entry");
    }
  });

  test("rejects invalid limits like the manifest parser", () => {
    expect(codeOf(() => validateArtifactPath("a", { ...limits, maxPathBytes: 0 }))).toBe("invalid-limits");
  });
});

describe("per-file limit of a dynamic artifact", () => {
  const split: ArtifactLimits = { ...limits, maxFileBytes: 100, maxDynamicFileBytes: 1_000 };
  const descriptor = entry(".manyforge/runtime.json", 50);

  test("only an artifact with a runtime descriptor may hold a file over maxFileBytes, wherever it is listed", () => {
    expect(parse(manifest(entry("server", 1_000), descriptor), split).entries).toHaveLength(2);
    expect(parse(manifest(descriptor, entry("server", 1_000)), split).entries).toHaveLength(2);
    for (const files of [[entry("server", 101)], [entry("server", 101), entry("runtime.json")], [entry("server", 101), entry("x/.manyforge/runtime.json")]]) {
      expect(codeOf(() => parse(manifest(...files), split))).toBe("file-too-large");
    }
    expect(codeOf(() => parse(manifest(entry("server", 1_001), descriptor), split))).toBe("file-too-large");
  });

  test("without the higher limit nothing changes, and a lower one never tightens maxFileBytes", () => {
    const { maxDynamicFileBytes: _unused, ...plain } = split;
    expect(codeOf(() => parse(manifest(entry("server", 101), descriptor), plain))).toBe("file-too-large");
    expect(parse(manifest(entry("server", 100), descriptor), { ...split, maxDynamicFileBytes: 1 }).entries).toHaveLength(2);
    expect(codeOf(() => parse(manifest(entry("a")), { ...split, maxDynamicFileBytes: 0 }))).toBe("invalid-limits");
  });

  test("the admission defaults: 64 MiB per static file, the whole dynamic cap for a compiled program", () => {
    expect(DEFAULT_ARTIFACT_LIMITS).toMatchObject({ maxFileBytes: 64 * 1024 * 1024, maxDynamicFileBytes: DYNAMIC_ARTIFACT_MAX_BYTES });
  });
});
